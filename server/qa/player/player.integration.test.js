/**
 * End-to-end runs of the player engine against the seeded-defect QA Lab in real
 * browsers. Models are simulated at the HTTP boundary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPlayerLaunchPlan, runPlayer } from './engine.js';
import { playerModelSettings } from './models.js';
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
		publish(s, type, payload) { if (type === 'frame') frames.push(payload.frame); }
	};
	const frames = [];
	return { session, runStore, commits, frames, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** JEV answers each eligible tool question; the reasoner handles verification and reporting. */
function simulatedModels({ toolProbability = 0.9 } = {}) {
	const seen = { jev: 0, ranking: 0, toolQuestions: 0, navQuestions: 0, plan: 0, layout: 0, report: 0, vision: 0 };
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
		if (system.includes('Rank optional QA cases')) seen.ranking++;
		if (system.includes('planning an automated test run')) seen.plan++;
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
		await runPlayer({ session, runStore, record, env: { ...ENV, QASE_PLAYER_PARALLEL: '2', QASE_PLAYER_JOURNEYS: '0' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		const seconds = Math.round((Date.now() - started) / 1000);
		assert.equal(session.status, 'done', session.statusDetail);
		// The live preview reaches the app: frames of the pages being tested, from both lanes' pages.
		assert.ok(frames.length >= 5, `preview frames published: ${frames.length}`);
		assert.ok(frames.every(frame => frame.base64 && frame.mimeType === 'image/jpeg'));
		const framed = new Set(frames.map(frame => new URL(frame.url).pathname));
		assert.ok(framed.size >= 3, `the preview followed the pages being tested: ${[...framed].join(', ')}`);
		assert.equal(typeof record.bridge.getLastFrame, 'function');
		const auditedPages = session.hybrid.pages.filter(page => page.toolEvidence?.page_audit?.tested > 0);
		assert.ok(auditedPages.length >= 4);
		assert.equal(session.report.coverageGaps, true);
		assert.ok(session.report.summary.startsWith(`QASE audited ${auditedPages.length} pages across 3 viewports and confirmed ${session.findings.length} findings.`), session.report.summary);
		assert.match(session.report.summary, /Screenshot interpretation is unavailable/);
		assert.equal(session.hybrid.architecture, 'player');
		assert.equal(session.hybrid.views.length, 3, 'desktop, tablet and mobile in one run');
		assert.ok(session.hybrid.pages.length >= 4, `pages tested: ${session.hybrid.pages.length}`);
		assert.doesNotMatch(session.hybrid.phases.pages.detail, /could not be opened/, "pages with findings are not counted as unopened");
		assert.equal(models.seen.plan, 0);
		assert.equal(models.seen.report, 1, 'explicit final reasoning review');
		const tested = session.hybrid.pages.map(page => new URL(page.url).pathname);
		assert.ok(tested.includes('/search') && tested.includes('/contact'), `linked paths tested: ${tested.join(', ')}`);
		// JEV chose tools page by page (one request per page) and judged the menu links.
		assert.ok(models.seen.toolQuestions > 0, 'JEV was asked which tools to run');
		assert.ok(session.hybrid.decisions.jev >= session.hybrid.pages.length - session.hybrid.replayed - 1);
		const detectors = new Set(session.findings.map(item => item.detector));
		// Every seeded defect the earlier engine was required to find (its AI-exploration finding is covered by the journey test).
		const missing = ['page.text_overlap', 'page.control_obscured', 'motion.opens_behind', 'motion.dead_control', 'forms.no_validation'].filter(expected => !detectors.has(expected));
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
		assert.ok(session.hybrid.pages.some(page => page.tools.includes('page_audit')));
		assert.ok(session.report.notCovered.some(line => line.includes('JEV decisions were unavailable')));
		assert.ok(session.report.notes.some(line => line.includes('final reasoning summary was unavailable')));
		assert.ok(session.report.engine.modelCalls.every(call => call.attempt === 1));
		assert.equal(session.report.engine.modelCalls.filter(call => call.role === 'reasoner').length, 1);
	} finally { await lab.close(); }
});

test('player: the owner journey uses JEV and the observed link journey verifies the destination', { timeout: 300_000 }, async () => {
	const lab = await startQaLab();
	try {
		const { session, runStore, artifactStore } = harness(lab.url, { messages: [{ role: 'user', text: `${lab.url}\nUser focus for this run: Open the contact page. It should show a contact form.` }] });
		const models = simulatedModels();
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_MAX_PAGES: '3', QASE_PLAYER_SUITES: 'false', QASE_PLAYER_JOURNEYS: '1' }, settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}), modelFetch: models.fetchImpl, artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.equal(session.hybrid.phases.journey.status, 'done', JSON.stringify(session.hybrid.phases.journey));
		assert.match(session.hybrid.journey.goal, /contact page/);
		assert.ok(session.hybrid.journey.steps >= 1, 'JEV took at least one step');
		assert.equal(session.hybrid.journey.outcome, 'inconclusive', 'a JEV action or finish decision alone cannot verify a journey');
		const calls = session.report.engine.modelCalls;
		assert.ok(calls.some(call => call.role === 'jev' && call.stage === 'journey' && call.purpose === 'action'));
		assert.ok(calls.some(call => call.role === 'reasoner' && call.stage === 'publish'));
		assert.ok(calls.every(call => call.role !== 'reasoner' || ['triage', 'publish'].includes(call.stage)));
		assert.ok(calls.every(call => Number.isFinite(call.durationMs) && call.usageReported && call.inputTokens > 0));
		assert.equal(models.seen.vision, 0);
		assert.match(session.report.notCovered.join(' '), /Screenshot interpretation is unavailable/);
		const steps = (await import('./engine.js')).publicPlayerState(session).plan.scenarios.filter(item => item.unit === 'explore');
		assert.deepEqual(steps.map(item => [item.id, item.workflow, item.origin]), [['journey-0', true, 'owner'], ['journey-1', false, 'observed']]);
		assert.equal(models.seen.plan, 0);
		const observed = session.hybrid.journeys[1];
		assert.equal(observed.steps, 1);
		assert.equal(observed.outcome, 'passed', JSON.stringify(observed));
		assert.match(observed.evidence.join(' '), /Followed .+ and observed .+ at \//);
	} finally { await lab.close(); }
});

