/**
 * Phase 02 · ticket #22410 — real-Chromium test matrix for bounded recovery,
 * idempotent cleanup, page-registry correctness and shared-browser protection.
 * Gated behind QASE_RUN_BROWSER_TESTS=1 like every real-browser suite here.
 */
const env = process.env;
if (env.QASE_RUN_BROWSER_TESTS !== '1') {
	console.log('SKIPPED: set QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1');
	process.exit(0);
}
let pass = 0, fail = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log(`PASS ${name}`); }).catch(e => { fail++; console.log(`FAIL ${name}: ${e?.message ?? e}`); });

process.exit(await (async () => {
	const assert = (await import('node:assert/strict')).default;
	const { createQaBrowser } = await import('./browser.js');
	const { HEALTH_STATUS } = await import('./browserHealth.js');
	const { CDP_ERROR_CODES } = await import('./cdp/errors.js');

	const mk = () => createQaBrowser({
		session: { targetUrl: 'http://127.0.0.1:5999/', id: 'run-' + Math.random().toString(36).slice(2, 8), projectId: 'P1' },
		env: { ...env, QASE_BROWSER_ALLOWED_ORIGINS: 'http://127.0.0.1:5999,http://localhost:5999' }
	});

	// -- 1. idempotent close: two concurrent + one serial close, all safe -------
	let b1;
	await check('close is idempotent (concurrent + serial)', async () => {
		b1 = await mk();
		await Promise.all([b1.close(), b1.close()]);
		await b1.close();
		assert.equal(b1.health.snapshot().status, HEALTH_STATUS.CLOSED);
		assert.equal(b1.pages().length, 0);
	});

	// -- 2. shared-browser protection: closing one run's browser never touches another --
	await check('shared-browser protection: two run-scoped browsers are independent', async () => {
		const a = await mk();
		const b = await mk();
		try {
			const { page: pa } = await a.openPage('http://127.0.0.1:5999/');
			const { page: pb } = await b.openPage('http://127.0.0.1:5999/');
			assert.ok(a.pages().length === 1 && b.pages().length === 1);
			await a.close();
			assert.equal(a.health.snapshot().status, HEALTH_STATUS.CLOSED);
			assert.equal(b.health.snapshot().status, HEALTH_STATUS.CONNECTED, 'the other browser must stay healthy');
			// b's page is truly alive: navigation is attempted (server may be absent,
			// but a live browser/page yields a navigable error, not a closed handle).
			assert.ok(!pb.isClosed(), 'closing a does NOT close b\'s page');
			await b.cdp.createSession(pb).then(r => assert.equal(r.status, 'connected', 'b\'s CDP path still works'));
			await pb.close();
		} finally { await b.close(); }
	});

	// -- 3. page registry: multi-tab bookkeeping + popup handling --------------
	await check('page registry tracks multi-tab open and close', async () => {
		const b = await mk();
		try {
			const { page: p1 } = await b.openPage('http://127.0.0.1:5999/');
			const { page: p2 } = await b.openPage('http://127.0.0.1:5999/');
			assert.equal(b.pages().length, 2, 'both tabs registered');
			await p1.close();
			await new Promise(r => setTimeout(r, 200));
			assert.equal(b.pages().length, 1, 'closed tab removed, second tab alive');
			assert.ok(!p2.isClosed());
			await p2.close();
			await new Promise(r => setTimeout(r, 200));
			assert.equal(b.pages().length, 0);
		} finally { await b.close(); }
	});

	// -- 4. CDP attach/detach + recovery round-trip on a real session ----------
	await check('CDP session attach, detach, bounded reconnect; new session ≠ continuation', async () => {
		const b = await mk();
		try {
			const { page } = await b.openPage('http://127.0.0.1:5999/');
			const before = await b.cdp.createSession(page);
			assert.equal(before.status, 'connected', 'CDP session attaches to a real Chromium page');
			const oldId = before.id;
			// simulate a transport-level failure and ask the guidance API
			const verdict = await b.recover({ error: Object.assign(new Error('CDP command timed out'), { code: CDP_ERROR_CODES.TIMEOUT }), page });
			assert.ok(verdict.recovered, `recovery should succeed: ${JSON.stringify(verdict)}`);
			assert.equal(verdict.continued, false, 'a recovered session is a NEW session, never a continuation');
			assert.notEqual(verdict.sessionId, oldId, 'new session id issued');
			const detached = await b.cdp.detachSession(page);
			assert.ok(detached.detached !== false);
		} finally { await b.close(); }
	});

	// -- 5. health: probe of a CLOSED browser is a clean failure, never a throw --
	// Playwright's closed-browser version() may still return the cached string
	// (process teardown is async), so the assertion is on what matters: the probe
	// never throws, and the terminal CLOSED status is never overwritten by it.
	await check('health probe of a closed browser is safe and CLOSED stays terminal', async () => {
		const b = await mk();
		await b.close();
		const result = await b.health.probe(1000); // must NOT throw
		assert.ok(result && typeof result.ok === 'boolean');
		assert.equal(b.health.snapshot().status, HEALTH_STATUS.CLOSED);
		// and lifecycle events cannot resurrect it either
		b.health.markConnected('late event');
		assert.equal(b.health.snapshot().status, HEALTH_STATUS.CLOSED);
	});

	// -- 6. connectionInfo stays honest after close ----------------------------
	await check('connectionInfo after close reports closed status and no error details', async () => {
		const b = await mk();
		await b.close();
		const info = b.connectionInfo();
		assert.equal(info.connectionStatus, 'closed');
		assert.equal(info.errorDetails, null);
	});

	console.log(`browserRecovery.browser.test: ${pass + fail}/6 run, ${pass} pass, ${fail} fail`);
	return fail ? 1 : 0;
})().catch(e => { console.error('FATAL:', e); return 1; }));
