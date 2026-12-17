import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * P14-2 (#25129): pins the artifact-integrity route contract.
 * Tampered evidence bytes must produce an honest 404 (never served, never a
 * 500) with the QASE_ARTIFACT_INTEGRITY code, and an audited
 * artifact-integrity-failure security-event. Exercises the real app wiring
 * (createApplication with in-memory services + a temp artifact root).
 */
const { createApplication } = await import('./app.js');
const { createArtifactStore } = await import('./artifactStore.js');
const { createAuditLog } = await import('./security/auditLog.js');
const { createInstanceAccess } = await import('./instanceAccess.js');
const { TEST_TENANT } = await import('./app.test.js');
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-integrity-route-'));
}

async function startApp() {
	const auditLog = createAuditLog({ sink: null, maxRecords: 5000 });
	const artifactRoot = tempRoot();
	const artifacts = createArtifactStore({ root: artifactRoot });
	const services = {
		runs: {
			create: async () => ({ id: 'integ-route-1', title: 'integrity route probe', status: 'done', mode: 'qa' }),
			get: async id => ({ id, ownerUserId: 'user-1', title: 'probe', status: 'done' }),
			list: async () => [],
			load: async () => ({}),
			commit: async () => ({}),
			addMessage: async () => ({}),
			addActivity: async () => ({}),
			updateActivity: async () => ({}),
			setStatus: async () => ({}),
			delete: async () => true
		},
		feedback: { create: async () => ({}), get: async () => ({}), list: async () => [], update: async () => ({}), remove: async () => ({}), stats: async () => ({}), forRun: async () => [] },
		events: { publish: () => {}, subscribe: () => () => {} },
		configuration: { getPublic: async () => ({}), save: async () => ({}), testConnection: async () => ({}) },
		secrets: { clear: async () => ({}), names: async () => [], store: async () => ({}) },
		reports: { buildMarkdown: async () => '' },
		agent: { ensureRuntime: async () => ({}), runTurn: async () => ({}), closeBrowser: async () => ({}), getLiveState: () => ({}), stop: async () => ({}), invalidateIdleRuntimes: async () => ({}) },
		readiness: { check: async () => ({}) },
		lifecycle: { close: async () => ({}) },
		artifacts,
		auditLog
	};
	const application = createApplication({ services, authRequired: false, quiet: true, access: createInstanceAccess({ tenantContext: TEST_TENANT }) });
	const server = application.app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.on('listening', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	return { server, base, artifacts, auditLog: application.services.auditLog, artifactRoot };
}

test('tampered artifact read → honest 404 QASE_ARTIFACT_INTEGRITY + audited DENIED, never served', async () => {
	const ctx = await startApp();
	try {
		const sessionId = 'integ-route-1';
		const meta = ctx.artifacts.save({ id: sessionId }, { fileName: 'probe.png', bytes: Buffer.from('original-bytes') });
		// Clean read serves.
		const clean = await fetch(`${ctx.base}/api/sessions/${sessionId}/artifacts/${meta.artifactId}`);
		assert.equal(clean.status, 200);
		assert.equal((await clean.text()), 'original-bytes');
		// Tamper on disk.
		const filePath = path.join(ctx.artifactRoot, sessionId, meta.fileName);
		fs.writeFileSync(filePath, Buffer.from('tampered-bytes'));
		const bad = await fetch(`${ctx.base}/api/sessions/${sessionId}/artifacts/${meta.artifactId}`);
		assert.equal(bad.status, 404);
		const body = await bad.json();
		assert.equal(body.code, 'QASE_ARTIFACT_INTEGRITY');
		assert.match(body.error, /integrity failure/i);
		// The failure is audited as a security-event, DENIED, with the reason.
		const records = ctx.auditLog.list({ category: 'security-event' });
		const integrity = records.find(record => record.operation === 'artifact-integrity-failure');
		assert.ok(integrity, 'expected an artifact-integrity-failure audit record');
		assert.equal(integrity.outcome, 'DENIED');
		assert.equal(integrity.detail?.reason, 'checksum-mismatch');
	} finally {
		ctx.server.close();
	}
});

test('unknown artifact stays a plain 404 without an integrity audit record', async () => {
	const ctx = await startApp();
	try {
		const missing = await fetch(`${ctx.base}/api/sessions/integ-route-1/artifacts/ART-00000000`);
		assert.equal(missing.status, 404);
		const body = await missing.json();
		assert.equal(body.code, undefined);
		assert.match(body.error, /Unknown artifact/i);
		const records = ctx.auditLog.list({ category: 'security-event' });
		assert.equal(records.filter(record => record.operation === 'artifact-integrity-failure').length, 0);
	} finally {
		ctx.server.close();
	}
});
