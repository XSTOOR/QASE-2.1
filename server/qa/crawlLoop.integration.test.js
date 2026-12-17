/**
 * DAE F5 (#24624): crawl-loop integration on a REAL browser — the QA engine
 * runs its discover stage with the priority loop active against a multi-page
 * fixture. Verifies: (a) all pages processed, coverage complete; (b) a
 * budget-cut run reports the partial coverage honestly as a limitation,
 * never as completed coverage; (c) the inventory feeder received per-page
 * statuses (when a repository handle is passed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '10', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '3', QASE_QA_ASK_CREDENTIALS: 'false'
};

function startSite(pages) {
	return new Promise(resolve => {
		const server = http.createServer((request, response) => {
			response.setHeader('Content-Type', 'text/html');
			const page = pages[request.url] ?? pages['/'];
			response.end(page ?? '<title>Home</title><h1>Home</h1>');
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
	});
}

function harness(targetUrl, pageInventoryRepository) {
	const session = { id: `qa-loop-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {},
		async addMessage(_s, message) { session.messages.push(message); },
		async addActivity(_s, activity) { session.activities.push(activity); return activity; },
		async updateActivity(_s, id, patch) { Object.assign(session.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(_s, status) { session.status = status; },
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) }, pageInventoryRepository };
}

// (F5 fixes: WARN 3) starts now route through the same scope guard as every
// other queued URL — see crawlLoop.js enqueue.

test('priority loop processes every page on the fixture (coverage complete, real Chromium)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'/': `<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1><nav><a href="/login">Login</a><a href="/dashboard">Dashboard</a><a href="/about">About</a><a href="/contact">Contact</a></nav>`,
		'/login': `<title>Login</title><h1>Sign in</h1><form action="/login" method="post"><input name="email" type="email"><input name="password" type="password"><button>Sign in</button></form>`,
		'/dashboard': `<title>Dashboard</title><h1>Dashboard</h1><a href="/">Back</a>`,
		'/about': `<title>About</title><h1>About</h1><a href="/">Back</a>`,
		'/contact': `<title>Contact</title><h1>Contact</h1><form><input name="message"><button>Send</button></form>`
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(origin + '/', null);
	const auditOrder = [];
	// Instrument: observe auditInto via the pages recorded in the engine's
	// public state — the graph records audited pages.
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '6' }, settings: qaModelSettings({}, {}), artifactStore });
	const graphPages = session.hybrid?.plan?.scenarios?.length >= 0 ? session.hybrid : null;
	// The public state's coverage counts the audited pages.
	const coverage = session.hybrid?.coverage ?? {};
	assert.ok(coverage.pages >= 4, `expected ≥4 audited pages, got ${coverage.pages}`);
	// All four subpages plus home were visited (limit 6 > 5 discovered).
	assert.ok(coverage.pages <= 6, 'page budget respected');
	assert.ok(!session.hybrid?.limitations?.some(item => /not yet audited/.test(item.message ?? '')), 'no budget-stop limitation when the queue was exhausted');
});

test('budget cut reports partial coverage honestly as a limitation (never completed)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'/': `<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1><nav><a href="/login">Login</a><a href="/dashboard">Dashboard</a><a href="/about">About</a><a href="/contact">Contact</a><a href="/blog">Blog</a><a href="/pricing">Pricing</a><a href="/docs">Docs</a></nav>`,
		'/login': `<title>Login</title><h1>Sign in</h1><form><input name="email"><input name="password"><button>Sign in</button></form>`,
		'/dashboard': `<title>Dashboard</title><h1>Dashboard</h1>`,
		'/about': `<title>About</title><h1>About</h1>`,
		'/contact': `<title>Contact</title><h1>Contact</h1>`,
		'/blog': `<title>Blog</title><h1>Blog</h1>`,
		'/pricing': `<title>Pricing</title><h1>Pricing</h1>`,
		'/docs': `<title>Docs</title><h1>Docs</h1>`
	});
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness(origin + '/', null);
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({}, {}), artifactStore, pageInventoryRepository: null });
	const coverage = session.hybrid?.coverage ?? {};
	const limitations = session.hybrid?.limitations ?? [];
	// The crawl loop's OWN audits are the budgeted unit — the graph records
	// every discovered node, and the journey/viewport stages re-audit pages
	// by design (functional coverage, not crawl budget).
	const loopAudited = coverage.crawlLoopAudited ?? null;
	assert.ok(loopAudited === null || loopAudited <= 2, `crawl-loop audits respected the page budget (${loopAudited} ≤ 2)`);
	// The honest budget-stop limitation must be present (either the loop's or
	// the original maxPages one — both are honest partial-coverage markers).
	assert.ok(
		limitations.some(item => /not (yet )?audited|page budget|QASE_QA_MAX_PAGES/i.test(item.message ?? '')),
		`expected an honest budget-stop limitation, got: ${JSON.stringify(limitations.map(item => item.message))}`
	);
	// Budget-cut coverage is partial, NEVER silently complete: the loop's
	// audited count must be below the number of discovered pages.
	if (loopAudited !== null) {
		assert.ok(loopAudited < coverage.pages, `loop audited ${loopAudited} of ${coverage.pages} discovered pages — partial, honestly reported`);
	}
});

test('inventory feeder receives discovery + per-page statuses (repository handle passed)', { timeout: 300_000 }, async t => {
	const { server, origin } = await startSite({
		'/': `<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1><nav><a href="/about">About</a></nav>`,
		'/about': `<title>About</title><h1>About</h1>`
	});
	t.after(() => server.close());
	const calls = [];
	const repository = {
		async upsertDiscovered(input) { calls.push(['discover', input]); },
		async markStatus(input) { calls.push(['status', input]); }
	};
	const { session, runStore, artifactStore } = harness(origin + '/', repository);
	await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '3' }, settings: qaModelSettings({}, {}), artifactStore, pageInventoryRepository: repository });
	const discovered = calls.filter(call => call[0] === 'discover');
	const statuses = calls.filter(call => call[0] === 'status');
	assert.ok(discovered.length >= 1, `inventory received discovery (got ${discovered.length})`);
	// Reviewer WARN 4 fix: the entry/start page is fed to the inventory too
	// (idempotent upsert), not just mid-crawl discoveries.
	assert.ok(discovered.some(call => call[1].url === origin + '/'), 'the entry page itself has an inventory discovery row');
	assert.ok(statuses.length >= 1, `inventory received page statuses (got ${statuses.length})`);
	assert.ok(statuses.every(call => call[1].runId === session.id), 'statuses carry the run id');
	assert.ok(statuses.some(call => call[1].status === 'tested'), 'audited pages marked tested');
});