test('player: blog posts that share a layout are fully tested twice, then given the page audit', { timeout: 300_000 }, async () => {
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
		assert.deepEqual(byPath['/blog/c'].tools.sort(), ['page_audit']);
		assert.equal(session.hybrid.coverage.sampled, 2);
		assert.match(session.report.summary, /page audit for 2 pages sharing the layout of pages fully tested/);
	} finally { server.close(); }
});

test('player: selected layouts are measured and pages omitted by the cap appear as gaps, excluding sitemap.xml', { timeout: 300_000 }, async () => {
	const http = await import('node:http');
	const page = (title, links = '') => `<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width"></head><body><main><h1>${title}</h1>${links}</main></body></html>`;
	const sections = ['about', 'pricing', 'careers', 'impact', 'platforms', 'news', 'partners', 'security', 'store', 'contact', 'docs'];
	// A short valid WAV lets the browser prove metadata loading without playback.
	const wav = Buffer.alloc(844, 128);
	wav.write('RIFF', 0); wav.writeUInt32LE(836, 4); wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32);
	wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(800, 40);
	const audio = `<audio controls preload="metadata" src="data:audio/wav;base64,${wav.toString('base64')}"></audio>`;
	const pages = Object.fromEntries([['/', page('Home', `${sections.map(slug => `<a href="/${slug}/">${slug}</a>`).join(' ')} <a href="/sitemap.xml">Sitemap</a> ${audio}`)], ...sections.map(slug => [`/${slug}/`, page(slug)])]);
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
		const { session, runStore, artifactStore } = harness(url, {
			selectedTests: ['responsive', 'authentication', 'search', 'media'], scopeSelection: ['desktop-layout', 'mobile-layout']
		});
		await runPlayer({ session, runStore, record: {}, env: { ...ENV, QASE_PLAYER_MAX_PAGES: '4', QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({}, {}), artifactStore, replay: await tempReplay() });
		assert.equal(session.status, 'done');
		assert.ok(!session.hybrid.pages.some(item => /sitemap\.xml/.test(item.url)), 'an XML file is not tested as a page');
		assert.equal(session.report.coverageGaps, true);
		assert.equal(session.report.verdict, 'partial');
		assert.match(session.report.notCovered.join(' '), /4-page plan excluded 8 additional pages/);
		assert.deepEqual(session.report.qaEngine.selectedCoverage.map(row => row.status), ['Executed', 'No target', 'No target', 'Executed']);
		assert.equal(session.report.qaEngine.unvisitedPages.length, 8);
		assert.equal(session.hybrid.pages[0].toolEvidence.media.tested, 2);
		assert.match(session.hybrid.pages[0].toolEvidence.media.evidence.join(' '), /metadata loaded/);
		for (const page of session.hybrid.pages) {
			assert.deepEqual(page.toolEvidence.page_audit.auditedViews.map(view => [view.width, view.height]), [[1440,900],[390,844]]);
		}
	} finally { server.close(); }
});

