/**
 * End-to-end engine runs against the seeded-defect QA Lab in a real browser.
 * Models are simulated at the HTTP boundary, so these tests cost nothing and
 * still exercise the real exploration, triage and report code paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from './engine.js';
import { CONFIDENCE_CLASSES } from './classify.js';
import { startQaLab } from './fixtureSite.js';
import { qaModelSettings } from './models.js';
import { storeSecrets, clearSecrets } from '../secrets.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_QA_VISION_PROBE: '7:red', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '5', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '6', QASE_QA_ASK_CREDENTIALS: 'false'
};

function harness(targetUrl) {
	const session = { id: `qa-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const statuses = [];
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; statuses.push({ status, detail }); },
		publish() {}
	};
	return { session, runStore, statuses, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('engine commits the entry result before requesting the second page', async t => {
	let entrySaved = false;
	const visits = [];
	const server = http.createServer((req, res) => {
		if (req.url === '/solutions/') visits.push({ entrySaved });
		res.setHeader('Content-Type', 'text/html');
		res.end(req.url === '/' ? '<meta name="viewport" content="width=device-width"><title>Home</title><h1>Home</h1><nav><a href="/solutions/">Solutions</a></nav><button aria-controls="drawer" onclick="drawer.hidden=!drawer.hidden">Menu</button><nav id="drawer" hidden><a href="/help">Help</a></nav>' : '<title>Solutions</title><h1>Solutions</h1>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { session, runStore, artifactStore } = harness('http://127.0.0.1:' + server.address().port + '/');
	const controller = new AbortController();
	runStore.commit = async (_, type, payload) => {
		if (type !== 'hybrid.state') return;
		const review = payload.hybrid.pageReview;
		if (payload.checkpoint && review?.pages.length === 1 && !review.journey) entrySaved = true;
		if (review?.mobileMenu?.status === 'passed' || payload.hybrid.phase === 'discover') controller.abort();
	};
	await runQaEngine({ session, runStore, record: {}, signal: controller.signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	assert.equal(session.hybrid.pageReview.journey.status, 'passed');
	assert.equal(session.hybrid.pageReview.mobileMenu.status, 'passed');
	assert.equal(session.hybrid.pageReview.mobileMenu.evidence.length, 3);
	assert.deepEqual(visits, [{ entrySaved: true }]);
	assert.deepEqual(session.hybrid.pageReview.pages.map(p => p.path), ['/', '/solutions/']);
});

/** A scripted reasoner + JEV at the HTTP boundary. */
function simulatedModels() {
	const seen = { exploration: 0, vision: 0, report: 0, jev: 0, jevActions: 0, brain: 0 };
	const fetchImpl = async (url, init) => {
		const body = JSON.parse(init.body);
		if (String(url).includes('/decisions')) {
			seen.jev++;
			const answers = {};
			for (const [id, question] of Object.entries(body.questions)) {
				// JEV chooses the journey's actions: the first option, then it judges the goal covered.
				if (question.type === 'choice') { seen.jevActions++; answers[id] = { type: 'choice', choice: seen.jevActions % 3 && question.criteria.a0 ? 'a0' : 'finish' }; continue; }
				answers[id] = question.type === 'noul' ? { type: 'noul', noul: 0.9 } : { type: 'score', score: 2 };
			}
			return json({ model: 'jev-1.13', answers, usage: { input_tokens: 100, output_tokens: 20 } });
		}
		const usage = { prompt_tokens: 200, completion_tokens: 50 };
		const firstContent = body.messages?.[0]?.content;
		if (Array.isArray(firstContent) && JSON.stringify(firstContent).includes('Vision check')) {
			// Answer only if a real JPEG arrived (base64 JPEG starts with /9j/ and is not tiny).
			const image = firstContent.find(part => part.type === 'image_url')?.image_url?.url ?? '';
			const real = /^data:image\/jpeg;base64,\/9j\//.test(image) && image.length > 4000;
			return json({ choices: [{ message: { content: real ? '{"digit":"7","background":"red"}' : '{"digit":"?","background":"?"}' } }], usage: { prompt_tokens: 900, completion_tokens: 10 } });
		}
		if (String(body.messages[0]?.content ?? '').includes('(the brain)')) {
			// The brain sees the first screen, reports what is wrong on it, then lets JEV work.
			seen.brain++;
			const issues = seen.brain === 1 ? [{ title: 'Price shows $undefined after loading', severity: 'high', category: 'functional', expected: 'A real price', actual: 'The price reads $undefined per month', evidence: 'Visible on the home page' }] : [];
			return json({ choices: [{ message: { content: JSON.stringify({ screen: 'Home', review: 'Checked the home page journey.', goal: 'Check the home page controls', focus: [], issues, journeyDone: seen.brain >= 3 }) } }], usage });
		}
		if (body.tools?.length) {
			seen.exploration++;
			const call = seen.exploration === 1
				? { id: 'c1', type: 'function', function: { name: 'report_issue', arguments: JSON.stringify({ title: 'Price shows $undefined after loading', severity: 'high', category: 'functional', steps: ['Open the home page', 'Look at the price'], expected: 'A real price', actual: 'The price reads $undefined per month' }) } }
				: { id: `c${seen.exploration}`, type: 'function', function: { name: 'finish', arguments: '{"summary":"Checked the home page journey."}' } };
			return json({ choices: [{ message: { content: null, tool_calls: [call] } }], usage });
		}
		const system = body.messages[0]?.content ?? '';
		if (system.includes('VISUAL DEFECTS')) { seen.vision++; return json({ choices: [{ message: { content: '{"issues":[]}' } }], usage }); }
		if (system.includes('conclusion of a website QA report')) {
			seen.report++;
			return json({ choices: [{ message: { content: JSON.stringify({ summary: 'Simulated executive summary.', recommendations: ['Fix the exposed .env file first.'], fixes: [{ index: 0, fix: 'Simulated precise fix.' }] }) } }], usage });
		}
		return json({ choices: [{ message: { content: '{}' } }], usage });
	};
	return { fetchImpl, seen };
}

