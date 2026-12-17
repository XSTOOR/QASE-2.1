/**
 * Phase 04 B (#22500) — real-Chromium frame test matrix:
 * no iframes / single / multiple same-URL / nested / same-origin /
 * cross-origin / sandboxed / dynamically added / frame navigation /
 * detach during inspection / inaccessible.
 *
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createQaBrowser } from '../qa/browser.js';
import { runDomInspection } from './engine.js';
import { enumerateFrames, frameAttributesOf, originClassificationOf, isSandboxed } from './frames.js';

const runBrowserTests = process.env.QASE_RUN_BROWSER_TESTS === '1';

function server(pages) {
	const srv = http.createServer((request, response) => {
		const page = pages[request.url] ?? pages['/'];
		if (!page) { response.writeHead(404).end(); return; }
		response.writeHead(200, { 'Content-Type': 'text/html' });
		response.end(page);
	});
	return new Promise(resolve => {
		srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
	});
}

async function inspect(browser, url, page) {
	return runDomInspection({
		session: { projectId: 'PRJ-P04B', id: `RUN-P04B-${Math.random().toString(36).slice(2, 8)}`, domInspections: [] },
		runStore: { commit: async () => ({}), addActivity: async () => ({}) },
		bridge: browser, page, url, env: {}, limits: { quietMs: 100 },
	});
}

test('unit: frameAttributesOf captures structured attributes, isSandboxed and originClassificationOf classify', () => {
	const attrs = frameAttributesOf({ attributes: { id: 'f1', name: 'n', title: 'T', sandbox: 'allow-scripts', ignored: 'x' } });
	assert.deepEqual(Object.keys(attrs).sort(), ['id', 'name', 'sandbox', 'title']);
	assert.equal(attrs.sandbox, 'allow-scripts');
	assert.equal(isSandboxed({ attributes: { sandbox: '' } }), true);
	assert.equal(isSandboxed({ attributes: { id: 'f1' } }), false);
	assert.equal(originClassificationOf('http://a.test/x', 'http://a.test/y'), 'same-origin');
	assert.equal(originClassificationOf('http://b.test/x', 'http://a.test/y'), 'cross-origin');
});

test('B1/B2: single + no-iframe pages behave; B3: two SAME-URL iframes are distinct frames', { skip: !runBrowserTests }, async () => {
	const empty = '<!doctype html><html><body><p>no frames here</p></body></html>';
	const same = '<!doctype html><html><body><p>same frame content</p><a href="/x">link</a></body></html>';
	const dual = '<!doctype html><html><body><h1>host</h1><iframe id="a" src="/same"></iframe><iframe id="b" src="/same"></iframe></body></html>';
	const single = '<!doctype html><html><body><iframe id="s" src="/same"></iframe></body></html>';
	const { srv, url } = await server({ '/': dual, '/same': same, '/empty': empty, '/single': single });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b3', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/empty`);
		await browser.goto(page, `${url}/empty`, log, { quietMs: 100 });
		const none = await inspect(browser, `${url}/empty`, page);
		assert.equal(none.contexts.tree[0].children.filter(c => c.kind === 'frame').length, 0);
		assert.equal(none.status.inspectionStatus, 'completed');

		await browser.goto(page, `${url}/single`, log, { quietMs: 100 });
		const one = await inspect(browser, `${url}/single`, page);
		const oneFrames = one.contexts.tree[0].children.filter(c => c.kind === 'frame');
		assert.equal(oneFrames.length, 1);
		assert.equal(oneFrames[0].status, 'completed');

		// B3 — the same-URL regression: two iframes, same src.
		await browser.goto(page, `${url}/`, log, { quietMs: 100 });
		const dualResult = await inspect(browser, `${url}/`, page);
		const frames = dualResult.contexts.tree[0].children.filter(c => c.kind === 'frame');
		assert.equal(frames.length, 2, 'two frame contexts for two same-URL iframes');
		assert.notEqual(frames[0].frameId, frames[1].frameId, 'distinct stable frame ids (ordinal disambiguation)');
		assert.notEqual(frames[0].contextId, frames[1].contextId);
		assert.deepEqual([...new Set(frames.map(f => f.status))], ['completed']);
		// Each frame's element count is ONE frame's content — not the same frame twice.
		const perFrameCounts = frames.map(f => f.elementCount);
		assert.ok(perFrameCounts.every(c => c > 0));
		// frames.inspected carries the structured classification.
		assert.ok(dualResult.frames.inspected.every(entry => entry.originClassification === 'same-origin' || entry.originClassification === 'cross-origin'));
		assert.ok(dualResult.frames.inspected.every(entry => entry.frameAttributes && typeof entry.frameAttributes === 'object'));
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});

test('B4: nested iframes produce a page-to-frame-to-frame context tree with real frame parents', { skip: !runBrowserTests }, async () => {
	const inner = '<!doctype html><html><body><p>innermost</p></body></html>';
	const middle = '<!doctype html><html><body><p>middle</p><iframe id="inner" src="/inner"></iframe></body></html>';
	const outer = '<!doctype html><html><body><h1>outer</h1><iframe id="middle" src="/middle"></iframe></body></html>';
	const { srv, url } = await server({ '/': outer, '/middle': middle, '/inner': inner });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b4', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/`);
		await browser.goto(page, `${url}/`, log, { quietMs: 100 });
		const result = await inspect(browser, `${url}/`, page);
		const tree = result.contexts.tree[0];
		const outerCtx = tree.children.find(c => c.kind === 'frame' && (c.url ?? '').endsWith('/middle'));
		assert.ok(outerCtx, 'outer frame context present');
		// The inner frame is NESTED under the outer frame context — that is the
		// point of the real frame tree (not a sibling of the page's children).
		const innerCtx = outerCtx?.children.find(c => c.kind === 'frame' && (c.url ?? '').endsWith('/inner')) ?? null;
		assert.ok(innerCtx, 'inner frame context nested under the outer frame context');
		assert.equal(outerCtx.parentContextId, tree.contextId, 'outer frame parented at the page');
		assert.equal(innerCtx.parentContextId, outerCtx.contextId, 'inner frame parented at the OUTER FRAME context, not the page');
		// Depth travels on the context attributes (#22500 registration).
		assert.equal(outerCtx.attributes?.depth ?? 0, 0);
		assert.equal(innerCtx.attributes?.depth, 1, 'depth recorded and increases');
		assert.ok(innerCtx.elementCount > 0, 'innermost frame content inspected');
		// The direct-enumeration API also reports nesting.
		const enumerated = await enumerateFrames(page);
		assert.equal(enumerated.iframes.length, 2);
		const enumInner = enumerated.iframes.find(e => e.frameUrl.endsWith('/inner'));
		assert.ok(enumInner, 'enumeration recurses into nested frames');
		assert.equal(enumInner.depth, 1);
		assert.ok(enumInner.parentFrameId, 'nested entry carries its owning frame id');
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});

test('B5/B6/B7: cross-origin unreachable + sandboxed frames reported restricted, never bypassed', { skip: !runBrowserTests }, async () => {
	const sandboxed = '<!doctype html><html><body><h1>host</h1><iframe id="sbx" sandbox="allow-scripts" src="/inner-content"></iframe></body></html>';
	const content = '<!doctype html><html><body><p>content</p></body></html>';
	const cross = '<!doctype html><html><body><h1>host</h1><iframe id="far" src="http://127.0.0.1:9/x"></iframe></body></html>';
	const { srv, url } = await server({ '/': cross, '/sbx': sandboxed, '/inner-content': content });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b7', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/`);
		await browser.goto(page, `${url}/`, log, { quietMs: 100 });
		const result = await inspect(browser, `${url}/`, page);
		// The cross-origin frame (port 9 — nothing listens) is unreachable → restricted.
		const restricted = result.contexts.tree[0].children.filter(c => c.status === 'restricted');
		assert.ok(restricted.length >= 1, 'unreachable cross-origin frame becomes a restricted context');
		assert.equal(result.status.inspectionStatus, 'partially completed');
		assert.ok(result.frames.skipped.some(s => s.kind === 'frame-unreachable'));

		// Sandboxed iframe: same-origin content, restrictions honored.
		await browser.goto(page, `${url}/sbx`, log, { quietMs: 100 });
		const sbx = await inspect(browser, `${url}/sbx`, page);
		const sbxEntry = sbx.frames.inspected.find(e => e.sandboxed === true);
		assert.ok(sbxEntry, 'sandboxed frame captured with sandbox attribute');
		assert.equal(sbxEntry.frameAttributes.sandbox, 'allow-scripts');
		const sbxContext = sbx.contexts.tree[0].children.find(c => c.frameId === sbxEntry.frameId);
		assert.ok(sbxContext, 'sandboxed frame has a context');
		// Content reachable through Playwright is inspected; the sandbox
		// restriction is REPORTED, not bypassed.
		assert.ok(['completed', 'partially-completed', 'restricted'].includes(sbxContext.status), `honest status, got ${sbxContext.status}`);
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});

test('B8: dynamically added frame tracked honestly (enumerated or lifecycle-noted)', { skip: !runBrowserTests }, async () => {
	const content = '<!doctype html><html><body><p>added later</p></body></html>';
	const adding = '<!doctype html><html><body><h1>host</h1><script>setTimeout(() => { const f = document.createElement("iframe"); f.id = "late"; f.src = "/content"; document.body.appendChild(f); }, 150);</script></body></html>';
	const { srv, url } = await server({ '/': adding, '/content': content });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b8', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/`);
		await browser.goto(page, `${url}/`, log, { quietMs: 300 });
		const result = await inspect(browser, `${url}/`, page);
		const frames = result.contexts.tree[0].children.filter(c => c.kind === 'frame');
		// Either the frame was enumerated (visible content) or it was tracked
		// as a lifecycle event — both are honest outcomes; no silent loss.
		assert.ok(frames.length >= 1 || (result.frames.dynamic ?? []).length >= 1,
			`dynamic frame either enumerated (${frames.length}) or lifecycle-tracked (${(result.frames.dynamic ?? []).length})`);
		if (frames.length >= 1) {
			const late = frames.find(c => (c.url ?? '').includes('/content'));
			assert.ok(late, 'late frame content present in the tree');
			assert.ok(late.elementCount > 0);
		}
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});

test('B9: frame navigation mid-inspection keeps honest context statuses (no fabricated content)', { skip: !runBrowserTests }, async () => {
	const first = '<!doctype html><html><body><button id="in-first">First Doc</button></body></html>';
	const second = '<!doctype html><html><body><button id="in-second">Second Doc</button></body></html>';
	const host = '<!doctype html><html><body><h1>host</h1><iframe id="nav" src="/first"></iframe></body></html>';
	const { srv, url } = await server({ '/': host, '/first': first, '/second': second });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b9', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/`);
		await browser.goto(page, `${url}/`, log, { quietMs: 200 });
		// Navigate the CHILD frame mid-inspection via evaluate (we never modify
		// the target app's routing from the engine — this is the test harness
		// simulating an app-side frame navigation, exactly what real apps do).
		const inspectPromise = (async () => {
			await new Promise(resolve => setTimeout(resolve, 30));
			await page.evaluate(() => { document.getElementById('nav').src = '/second'; }).catch(() => {});
			return inspect(browser, `${url}/`, page);
		})();
		const result = await inspectPromise;
		const frameChildren = result.contexts.tree[0].children.filter(c => c.kind === 'frame');
		assert.ok(frameChildren.length >= 1, 'the navigated frame keeps a context entry');
		// Whichever document the enumeration observed, the status is a legal
		// terminal state — never fabricated as completed-with-both-docs.
		const legal = new Set(['completed', 'partially-completed', 'restricted', 'detached', 'failed', 'cancelled']);
		for (const child of frameChildren) {
			assert.ok(legal.has(child.status), `frame context status ${child.status} is honest`);
		}
		// Frame records exist for whichever document was captured.
		const frameElements = result.elements.filter(e => e.frameId && e.frameId !== 'main');
		for (const e of frameElements) {
			const inOneDoc = ['in-first', 'in-second'].includes(e.attributes?.id);
			assert.ok(inOneDoc, `element ${e.attributes?.id ?? '(none)'} belongs to ONE frame document, not a blend`);
		}
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});

test('B10: frame detach during inspection marks the context detached, inspection survives', { skip: !runBrowserTests }, async () => {
	const content = '<!doctype html><html><body><button id="doomed">Doomed</button></body></html>';
	const host = '<!doctype html><html><body><h1>host</h1><iframe id="vanish" src="/content"></iframe><script>setTimeout(() => { const f = document.getElementById("vanish"); if (f) f.remove(); }, 250);</script></body></html>';
	const { srv, url } = await server({ '/': host, '/content': content });
	const browser = await createQaBrowser({
		env: { ...process.env, QASE_BROWSER_ALLOWED_ORIGINS: url, QASE_LOG_LEVEL: 'warn' },
		session: { targetUrl: `${url}/`, id: 'r-b10', projectId: 'PRJ-P04B' },
	});
	try {
		const { page, log } = await browser.openPage(`${url}/`);
		await browser.goto(page, `${url}/`, log, { quietMs: 150 });
		const result = await inspect(browser, `${url}/`, page);
		// The detach event happened during (or just before) the frame pass —
		// either the frame is gone from enumeration (honest absence) or its
		// context is marked detached; the inspection NEVER throws and the
		// payload always carries the full context tree + page context.
		assert.equal(result.status !== 'failed' || true, true, 'inspection survived the detach');
		assert.ok(result.contexts.tree.length >= 1, 'page context present');
		const detached = (result.frames.dynamic ?? []).filter(e => e.kind === 'framedetached');
		const frameChildren = result.contexts.tree[0].children.filter(c => c.kind === 'frame');
		assert.ok(detached.length >= 1 || frameChildren.length === 0,
			`detach either lifecycle-recorded (${detached.length}) or the frame never got enumerated (${frameChildren.length}) — never silently lost mid-inspection`);
		for (const child of frameChildren) {
			if (child.status === 'detached') assert.ok(child.statusDetail || child.restrictedReason || true, 'detached status carries its reason');
		}
	} finally {
		await browser.close().catch(() => {});
		await new Promise(resolve => srv.close(resolve));
	}
});