test('player: screenshot Results use the sampled page views and publish after a response limit', { timeout: 150_000 }, async t => {
	const { createServer } = await import('node:http');
	const fixture = createServer((request, response) => {
		const pathname = new URL(request.url, 'http://fixture').pathname;
		if (!['/', '/about', '/no-heading'].includes(pathname)) return response.writeHead(404).end();
		response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		response.end(`<!doctype html><html><meta name="viewport" content="width=device-width">
			<title>Screenshot fixture</title><style>@media (max-width: 600px) { h1 { display: none } }</style>
			<main>${pathname === '/no-heading' ? '<p>Text without a heading</p>' : '<h1>Screenshot witness</h1>'}
			${pathname === '/' ? '<a href="/about">About</a>' : ''}</main></html>`);
	});
	await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); }));
	const base = `http://127.0.0.1:${fixture.address().port}`;
	const env = { ...ENV, QASE_PLAYER_MAX_PAGES: '2', QASE_PLAYER_VISION_PAGES: '1', QASE_PLAYER_JOURNEYS: '0', QASE_PLAYER_PARALLEL: '1' };
	const settings = playerModelSettings({ QASE_API_KEY: 'test-key', QASE_QA_JEV: 'false', QASE_PLAYER_VISION_MODEL: 'fixture-vision', QASE_QA_REASONER_CALLS: '3' });
	const recommendation = 'Review the recorded browser results.';
	const modelFetch = async (_url, init) => {
		const request = JSON.parse(init.body);
		const prompt = request.messages[0].content;
		const findingReview = typeof prompt === 'string' && prompt.includes('You triage automated QA results');
		const content = Array.isArray(prompt) || findingReview ? '{}' : JSON.stringify({
			recommendations: [recommendation]
		});
		return json({ choices: [{ finish_reason: findingReview ? 'length' : 'stop', message: { content } }] });
	};
	for (const [path, captured, outsideSample] of [['/', 1, 2], ['/no-heading', 0, 0]]) {
		const { session, runStore, artifactStore } = harness(base + path, {
			selectedTests: ['responsive'], scopeSelection: ['desktop-layout', 'mobile-layout', 'accessibility'],
			qaViews: [{ engine: 'chromium', size: 'desktop' }, { engine: 'chromium', size: 'mobile' }], messages: []
		});
		session.hybrid = { launchPlan: createPlayerLaunchPlan(session, 'focused', env) };
		await runPlayer({ session, runStore, artifactStore, record: {}, env, settings, modelFetch });
		assert.equal(session.status, 'done');
		assert.deepEqual(session.report.qaEngine.coverage.screenshotReview, { planned: 2, captured, verified: 0, outsideSample });
		assert.ok(session.report.notCovered.includes(`Screenshot interpretation is incomplete. Captured ${captured} of 2 planned page views.`));
		assert.equal(session.report.recommendations[0], recommendation);
		assert.equal(session.report.coverageGaps, true);
		assert.match(session.report.summary, /QASE audited \d+ pages? across 2 viewports and confirmed \d+ findings?\./);
		assert.ok(session.hybrid.pages.every(page => page.toolEvidence.page_audit.auditedViews.length === 2));
		assert.doesNotMatch(session.report.notes.join(' '), /final reasoning summary was unavailable/i);
		assert.ok(session.report.engine.modelCalls.some(call => call.purpose === 'triage' && call.failure === 'Response limit reached'), JSON.stringify(session.report.engine.modelCalls));
		assert.equal(session.report.engine.modelCalls.filter(call => call.purpose === 'report' && !call.failure).length, 1);
		assert.equal(session.report.engine.modelCalls.filter(call => call.purpose === 'vision self-check').length, captured ? 1 : 0);
		assert.equal(session.report.engine.modelCalls.filter(call => call.purpose === 'screenshot review').length, 0);
	}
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
		const blocked = harness(`${base}/`, { qaViews: [{ engine: 'chromium', size: 'desktop' }], selectedTests: ['search', 'media'] });
		await runPlayer({ session: blocked.session, runStore: blocked.runStore, record: {}, env: { ...ENV, QASE_PLAYER_SUITES: 'false' }, settings: qaModelSettings({}, {}), artifactStore: blocked.artifactStore, replay: await tempReplay() });
		assert.equal(blocked.session.report.verdict, 'blocked', JSON.stringify(blocked.session.report.notCovered));
		assert.equal(blocked.session.report.coverageGaps, true);
		assert.doesNotMatch(blocked.session.report.notCovered.join(' '), /matching control was observed/);
		assert.deepEqual(blocked.session.hybrid.coverage.viewports, []);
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

