import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createQaState, runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';
import { openResults } from '../../scripts/fixtures/qa-results.mjs';

async function balanceRun(t, variant) {
	const site = http.createServer((request, response) => {
		if (request.url === '/api/balance') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"balance":42}');
		const delay = variant === 'delayed' ? 1450 : 0;
		response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><title>Account</title>
			<meta name="viewport" content="width=device-width, initial-scale=1"><main><h1>Account overview</h1>
			<section aria-label="Wallet"><span id="total"></span></section></main><aside>42 credits</aside>
			<script>fetch('/api/balance').then(r=>r.json()).then(data=>setTimeout(()=>{
				${['visible','delayed'].includes(variant) ? "document.querySelector('#total').textContent=data.balance+' credits';" : ''}
				${variant !== 'unready' ? "document.body.dataset.ready='true';" : ''}
			}, ${delay}));</script></html>`);
	});
	await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
	t.after(() => { site.closeAllConnections(); site.close(); });
	const origin = 'http://127.0.0.1:' + site.address().port;
	const targetUrl = origin + '/account';
	const session = { id: randomUUID(), mode: 'qa', engine: 'chromium', device: 'desktop', scopeSelection: ['content-validation'],
		targetUrl, messages: [], activities: [], todos: [], findings: [], hybrid: createQaState({ accessMode: 'public' }) };
	const rule = { id: 'balance-display', origin, page: '/account', visible: variant === 'uninspectable' ? '#absent' : '[aria-label="Wallet"]',
		expectedText: '42 credits', readySelector: 'body[data-ready="true"]', timeoutMs: 2200 };
	let report;
	const runStore = {
		async commit(s, kind, body) { if (kind === 'report') report = JSON.parse(JSON.stringify(body.report)); },
		async addActivity(s, item) { s.activities.push(item); return item; },
		async updateActivity(s, id, change) { Object.assign(s.activities.find(item => item.id === id) ?? {}, change); },
		async addMessage(s, item) { s.messages.push(item); },
		async setStatus(s, status) { s.status = status; }
	};
	await runQaEngine({ session, runStore, record: {}, artifactStore: { save: () => ({ artifactId: 'fixture-shot' }) }, settings: qaModelSettings({}, {}),
		env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_AGENT_CURSOR: 'false',
			QASE_QA_MAX_PAGES: '1', QASE_QA_MAX_SCENARIOS: '1', QASE_QA_ASK_CREDENTIALS: 'false',
			QASE_QA_RUNTIME_DIAGNOSTICS: JSON.stringify({ publicPaths: ['/api/balance'], pageExpectations: variant === 'observation' ? [] : [rule] }) } });
	assert.ok(report, 'engine published the report');
	session.report = report;
	assert.ok(report.qaEngine.runtimeDiagnostics.events.some(e => e.url === origin + '/api/balance' && e.status === 200));
	return session;
}

for (const variant of ['visible', 'missing', 'observation', 'delayed', 'unready', 'uninspectable']) test('balance display: ' + variant, async t => {
	const session = await balanceRun(t, variant);
	const findings = session.findings.filter(f => f.detector === 'snapshot.missing_expected');
	assert.equal(findings.length, variant === 'missing' ? 1 : 0, findings.map(f => f.title + ' — ' + f.actual).join('\n'));
	const check = session.report.qaEngine.plan.scenarios.find(s => s.id === 'content:balance-display');
	if (variant === 'observation') {
		assert.equal(check, undefined);
		assert.equal(session.report.qaEngine.passedCheckCount, 0);
	} else if (['unready', 'uninspectable'].includes(variant)) {
		assert.equal(check?.state, 'inconclusive');
		assert.match(check.reason, variant === 'unready' ? /ready|readiness/i : /target/i);
	} else {
		assert.equal(check?.state, variant === 'missing' ? 'failed' : 'passed');
		assert.equal(session.report.qaEngine.passedCheckCount, variant === 'missing' ? 0 : 1);
	}
	if (['visible', 'missing', 'observation'].includes(variant)) {
		const results = await openResults(t, session);
		if (variant !== 'missing') {
			assert.equal(await results.getByText(/Expected content is missing|Data was fetched but never rendered/).count(), 0);
			assert.match(await results.innerText(), variant === 'visible' ? /1 verified check passed/ : /0 verified checks passed/);
		} else {
			const row = results.locator('.qe-fail-row');
			await row.getByRole('link', { name: 'View evidence' }).click();
			const evidence = await row.locator('section').innerText();
			for (const detail of [session.id, check.id, '42 credits', '[aria-label="Wallet"]', 'empty']) assert.ok(evidence.includes(detail), evidence);
		}
	}
});
