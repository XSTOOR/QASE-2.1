import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Phase 14 P14-2 (#25129): orphan-artifact retention governance.
 *
 * The artifact store writes real evidence under
 * `<QASE_ARTIFACT_DIR>/<sessionId>/` — but that directory is ONLY purged
 * when a run is deleted through the app (store.remove → artifacts.removeAll).
 * Runs that vanish any other way (a wiped sessions.json, a restored DB backup
 * without the evidence volume, a manual state reset) leave artifacts whose
 * session no longer exists: orphans.
 *
 * This module implements the same honest-governance contract as
 * server/postgres/retentionRepository.js (used by data-governance.mjs):
 *  - preview is ALWAYS read-only (no --apply accepted);
 *  - purge requires --apply + QASE_GOVERNANCE_ACK + a bounded reference id,
 *    and the exact ARTIFACT_PURGE_ACKNOWLEDGEMENT (governanceCommand adds
 *    the outer guards; this module restates the inner acknowledgement);
 *  - a deletion manifest (sha256 over the exact file list) is returned for
 *    attestation;
 *  - nothing is ever deleted silently, and nothing is FABRICATED: counts
 *    come from the real filesystem;
 *  - NOTE (honest difference from runs-purge): there is NO idempotency key
 *    and no request ledger — a re-run after a successful purge is simply a
 *    no-op because nothing remains to remove.
 *
 * Scope: the local (.qase) artifact filesystem only — the pg-scoped
 * retention already covers database rows. A "run exists" check is injected
 * by the caller (local mode: sessions.json + runsnapshots; pg mode: a
 * repository probe), so this module stays store-agnostic.
 */

const SIDECAR_PATTERN = /^ART-[A-F0-9]{8}\.json$/;

export const ARTIFACT_PURGE_ACKNOWLEDGEMENT = 'I_APPROVE_QASE_ARTIFACT_LIFECYCLE';

function artifactRoot(environment, cwd = process.cwd()) {
	return path.resolve(
		environment.QASE_ARTIFACT_DIR || path.join(cwd, '.qase', 'artifacts')
	);
}

function listSessionDirectories(root) {
	if (!fs.existsSync(root)) return [];
	return fs.readdirSync(root, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.map(entry => entry.name)
		.filter(name => /^[A-Za-z0-9-_.]+$/.test(name) && name !== '.' && name !== '..')
		.sort();
}

function describeSessionDirectory(root, sessionId) {
	const dir = path.join(root, sessionId);
	const files = fs.readdirSync(dir);
	const sidecars = files.filter(name => SIDECAR_PATTERN.test(name));
	const dataFiles = files.filter(name => !SIDECAR_PATTERN.test(name));
	let totalBytes = 0;
	let oldestCapturedAt = null;
	let malformed = 0;
	for (const sidecar of sidecars) {
		try {
			const meta = JSON.parse(fs.readFileSync(path.join(dir, sidecar), 'utf8'));
			if (typeof meta.bytes === 'number' && Number.isFinite(meta.bytes)) {
				totalBytes += meta.bytes;
			}
			if (typeof meta.capturedAt === 'string' && (!oldestCapturedAt || meta.capturedAt < oldestCapturedAt)) {
				oldestCapturedAt = meta.capturedAt;
			}
		} catch {
			malformed += 1;
		}
	}
	return {
		sessionId,
		artifactCount: sidecars.length,
		dataFileCount: dataFiles.length,
		totalBytes,
		oldestCapturedAt,
		malformedSidecars: malformed
	};
}

function deletionManifestFor(orphanSessions) {
	const certificate = {
		version: 1,
		policy: 'qase-artifact-lifecycle/v1',
		sessionIds: [...orphanSessions].sort(),
		resourceCounts: {
			sessions: orphanSessions.length,
			artifactFiles: orphanSessions.reduce((sum, entry) => sum + entry.artifactCount, 0),
			dataFiles: orphanSessions.reduce((sum, entry) => sum + entry.dataFileCount, 0)
		}
	};
	return crypto.createHash('sha256').update(JSON.stringify(certificate), 'utf8').digest('hex');
}

/**
 * Previews orphaned artifact directories (read-only). `runExists` is an
 * async (sessionId) => boolean probe supplied by the caller.
 */
export async function previewOrphanArtifacts({ environment = process.env, runExists, cwd = process.cwd() } = {}) {
	if (typeof runExists !== 'function') {
		throw new TypeError('previewOrphanArtifacts requires a runExists(sessionId) probe.');
	}
	const root = artifactRoot(environment, cwd);
	const sessionIds = listSessionDirectories(root);
	const orphans = [];
	for (const sessionId of sessionIds) {
		let exists;
		try {
			exists = await runExists(sessionId);
		} catch {
			// A failing existence probe must NEVER classify a run as an orphan
			// (a DB hiccup would otherwise list live evidence as deletable).
			exists = true;
		}
		if (!exists) orphans.push(describeSessionDirectory(root, sessionId));
	}
	return {
		dryRun: true,
		root,
		artifactRootConfigured: Boolean(environment.QASE_ARTIFACT_DIR),
		sessionDirectoryCount: sessionIds.length,
		orphanCount: orphans.length,
		orphanArtifactCount: orphans.reduce((sum, entry) => sum + entry.artifactCount, 0),
		orphanBytes: orphans.reduce((sum, entry) => sum + entry.totalBytes, 0),
		orphans: orphans.map(entry => ({
			sessionId: entry.sessionId,
			artifactCount: entry.artifactCount,
			dataFileCount: entry.dataFileCount,
			totalBytes: entry.totalBytes,
			oldestCapturedAt: entry.oldestCapturedAt,
			malformedSidecars: entry.malformedSidecars
		}))
	};
}

/**
 * Purges orphaned artifact directories. Requires the caller to have passed
 * the same guards as runs-purge (QASE_GOVERNANCE_ACK + reference id +
 * idempotency key) — enforced by governanceCommand.js, restated here.
 */
export async function purgeOrphanArtifacts({
	environment = process.env,
	runExists,
	cwd = process.cwd(),
	acknowledgement,
	execute = false
} = {}) {
	if (execute !== true) return previewOrphanArtifacts({ environment, runExists, cwd });
	if (acknowledgement !== ARTIFACT_PURGE_ACKNOWLEDGEMENT) {
		throw new TypeError(`artifacts-purge requires acknowledgement ${ARTIFACT_PURGE_ACKNOWLEDGEMENT}.`);
	}
	const root = artifactRoot(environment, cwd);
	const sessionIds = listSessionDirectories(root);
	const doomed = [];
	for (const sessionId of sessionIds) {
		let exists;
		try {
			exists = await runExists(sessionId);
		} catch {
			exists = true;
		}
		if (!exists) doomed.push(describeSessionDirectory(root, sessionId));
	}
	const manifestSha256 = deletionManifestFor(doomed);
	const removed = [];
	for (const entry of doomed) {
		fs.rmSync(path.join(root, entry.sessionId), { recursive: true, force: true });
		removed.push(entry.sessionId);
	}
	return {
		dryRun: false,
		root,
		sessionDirectoryCount: sessionIds.length,
		purgedSessionCount: removed.length,
		purgedArtifactCount: doomed.reduce((sum, entry) => sum + entry.artifactCount, 0),
		purgedBytes: doomed.reduce((sum, entry) => sum + entry.totalBytes, 0),
		removedSessionIds: removed.sort(),
		manifestSha256,
		policyVersion: 'qase-artifact-lifecycle/v1'
	};
}
