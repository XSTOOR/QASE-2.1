/**
 * Phase 12 · EvidenceCaptureService (#22877).
 *
 * REUSES existing infrastructure — no second storage system, no second
 * recording framework:
 *   - Screenshots / video / DOM-snapshot artifacts already flow into the
 *     per-run artifact store (server/artifactStore.js) with redaction,
 *     0600 file modes, and execution-level metadata.
 *   - Sanitized runtime/network evidence already exists as normalized
 *     signals (server/qa/correlation.js · assignEvidenceIds +
 *     redactNetworkRecord/redactText).
 *
 * What this module adds:
 *   1. QASE_EVIDENCE_MODE policy (minimal | standard | full, default
 *      standard) deciding WHICH capture is attempted, so capture cost is
 *      configurable and honest.
 *   2. A per-finding EVIDENCE MANIFEST — one structured record per finding
 *      listing every capture intent and outcome: captured, available (from
 *      an earlier phase), or failed-with-reason. Empty or never-attempted
 *      evidence is never presented as "captured".
 *   3. Video evidence is REFERENCED, never claimed: the manifest only ever
 *      points at a video artifact the artifact store already holds (the
 *     session-level recording that browserBridge/localServices finalize at
 *      context close). When the store holds no video, the manifest records
 *      absent-with-reason — the recording framework is never re-implemented
 *      or fabricated here.
 *   4. Capture failures are recorded transparently (error message, failedAt)
 *      — never swallowed into a silent success, never replaced with a
 *      placeholder.
 *
 * Sensitive regions: element screenshots are SKIPPED for password inputs /
 * credential-shaped elements (isSensitiveEvidence from functional/evidence.js).
 */
import { redactText, redactUrl, redactNetworkRecord } from '../redact.js';
import { isSensitiveEvidence } from '../../functional/evidence.js';

export const EVIDENCE_CAPTURE_VERSION = '1.0.0';

/** Which captures the mode asks for. */
export const EVIDENCE_MODES = Object.freeze(['minimal', 'standard', 'full']);

const MODE_CAPTURES = Object.freeze({
	minimal: Object.freeze({ screenshot: true, dom: true, runtimeNetwork: true, interaction: true, video: false }),
	standard: Object.freeze({ screenshot: true, dom: true, runtimeNetwork: true, interaction: true, video: true }),
	full: Object.freeze({ screenshot: true, dom: true, runtimeNetwork: true, interaction: true, video: true }),
});

export const CAPTURE_MAX = Object.freeze({
	findings: 200, // manifest entries per run (hard honesty cap)
	domBytes: 120_000, // per DOM-evidence JSON payload
	networkRecords: 40,
	consoleRecords: 40,
	interactionRecords: 40,
	errorText: 300,
	selectorLength: 500,
});

const CAPTURED_TIMEOUT_MS = 2000;

/** Resolve the effective evidence mode. Unknown value fails CLOSED to
 *  'standard' (the safest default that still references video) — a
 *  malformed env var must not disable evidence. */
export function evidenceMode(env = process.env) {
	const raw = String(env?.QASE_EVIDENCE_MODE ?? 'standard').trim().toLowerCase();
	return EVIDENCE_MODES.includes(raw) ? raw : 'standard';
}

/** Normalizes a capture policy from mode + overrides (tests, engine options). */
export function capturePolicy(env = process.env, overrides = {}) {
	const mode = evidenceMode(env);
	const captures = { ...MODE_CAPTURES[mode], ...overrides };
	return { mode, captures };
}

/**
 * Build the per-finding evidence manifest from data the pipeline ALREADY
 * collected. Pure — no I/O. Every entry is one of:
 *   { kind, status: 'captured', artifactId, ts }
 *   { kind, status: 'available', ref, ts }        // evidence from an earlier phase
 *   { kind, status: 'absent', reason }            // not attempted / nothing exists
 *   { kind, status: 'failed', error, failedAt }   // attempted, failed, recorded honestly
 */
