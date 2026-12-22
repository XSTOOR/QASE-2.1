/**
 * End-to-end runs of the player engine against the seeded-defect QA Lab in real
 * browsers. Models are simulated at the HTTP boundary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createQaState } from '../engine.js';
import { runPlayer } from './engine.js';
import { createReplayStore } from './replay.js';
import { startQaLab } from '../fixtureSite.js';
import { qaModelSettings } from '../models.js';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_PLAYER_PAGE_DRIVEN: 'true', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_MAX_MINUTES: '10', QASE_PLAYER_MAX_PAGES: '12', QASE_QA_ASK_CREDENTIALS: 'false' };

function harness(targetUrl, extra = {}) {
	const session = { id: `qa-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [{ role: 'user', text: `${targetUrl} focus on the search and contact form` }], activities: [], findings: [], todos: [], ...extra };
	const commits = [];
	const runStore = {
		async commit(s, type, payload) { commits.push([type, payload]); },
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; s.statusDetail = detail; },
		publish(s, type, payload) { if (type === 'frame') frames.push(payload.frame); }
	};
	const frames = [];
	return { session, runStore, commits, frames, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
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
		if (system.includes('reached the goal of one test journey')) { seen.journeyChecks = (seen.journeyChecks ?? 0) + 1; const steps = JSON.stringify(body.messages[1]?.content ?? ''); return json({ choices: [{ message: { content: JSON.stringify(/\d\. /.test(steps) || steps.includes('Click') || steps.includes('Open') ? { reached: true, siteProblem: '', evidence: 'The steps show the search and the result page.' } : { reached: 'unknown', evidence: 'No steps.' }) } }], usage }); }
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
		const { session, runStore, commits, frames, artifactStore } = harness(lab.url);
		const models = simulatedModels();
		const record = {};
		const started = Date.now();
		// Two lanes: parallel pages in separate browsers.
		await runPlayer({ session, runStore, record, env: { ...ENV, QASE_PLAYER_PARALLEL: '2' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		const seconds = Math.round((Date.now() - started) / 1000);
		assert.equal(session.status, 'done', session.statusDetail);
		// The live preview reaches the app: frames of the pages being tested, from both lanes' pages.
		assert.ok(frames.length >= 5, `preview frames published: ${frames.length}`);
		assert.ok(frames.every(frame => frame.base64 && frame.mimeType === 'image/jpeg'));
		assert.equal(new Set(frames.map(frame => JSON.stringify(frame.viewport))).size, 1, 'background views never take over the preview');
		const framed = new Set(frames.map(frame => new URL(frame.url).pathname));
		assert.ok(framed.size >= 3, `the preview followed the pages being tested: ${[...framed].join(', ')}`);
		assert.equal(typeof record.bridge.getLastFrame, 'function');
		assert.equal(session.report.summary, 'Simulated executive summary.');
		assert.equal(session.hybrid.architecture, 'player');
		assert.equal(session.hybrid.views.length, 3, 'desktop, tablet and mobile in one run');
		assert.ok(session.hybrid.pages.length >= 4, `pages tested: ${session.hybrid.pages.length}`);
		assert.doesNotMatch(session.hybrid.phases.pages.detail, /could not be opened/, "pages with findings are not counted as unopened");
		// The first observation supplies destinations without a separate planning visit.
		assert.equal(models.seen.plan, 0);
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
		assert.match(second.session.report.summary, /Since the last run: \d+ new issue/);
		assert.equal(first.session.report.changes, undefined, 'the first run has no baseline');
		assert.ok(second.session.report.changes.stillOpen >= 1);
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

test('legacy player: the journey the owner described is followed by JEV and checked', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url, { messages: [{ role: 'user', text: `${lab.url}\nUser focus for this run: Open the contact page. It should show a contact form.` }] });
		const models = simulatedModels({ journeys: [{ goal: 'Search for widgets and open a result', start: '/search' }] });
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_PAGE_DRIVEN: 'false', QASE_PLAYER_MAX_PAGES: '3', QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.phases.journey.status, 'done', JSON.stringify(session.hybrid.phases.journey));
		assert.match(session.hybrid.journey.goal, /contact page/);
		assert.ok(session.hybrid.journey.steps >= 1, 'JEV took at least one step');
		const steps = (await import('./engine.js')).publicPlayerState(session).plan.scenarios.filter(item => item.unit === 'explore');
		assert.deepEqual(steps.map(item => [item.id, item.workflow, item.origin]), [['journey-0', true, 'owner'], ['journey-1', false, 'plan']], 'your journey first, then the planned one');
		assert.match(steps[1].title, /Search for widgets/);
		assert.ok(session.hybrid.journeys[1].steps >= 1, 'JEV clicked through the planned journey too');
		assert.ok(models.seen.journeyChecks >= 1, 'the planned journey was checked independently');
		assert.equal(session.hybrid.journeys[1].outcome, 'passed', JSON.stringify(session.hybrid.journeys[1]));
		assert.ok(session.hybrid.journeys[1].evidence.some(line => /^Goal reached:/.test(line)), 'the check is in the evidence');
	} finally { await lab.close(); }
});

test('player: blog posts that share a layout are fully tested twice, then given the audit and security pass', { timeout: 300_000 }, async () => {
	const http = await import('node:http');
	const post = (title, paragraphs) => `<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width"></head><body><header class="site"><nav class="menu"><a href="/">Home</a> <a href="/blog/">Blog</a></nav></header><main class="post"><article class="entry"><h1>${title}</h1>${Array.from({ length: paragraphs }, (_, i) => `<p class="body">Paragraph ${i} of ${title}.</p>`).join('')}</article></main><footer class="foot">© Test</footer></body></html>`;
	const pages = {
		'/': '<!doctype html><html lang="en"><head><title>Home</title></head><body><main><h1>Home</h1><a href="/blog/">Blog</a></main></body></html>',
		'/blog/': `<!doctype html><html lang="en"><head><title>Blog</title></head><body><main><h1>Blog</h1>${['a', 'b', 'c', 'd'].map(slug => `<a href="/blog/${slug}">Post ${slug}</a>`).join(' ')} <a href="/blog/different">Different</a></main></body></html>`,
		'/blog/a': post('Post A', 3), '/blog/b': post('Post B', 7), '/blog/c': post('Post C', 2), '/blog/d': post('Post D', 9),
		'/blog/different': '<!doctype html><html lang="en"><head><title>Different</title></head><body><div class="landing"><section class="hero"><h1>Another layout</h1><form class="signup"><input name="email" type="email"><button>Join</button></form></section></div></body></html>'
	};
	const server = http.createServer((request, response) => {
		const body = pages[new URL(request.url, 'http://x').pathname];
		response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
		response.end(body ?? 'Not found');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const { session, runStore, artifactStore } = harness(url, { qaViews: [{ engine: 'chromium', size: 'desktop' }, { engine: 'chromium', size: 'mobile' }] });
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' }, settings: qaModelSettings({}, {}), artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		const byPath = Object.fromEntries(session.hybrid.pages.map(page => [new URL(page.url).pathname, page]));
		const sampled = Object.keys(byPath).filter(path => byPath[path].sampled).sort();
		assert.deepEqual(sampled, ['/blog/c', '/blog/d'], 'the third and fourth post share the layout of the first two');
		assert.ok(!byPath['/blog/different'].sampled, 'a different layout under /blog is tested fully');
		assert.ok(byPath['/blog/different'].tools.includes('forms'));
		assert.deepEqual(byPath['/blog/c'].tools.sort(), ['page_audit', 'page_security']);
		assert.equal(session.hybrid.coverage.sampled, 2);
		assert.match(session.report.summary, /2 sharing the layout of pages fully tested/);
	} finally { server.close(); }
});

test('player: pages past the page limit are a note about scope, not a coverage gap; sitemap.xml is not a page', { timeout: 300_000 }, async () => {
	const http = await import('node:http');
	const page = (title, links = '') => `<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width"></head><body><main><h1>${title}</h1>${links}</main></body></html>`;
	const sections = ['about', 'pricing', 'careers', 'impact', 'platforms', 'news', 'partners', 'security', 'store', 'contact', 'docs'];
	const pages = Object.fromEntries([['/', page('Home', `${sections.map(slug => `<a href="/${slug}/">${slug}</a>`).join(' ')} <a href="/sitemap.xml">Sitemap</a>`)], ...sections.map(slug => [`/${slug}/`, page(slug)])]);
	const server = http.createServer((request, response) => {
		const path = new URL(request.url, 'http://x').pathname;
		if (path === '/sitemap.xml') { response.writeHead(200, { 'content-type': 'application/xml' }); return response.end('<urlset></urlset>'); }
		const body = pages[path];
		response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
		response.end(body ?? 'Not found');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const { session, runStore, artifactStore } = harness(url, { qaViews: [{ engine: 'chromium', size: 'desktop' }] });
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_MAX_PAGES: '4', QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({}, {}), artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.ok(!session.hybrid.pages.some(item => /sitemap\.xml/.test(item.url)), 'an XML file is not tested as a page');
		assert.equal(session.report.coverageGaps, false, JSON.stringify(session.report.notCovered));
		assert.ok((session.report.notes ?? []).some(line => /more pages than this run tests \(up to 4\)/.test(line)), JSON.stringify(session.report.notes));
		assert.ok(!(session.report.notCovered ?? []).some(line => /up to 4/.test(line)), 'the page limit is not listed as "not covered"');
	} finally { server.close(); }
});

test('player: a check that hangs (a page that freezes when clicked) is stopped and noted; the run finishes', { timeout: 300_000 }, async () => {
	const http = await import('node:http');
	const page = (title, body) => `<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width"></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
	const pages = {
		'/': page('Home', '<a href="/frozen">Frozen</a> <a href="/fine">Fine</a>'),
		// Clicking the toggle blocks the page's main thread for good: every check waiting on this tab hangs.
		'/frozen': page('Frozen', '<button aria-expanded="false" onclick="for(;;){}">Open menu</button><nav hidden><a href="/fine">Fine</a></nav>'),
		'/fine': page('Fine', '<p>Nothing to see.</p>')
	};
	const server = http.createServer((request, response) => {
		const body = pages[new URL(request.url, 'http://x').pathname];
		response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
		response.end(body ?? 'Not found');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const { session, runStore, artifactStore } = harness(url, { qaViews: [{ engine: 'chromium', size: 'desktop' }] });
		const started = Date.now();
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_TOOL_SECONDS: '20', QASE_PLAYER_PAGE_SECONDS: '45' }, settings: qaModelSettings({}, {}), artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.ok(Date.now() - started < 240_000, `the run did not wait on the frozen page (${Math.round((Date.now() - started) / 1000)} s)`);
		const tested = session.hybrid.pages.map(item => new URL(item.url).pathname);
		assert.ok(tested.includes('/fine'), JSON.stringify(tested));
		const phases = Array.isArray(session.hybrid.phases) ? session.hybrid.phases : Object.entries(session.hybrid.phases ?? {}).map(([id, phase]) => ({ id, ...phase }));
		assert.ok(['journey', 'publish'].every(id => phases.find(phase => phase.id === id)?.status !== 'pending'), JSON.stringify(phases.map(phase => [phase.id, phase.status])));
		console.log(`[player] frozen page: ${Math.round((Date.now() - started) / 1000)} s; notes: ${JSON.stringify(session.report.notes ?? [])}`);
	} finally { server.close(); }
});

test('player: a server that refuses the browser (HTTP 403, no sign-in) is a blocked run, not a pass; a sign-in 403 stays "protected"', { timeout: 300_000 }, async () => {
	const http = await import('node:http');
	const server = http.createServer((request, response) => {
		const path = new URL(request.url, 'http://x').pathname;
		if (path.startsWith('/members')) { response.writeHead(403, { 'content-type': 'text/html' }); return response.end('<!doctype html><title>Members — log in</title><form><input name="u"><input type="password" name="p"></form>'); }
		if (path === '/') { response.writeHead(403, { 'content-type': 'text/html' }); return response.end('<!doctype html><html><body><a href="/products">x</a><a href="/cart">y</a></body></html>'); }
		if (path.startsWith('/site')) { response.writeHead(200, { 'content-type': 'text/html' }); return response.end('<!doctype html><html lang="en"><head><title>Site</title><meta name="viewport" content="width=device-width"></head><body><main><h1>Site</h1><a href="/members/">Members</a></main></body></html>'); }
		response.writeHead(403, { 'content-type': 'text/html' });
		response.end('');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		const blocked = harness(`${base}/`, { qaViews: [{ engine: 'chromium', size: 'desktop' }] });
		await runPlayer({ session: blocked.session, runStore: blocked.runStore, record: {}, env: { ...ENV, QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({}, {}), artifactStore: blocked.artifactStore, replay: await tempReplay() });
		assert.equal(blocked.session.report.verdict, 'blocked', JSON.stringify(blocked.session.report.notCovered));
		assert.equal(blocked.session.report.coverageGaps, true);
		assert.ok((blocked.session.report.notCovered ?? []).some(line => /refused QASE's browser/.test(line)), JSON.stringify(blocked.session.report.notCovered));
		assert.equal(blocked.session.hybrid.pages[0].auth, 'refused');
		assert.deepEqual([].concat(blocked.session.findings?.items ?? blocked.session.findings ?? []).map(item => item.title), [], 'headers of a refusal are not the site\'s headers');
		assert.equal((blocked.session.report.notCovered ?? []).filter(line => /refus/.test(line)).length, 1, 'one explanation, not two');

		const site = harness(`${base}/site/`, { qaViews: [{ engine: 'chromium', size: 'desktop' }] });
		await runPlayer({ session: site.session, runStore: site.runStore, record: {}, env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_MAX_PAGES: '3' }, settings: qaModelSettings({}, {}), artifactStore: site.artifactStore, replay: await tempReplay() });
		assert.notEqual(site.session.report.verdict, 'blocked');
		const members = site.session.hybrid.pages.find(item => /\/members\//.test(item.url));
		assert.ok(members, JSON.stringify(site.session.hybrid.pages.map(item => item.url)));
		assert.equal(members.auth, 'protected', 'a 403 sign-in page is protected, not refused');
	} finally { server.close(); }
});

test('read-only player verifies navigation across three views despite blocked analytics and keeps blocked saves incomplete', { timeout: 120_000 }, async () => {
	const http = await import('node:http');
	let writes = 0;
	const server = http.createServer((req, res) => {
		if (req.method === 'POST') writes++;
		const pages = {
			'/': '<a href="/solutions/">Solutions</a>',
			'/solutions/': '<h1>Solutions</h1><p>Software engineering services</p><script>fetch("/beacon", {method:"POST"}).catch(()=>{})</script>',
			'/settings/': '<button onclick="fetch(\'/save\',{method:\'POST\'}).catch(()=>{})">Save settings</button>'
		};
		res.writeHead(pages[req.url] ? 200 : 404, { 'Content-Type': 'text/html' });
		res.end('<!doctype html><html lang="en"><title>Demo</title><body><main>' + (pages[req.url] ?? 'Missing') + '</main></body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const origin = 'http://127.0.0.1:' + server.address().port;
	try {
		for (const saving of [false, true]) {
			const targetUrl = origin + (saving ? '/settings/' : '/');
			const { session, runStore, artifactStore } = harness(targetUrl, {
				qaViews: ['desktop', 'tablet', 'mobile'].map(size => ({ engine: 'chromium', size })),
				messages: [{ role: 'user', text: targetUrl + (saving ? '\nUser focus for this run: Click Save settings and verify changes persist.' : '') }]
			});
			const models = simulatedModels({ toolProbability: 0.05 });
			const modelFetch = async (endpoint, init) => {
				const { questions } = JSON.parse(init.body);
				if (questions?.next) {
					const choice = Object.entries(questions.next.criteria).find(([id, text]) => /^a\d+$/.test(id) && /Click "(Solutions|Save settings)"/i.test(text))?.[0];
					return json({ answers: { next: { type: 'choice', choice: choice ?? 'finish' } } });
				}
				const response = await models.fetchImpl(endpoint, init);
				if (!questions?.journey) return response;
				const result = await response.json();
				result.answers.journey.choice = Object.entries(questions.journey.criteria).find(([, text]) => /Solutions/.test(text))?.[0] ?? 'none';
				return json(result);
			};
			await runPlayer({ session, runStore, artifactStore, record: {}, modelFetch, replay: await tempReplay(),
				settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
				env: { ...ENV, QASE_PLAYER_PUBLIC_ONLY: 'true', QASE_PLAYER_JOURNEYS: '1', QASE_PLAYER_SUITES: 'false' } });
			const [record] = session.hybrid.journeys;
			assert.equal(session.status, 'done');
			assert.equal(record?.trace?.length, 3, JSON.stringify(record));
			assert.equal(writes, 0);
			assert.equal(session.report.coverageGaps, saving, JSON.stringify(session.report.notCovered));
			if (saving) {
				assert.equal(record.outcome, 'blocked');
				assert.ok(record.trace.every(event => event.status === 'write blocked'));
			} else {
				assert.equal(record.outcome, 'passed');
				assert.equal(models.seen.journeyChecks, 3);
				assert.ok(record.trace.every(event => event.backgroundWrites === 1 && event.status === 'executed'));
				assert.match(record.evidence.join(' '), /background write blocked/);
			}
		}
	} finally { server.close(); }
});

test('page-driven player shares a decision across engines and records a missing control separately', { timeout: 180_000 }, async () => {
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		const ua = req.headers['user-agent'] || '';
		const alternate = /AppleWebKit/.test(ua) && !/Chrome|Chromium/.test(ua);
		const home = alternate ? '<a href="/mobile">Mobile help</a>' :
			'<nav><a href="/pricing">Pricing</a></nav><footer><a href="/pricing">Pricing</a></footer>';
		const page = { '/': home, '/pricing': 'Pricing plans', '/mobile': 'Help for mobile users' }[req.url];
		res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
		setTimeout(() => res.end('<!doctype html><html lang="en"><title>Shop</title><body><main>' + (page ?? 'Missing') + '</main></body></html>'), req.url === '/pricing' && /Chrome/.test(ua) ? 600 : 0);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	try {
		const { session, runStore, artifactStore } = harness(url, {
			hybrid: { ...createQaState(), engineChoice: 'player' },
			qaViews: ['chromium', 'firefox', 'webkit'].map(engine => ({ engine, size: 'desktop' })),
			messages: [{ role: 'user', text: url + '\nUser focus for this run: Open Pricing and check that plans are visible.' }]
		});
		const models = simulatedModels({ toolProbability: 0.05 });
		const phases = [];
		let clicks = 0;
		const modelFetch = async (endpoint, init) => {
			const { questions } = JSON.parse(init.body);
			if (!String(endpoint).includes('/decisions')) phases.push(session.hybrid.phase);
			if (!questions?.next) return models.fetchImpl(endpoint, init);
			const choice = Object.entries(questions.next.criteria).find(([id, text]) => /^a\d+$/.test(id) && /Pricing/i.test(text))?.[0];
			if (choice) clicks++;
			return json({ answers: { next: { type: 'choice', choice: choice ?? 'finish' } } });
		};
		await runPlayer({ session, runStore, artifactStore, record: {}, modelFetch, replay: await tempReplay(),
			settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
			env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' } });
		assert.equal(session.status, 'done', session.statusDetail);
		assert.equal(session.hybrid.pageDriven, true);
		assert.equal(session.report.engine.pageDriven, true);
		for (const model of Object.values(session.report.qaEngine.models)) {
			const sum = Object.values(model.byPurpose).reduce((n, entry) => n + entry.inputTokens + entry.outputTokens, 0);
			assert.equal(sum, model.tokens);
		}
		assert.equal(session.report.qaEngine.models.jev.byPurpose.action.calls, 2);
		assert.equal(models.seen.plan, 0);
		const journey = session.hybrid.journey;
		assert.equal(clicks, 1, JSON.stringify(journey));
		assert.equal(journey.outcome, 'blocked');
		assert.equal(session.report.qaEngine.coverage.byView.length, 3);
		assert.equal(session.report.coverageGaps, true);
		assert.ok(journey.trace.every(step => step.engine && step.viewport && step.id === 1));
		const done = journey.trace.filter(event => event.status === 'executed');
		assert.equal(done.length, 2, JSON.stringify(journey.trace));
		assert.ok(done.every(event => event.change === 'page changed'));
		assert.ok(Math.max(...done.map(event => event.startedAt)) < Math.min(...done.map(event => event.endedAt)));
		assert.equal(journey.trace.filter(event => event.status === 'missing or ambiguous control').length, 1);
		assert.equal(models.seen.journeyChecks, 2);
		assert.ok(session.hybrid.pages.some(page => page.url === url + 'mobile'));
		assert.ok(session.hybrid.models.jev.firstCallAt < session.hybrid.phases.triage.startedAt);
		assert.ok(session.hybrid.models.reasoner.firstCallAt >= session.hybrid.phases.triage.startedAt);
		assert.ok(phases.length && phases.every(phase => ['triage', 'publish', 'report'].includes(phase)), JSON.stringify(phases));
		assert.match(JSON.stringify(session.report.notCovered), /missing or ambiguous control/);
	} finally { server.close(); }
});

test('page-driven sign-in prompts once, continues on skip and verifies each authorized view', { timeout: 180_000 }, async () => {
	const http = await import('node:http');
	const { storeSecrets, clearSecrets } = await import('../../secrets.js');
	let submissions = 0;
	const server = http.createServer((req, res) => {
		if (req.url === '/session' && req.method === 'POST') {
			submissions++;
			req.resume();
			res.writeHead(303, { 'Set-Cookie': 'fixture=yes; HttpOnly; Path=/', Location: '/members' });
			return res.end();
		}
		const signedIn = req.headers.cookie?.includes('fixture=yes');
		const pages = {
			'/': '<a href="/members">Members</a> <a href="/public">Public information</a>',
			'/public': '<h1>Store hours</h1>',
			'/members': signedIn ? '<h1>Member area</h1><a href="/logout">Log out</a>' :
				'<h1>Sign in</h1><form action="/session" method="post"><input name="email" type="email"><input type="password" name="password"><button>Sign in</button></form>'
		};
		res.writeHead(pages[req.url] ? 200 : 404, { 'Content-Type': 'text/html' });
		res.end('<!doctype html><html lang="en"><title>Local test</title><body>' + (pages[req.url] ?? 'Missing') + '</body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	try {
		for (const authorize of [false, true]) {
			const { session, runStore, commits, artifactStore } = harness(url, {
				qaViews: ['chromium', 'firefox'].map(engine => ({ engine, size: 'desktop' })),
				messages: [{ role: 'user', text: url }]
			});
			const record = {};
			const original = runStore.setStatus;
			runStore.setStatus = async (...args) => {
				await original(...args);
				if (args[1] === 'awaiting_input') setImmediate(() => {
					if (authorize) storeSecrets(session.id, { QA_USERNAME: 'fixture@example.test', QA_PASSWORD: 'fixture-only-password' });
					record.qaAnswer?.(authorize ? { credentials: { loginUrl: url + 'members' } } : { skipped: true });
				});
			};
			try {
				await runPlayer({ session, runStore, artifactStore, record, replay: await tempReplay(),
					modelFetch: simulatedModels({ toolProbability: 0.05 }).fetchImpl,
					settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
					env: { ...ENV, QASE_QA_ASK_CREDENTIALS: 'true', QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' } });
				assert.equal(session.status, 'done', session.statusDetail);
				assert.equal(commits.filter(([type, payload]) => type === 'question' && payload.question).length, 1);
				assert.ok(session.hybrid.pages.some(page => page.url === url + 'public'));
				assert.equal(submissions, authorize ? 1 : 0);
				assert.equal(session.hybrid.phases.signin.status, authorize ? 'done' : 'skipped', session.hybrid.phases.signin.detail);
				if (authorize) {
					assert.equal(session.hybrid.authenticatedViews.length, 2);
					assert.ok(session.hybrid.pages.some(page => page.url === url + 'members' && page.auth === 'signed-in' && !page.login));
				} else assert.match(JSON.stringify(session.report.notCovered), /verified account/);
				assert.ok(!JSON.stringify([session, commits]).includes('fixture-only-password'));
			} finally { clearSecrets(session.id); }
		}
	} finally { server.close(); }
});

test('page-driven default budget prioritizes a discovered journey and reports the 31st URL', { timeout: 240_000 }, async () => {
	const http = await import('node:http');
	let homeVisits = 0;
	const paths = [...Array.from({ length: 29 }, (_, i) => 'section-' + i), 'pricing'];
	const server = http.createServer((req, res) => {
		if (req.url === '/') homeVisits++;
		const known = paths.includes(req.url.slice(1));
		const content = req.url === '/' ? paths.map(path => '<a href="/' + path + '">' + path + '</a>').join(' ') + '<footer><a href="/pricing">pricing</a></footer>' : known ? 'Details for ' + req.url : 'Missing';
		res.writeHead(known || req.url === '/' ? 200 : 404, { 'Content-Type': 'text/html' });
		res.end('<!doctype html><html lang="en"><title>Site</title><body><h1>Site</h1>' + content + '</body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	try {
		const { session, runStore, artifactStore, commits, frames } = harness(url, {
			qaViews: [{ engine: 'chromium', size: 'desktop' }],
			messages: [{ role: 'user', text: url + ' focus on pricing' }]
		});
		const models = simulatedModels({ toolProbability: 0.05 });
		let atDecision;
		const modelFetch = async (endpoint, init) => {
			const { questions } = JSON.parse(init.body);
			if (questions?.next) {
				const choice = Object.entries(questions.next.criteria).find(([id, text]) => /^a\d+$/.test(id) && /pricing/i.test(text))?.[0];
				return json({ answers: { next: { type: 'choice', choice: choice ?? 'finish' } } });
			}
			const response = await models.fetchImpl(endpoint, init);
			if (!questions?.journey) return response;
			atDecision ??= homeVisits;
			const result = await response.json();
			result.answers.journey.choice = Object.entries(questions.journey.criteria).find(([, text]) => /pricing/.test(text))?.[0] ?? 'none';
			return json(result);
		};
		await runPlayer({ session, runStore, artifactStore, record: {}, modelFetch, replay: await tempReplay(),
			settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
			env: { ...ENV, QASE_PLAYER_PUBLIC_ONLY: 'true', QASE_PLAYER_MAX_PAGES: undefined, QASE_PLAYER_JOURNEYS: '1', QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '3' } });
		assert.equal(atDecision, 1);
		const snapshots = commits.filter(([type]) => type === 'hybrid.state').map(([, payload]) => payload.hybrid);
		assert.ok(snapshots.every(state => state.phases.filter(phase => phase.status === 'running').length <= 1));
		const receipts = commits.filter(([type]) => type === 'usage').map(([, payload]) => payload.usage);
		assert.ok(receipts.length > 1);
		assert.deepEqual(Object.keys(receipts[0].byModel), [session.hybrid.models.jev.model]);
		assert.equal(session.tokenUsage.totalTokens, Object.values(session.report.qaEngine.models).reduce((sum, model) => sum + model.tokens, 0));
		assert.ok(snapshots.some(state => state.phases.some(phase => phase.id === 'journey' && phase.status === 'waiting')));
		assert.ok(frames.length && frames.every(frame => frame.viewport.width === 1440));
		assert.equal(session.hybrid.coverage.securityChecks, 0);
		assert.equal(session.hybrid.phases.site.detail, '1 site-wide check');
		assert.equal(session.hybrid.pages.length, 30);
		assert.equal(session.hybrid.pages[1].url, url + 'pricing');
		assert.equal(session.hybrid.journeys.length, 1);
		assert.equal(session.hybrid.journeys[0].outcome, 'passed', JSON.stringify(session.hybrid.journeys));
		assert.equal(session.report.coverageGaps, false, JSON.stringify(session.report.notCovered));
		assert.match(JSON.stringify(session.report.notes), /section-28.*QASE_PLAYER_MAX_PAGES/);
	} finally { server.close(); }
});

test('a narrower replay cannot report earlier findings as fixed', { timeout: 120_000 }, async () => {
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		const content = { '/': '<a href="/second">Second</a>', '/second': '<h1>Second</h1><img src="/missing">' }[req.url];
		res.writeHead(content ? 200 : 404, { 'Content-Type': 'text/html' });
		res.end('<!doctype html><html lang="en"><title>Site</title><body>' + (content ?? 'Missing') + '</body></html>');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const replay = await tempReplay();
	try {
		for (const limit of [2, 1]) {
			const { session, runStore, artifactStore } = harness(url, { qaViews: [{ engine: 'chromium', size: 'desktop' }] });
			await runPlayer({ session, runStore, artifactStore, record: {}, replay,
				modelFetch: simulatedModels({ toolProbability: 0.05 }).fetchImpl,
				settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
				env: { ...ENV, QASE_PLAYER_MAX_PAGES: String(limit), QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' } });
			assert.equal(session.status, 'done', session.statusDetail);
			assert.equal(session.hybrid.pages.length, limit);
			assert.equal(session.report.changes, undefined);
			if (limit === 1) {
				assert.equal(session.report.qaEngine.coverage.byView[0].replayed, 1);
				assert.match(JSON.stringify(session.report.notes), /different pages, views or settings/);
			}
		}
	} finally { server.close(); }
});

test('an optimistic text verdict cannot pass a journey when a click changed nothing', { timeout: 90_000 }, async () => {
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		res.writeHead(req.url === '/' ? 200 : 404, { 'Content-Type': 'text/html' });
		res.end(req.url === '/' ? '<!doctype html><title>Store</title><button>Pricing</button>' : 'Missing');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	try {
		const { session, runStore, artifactStore } = harness(url, {
			qaViews: [{ engine: 'chromium', size: 'desktop' }],
			messages: [{ role: 'user', text: url + '\nUser focus for this run: Open Pricing and confirm the list of plans appears.' }]
		});
		const models = simulatedModels({ toolProbability: 0.05 });
		const modelFetch = async (endpoint, init) => {
			const { questions } = JSON.parse(init.body);
			if (!questions?.next) return models.fetchImpl(endpoint, init);
			const choice = Object.entries(questions.next.criteria).find(([id, text]) => /^a\d+$/.test(id) && /Pricing/.test(text))?.[0];
			return json({ answers: { next: { type: 'choice', choice: choice ?? 'finish' } } });
		};
		await runPlayer({ session, runStore, artifactStore, record: {}, replay: await tempReplay(), modelFetch,
			settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
			env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' } });
		assert.equal(models.seen.journeyChecks, 1);
		assert.equal(session.hybrid.journey.trace[0].change, 'no visible change');
		assert.equal(session.hybrid.journey.outcome, 'inconclusive');
		assert.equal(session.report.coverageGaps, true);
	} finally { server.close(); }
});

test('business cases run only in eligible views, restore filters and flag incorrect totals without sending writes', { timeout: 120_000 }, async () => {
	const http = await import('node:http');
	let writes = 0;
	const server = http.createServer((req, res) => {
		if (req.method === 'POST') writes++;
		res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html' });
		res.end(req.url === '/' ? `<!doctype html><html lang="en"><title>Store</title><meta name="viewport" content="width=device-width"><main>
			<input aria-label="Message" required minlength="2" maxlength="6">
			<input aria-label="Price" type="number" min="1" max="5">
			<input aria-label="Filter" type="search" oninput="for (const el of document.querySelectorAll('article')) el.hidden=!el.textContent.toLowerCase().includes(this.value);empty.hidden=!!document.querySelector('article:not([hidden])')">
			<article data-search-result>Apples</article><article data-search-result>Oranges</article>
			<p id="empty" hidden>No matches</p>
			<button type="button" onclick="badge.innerText=Number(badge.innerText)+1">Add to cart</button>
			<span id="badge" data-cart-count>0</span>
			<div data-cart-item><input name="qty" type="number" value="1" min="1" oninput="total.innerText=(Number(this.value)* (innerWidth>600 || this.value==='1'?2.5:3)).toFixed(2)">
				<span data-unit-price>2.50</span><span data-line-total id="total">2.50</span></div>
			</main></html>` : 'Missing');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	try {
		const { session, runStore, artifactStore } = harness(url, { qaViews: ['desktop','mobile'].map(size => ({ engine: 'chromium', size })) });
		const models = simulatedModels({ toolProbability: 0.05 });
		let selections = 0;
		const modelFetch = async (endpoint, init) => {
			const response = await models.fetchImpl(endpoint, init);
			const questions = JSON.parse(init.body).questions;
			if (!questions?.pageType) return response;
			selections++;
			const body = await response.json();
			for (const key of Object.keys(questions).filter(id => id.startsWith('case_'))) body.answers[key].noul = 0.95;
			return json(body);
		};
		await runPlayer({ session, runStore, artifactStore, record: {}, replay: await tempReplay(), modelFetch,
			settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}),
			env: { ...ENV, QASE_PLAYER_SUITES: 'false', QASE_PLAYER_PARALLEL: '1' } });
		assert.equal(session.status, 'done');
		assert.equal(selections, 1);
		const cases = session.report.qaEngine.cases;
		for (const step of ['Clear filter', 'No matches', 'Add one item', 'below minimum', 'too long', 'Unicode']) {
			assert.equal(cases.filter(item => item.step.endsWith(step) && item.state === 'passed').length, 2, JSON.stringify(cases.filter(item => item.state !== 'passed')));
		}
		assert.equal(cases.filter(item => item.state === 'failed' && item.id === 'quantity' && /Mobile/.test(item.view)).length, 1);
		assert.ok(cases.some(item => item.id === 'quantity' && item.state === 'passed' && /Desktop/.test(item.view)));
		assert.ok(cases.some(item => item.step === 'Set quantity to 1' && item.state === 'passed' && /Mobile/.test(item.view)));
		assert.ok(session.findings.some(item => item.detector === 'cases.quantity'));
		assert.equal(writes, 0);
	} finally { server.close(); }
});
