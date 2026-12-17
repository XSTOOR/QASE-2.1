import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	ARTIFACT_PURGE_ACKNOWLEDGEMENT,
	previewOrphanArtifacts,
	purgeOrphanArtifacts
} from './artifactGovernance.js';
import {
	GOVERNANCE_APPLY_ACKNOWLEDGEMENT,
	runGovernanceCommand
} from './governanceCommand.js';

function workspace() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-gov-'));
}

function seedArtifacts(root, sessionId, fileCount = 2) {
	const dir = path.join(root, sessionId);
	fs.mkdirSync(dir, { recursive: true });
	for (let index = 0; index < fileCount; index += 1) {
		const artifactId = `ART-${String(1000 + index).padStart(8, '0').replace(/./g, (c, i) => 'ABCDEF'[index % 6])}`;
		const sidecar = {
			artifactId: `ART-${(1000 + index).toString(16).toUpperCase().padStart(8, '0')}`,
			sessionId,
			fileName: `ART-${(1000 + index).toString(16).toUpperCase().padStart(8, '0')}-shot.png`,
			bytes: 4,
			contentType: 'image/png',
			capturedAt: `2026-12-17T0${index}:00:00.000Z`
		};
		fs.writeFileSync(path.join(dir, `${sidecar.artifactId}.json`), JSON.stringify(sidecar));
		fs.writeFileSync(path.join(dir, sidecar.fileName), Buffer.from('data'));
	}
	return dir;
}

test('preview reports orphans honestly with real counts and never deletes', async () => {
	const root = workspace();
	const live = 'run-live-1';
	const orphan = 'run-orphan-1';
	seedArtifacts(path.join(root, '.qase', 'artifacts'), live, 2);
	seedArtifacts(path.join(root, '.qase', 'artifacts'), orphan, 3);
	const result = await previewOrphanArtifacts({
		environment: { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') },
		runExists: async id => id === live,
		cwd: root
	});
	assert.equal(result.dryRun, true);
	assert.equal(result.sessionDirectoryCount, 2);
	assert.equal(result.orphanCount, 1);
	assert.equal(result.orphans[0].sessionId, orphan);
	assert.equal(result.orphans[0].artifactCount, 3);
	assert.equal(result.orphans[0].dataFileCount, 3);
	assert.equal(result.orphans[0].totalBytes, 12);
	// Read-only: both directories still exist.
	assert.ok(fs.existsSync(path.join(root, '.qase', 'artifacts', live)));
	assert.ok(fs.existsSync(path.join(root, '.qase', 'artifacts', orphan)));
});

test('a throwing existence probe is fail-safe: never classified as an orphan', async () => {
	const root = workspace();
	seedArtifacts(path.join(root, '.qase', 'artifacts'), 'run-x', 1);
	const result = await previewOrphanArtifacts({
		environment: { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') },
		runExists: async () => { throw new Error('db down'); },
		cwd: root
	});
	assert.equal(result.orphanCount, 0);
});

test('purge requires execute + the exact acknowledgement and returns a manifest', async () => {
	const root = workspace();
	const live = 'run-live-2';
	const orphan = 'run-orphan-2';
	seedArtifacts(path.join(root, '.qase', 'artifacts'), live, 1);
	seedArtifacts(path.join(root, '.qase', 'artifacts'), orphan, 2);
	const wrongAck = await assert.rejects(purgeOrphanArtifacts({
		environment: { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') },
		runExists: async id => id === live,
		cwd: root,
		acknowledgement: 'wrong',
		execute: true
	}), /acknowledgement/);
	// Rejected — nothing deleted.
	assert.ok(fs.existsSync(path.join(root, '.qase', 'artifacts', orphan)));

	const result = await purgeOrphanArtifacts({
		environment: { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') },
		runExists: async id => id === live,
		cwd: root,
		acknowledgement: ARTIFACT_PURGE_ACKNOWLEDGEMENT,
		execute: true
	});
	assert.equal(result.dryRun, false);
	assert.deepEqual(result.removedSessionIds, [orphan]);
	assert.equal(result.purgedArtifactCount, 2);
	assert.match(result.manifestSha256, /^[a-f0-9]{64}$/);
	assert.ok(!fs.existsSync(path.join(root, '.qase', 'artifacts', orphan)));
	assert.ok(fs.existsSync(path.join(root, '.qase', 'artifacts', live)));
});

test('governanceCommand: artifacts-preview is read-only and rejects --apply', async () => {
	const repository = Object.fromEntries(
		['previewRuns', 'purgeBatch', 'placeHold', 'releaseHold', 'cleanupExpiredAuth', 'attestRunCleanup', 'recordCleanup']
			.map(method => [method, async () => ({})])
	);
	const root = workspace();
	const orphan = 'run-orphan-3';
	seedArtifacts(path.join(root, '.qase', 'artifacts'), orphan, 1);
	const environment = { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') };
	const result = await runGovernanceCommand({
		repository, environment, cwd: root,
		args: ['artifacts-preview'],
		runExists: async () => false
	});
	assert.equal(result.dryRun, true);
	assert.equal(result.orphanCount, 1);
	assert.ok(fs.existsSync(path.join(root, '.qase', 'artifacts', orphan)));
	await assert.rejects(runGovernanceCommand({
		repository, environment, cwd: root,
		args: ['artifacts-preview', '--apply'],
		runExists: async () => false
	}), /do not accept --apply/);
});

test('governanceCommand: artifacts-purge applies only with the full guard chain', async () => {
	const repository = Object.fromEntries(
		['previewRuns', 'purgeBatch', 'placeHold', 'releaseHold', 'cleanupExpiredAuth', 'attestRunCleanup', 'recordCleanup']
			.map(method => [method, async () => ({})])
	);
	const root = workspace();
	const orphan = 'run-orphan-4';
	seedArtifacts(path.join(root, '.qase', 'artifacts'), orphan, 1);
	const environment = { QASE_ARTIFACT_DIR: path.join(root, '.qase', 'artifacts') };
	// 1. no --apply → rejected
	await assert.rejects(runGovernanceCommand({
		repository, environment, cwd: root,
		args: ['artifacts-purge'],
		runExists: async () => false
	}), /--apply/);
	// 2. --apply without the acknowledgement/reference → rejected
	await assert.rejects(runGovernanceCommand({
		repository, environment, cwd: root,
		args: ['artifacts-purge', '--apply'],
		runExists: async () => false
	}), /QASE_GOVERNANCE_ACK|QASE_GOVERNANCE_REFERENCE_ID/);
	// 3. full chain → purged with manifest
	const result = await runGovernanceCommand({
		repository,
		environment: {
			...environment,
			QASE_GOVERNANCE_ACK: GOVERNANCE_APPLY_ACKNOWLEDGEMENT,
			QASE_GOVERNANCE_REFERENCE_ID: 'CHG-99'
		},
		cwd: root,
		args: ['artifacts-purge', '--apply'],
		runExists: async () => false
	});
	assert.equal(result.dryRun, false);
	assert.deepEqual(result.removedSessionIds, [orphan]);
	assert.match(result.manifestSha256, /^[a-f0-9]{64}$/);
	// 4. missing probe → rejected outright
	await assert.rejects(runGovernanceCommand({
		repository, environment, cwd: root,
		args: ['artifacts-preview']
	}), /runExists/);
});