export function buildEvidenceManifest({ finding, signals = [], snapshotReferences = [], videoArtifacts = [], interactionRecords = [], policy = capturePolicy() } = {}) {
	const captures = policy?.captures ?? MODE_CAPTURES.standard;
	const entries = [];
	const add = entry => {
		if (entries.length < CAPTURE_MAX.findings) entries.push(entry);
	};
	const pageUrl = finding?.url ? redactUrl(String(finding.url), 300) : null;
	const selector = finding?.selector ? redactText(String(finding.selector), CAPTURE_MAX.selectorLength) : null;

	// 1. Screenshot — the artifact id recorded by the phase that captured it.
	if (finding?.artifactId) {
		add({ kind: 'screenshot', status: 'captured', artifactId: String(finding.artifactId).slice(0, 64), ts: finding.capturedAt ?? finding.ts ?? null, pageUrl });
	} else if (captures.screenshot) {
		add({ kind: 'screenshot', status: 'absent', reason: 'No screenshot artifact was captured for this finding (capture is policy-gated and attempted only when useful).' });
	}

	// 2. DOM evidence — snapshots + element context, already sanitized upstream.
	const domRefs = (Array.isArray(snapshotReferences) ? snapshotReferences : [])
		.filter(ref => ref)
		.map(ref => typeof ref === 'string' ? { snapshotId: String(ref).slice(0, 128) } : ref)
		.slice(0, CAPTURE_MAX.networkRecords);
	if (domRefs.length || finding?.element) {
		add({
			kind: 'dom',
			status: 'available',
			ts: finding?.capturedAt ?? finding?.ts ?? null,
			pageUrl,
			selector,
			snapshotReferences: domRefs,
			element: finding?.element ?? null,
		});
	} else if (captures.dom) {
		add({ kind: 'dom', status: 'absent', reason: 'No DOM snapshot or element context was recorded for this finding.' });
	}

	// 3. Runtime/network evidence — sanitized signals correlated to this finding.
	const matched = matchSignalsForFinding(finding, signals);
	if (captures.runtimeNetwork && matched.length) {
		add({
			kind: 'runtime-network',
			status: 'available',
			ts: matched[0]?.ts ?? null,
			pageUrl,
			records: matched.slice(0, CAPTURE_MAX.networkRecords),
		});
	} else if (captures.runtimeNetwork) {
		add({ kind: 'runtime-network', status: 'absent', reason: 'No runtime, console, or network signals were correlated to this finding.' });
	}

	// 4. Interaction evidence — expected-vs-actual records from Phase 08 style probes.
	const interactions = (Array.isArray(interactionRecords) ? interactionRecords : []).slice(0, CAPTURE_MAX.interactionRecords);
	if (captures.interaction && interactions.length) {
		add({ kind: 'interaction', status: 'available', ts: null, pageUrl, records: interactions });
	} else if (captures.interaction && (finding?.expected || finding?.actual)) {
		add({ kind: 'interaction', status: 'available', ts: finding?.capturedAt ?? finding?.ts ?? null, pageUrl, selector, expected: finding?.expected ? redactText(String(finding.expected), CAPTURE_MAX.errorText * 3) : null, actual: finding?.actual ? redactText(String(finding.actual), CAPTURE_MAX.errorText * 5) : null });
	} else if (captures.interaction) {
		add({ kind: 'interaction', status: 'absent', reason: 'No interaction record or expected/actual pair exists for this finding.' });
	}

	// 5. Video — REFERENCED only. Never claimed when the artifact store has none.
	if (captures.video) {
		const video = (Array.isArray(videoArtifacts) ? videoArtifacts : []).find(a => a && a.artifactId && (a.type === 'video' || a.contentType?.startsWith('video/')));
		if (video) {
			add({ kind: 'video', status: 'available', ref: { artifactId: String(video.artifactId ?? '').slice(0, 64), contentType: String(video.contentType ?? 'video/webm').slice(0, 40) }, ts: video.capturedAt ?? null, note: 'Session-level recording (context close) — timing may not align with this finding.' });
		} else {
			add({ kind: 'video', status: 'absent', reason: 'No session recording exists for this run (the recording framework records only when configured).' });
		}
	}

	return { version: EVIDENCE_CAPTURE_VERSION, mode: policy?.mode ?? evidenceMode(), findingId: finding?.id ?? null, entries };
}

function matchSignalsForFinding(finding, signals) {
	const out = [];
	const findingUrl = finding?.url ? samePath(String(finding.url)) : null;
	const findingSelector = finding?.selector ? String(finding.selector).toLowerCase() : null;
	const findingFingerprint = finding?.element?.fingerprint ?? finding?.data?.fingerprint ?? null;
	for (const signal of Array.isArray(signals) ? signals : []) {
		if (!signal || typeof signal !== 'object') continue;
		if (out.length >= CAPTURE_MAX.networkRecords) break;
		const matches =
			(findingFingerprint && signal.elementFingerprint === findingFingerprint) ||
			(findingSelector && String(signal.selector ?? '').toLowerCase() === findingSelector) ||
			(findingUrl && signal.url && samePath(String(signal.url)) === findingUrl) ||
			signal.correlated === true;
		if (!matches) continue;
		out.push(sanitizeSignal(signal));
	}
	return out;
}