test('engine completes a full run with reasoner and JEV, finding seeded defects across categories', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, statuses, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: models.fetchImpl, artifactStore });
		assert.equal(session.status, 'done');
		assert.ok(session.report, 'a report is always published');
		assert.equal(session.report.summary, 'Simulated executive summary.');
		const detectors = new Set(session.findings.map(item => item.detector));
		for (const expected of ['page.text_overlap', 'page.control_obscured', 'motion.opens_behind', 'motion.dead_control', 'forms.no_validation', 'security.reflected_xss', 'security.exposed_file', 'security.sql_error', 'security.open_redirect', 'agent.exploration']) {
			assert.ok(detectors.has(expected), `expected a finding from ${expected}`);
		}
		assert.ok(models.seen.jev > 0, 'JEV verified candidates');
		assert.ok(models.seen.jevActions >= 1 && models.seen.brain >= 1, 'JEV chose the actions and the brain reviewed the screens');
		assert.equal(models.seen.exploration, 0, 'the reasoner did not drive actions while JEV could');
		assert.ok(session.findings.every(item => item.fix), 'every finding carries fix guidance for its prompt');
		assert.ok(session.findings.every(item => item.evidence?.includes('Verified by')));
		assert.equal(session.hybrid.version, 2);
		// Phase 11 A (#21820): findings carry structured cross-engine evidence when
		// the run actually observed corroborating signals (the lab pages emit console
		// errors and failed requests). At least one finding must cite them.
		const withRefs = session.findings.filter(item => Array.isArray(item.evidenceRefs) && item.evidenceRefs.length);
		assert.ok(withRefs.length >= 1, `expected ≥1 finding with evidenceRefs, got ${withRefs.length}/${session.findings.length}`);
		for (const finding of withRefs) {
			assert.ok(new Set(finding.evidenceRefs.map(ref => ref.id)).size === finding.evidenceRefs.length, 'evidence ref ids unique');
			assert.ok(finding.evidenceRefs.every(ref => ref.id && ref.type && Number.isFinite(ref.ts)), 'refs well-formed');
		}
		// Phase 11 B (#21821): every finding is classified; a first run against
		// a fresh fixture has no priors, so dedupe status is absent or 'new'.
		for (const finding of session.findings) {
			assert.ok(finding.detection?.confidenceClass, `finding "${finding.title}" missing confidenceClass`);
			assert.ok(CONFIDENCE_CLASSES.includes(finding.detection.confidenceClass), `unknown class ${finding.detection.confidenceClass}`);
			assert.ok(finding.detection.severityRationale?.businessImpact, 'missing business impact rationale');
			assert.ok(finding.processingStatus, 'missing processingStatus');
			if (finding.dedupe) assert.ok(['new', 'potential_duplicate', 'confirmed_duplicate', 'related'].includes(finding.dedupe.status));
		}
		// The seeded-defect lab must NOT classify its verified defects as
		// environment issues (target reachable throughout).
		assert.ok(session.findings.every(item => item.detection.confidenceClass !== 'environment_issue'));
		assert.deepEqual(statuses.at(-1), { status: 'done', detail: undefined });
	} finally { await lab.close(); }
});

