import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSqaTestServer, launchSqaTestBrowser } from '../../../scripts/sqa-test-runtime.mjs';
import { startBusinessOutcomeNotebook, startBusinessOutcomeTaskBoard } from '../../../scripts/fixtures/business-outcome-notebook.mjs';
import { startFieldNotes } from '../../../scripts/fixtures/field-notes.mjs';
import { notebookCase, taskCase } from './businessOutcomeCase.js';

const buildSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();

async function json(url, status, data) {
	const response = await fetch(url, data === undefined ? {} : {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
	});
	const body = await response.json();
	assert.equal(response.status, status, JSON.stringify(body));
	return body;
}

async function completed(url) {
	const deadline = Date.now() + 25000;
	while (Date.now() < deadline) {
		const result = await json(url, 200);
		if (['done', 'error', 'interrupted', 'awaiting_input'].includes(result.status)) {
			assert.equal(result.status, 'done', JSON.stringify(result.messages?.slice(-3)));
			return result;
		}
		await new Promise(resolve => setTimeout(resolve, 150));
	}
	assert.fail('BO-001 run did not complete.');
}

async function launchFromDashboard(browser, base, target, input) {
	const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(15000);
	await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
	try {
		await page.goto(base + '/#/runs/new');
		await page.locator('#qa-target-url').fill(target);
		await page.locator('#qa-player-profile').selectOption('focused');
		await page.locator('#nav-test-cases').click();
		await page.locator('#tc-tbody tr').filter({ hasText: input.testCaseId }).getByRole('button', { name: 'Run', exact: true }).click();
		await page.locator('#qa-selected-case').filter({ hasText: input.testCaseId }).waitFor();
		await page.locator('.qa-launch-options summary').click();
		await page.locator('#qa-account-username').fill(input.testAccount.username);
		await page.locator('#qa-account-password').fill(input.testAccount.password);
		await page.locator('#qa-account-login-url').fill(input.testAccount.loginUrl);
		await page.locator('#qa-account-consent').check();
		await page.locator('#qa-allow-test-writes').check();
		await page.locator('#journey-next').click();
		assert.deepEqual(await page.locator('input[name="qa-test"]:checked').evaluateAll(inputs => inputs.map(input => input.value)), ['forms']);
		await page.locator('#journey-next').click();
		const [created, kickoff] = await Promise.all([
			page.waitForResponse(r => r.url() === base + '/api/sessions' && r.request().method() === 'POST'),
			page.waitForResponse(r => r.url().startsWith(base + '/api/sessions/') && r.url().endsWith('/message') && r.request().method() === 'POST'),
			page.locator('#qa-submit').click()
		]);
		assert.equal(created.status(), 201, await created.text());
		const session = await created.json();
		assert.equal(kickoff.url(), base + '/api/sessions/' + session.id + '/message');
		assert.equal(kickoff.status(), 200, await kickoff.text());
		return session;
	} finally {
		await page.close();
	}
}