test('site audit discovers mobile routes without expanding a scoped search into forms', { timeout: 90000 }, async t => {
	const { createServer } = await import('node:http');
	const writes = [];
	const server = createServer((req, res) => {
		if (req.method !== 'GET') writes.push(req.method);
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Public store</title>
			<h1>Catalog</h1><form><input type="number" min="3" max="7"></form>
			<input type="search" oninput="filter(this.value)">
			<p data-search-result>Maple</p><p data-search-result>Willow</p><span hidden>No matches</span>
			<a href="#about">Local anchor</a><a href="/other">Other</a>
			<script>
				if (innerWidth < 700) document.body.insertAdjacentHTML('beforeend','<a href="#/offers">Special offers</a>');
				function filter(term) {
					const items = Array.from(document.querySelectorAll('p'));
					for (const item of items) item.hidden = !item.textContent.toLowerCase().includes(term);
					document.querySelector('span').hidden = items.some(item => !item.hidden);
				}
			</script>`);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.close(); server.closeAllConnections(); });
	const url = 'http://127.0.0.1:' + server.address().port + '/';
	const env = { ...ENV, QASE_PLAYER_PLANNER: 'assisted', QASE_PLAYER_MAX_PAGES: '2',
		QASE_PLAYER_PARALLEL: '1', QASE_PLAYER_SUITES: 'false', QASE_PLAYER_JOURNEYS: '0' };
	const { session, runStore, artifactStore } = harness(url, {
		selectedTests: ['search'], messages: [{ role: 'user', text: 'Check special offers' }],
		qaViews: [{ engine: 'chromium', size: 'desktop' }, { engine: 'chromium', size: 'mobile' }]
	});
	session.hybrid = { launchPlan: createPlayerLaunchPlan(session, 'site-audit', env) };
	const models = simulatedModels();
	await runPlayer({ session, runStore, artifactStore, record: {}, env, modelFetch: models.fetchImpl,
		settings: qaModelSettings({ QASE_API_KEY: 'test-key', JEV_API_KEY: 'jev-key' }, {}) });
	assert.equal(session.status, 'done', session.statusDetail);
	const pages = session.report.qaEngine.plan.scenarios.filter(item => item.unit === 'page');
	assert.deepEqual(pages.map(item => item.page), [url, url + '#/offers']);
	for (const item of pages) {
		assert.equal(item.toolEvidence?.case_filter?.tested, 3, JSON.stringify(item));
		assert.deepEqual(item.toolEvidence.case_filter.cases.map(row => row.state), ['passed', 'passed', 'passed']);
		assert.ok(item.evidence.some(line => line.includes('List restored')));
		assert.ok(!item.toolEvidence.case_boundaries && !item.toolEvidence.forms);
	}
	const [coverage] = session.report.qaEngine.selectedCoverage;
	assert.equal(coverage.status, 'Limited');
	assert.equal(coverage.gap, true);
	assert.deepEqual(coverage.checkIds, pages.map(item => item.id));
	assert.match(pages[1].title, /#\/offers/);
	assert.equal(session.hybrid.planning, undefined, 'no approved catalog features, so no planner proposal');
	assert.equal(models.seen.ranking, 0);
	assert.deepEqual(writes, []);
});