test('engine still completes with a report when both models fail', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}),
			modelFetch: async () => new Response('{"error":"down"}', { status: 503, headers: { 'content-type': 'application/json' } }), artifactStore });
		assert.equal(session.status, 'done');
		assert.ok(session.report);
		assert.ok(session.findings.length > 5, 'deterministic detectors still report');
		assert.ok(session.report.notCovered.some(line => /exploratory testing was unavailable/i.test(line)));
		assert.ok(session.report.notCovered.some(line => /Neither JEV nor the reasoning model/i.test(line)));
		assert.ok(session.report.qaEngine.triage.modelFallback > 0);
	} finally { await lab.close(); }
});

test('a user stop still publishes a partial report', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const controller = new AbortController();
		const originalSetStatus = runStore.setStatus;
		let stopTimer;
		runStore.setStatus = async (s, status, detail) => {
			if (status === 'running') stopTimer = setTimeout(() => controller.abort(), 12_000);
			return originalSetStatus(s, status, detail);
		};
		await runQaEngine({ session, runStore, record: {}, signal: controller.signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
		clearTimeout(stopTimer);
		assert.equal(session.status, 'done');
		assert.equal(session.report.verdict === 'pass' ? 'pass' : 'ok', 'ok');
		assert.ok(session.report.notCovered.some(line => /Stopped by the user/.test(line)));
		assert.ok(Object.values(session.hybrid.phases).some(phase => phase.status === 'skipped'));
	} finally { await lab.close(); }
});

test('an unreachable target ends as a blocked report, not an error', { timeout: 120_000 }, async () => {
	const lab = await startQaLab();
	const url = lab.url;
	await lab.close();
	const { session, runStore, artifactStore } = harness(url);
	await runQaEngine({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({}, {}), artifactStore });
	assert.equal(session.status, 'done');
	assert.equal(session.report.verdict, 'blocked');
	assert.ok(session.report.notCovered.some(line => /could not be loaded/i.test(line)));
});

test('a provided test account signs in once and signed-in pages are tested', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(`${lab.url}account`);
		storeSecrets(session.id, { QA_USERNAME: 'qa@lab.test', QA_PASSWORD: 'lab-pass' });
		session.qaAuth = { authorized: true, loginUrl: `${lab.url}login` };
		await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({}, {}), artifactStore });
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.signedIn, true);
		assert.ok(session.findings.some(item => item.detector === 'page.broken_text' && item.url.endsWith('/account')), 'the signed-in page was audited');
		assert.ok(!JSON.stringify(session).includes('lab-pass'), 'the password never appears in run state');
	} finally { await lab.close(); }
});

/** Waits until the engine asks its sign-in question. */
async function waitForQuestion(session, timeoutMs = 120_000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (session.pendingQuestion?.kind === 'qa_credentials') return session.pendingQuestion;
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	throw new Error('The engine never asked for a test account.');
}