async function verifyPlayerEvidence(t, fixture = {
	name: 'bo-player', loginPath: '/login', definition: notebookCase, start: startBusinessOutcomeNotebook, verifyRecovery: true
}) {
	const taskBoard = fixture.definition === taskCase;
	const archive = process.env.QASE_BO_PLAYER_OUTPUT;
	if (archive) await mkdir(archive, { recursive: true });
	const root = await mkdtemp(join(archive || tmpdir(), fixture.name + '-'));
	if (!archive) t.after(() => rm(root, { recursive: true, force: true }));
	let modelCalls = 0;
	const model = createServer((request, response) => {
		modelCalls++;
		response.writeHead(500).end();
	});
	await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
	const modelUrl = 'http://127.0.0.1:' + model.address().port;
	const browser = await launchSqaTestBrowser('chromium');
	t.after(() => browser.close());
	for (const variant of ['healthy', 'missing']) {
		await t.test(variant, async t => {
			let lost = false;
			const app = await fixture.start({ variant, afterStore: () => lost ? 'drop' : undefined });
			t.after(() => app.close());
			const dir = join(root, variant);
			const runtime = await createSqaTestServer(dir, { env: {
				QASE_QA_ENGINE: 'player', QASE_REPLAY: 'true', QASE_PLAYER_PLANNER: 'assisted',
				QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
				QASE_BO001_NOTEBOOK_URL: app.url, QASE_BO001_BUILD_SHA: buildSha,
				QASE_BO001_TASK_URL: taskBoard ? app.url : '',
				QASE_API_KEY: 'fixture-key', QASE_PROVIDER: 'custom', QASE_MODEL: 'fixture-model',
				QASE_BASE_URL: modelUrl, QASE_REASONER_BASE_URL: modelUrl, QASE_JEV_BASE_URL: modelUrl,
				QASE_REASONER_VISION: 'false'
			} });
			t.after(() => runtime.stop());
			await runtime.start();
			const base = runtime.base;
			const record = await json(base + '/api/test-cases', 201, {
				...fixture.definition, environmentIds: ['ENV-MAC-MACIMAC24-M1-VENTURA-CHR-151']
			});
			const { email, password } = app.accounts[0];
			const input = {
				testCaseId: record.caseNumber, qaPlayerProfile: 'focused', selectedTests: ['forms'],
				allowTestWrites: true, testAccount: { authorized: true, username: email, password,
					loginUrl: new URL(fixture.loginPath, app.url).href, expectedUrl: app.url }
			};
			await json(base + '/api/sessions', 422, { ...input, allowTestWrites: false });
			await json(base + '/api/sessions', 422, { ...input, selectedTests: ['forms', 'navigation'] });
			if (fixture.loginPath !== '/login') {
				await json(base + '/api/sessions', 422, { ...input, testAccount: {
					...input.testAccount, loginUrl: new URL('/login', app.url).href
				} });
			}
			if (taskBoard) {
				const notebook = await json(base + '/api/test-cases', 201, notebookCase);
				await json(base + '/api/sessions', 422, { ...input, testCaseId: notebook.caseNumber });
			}
			assert.deepEqual(app.getWriteSnapshot(), { attempts: [], records: [] });

			let launched;
			if (!fixture.verifyRecovery || variant === 'healthy') {
				launched = await launchFromDashboard(browser, base, app.url, input);
			} else {
				launched = await json(base + '/api/sessions', 201, input);
				const url = base + '/api/sessions/' + launched.id;
				await json(url + '/message', 400, { text: new URL('/wrong', app.url).href });
				await json(url + '/message', 200, { text: app.url });
			}
			const sessionUrl = base + '/api/sessions/' + launched.id;
			const result = await completed(sessionUrl);
			const healthy = variant === 'healthy';
			assert.equal(result.report.verdict, healthy ? 'pass' : 'fail');
			assert.equal(result.report.engine.replayEnabled, false);
			assert.equal(result.report.engine.replayed, 0);
			assert.deepEqual(result.runtimeFacts.viewport, result.report.engine.views[0].viewport);
			assert.equal(result.runtimeFacts.launchedEngineId, 'chromium');
			const [scenario] = result.report.qaEngine.plan.scenarios;
			assert.equal(result.report.qaEngine.plan.scenarios.length, 1);
			assert.equal(scenario.unit, 'reviewed_case');
			const check = scenario.reviewedCase;
			assert.equal(check.title, fixture.definition.title);
			const { decision, facts, records } = check.businessOutcome;
			assert.equal(decision.reason, healthy ? 'persisted_once' : 'missing_after_refresh');
			assert.equal(facts.identity.runId, launched.id);
			assert.equal(facts.identity.buildSha, buildSha);
			assert.equal(facts.submission.status, 201);
			assert.equal(facts.submission.reference, 'R1');
			assert.deepEqual(facts.receipt, { reference: 'R1', fresh: true, visible: true, evidenceId: facts.receipt.evidenceId });
			assert.deepEqual(facts.afterSave.rows, [{ reference: 'R1', label: facts.label }]);
			assert.equal(facts.afterReload.rows.length, healthy ? 1 : 0);
			if (healthy) assert.deepEqual(facts.afterReload.rows, facts.afterSave.rows);
			assert.equal(facts.afterReload.account, facts.before.account);
			assert.notEqual(facts.afterReload.documentId, facts.afterSave.documentId);
			assert.deepEqual(check.businessOutcome.navigation, { method: 'GET', status: 200, issue: null });
			assert.equal(check.steps.at(-1).state, healthy ? 'passed' : 'failed');
			const findings = result.findings ?? [];
			assert.equal(result.report.findings, healthy ? 0 : 1);
			assert.equal(findings.length, healthy ? 0 : 1);
			const finding = findings[0];
			if (finding) {
				assert.equal(finding.detector, 'business_outcome.bo001');
				assert.equal(finding.title, 'BO-001 · Saved ' + (taskBoard ? 'task' : 'note') + ' is missing after refresh');
				assert.deepEqual(finding.scenarioIds, [scenario.id]);
				assert.equal(finding.actual, decision.observed);
				assert.deepEqual(finding.evidenceRefs.map(ref => ref.artifactId), [
					check.steps.find(step => step.id === 'BO-001:receipt').artifactId,
					check.steps.at(-1).artifactId
				]);
			}
			assert.equal(app.getWriteSnapshot().attempts.length, 1);
			assert.equal(app.getWriteSnapshot().records.length, 1);
			assert.equal(app.getWriteSnapshot().records[0].title, facts.label);
			const writes = app.getWriteSnapshot();
			if (fixture.createPath === '/api/field-notes') assert.deepEqual(writes.attempts, [{ path: fixture.createPath, account: 'A' }]);
			if (taskBoard) {
				assert.equal(facts.label, 'Task ' + launched.id);
				assert.equal(check.recordType, 'task');
				assert.deepEqual(check.steps.map(step => step.label), taskCase.steps);
				assert.deepEqual(writes.attempts, [{ account: 'A', status: 201, reference: writes.records[0].id, path: fixture.createPath }]);
				assert.equal(writes.records[0].account, 'A');
				assert.equal(writes.records[0].status, 'open');
			}
			const reservation = await readFile(join(dir, '.qase/business-outcomes', launched.id, 'reservation.json'), 'utf8');
			assert.equal(JSON.parse(reservation).state, 'reserved');
			const original = JSON.stringify(result);
			for (const privateValue of [email, password, app.getWriteSnapshot().records[0].id]) {
				assert.ok(!original.includes(privateValue), 'Saved Player result contains private data');
			}
			for (const record of records.filter(item => item.artifactId)) {
				const image = await fetch(sessionUrl + '/artifacts/' + record.artifactId);
				assert.equal(image.status, 200);
				assert.match(image.headers.get('content-type'), /^image\/png/);
				assert.ok((await image.arrayBuffer()).byteLength > 8);
			}
			await runtime.stop();
			await runtime.start();
			const restored = await json(sessionUrl, 200);
			assert.deepEqual(restored.report, result.report);
			assert.deepEqual(restored.findings, findings);
			if (finding) {
				const detail = await json(sessionUrl + '/findings/' + finding.id, 200);
				assert.deepEqual(detail.finding.evidenceRefs, finding.evidenceRefs);
			}
			const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
			try {
				await page.goto(base + '/#/runs/' + launched.id + '/results');
				await page.reload();
				const row = page.locator('#pane-report.is-active [data-case-step="BO-001:afterReload"]');
				await row.waitFor({ timeout: 15000 });
				assert.equal(await row.getAttribute('data-state'), healthy ? 'passed' : 'failed');
				const href = await row.getByRole('link', { name: 'View step screenshot' }).getAttribute('href');
				assert.equal(href, '/api/sessions/' + launched.id + '/artifacts/' + check.steps.at(-1).artifactId);
				const screenshot = await page.request.get(base + href);
				assert.equal(screenshot.status(), 200);
				assert.match(screenshot.headers()['content-type'], /^image\/png/);
				const coverage = page.locator('#pane-report.is-active .rs-selections').filter({ has: page.locator('[data-test-id="forms"]') });
				assert.doesNotMatch(await coverage.locator('summary').first().innerText(), /incomplete/);
				await coverage.locator('summary').first().click();
				assert.match(await coverage.locator('[data-test-id="forms"]').innerText(), /Forms — Executed/);
				if (finding) {
					const resultRow = page.locator('#pane-report.is-active .rs-row[data-check-id="' + scenario.id + '"]');
					await resultRow.waitFor();
					assert.match(await resultRow.innerText(), /1 issue/);
					const resultPane = page.locator('#pane-report.is-active');
					for (const ref of finding.evidenceRefs) {
						assert.equal(await resultPane.getByRole('link', { name: ref.ref, exact: true }).getAttribute('href'),
							'/api/sessions/' + launched.id + '/artifacts/' + ref.artifactId);
					}
				}
				const reconciliation = page.locator('#pane-report.is-active .qe-card').filter({ hasText: 'Plan ↔ Results reconciliation' });
				assert.match(await reconciliation.innerText(), healthy ? /1 Passed/ : /1 Failed/);
				assert.match(await reconciliation.innerText(), healthy ? /Findings: 0/ : /Findings: 1/);
				await page.locator('#tab-plan').click();
				const planRow = page.locator('#pane-plan.is-active .qx-row[data-check-id="' + scenario.id + '"]');
				assert.equal(await planRow.getAttribute('data-state'), scenario.state);
				assert.equal(await planRow.locator('[data-case-step="BO-001:afterReload"] a').getAttribute('href'), href);
				await page.locator('#tab-findings').click();
				const cards = page.locator('#pane-findings.is-active article.finding[data-finding-id]');
				assert.equal(await cards.count(), findings.length);
				if (finding) {
					const card = cards.filter({ hasText: finding.title });
					await card.locator('.finding-head').click();
					for (const ref of finding.evidenceRefs) {
						const link = card.getByRole('link', { name: ref.ref, exact: true });
						const evidenceUrl = await link.getAttribute('href');
						assert.equal(evidenceUrl, '/api/sessions/' + launched.id + '/artifacts/' + ref.artifactId);
						const [image] = await Promise.all([page.waitForEvent('popup'), link.click()]);
						try {
							await image.waitForURL(base + evidenceUrl);
							await image.waitForFunction(() => document.images[0]?.naturalWidth > 0);
						} finally {
							await image.close();
						}
					}
					if (archive) await page.screenshot({ path: join(dir, 'findings.png') });
				}
				if (archive) {
					await page.locator('#tab-report').click();
					await row.scrollIntoViewIfNeeded();
					await page.screenshot({ path: join(dir, 'results.png') });
				}
			} finally {
				await page.close();
			}
			assert.deepEqual(app.getWriteSnapshot(), writes);
			t.diagnostic(JSON.stringify({ target: app.url, runId: launched.id, verdict: result.report.verdict,
				reason: decision.reason, saveStatus: facts.submission.status, reference: facts.submission.reference,
				reloadMatches: facts.afterReload.rows.length, createRequests: writes.attempts.length, writes: writes.records.length,
				evidence: records.filter(item => item.artifactId).map(({ step, artifactId }) => ({ step, artifactId })),
				modelCalls }));
			if (!fixture.verifyRecovery || !healthy) return;
			lost = true;
			const second = await json(base + '/api/sessions', 201, input);
			await json(base + '/api/sessions/' + second.id + '/message', 200, { text: app.url });
			const interrupted = await completed(base + '/api/sessions/' + second.id);
			const outcome = interrupted.report.qaEngine.plan.scenarios[0].reviewedCase.businessOutcome;
			assert.equal(interrupted.report.verdict, 'partial');
			assert.deepEqual(interrupted.findings ?? [], []);
			assert.equal(outcome.decision.reason, 'submission_unverified');
			assert.equal(outcome.facts.submission.createRequests, 1);
			assert.equal(app.getWriteSnapshot().attempts.length, 2);
			assert.equal(app.getWriteSnapshot().records.length, 2);

			const reserved = await json(base + '/api/sessions', 201, input);
			await mkdir(join(dir, '.qase/business-outcomes', reserved.id));
			await json(base + '/api/sessions/' + reserved.id + '/message', 200, { text: app.url });
			const resumed = await completed(base + '/api/sessions/' + reserved.id);
			assert.equal(resumed.report.verdict, 'partial');
			assert.match(resumed.report.summary, /already reserved a save/);
			assert.equal(app.getWriteSnapshot().attempts.length, 2);
			assert.equal(app.getWriteSnapshot().records.length, 2);
		});
	}
	assert.equal(modelCalls, 0);
}

test('reviewed BO-001 runs through the Player and persists verifiable Results evidence', { timeout: 200000 }, t =>
	verifyPlayerEvidence(t));
test('reviewed BO-001 verifies save and reload on Field Notes staging through the normal launcher', { timeout: 200000 }, t =>
	verifyPlayerEvidence(t, { name: 'bo-field-notes', loginPath: '/account/sign-in', createPath: '/api/field-notes',
		definition: notebookCase, start: ({ variant }) => startFieldNotes({ staging: variant }) }));
test('reviewed BO-001 verifies an authorized Task Board save and reload through the normal launcher', { timeout: 200000 }, t =>
	verifyPlayerEvidence(t, { name: 'bo-task-board', loginPath: '/team/sign-in', createPath: '/api/project-tasks',
		definition: taskCase, start: startBusinessOutcomeTaskBoard }));