function sanitizeSignal(signal) {
	if (signal.type === 'network' || signal.kind === 'network' || signal.type === 'network-response' || signal.type === 'failed-request') {
		const clean = redactNetworkRecord(signal) ?? { url: redactUrl(String(signal.url ?? ''), 300), method: String(signal.method ?? 'GET').slice(0, 16), status: signal.status ?? null };
		return { type: 'network', id: String(signal.id ?? '').slice(0, 64), ts: signal.ts ?? null, ...clean };
	}
	if (signal.type === 'console' || signal.type === 'page-error') {
		return { type: signal.type, id: String(signal.id ?? '').slice(0, 64), ts: signal.ts ?? null, text: redactText(String(signal.text ?? signal.message ?? ''), CAPTURE_MAX.errorText), url: signal.url ? redactUrl(String(signal.url), 300) : null };
	}
	if (signal.type === 'dom-snapshot') {
		return { type: 'dom-snapshot', id: String(signal.id ?? '').slice(0, 64), ts: signal.ts ?? null, url: signal.url ? redactUrl(String(signal.url), 300) : null, elementCount: signal.elementCount ?? null };
	}
	// Interaction signals carry no secrets by construction, but sanitize anyway.
	return {
		type: 'interaction',
		id: String(signal.id ?? '').slice(0, 64),
		ts: signal.ts ?? null,
		selector: signal.selector ? redactText(String(signal.selector), CAPTURE_MAX.selectorLength) : null,
		scenarioId: signal.scenarioId ? String(signal.scenarioId).slice(0, 64) : null,
		outcome: signal.outcome ? redactText(String(signal.outcome), CAPTURE_MAX.errorText) : null,
	};
}

function samePath(url) {
	try { return new URL(String(url)).pathname.replace(/\/+$/, '/'); } catch { return null; }
}

/**
 * Dynamic (mid-run) screenshot capture for a finding. Captures ONLY when the
 * page handle is usable and the target is not a sensitive region. Failure is
 * RECORDED in the manifest entry — never thrown, never faked.
 */
export async function captureFindingScreenshot({ page, selector, artifactStore, session, finding, policy = capturePolicy(), kind = 'bug-evidence' } = {}) {
	if (!policy?.captures?.screenshot) return { attempted: false, reason: 'Screenshot capture disabled by evidence policy.' };
	if (!page || page.isClosed?.()) return { attempted: true, status: 'failed', error: 'Browser page unavailable or closed.', failedAt: new Date().toISOString() };
	if (isSensitiveEvidence({ inputType: finding?.data?.inputType, elementType: finding?.element?.elementType })) {
		return { attempted: false, reason: 'Sensitive region (credential field) — element screenshot skipped by policy.' };
	}
	if (!artifactStore || typeof artifactStore.save !== 'function') {
		return { attempted: true, status: 'failed', error: 'Artifact store unavailable.', failedAt: new Date().toISOString() };
	}
	const bytes = await safeScreenshot(page, selector);
	if (!bytes) {
		return { attempted: true, status: 'failed', error: 'Screenshot capture timed out or the element was not visible.', failedAt: new Date().toISOString() };
	}
	try {
		const saved = artifactStore.save(session, { type: 'screenshot', fileName: `finding-${String(finding?.id ?? 'x').slice(0, 8)}.png`, bytes, label: `evidence:${kind}` });
		const artifactId = saved?.artifactId ?? saved?.id ?? null;
		if (!artifactId) throw new Error('Artifact store returned no artifact id.');
		return { attempted: true, status: 'captured', artifactId, ts: new Date().toISOString() };
	} catch (error) {
		return { attempted: true, status: 'failed', error: honestError(error), failedAt: new Date().toISOString() };
	}
}

async function safeScreenshot(page, selector) {
	try {
		if (selector) {
			const locator = page.locator?.(String(selector));
			if (locator) return await locator.screenshot({ timeout: CAPTURED_TIMEOUT_MS, animations: 'disabled' });
		}
		return await page.screenshot({ type: 'png', timeout: CAPTURED_TIMEOUT_MS, animations: 'disabled' });
	} catch {
		return null;
	}
}

function honestError(error) {
	return redactText(String(error?.message ?? 'capture failed'), 300);
}

/**
 * Attach the manifest to a finding ADDITIVELY: finding.evidenceManifest is
 * new state; existing evidence fields (evidence, evidenceRefs, artifactId,
 * element) are never overwritten or dropped.
 */
export function attachEvidenceManifest(finding, manifest) {
	if (!finding || typeof finding !== 'object' || !manifest) return finding;
	if (manifest.entries?.some(e => e?.status === 'failed')) {
		// Capture failures surface in the honesty line, exactly like other
		// partial-processing contracts in the engine.
		const failed = manifest.entries.filter(e => e?.status === 'failed').map(e => e.kind);
		finding.evidenceCaptureIssues = failed;
	}
	finding.evidenceManifest = manifest;
	return finding;
}

/** Summarize a manifest for report blocks — honest counts only. */
export function summarizeManifest(manifest) {
	if (!manifest || !Array.isArray(manifest.entries)) return null;
	const byStatus = { captured: 0, available: 0, absent: 0, failed: 0 };
	const byKind = {};
	for (const entry of manifest.entries) {
		if (!entry?.kind || !(entry.status in byStatus)) continue;
		byStatus[entry.status]++;
		byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1;
	}
	return { version: EVIDENCE_CAPTURE_VERSION, mode: manifest.mode ?? null, entries: manifest.entries.length, byStatus, byKind };
}