test('a sign-in wall makes the agent ask for a test account in the conversation, then test signed in', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore, statuses } = harness(`${lab.url}account`);
		const record = {};
		const run = runQaEngine({ session, runStore, record, env: { ...ENV, QASE_QA_ASK_CREDENTIALS: 'true', QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({}, {}), artifactStore });
		const question = await waitForQuestion(session);
		assert.match(question.question, /sign-in page/);
		assert.equal(session.status, 'awaiting_input');
		assert.equal(typeof record.qaAnswer, 'function');
		storeSecrets(session.id, { QA_USERNAME: 'qa@lab.test', QA_PASSWORD: 'lab-pass' });
		record.qaAnswer({ credentials: {} });
		await run;
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.signedIn, true);
		assert.ok(statuses.some(item => item.status === 'awaiting_input'));
		assert.ok(session.findings.some(item => item.url.endsWith('/account')), 'the signed-in page was audited');
		const agent = session.messages.filter(message => message.role === 'agent');
		assert.ok(agent.some(message => /Signed in/.test(message.text)), 'the agent reports the sign-in');
		assert.ok(agent.some(message => message.kind === 'qa-finding' && message.id.startsWith('qaf-')), 'findings are posted as cards');
		assert.equal(agent.filter(message => message.kind === 'qa-report').length, 1, 'one report card');
		assert.equal(session.pendingQuestion, undefined);
		assert.ok(!JSON.stringify(session).includes('lab-pass'), 'the password never appears in run state');
	} finally { await lab.close(); }
});

test('skipping the sign-in question finishes with public pages and records the gap', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(`${lab.url}account`);
		const record = {};
		const run = runQaEngine({ session, runStore, record, env: { ...ENV, QASE_QA_ASK_CREDENTIALS: 'true', QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({}, {}), artifactStore });
		await waitForQuestion(session);
		await new Promise(resolve => setTimeout(resolve, 1500));
		record.qaAnswer({ skip: true });
		await run;
		assert.equal(session.status, 'done');
		assert.notEqual(session.hybrid.signedIn, true);
		assert.ok(session.report.notCovered.some(line => /sign-in/i.test(line)));
		assert.ok(session.hybrid.elapsedMs < Date.now() - session.hybrid.startedAt, 'waiting time is not counted against the budget');
	} finally { await lab.close(); }
});

test('a rejected test account is explained and asked for once more; the corrected one signs in', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(`${lab.url}app-login`);
		const record = {};
		const run = runQaEngine({ session, runStore, record, env: { ...ENV, QASE_QA_ASK_CREDENTIALS: 'true', QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({}, {}), artifactStore });
		await waitForQuestion(session);
		storeSecrets(session.id, { QA_USERNAME: 'qa@lab.test', QA_PASSWORD: 'wrong-pass' });
		record.qaAnswer({ credentials: {} });
		// The site's own error is relayed, then the agent asks again.
		const end = Date.now() + 90_000;
		while (Date.now() < end && !(session.pendingQuestion?.question ?? '').includes("didn't work")) await new Promise(resolve => setTimeout(resolve, 200));
		assert.match(session.pendingQuestion.summary, /Invalid email or password/);
		assert.ok(session.messages.some(message => /HTTP 401/.test(message.text)), 'the reason names the rejected request');
		storeSecrets(session.id, { QA_USERNAME: 'qa@lab.test', QA_PASSWORD: 'lab-pass' });
		record.qaAnswer({ credentials: {} });
		await run;
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.signedIn, true);
		assert.equal(session.messages.filter(message => message.kind === 'qa-step' && /couldn't sign in/.test(message.text)).length, 0);
	} finally { await lab.close(); }
});

