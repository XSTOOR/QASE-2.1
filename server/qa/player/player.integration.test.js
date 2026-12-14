/**
 * End-to-end runs of the player engine against the seeded-defect QA Lab in real
 * browsers. Models are simulated at the HTTP boundary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPlayer } from './engine.js';
import { createReplayStore } from './replay.js';
import { startQaLab } from '../fixtureSite.js';
import { qaModelSettings } from '../models.js';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_MAX_MINUTES: '10', QASE_PLAYER_MAX_PAGES: '12', QASE_QA_ASK_CREDENTIALS: 'false' };

function harness(targetUrl, extra = {}) {
	const session = { id: `qa-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [{ role: 'user', text: `${targetUrl} focus on the search and contact form` }], activities: [], findings: [], todos: [], ...extra };
	const commits = [];
	const runStore = {
		async commit(s, type, payload) { commits.push([type, payload]); },
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; s.statusDetail = detail; },
		publish() {}
	};
	return { session, runStore, commits, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** JEV answers every tool question with `toolProbability`; the reasoner plans, compares layouts and writes the summary. */
function simulatedModels({ toolProbability = 0.9, journeys = [] } = {}) {
	const seen = { jev: 0, toolQuestions: 0, navQuestions: 0, plan: 0, layout: 0, report: 0, vision: 0 };
	const fetchImpl = async (url, init) => {
		const body = JSON.parse(init.body);
		if (String(url).includes('/decisions')) {
			seen.jev++;
			const answers = {};
			for (const [id, question] of Object.entries(body.questions)) {
				if (id.startsWith('nav_')) { seen.navQuestions++; answers[id] = { type: 'noul', noul: 0.9 }; continue; }
				if (question.instructions?.includes('Probability that running')) seen.toolQuestions++;
				answers[id] = question.type === 'noul' ? { type: 'noul', noul: question.instructions?.includes('Probability that running') ? toolProbability : 0.9 } : question.type === 'score' ? { type: 'score', score: 2 } : { type: 'choice', choice: Object.keys(question.criteria)[0] };
			}
			return json({ model: 'jev-1.13', answers, usage: { input_tokens: 100, output_tokens: 20 } });
		}
		const usage = { prompt_tokens: 200, completion_tokens: 50 };
		const first = body.messages?.[0]?.content;
		if (Array.isArray(first) && JSON.stringify(first).includes('Vision check')) {
			seen.vision++;
			const image = first.find(part => part.type === 'image_url')?.image_url?.url ?? '';
			const match = image.length > 4000;
			return json({ choices: [{ message: { content: match ? '{"digit":"?","background":"?"}' : '{}' } }], usage });
		}
		const system = String(typeof first === 'string' ? first : '');
		if (system.includes('planning an automated test run')) { seen.plan++; return json({ choices: [{ message: { content: JSON.stringify({ focus: ['Search and contact form'], priorityPaths: ['/search', '/contact'], journeys, summary: 'A demo site with seeded defects.' }) } }], usage }); }
		if (system.includes('comparing screenshots')) { seen.layout++; return json({ choices: [{ message: { content: '{"issues":[]}' } }], usage }); }
		if (system.includes('conclusion of a website QA report')) { seen.report++; return json({ choices: [{ message: { content: JSON.stringify({ summary: 'Simulated executive summary.', recommendations: [], fixes: [] }) } }], usage }); }
		return json({ choices: [{ message: { content: '{}' } }], usage });
	};
	return { fetchImpl, seen };
}

const tempReplay = async () => createReplayStore({ dir: await fs.mkdtemp(path.join(os.tmpdir(), 'qase-replay-')) });

