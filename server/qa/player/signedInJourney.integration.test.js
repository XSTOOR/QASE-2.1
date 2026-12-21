import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSqaTestServer, launchSqaTestBrowser } from '../../../scripts/sqa-test-runtime.mjs';
import { peakOverlap } from './signedInJourney.js';

const sizes = { desktop: [1440, 900], tablet: [820, 1180], mobile: [390, 844] };
const views = ['chromium', 'firefox'].flatMap(engine => Object.keys(sizes).map(size => ({ engine, size })));
const steps = [
	{ id: 'orders', label: 'Orders', section: 'navigation', expected: '/orders/', heading: 'Your orders' },
	{ id: 'order-details', label: 'Order details', section: 'main', expected: '/orders/details/', heading: 'Order details' }
];

async function signedInFixture(t, replayEnabled, synchronizeFirstJourney = false) {
	const directory = await mkdtemp(path.join(tmpdir(), 'qase-signed-in-views-'));
	const username = 'fixture-' + randomUUID() + '@example.test';
	const alternateUsername = 'alternate-' + randomUUID() + '@example.test';
	const password = randomUUID();
	const cookies = new Map();
	const events = [];
	const writes = [];
	const firstJourneyRequests = new Map(steps.map(step => [step.expected, {
		arrivals: new Set(),
		ready: Promise.withResolvers()
	}]));
	let variant = 'dismissible';
	let detailsHeading = 'Order details';
	const html = (heading, body, title = heading) => `<!doctype html><html lang="en"><head><title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main><h1>${heading}</h1>${body}</main></body></html>`;
	const server = createServer(async (request, response) => {
		const send = (status, body, headers = {}) => response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(body);
		if (request.method === 'POST' && request.url === '/login/') {
			let input = '';
			for await (const chunk of request) input += chunk;
			const data = new URLSearchParams(input);
			if (![username, alternateUsername].includes(data.get('email')) || data.get('password') !== password) return send(403, html('Sign in rejected', ''));
			const token = randomUUID();
			cookies.set(token, cookies.size + 1);
			return send(303, '', { Location: '/workspace/', 'Set-Cookie': `qatest=${token}; HttpOnly; SameSite=Lax; Path=/` });
		}
		if (!['GET', 'HEAD'].includes(request.method)) {
			writes.push(request.url);
			return send(405, '');
		}
		if (request.url === '/login/') {
			return send(200, html('Sign in', '<form method="post" action="/login/"><label>Email <input type="email" name="email" required></label><label>Password <input name="password" type="password" required></label><button type="submit">Sign in</button></form>'));
		}
		if (!['/workspace/', '/orders/', '/orders/details/'].includes(request.url)) return send(404, '');
		const id = cookies.get(request.headers.cookie?.match(/(?:^|; )qatest=([^;]+)/)?.[1]);
		if (!id) return send(302, '', { Location: '/login/' });
		const event = { mode: variant, id, path: request.url, startedAt: Date.now() };
		events.push(event);
		const group = synchronizeFirstJourney && variant === 'dismissible' && firstJourneyRequests.get(request.url);
		if (group) {
			group.arrivals.add(id);
			if (group.arrivals.size === views.length) group.ready.resolve();
			// Keep real requests in flight while the independently launched browsers reach the same step.
			await Promise.race([group.ready.promise, delay(5000, undefined, { ref: false })]);
			await delay(5);
		} else if (request.url !== '/workspace/') {
			await delay(750);
		}
		event.endedAt = Date.now();
		if (request.url === '/orders/details/') return send(200, html(detailsHeading, '<p>Fixture receipt is available.</p>', 'Order details'));
		if (request.url === '/orders/') return send(200, html('Your orders', '<a href="/orders/details/">Order details</a>'));
		const popup = request.headers['user-agent']?.includes('Firefox/') ? `<script>
			if (innerWidth === 1440) {
				const dialog = document.createElement('dialog');
			dialog.innerHTML = '<p>Workspace announcement</p>${variant !== 'blocked' ? '<form method="dialog"><button type="submit">Close</button></form>' : ''}';
				${variant === 'blocked' ? "dialog.addEventListener('cancel', event => event.preventDefault());" : ''}
				document.body.append(dialog);
				dialog.showModal();
			}
		</script>` : '';
		return send(200, html('Signed-in workspace', '<nav aria-label="Workspace"><a href="/orders/">Orders</a></nav>' + popup));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
	const origin = `http://127.0.0.1:${server.address().port}`;
	const targetUrl = origin + '/workspace/';
	const runtime = await createSqaTestServer(directory, { env: {
		QASE_QA_ENGINE: 'player', QASE_REPLAY: String(replayEnabled), QASE_QA_JEV: 'false', QASE_QA_REASONER: 'false'
	} });
	t.after(() => runtime.stop());
	await runtime.start();
	const request = async (route, body) => {
		const response = await fetch(runtime.base + route, body === undefined ? {} : {
			method: 'POST', headers: { 'Content-Type': 'application/json', Origin: runtime.base }, body: JSON.stringify(body)
		});
		assert.ok(response.ok, `${route} HTTP ${response.status}: ${response.ok ? '' : await response.text()}`);
		return response.json();
	};

	const ids = new Set();
	async function launchFromDashboard() {
		const browser = await launchSqaTestBrowser('chromium');
		try {
			const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
			page.setDefaultTimeout(15000);
			await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
			const posts = [];
			page.on('request', request => {
				if (request.method() === 'POST' && request.url() === runtime.base + '/api/sessions') posts.push(request);
			});
			await page.goto(runtime.base + '/#/runs/new');
			await page.fill('#qa-target-url', targetUrl);
			await page.locator('.qa-launch-options > summary').click();
			await page.check('#qa-six');
			await page.uncheck('#qa-six');
			assert.ok(await page.locator('#qa-goal').isVisible());
			assert.ok(await page.locator('#qa-six-heading').isDisabled());
			await page.check('#qa-six');
			await page.fill('#qa-account-username', username);
			await page.fill('#qa-account-password', password);
			await page.fill('#qa-account-login-url', origin + '/login/');
			await page.click('#journey-next');
			assert.ok(await page.locator('#qa-account-consent').isVisible(), 'authorization required');
			await page.check('#qa-account-consent');
			await page.fill('#qa-account-login-url', 'https://other.example/login');
			await page.click('#journey-next');
			assert.ok(await page.locator('#qa-account-login-url:invalid').count());
			await page.fill('#qa-account-login-url', origin + '/login/');
			await page.click('#journey-next');
			await page.fill('#qa-six-heading', 'Signed-in workspace');
			for (const [index, step] of steps.entries()) {
				if (index) await page.click('#qa-six-add');
				const row = page.locator('.qa-six-step').nth(index);
				await row.locator('select').selectOption(step.section);
				for (const key of ['label', 'expected', 'heading']) await row.locator('[data-step="' + key + '"]').fill(step[key]);
			}
			await page.locator('.qa-six-step').last().locator('[data-step="expected"]').fill('https://other.example/unsafe');
			await page.click('#journey-next');
			assert.ok(await page.locator('#qa-six-editor input:invalid').count());
			await page.locator('.qa-six-step').last().locator('[data-step="expected"]').fill(steps[1].expected);
			await page.locator('#qa-six-editor').screenshot({ path: path.join(directory, 'steps.png') });
			await page.click('#journey-next');
			await page.locator('#journey-review-goal').waitFor();
			assert.match(await page.textContent('#journey-review-devices'), /Chromium and Firefox.*Desktop.*tablet.*mobile/);
			assert.match(await page.textContent('#journey-review-checks'), /Replay off/);
			assert.match(await page.textContent('#journey-review-goal'), /Order details/);
			assert.equal(posts.length, 0);
			await page.screenshot({ path: path.join(directory, 'review.png') });
			const [response] = await Promise.all([
				page.waitForResponse(res => res.url() === runtime.base + '/api/sessions' && res.request().method() === 'POST'),
				page.click('#qa-submit')
			]);
			assert.equal(response.status(), 201, response.ok() ? '' : await response.text());
			const created = await response.json();
			const body = response.request().postDataJSON();
			assert.deepEqual(body.qaViews, views);
			assert.equal(body.qaSignedInJourney.replay, false);
			assert.deepEqual(body.qaSignedInJourney.steps, steps.map((step, index) => ({ ...step, id: 'step-' + (index + 1) })));
			assert.deepEqual(body.selectedTests, ['navigation']);
			assert.equal(body.environmentId, undefined);
			assert.ok(!body.allowTestWrites);
			await page.waitForFunction(() => document.getElementById('qa-account-password').value === '');
			assert.equal(posts.length, 1);
			return created;
		} finally { await browser.close(); }
	}

	async function run(selected, replayFromRunId, account = username) {
		const created = await request('/api/sessions', { targetUrl, engine: 'chromium', selectedTests: ['navigation'], qaViews: selected,
			testAccount: { username: account, password, authorized: true, loginUrl: origin + '/login/', expectedUrl: targetUrl },
			qaSignedInJourney: { startHeading: 'Signed-in workspace', steps, replayFromRunId } });
		await request(`/api/sessions/${created.id}/message`, { text: `Test the approved signed-in journey on ${targetUrl}` });
		return verify(created.id, selected, replayEnabled);
	}

	async function verify(runId, selected, expectedReplay) {
		const route = `/api/sessions/${runId}`;
		let result;
		const deadline = Date.now() + 95_000;
		do {
			await delay(350);
			result = await request(route);
		} while (Date.now() < deadline && !['done', 'error', 'interrupted', 'awaiting_input'].includes(result.status));
		assert.equal(result.status, 'done', JSON.stringify(result.hybrid?.phases));
		assert.equal(result.report.engine.replayEnabled, expectedReplay);
		assert.ok([username, alternateUsername, password].every(secret => !JSON.stringify(result).includes(secret)));
		const matrix = result.report.qaEngine.signedInJourney;
		assert.equal(matrix.views.length, selected.length);
		const { artifacts } = await request(route + '/artifacts');
		for (const [i, view] of matrix.views.entries()) {
			const requested = selected[i];
			assert.equal(view.runtime?.engine, requested.engine, JSON.stringify(view));
			assert.ok(view.runtime.version);
			const [width, height] = sizes[requested.size];
			assert.deepEqual(view.runtime.viewport, { width, height });
			assert.equal(view.signIn?.verified, true);
			assert.equal(view.signIn.heading, 'Signed-in workspace');
			assert.ok(view.queuedAt <= view.startedAt && view.startedAt <= view.signIn.at && view.signIn.at <= view.endedAt);
			const fresh = view.actions.filter(action => action.state !== 'not_executed' && !action.reusedFrom);
			for (const [stepId, artifactId] of [['signin', view.signIn.artifactId], ...fresh.map(a => [a.stepId, a.artifactId])]) {
				assert.ok(artifactId && !ids.has(artifactId), 'each view and action has its own screenshot');
				ids.add(artifactId);
				const artifact = artifacts.find(item => item.artifactId === artifactId);
				assert.equal(artifact?.checkId, `${view.id}:${stepId}`);
				assert.equal(artifact.executionId, view.id);
				assert.equal(artifact.launchedEngine, requested.engine);
				assert.deepEqual(artifact.viewport, { width, height });
				const response = await fetch(runtime.base + route + '/artifacts/' + artifactId);
				assert.equal(response.status, 200);
				assert.match(response.headers.get('content-type'), /^image\//);
				assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), artifact.integrity.sha256);
			}
		}
		return { id: runId, matrix, verdict: result.report.verdict, artifacts, replayed: result.report.engine.replayed };
	}

	async function assertNoWritesOrSecrets() {
		assert.equal(writes.length, 0, 'the fixture received no writes apart from the authorized sign-ins');
		const store = await readFile(path.join(directory, '.qase', 'sessions.json'), 'utf8');
		assert.ok([username, alternateUsername, password].every(secret => !store.includes(secret)));
	}
	function change(mode, heading = 'Order details') {
		variant = mode;
		detailsHeading = heading;
	}
	const launch = async () => verify((await launchFromDashboard()).id, views, false);
	return { directory, runtime, run, launch, change, events, cookies, alternateUsername, assertNoWritesOrSecrets };
}

test('the same signed-in journey has independent evidence in six views with replay off', { timeout: 240_000 }, async t => {
	const { directory, runtime, run, launch, change, events, cookies, assertNoWritesOrSecrets } = await signedInFixture(t, false, true);
	const all = await launch();
	assert.equal(all.verdict, 'pass', JSON.stringify(all.matrix.views));
	assert.equal(all.replayed, 0);
	assert.equal(all.matrix.peakConcurrentActions, 6);
	assert.equal(cookies.size, 6, 'six browsers obtained independent sessions');
	assert.equal(all.matrix.views.filter(view => view.actions[0].recoveredDialog).length, 1);
	for (const view of all.matrix.views) {
		assert.equal(view.state, 'passed');
		assert.deepEqual(view.actions.map(action => [action.stepId, action.actual, action.heading]),
			steps.map((step, index) => ['step-' + (index + 1), step.expected, step.heading]));
		assert.ok(view.actions.every(action => action.startedAt >= view.signIn.at && action.endedAt > action.startedAt));
	}
	for (const step of steps) {
		const observed = events.filter(event => event.mode === 'dismissible' && event.path === step.expected);
		assert.equal(observed.length, 6, 'the server saw each action exactly once per view');
		assert.equal(new Set(observed.map(event => event.id)).size, 6);
		assert.equal(peakOverlap(observed), 6, 'all six real requests overlapped');
	}

	const ui = await launchSqaTestBrowser('chromium');
	try {
		const page = await ui.newPage({ viewport: { width: 1440, height: 1000 } });
		await page.goto(runtime.base + '/#/runs/' + all.id + '/results');
		await page.reload();
		const results = page.locator('#pane-report.is-active');
		const journey = results.locator('.qx-scenarios').filter({ has: page.getByRole('heading', { name: 'Signed-in journey', exact: true }) });
		const signIns = journey.getByText('Sign-in verified · Signed-in workspace', { exact: false });
		await signIns.first().waitFor({ timeout: 15000 });
		assert.equal(await signIns.count(), 6);
		for (const engine of ['Chromium', 'Firefox']) {
			assert.equal(await journey.locator('.qx-row-title').filter({ hasText: engine }).count(), 3);
		}
		const navigation = results.locator('.rs-selection[data-test-id="navigation"]');
		assert.match(await navigation.textContent(), /Navigation — Executed.*6 of 6 checks/);
		const links = journey.getByRole('link', { name: 'View screenshot', exact: true });
		assert.deepEqual(await links.evaluateAll(items => items.map(item => item.getAttribute('href')).sort()),
			all.artifacts.map(artifact => `/api/sessions/${all.id}/artifacts/${artifact.artifactId}`).sort());
		await journey.locator('.qx-list').evaluate(list => { list.style.maxHeight = 'none'; list.style.overflow = 'visible'; });
		await journey.screenshot({ path: path.join(directory, 'results.png') });
	} finally { await ui.close(); }

	change('blocked');
	const isolated = await run([{ engine: 'firefox', size: 'desktop' }, { engine: 'chromium', size: 'desktop' }]);
	assert.equal(isolated.verdict, 'partial');
	assert.deepEqual(isolated.matrix.views.map(view => [view.state, view.actions.map(action => action.state)]),
		[['blocked', ['blocked', 'not_executed']], ['passed', ['passed', 'passed']]]);
	await assertNoWritesOrSecrets();
	const verification = { directory, run: all, blockedRun: isolated, fixtureEvents: events };
	await writeFile(path.join(directory, 'verification.json'), JSON.stringify(verification, null, 2));
	console.log(JSON.stringify({ directory, runId: all.id, blockedRunId: isolated.id, peak: all.matrix.peakConcurrentActions, artifacts: all.artifacts.length }));
});

test('signed-in replay reuses unchanged step evidence and freshly checks a changed heading in all six views',
	{ timeout: 300_000 }, async t => {
		const { directory, runtime, run, change, events, cookies, alternateUsername, assertNoWritesOrSecrets } = await signedInFixture(t, true);
		const baseline = await run(views);
		assert.equal(baseline.verdict, 'pass', JSON.stringify(baseline.matrix.views));
		assert.equal(baseline.replayed, 0);
		assert.equal(baseline.artifacts.length, 18);
		assert.ok(baseline.matrix.views.every(view => view.actions.every(action => action.verification === 'fresh' && action.fingerprint)));

		await runtime.stop();
		await runtime.start();
		change('unchanged');
		const unchanged = await run(views, baseline.id);
		assert.equal(unchanged.verdict, 'pass');
		assert.equal(unchanged.replayed, 12, JSON.stringify(unchanged.matrix.views));
		assert.equal(unchanged.artifacts.length, 6, 'fresh sign-in evidence in every view');

		change('changed', 'Payment failed');
		const changed = await run(views, baseline.id);
		assert.equal(changed.verdict, 'fail');
		assert.equal(changed.replayed, 6);
		assert.equal(changed.artifacts.length, 12, 'fresh sign-in and failure evidence in every view');
		assert.equal(cookies.size, 18, 'all runs established fresh, independent sessions');
		for (const [i, current] of unchanged.matrix.views.entries()) {
			const original = baseline.matrix.views[i];
			const changedView = changed.matrix.views[i];
			for (const [j, action] of current.actions.entries()) {
				assert.deepEqual(action.reusedFrom, { runId: baseline.id, viewId: original.id, artifactId: original.actions[j].artifactId });
				assert.equal(action.verification, 'reused');
				assert.equal(action.artifactId, undefined);
			}
			assert.deepEqual(changedView.actions[0].reusedFrom, current.actions[0].reusedFrom);
			const failure = changedView.actions[1];
			assert.equal(changedView.state, 'failed');
			assert.equal(failure.state, 'failed');
			assert.equal(failure.verification, 'fresh');
			assert.equal(failure.expectedHeading, 'Order details');
			assert.equal(failure.observedHeading, 'Payment failed');
			assert.equal(failure.reusedFrom, undefined);
		}
		for (const mode of ['dismissible', 'unchanged', 'changed']) {
			for (const step of steps) {
				const visits = events.filter(event => event.mode === mode && event.path === step.expected);
				assert.equal(visits.length, 6, 'replay observes each current destination once in every view');
				assert.equal(new Set(visits.map(visit => visit.id)).size, 6);
			}
		}
		change('another-account');
		const otherAccount = await run([views[0]], baseline.id, alternateUsername);
		assert.equal(otherAccount.verdict, 'pass');
		assert.equal(otherAccount.replayed, 0, 'matching page evidence from a different account is ineligible');
		assert.equal(otherAccount.artifacts.length, 3);

		const ui = await launchSqaTestBrowser('chromium');
		try {
			const page = await ui.newPage({ viewport: { width: 1440, height: 1000 } });
			for (const result of [unchanged, changed]) {
				await page.goto(runtime.base + '/#/runs/' + result.id + '/results');
				await page.reload();
				const journey = page.locator('#pane-report.is-active .qx-scenarios')
					.filter({ has: page.getByRole('heading', { name: 'Signed-in journey', exact: true }) });
				await journey.getByRole('heading').waitFor();
				const previous = journey.getByRole('link', { name: 'View previous screenshot' });
				const expected = result.matrix.views.flatMap(view => view.actions.filter(action => action.reusedFrom)
					.map(action => `/api/sessions/${baseline.id}/artifacts/${action.reusedFrom.artifactId}`));
				assert.deepEqual(await previous.evaluateAll(items => items.map(link => link.getAttribute('href')).sort()), expected.sort());
				const fresh = journey.getByRole('link', { name: 'View screenshot', exact: true });
				assert.deepEqual(await fresh.evaluateAll(items => items.map(link => link.getAttribute('href')).sort()),
					result.artifacts.map(artifact => `/api/sessions/${result.id}/artifacts/${artifact.artifactId}`).sort());
				if (result === changed) assert.equal(await journey.getByText(/Observed “Payment failed” · Fresh check/).count(), 6);
				const [original] = await Promise.all([page.waitForEvent('popup'), previous.first().click()]);
				await original.waitForLoadState();
				assert.ok(expected.some(href => original.url() === runtime.base + href));
				await original.close();
				await journey.screenshot({ path: path.join(directory, result === unchanged ? 'unchanged.png' : 'changed.png') });
			}
		} finally { await ui.close(); }
		await assertNoWritesOrSecrets();
		await writeFile(path.join(directory, 'replay-verification.json'), JSON.stringify({ baseline, unchanged, changed, otherAccount, fixtureEvents: events }, null, 2));
		console.log(JSON.stringify({ directory, baselineId: baseline.id, unchangedId: unchanged.id, changedId: changed.id,
			reused: unchanged.replayed, reusedAfterHeadingChange: changed.replayed }));
	});