test('page by page: no up-front map, security first, each page finished before the next, even with slow AI', { timeout: 600_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		// Slow AI: every model call takes 1.5 s, so journeys are what costs the time.
		const slowFetch = async (url, init) => { await new Promise(resolve => setTimeout(resolve, 1500)); return models.fetchImpl(url, init); };
		await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_MINUTES: '6', QASE_QA_MAX_PAGES: '6', QASE_QA_EXPLORE_STEPS: '30', QASE_QA_PARALLEL: '3' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: slowFetch, artifactStore });
		assert.equal(session.status, 'done');
		const texts = session.messages.map(item => item.text ?? '');
		assert.ok(!texts.some(text => /^I mapped \d+ screen/.test(text)), 'nothing is mapped before testing starts');
		assert.ok(texts.some(text => /test one page at a time/.test(text)));
		const ran = session.hybrid.plan.scenarios.filter(item => item.startedAt).sort((a, b) => a.startedAt - b.startedAt);
		const security = ran.find(item => item.unit === 'security_origin');
		assert.ok(security && ['passed', 'failed'].includes(security.state), 'the security headers check ran');
		const firstPageCheck = ran.find(item => item.phase === 'page');
		assert.ok(security.startedAt < firstPageCheck.startedAt, 'security runs before the pages');
		// Pages are contiguous: once the run moves to the next page it never returns.
		const order = [];
		for (const item of ran.filter(entry => entry.phase === 'page')) if (order.at(-1) !== item.page) { assert.ok(!order.includes(item.page), `${item.page} was revisited`); order.push(item.page); }
		assert.ok(order.length >= 2, `at least two pages were tested (${order.length})`);
		// The second page was only opened after the first one was finished.
		const firstDone = Math.max(...ran.filter(item => item.page === order[0]).map(item => item.endedAt ?? item.startedAt));
		const secondStart = Math.min(...ran.filter(item => item.page === order[1]).map(item => item.startedAt));
		assert.ok(secondStart >= firstDone, 'page 2 starts after page 1 is finished');
		assert.ok(session.hybrid.plan.revisions.some(revision => /^next page/.test(revision.trigger ?? '')), 'each next page is planned when its turn comes');
		// On the first page every check ran, side by side: they overlap in time.
		const first = ran.filter(item => item.page === order[0]);
		const firstUnits = first.map(item => item.unit);
		assert.ok(firstUnits.includes('page_audit') && firstUnits.includes('viewports'), `the audit and the responsive check ran on the first page (${firstUnits.join(', ')})`);
		const overlapping = first.some(a => first.some(b => a !== b && a.startedAt < (b.endedAt ?? Infinity) && b.startedAt < (a.endedAt ?? Infinity)));
		assert.ok(overlapping, 'the checks of a page run in parallel');
		// The page took about as long as its longest check, not the sum of them.
		const wall = Math.max(...first.map(item => item.endedAt)) - Math.min(...first.map(item => item.startedAt));
		const sum = first.reduce((total, item) => total + (item.endedAt - item.startedAt), 0);
		assert.ok(wall < sum * 0.8, `page wall time ${wall} ms vs ${sum} ms of checks`);
	} finally { await lab.close(); }
});

test('the owner\'s workflow from "What should work?" runs first and is judged after a reload', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		session.messages.push({ role: 'user', text: `${lab.url}\nUser focus for this run: Open the contact form, fill it in and submit it` });
		const models = simulatedModels();
		let verified = 0;
		const fetchImpl = async (url, init) => {
			const body = JSON.parse(init.body);
			if (String(body.messages?.[0]?.content ?? '').includes('You verify one QA workflow')) {
				verified++;
				return json({ choices: [{ message: { content: '{"completed":true,"persisted":"unknown","evidence":"The form shows its confirmation."}' } }], usage: { prompt_tokens: 900, completion_tokens: 20 } });
			}
			return models.fetchImpl(url, init);
		};
		await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_MAX_PAGES: '2' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key' }, {}), modelFetch: fetchImpl, artifactStore });
		assert.equal(session.status, 'done');
		const scenarios = session.hybrid.plan.scenarios;
		const workflow = scenarios.find(item => item.workflow);
		assert.ok(workflow, 'the workflow is in the plan');
		assert.match(workflow.title, /^Your workflow — Open the contact form/);
		const firstStarted = scenarios.filter(item => item.startedAt).sort((a, b) => a.startedAt - b.startedAt)[0];
		assert.equal(firstStarted.id, workflow.id, 'the workflow ran before every other check');
		// The simulated brain reports a real issue on the first screen, so the workflow can fail on it;
		// it never fails as "did not complete", because the reload check said it completed.
		assert.ok(['passed', 'blocked', 'failed'].includes(workflow.state), `workflow ended ${workflow.state}: ${workflow.reason ?? ''}`);
		assert.ok(!session.findings.some(item => /^Your workflow/.test(item.title)), 'no "workflow did not complete" finding when it completed');
		if (workflow.state !== 'blocked') assert.equal(verified, 1, 'the workflow was checked after a reload');
		assert.ok(session.hybrid.limitations.some(item => /Allow test data writes/.test(item.message)), 'the owner is told saving cannot be confirmed without test writes');
	} finally { await lab.close(); }
});