test('player: one session tests every page in three views, JEV picks the tools, findings are published', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, commits, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		const started = Date.now();
		await runPlayer({ session, runStore, record: {}, env: ENV, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		const seconds = Math.round((Date.now() - started) / 1000);
		assert.equal(session.status, 'done', session.statusDetail);
		assert.equal(session.report.summary, 'Simulated executive summary.');
		assert.equal(session.hybrid.architecture, 'player');
		assert.equal(session.hybrid.views.length, 3, 'desktop, tablet and mobile in one run');
		assert.ok(session.hybrid.pages.length >= 4, `pages tested: ${session.hybrid.pages.length}`);
		// The plan came from one reasoning request, and its priority pages were tested.
		assert.equal(models.seen.plan, 1);
		const tested = session.hybrid.pages.map(page => new URL(page.url).pathname);
		assert.ok(tested.includes('/search') && tested.includes('/contact'), `priority paths tested: ${tested.join(', ')}`);
		// JEV chose tools page by page (one request per page) and judged the menu links.
		assert.ok(models.seen.toolQuestions > 0, 'JEV was asked which tools to run');
		assert.ok(session.hybrid.decisions.jev >= session.hybrid.pages.length - session.hybrid.replayed - 1);
		const detectors = new Set(session.findings.map(item => item.detector));
		// Every seeded defect the earlier engine was required to find (its AI-exploration finding is covered by the journey test).
		const missing = ['page.text_overlap', 'page.control_obscured', 'motion.opens_behind', 'motion.dead_control', 'forms.no_validation', 'security.reflected_xss', 'security.exposed_file', 'security.sql_error', 'security.open_redirect'].filter(expected => !detectors.has(expected));
		assert.deepEqual(missing, [], `missing; found ${[...detectors].sort().join(', ')}`);
		assert.ok(session.findings.every(item => item.fix), 'every finding has fix guidance');
		// The specialised suites all ran, none crashed, and the search suite found the search page.
		const suites = Object.fromEntries(session.hybrid.suites.map(suite => [suite.id, suite.state]));
		for (const id of ['keyboard', 'history', 'persistence', 'performance', 'offline', 'slow_network', 'memory', 'storage', 'seo', 'i18n', 'permissions', 'dark_mode', 'search']) assert.ok(['passed', 'failed'].includes(suites[id]), `suite ${id}: ${suites[id]}`);
		assert.ok(session.hybrid.pages.some(page => page.tools.includes('ui_walk')), 'buttons and tabs were clicked through');
		assert.ok(session.findings.some(item => item.scenarioIds?.some(id => id.startsWith('suite-'))), 'suite findings are listed under their suite');
		assert.ok(session.report.engine.decisions.jev > 0 && session.report.engine.views.length === 3);
		// The dashboard gets the same public shape as before.
		const last = commits.filter(([type]) => type === 'hybrid.state').at(-1)[1].hybrid;
		assert.equal(last.version, 2);
		assert.ok(last.plan.scenarios.length >= 4 && last.phases.length === 8);
		assert.equal(last.phases.find(phase => phase.id === 'journey').status, 'skipped', 'no journey described, so none followed');
		console.log(`[player] ${session.hybrid.pages.length} pages × 3 views in ${seconds}s, ${session.findings.length} findings, JEV tool requests ${session.hybrid.decisions.jev}`);
	} finally { await lab.close(); }
});

test('player: a page JEV judges not worth a tool skips it, and a re-run replays unchanged pages', { timeout: 420_000 }, async () => {
	const lab = await startQaLab();
	try {
		const replay = await tempReplay();
		const settings = qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {});
		const env = { ...ENV, QASE_PLAYER_MAX_PAGES: '4' };
		const first = harness(lab.url, { device: 'desktop' });
		await runPlayer({ session: first.session, runStore: first.runStore, record: {}, env, settings, modelFetch: simulatedModels({ toolProbability: 0.05 }).fetchImpl, artifactStore: first.artifactStore, replay });
		assert.equal(first.session.status, 'done');
		assert.ok(first.session.hybrid.decisions.skipped > 0, 'low-probability tools were skipped');
		assert.ok(first.session.hybrid.pages.every(page => !page.tools.includes('forms')), 'the forms tool was skipped everywhere');
		const firstFindings = first.session.findings.length;

		const second = harness(lab.url, { device: 'desktop' });
		const startedAt = Date.now();
		await runPlayer({ session: second.session, runStore: second.runStore, record: {}, env, settings, modelFetch: simulatedModels({ toolProbability: 0.05 }).fetchImpl, artifactStore: second.artifactStore, replay });
		assert.equal(second.session.status, 'done');
		assert.ok(second.session.hybrid.replayed >= 1, 'unchanged pages were replayed');
		assert.ok(second.session.hybrid.pages.some(page => page.replayed && page.tools.length), 'a replayed page keeps the tools that produced its result');
		assert.ok(Math.abs(second.session.findings.length - firstFindings) <= 2, `similar findings on replay (${firstFindings} → ${second.session.findings.length})`);
		console.log(`[player] re-run with replay: ${Math.round((Date.now() - startedAt) / 1000)}s, ${second.session.hybrid.replayed} of ${second.session.hybrid.pages.length} pages replayed`);
	} finally { await lab.close(); }
});

test('player: models down still produces a report from the engine\'s own rules', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url);
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_MAX_PAGES: '3' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
			modelFetch: async () => new Response('{"error":"down"}', { status: 503, headers: { 'content-type': 'application/json' } }), artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.ok(session.report);
		assert.ok(session.hybrid.decisions.rules > 0, 'the rules chose the tools');
		assert.ok(session.findings.some(item => item.detector === 'security.exposed_file'));
	} finally { await lab.close(); }
});

test('player: the journey the owner described is followed by JEV and checked', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url, { messages: [{ role: 'user', text: `${lab.url}\nUser focus for this run: Open the contact page. It should show a contact form.` }] });
		const models = simulatedModels({ journeys: [{ goal: 'Search for widgets and open a result', start: '/search' }] });
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_MAX_PAGES: '3', QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.phases.journey.status, 'done', JSON.stringify(session.hybrid.phases.journey));
		assert.match(session.hybrid.journey.goal, /contact page/);
		assert.ok(session.hybrid.journey.steps >= 1, 'JEV took at least one step');
		const steps = (await import('./engine.js')).publicPlayerState(session).plan.scenarios.filter(item => item.unit === 'explore');
		assert.deepEqual(steps.map(item => [item.id, item.workflow, item.origin]), [['journey-0', true, 'owner'], ['journey-1', false, 'plan']], 'your journey first, then the planned one');
		assert.match(steps[1].title, /Search for widgets/);
		assert.ok(session.hybrid.journeys[1].steps >= 1, 'JEV clicked through the planned journey too');
	} finally { await lab.close(); }
});
