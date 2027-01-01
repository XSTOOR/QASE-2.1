import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startBusinessOutcomeTaskBoard } from './fixtures/business-outcome-notebook.mjs';
import { createSqaTestServer, launchSqaTestBrowser } from './sqa-test-runtime.mjs';
import { taskCase } from '../server/qa/player/businessOutcomeCase.js';

const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
const output = resolve(process.argv[2] ?? '.qase/task-board-comparison');
const taskTitle = 'QASE Phase 7.3 test task';
const goal = `On Task Board, submit the empty form to observe validation without a write. Enter Task title "${taskTitle}", click Create task once and check HTTP 201 and its matching receipt. In account A, confirm exactly one row with that reference and title. Reload using GET and check the same row. Do not submit again.`;

const textContent = value => Array.isArray(value)
	? value.filter(part => part.type === 'text').map(part => part.text).join('\n') : String(value ?? '');

/** Route the actual adaptive tool loop without telling the model double the fixture variant. */
async function startModelDouble() {
	const calls = {};
	let taskActions = 0;
	let receiptSeen = false;
	const count = label => { calls[label] = (calls[label] ?? 0) + 1; };
	const server = createServer(async (request, response) => {
		try {
			assert.equal(request.url, '/v1/chat/completions');
			let bytes = '';
			for await (const chunk of request) bytes += chunk;
			const { messages, tools } = JSON.parse(bytes);
			const system = textContent(messages[0]?.content);
			let message = { content: '{}' };
			if (tools?.length) {
				const owner = textContent(messages[1]?.content).includes('Journey to test now (from the test plan): Complete this workflow exactly as the owner described it: ' + goal);
				count(owner ? 'taskAction' : 'otherAction');
				const observation = messages.filter(item => ['user', 'tool'].includes(item.role))
					.map(item => textContent(item.content)).findLast(value => value.includes('Interactive elements:')) ?? '';
				const button = /\b(e\d+) button "Create task"/.exec(observation)?.[1];
				const field = /\b(e\d+) [^"\r\n]*"Task title"/.exec(observation)?.[1];
				let name = 'finish';
				let args = { summary: 'No further action.' };
				if (owner && button && taskActions === 0) {
					name = 'click'; args = { ref: button, expect: 'Required input is flagged. No task is saved.' };
				} else if (owner && field && taskActions === 1) {
					name = 'type'; args = { ref: field, text: taskTitle, expect: 'The synthetic title is entered.' };
				} else if (owner && button && taskActions === 2) {
					name = 'click'; args = { ref: button, expect: 'One task is saved and the receipt appears.' };
				} else if (owner) {
					receiptSeen ||= /Task saved\. Reference [\w-]+/.test(observation);
					args = { summary: receiptSeen
						? 'A task receipt appeared. Read-only reload verification remains.'
						: 'Could not verify a task receipt.' };
				}
				if (owner && name !== 'finish') taskActions++;
				message = { content: null, tool_calls: [{ id: 'call-' + Object.values(calls).reduce((a, b) => a + b, 0),
					type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
			} else if (system.includes('Vision check. Reply with JSON only')) {
				count('visionCalibration');
				message.content = '{"digit":"7","background":"red"}';
			} else if (system.includes('You verify one QA workflow')) {
				count('reloadReview');
				assert.ok(messages.some(item => Array.isArray(item.content) &&
					item.content.some(part => part.type === 'image_url')));
				message.content = JSON.stringify({
					completed: receiptSeen, persisted: 'unknown',
					evidence: receiptSeen
						? 'The action trail showed a receipt. The model double leaves persistence unknown.'
						: 'The action trail did not establish a receipt.'
				});
			} else if (system.includes('You plan exploratory QA')) {
				count('planning');
				message.content = '{"journeys":[]}';
			} else if (system.includes('conclusion of a website QA report')) {
				count('summary');
				message.content = '{"summary":"Controlled comparison.","recommendations":[],"fixes":[]}';
			} else {
				count('other');
			}
			response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				choices: [{ message }], usage: { prompt_tokens: 100, completion_tokens: 30 }
			}));
		} catch (error) {
			count('error');
			response.writeHead(500).end();
			console.error('Model double request failed:', error.message);
		}
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return {
		base: 'http://127.0.0.1:' + server.address().port + '/v1',
		snapshot: () => ({ calls: { ...calls }, taskActions, receiptSeen }),
		close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })
	};
}

async function json(url, status, data) {
	const response = await fetch(url, data === undefined ? { signal: AbortSignal.timeout(10000) } : {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
	});
	assert.equal(response.status, status, `${new URL(url).pathname} returned a different status`);
	return response.json();
}

async function launch(page, base, target, account, predefined) {
	await page.goto(base + '/#/runs/new');
	await page.locator('#qa-target-url').fill(target);
	if (predefined) {
		const testCase = await json(base + '/api/test-cases', 201, {
			...taskCase, environmentIds: ['ENV-MAC-MACIMAC24-M1-VENTURA-CHR-151']
		});
		await page.locator('#qa-player-profile').selectOption('focused');
		await page.locator('#nav-test-cases').click();
		await page.locator('#tc-tbody tr').filter({ hasText: testCase.caseNumber }).getByRole('button', { name: 'Run', exact: true }).click();
		await page.locator('#qa-selected-case').filter({ hasText: testCase.caseNumber }).waitFor();
	} else {
		await page.locator('#qa-goal').fill(goal);
	}
	await page.locator('.qa-launch-options summary').click();
	await page.locator('#qa-account-username').fill(account.email);
	await page.locator('#qa-account-password').fill(account.password);
	await page.locator('#qa-account-login-url').fill(new URL('/team/sign-in', target).href);
	await page.locator('#qa-account-consent').check();
	await page.locator('#qa-allow-test-writes').check();
	await page.locator('#journey-next').click();
	if (!predefined) {
		const closed = page.locator('#qa-customize:not([open]) > summary');
		if (await closed.isVisible()) await closed.click();
		await page.locator('#qa-scope-deselect-all').click();
		await page.locator('input.qa-scope[value="forms"]').check();
		await page.locator('#qa-category-standard-toggle').uncheck();
		await page.locator('input[name="qa-test"][value="forms"]').check();
		assert.deepEqual(await page.locator('input.qa-scope:checked').evaluateAll(inputs => inputs.map(input => input.value)), ['forms']);
	}
	assert.deepEqual(await page.locator('input[name="qa-test"]:checked').evaluateAll(inputs => inputs.map(input => input.value)), ['forms']);
	await page.locator('#journey-next').click();
	const started = performance.now();
	const [created, kickoff] = await Promise.all([
		page.waitForResponse(r => r.url() === base + '/api/sessions' && r.request().method() === 'POST'),
		page.waitForResponse(r => r.url().startsWith(base + '/api/sessions/') && r.url().endsWith('/message') && r.request().method() === 'POST'),
		page.locator('#qa-submit').click()
	]);
	assert.equal(created.status(), 201, await created.text());
	assert.equal(kickoff.status(), 200, await kickoff.text());
	const { id } = await created.json();
	assert.equal(kickoff.url(), `${base}/api/sessions/${id}/message`);
	return { id, started };
}

async function complete(url) {
	const deadline = Date.now() + 300000;
	while (Date.now() < deadline) {
		const result = await json(url, 200);
		if (result.status === 'done') return result;
		if (['error', 'interrupted', 'awaiting_input', 'stopped'].includes(result.status)) {
			throw new Error('Run stopped at ' + result.status + ': ' + (result.statusDetail ?? 'no detail'));
		}
		await wait(150);
	}
	throw new Error('Task Board run timed out.');
}

async function saveEvidence(directory, sessionUrl, sources) {
	const archive = [];
	for (const { step, artifactId } of sources.filter(item => item.artifactId)) {
		const response = await fetch(sessionUrl + '/artifacts/' + encodeURIComponent(artifactId));
		assert.equal(response.status, 200);
		const media = response.headers.get('content-type');
		assert.match(media, /^image\/(png|jpeg)/);
		const file = step + (/png/.test(media) ? '.png' : '.jpg');
		await writeFile(join(directory, file), Buffer.from(await response.arrayBuffer()));
		archive.push({ step, artifactId, file });
	}
	return archive;
}

async function compareRun(browser, { route, variant }) {
	const predefined = route === 'predefined';
	const directory = join(output, route + '-' + variant);
	const app = await startBusinessOutcomeTaskBoard({ variant, singleWrite: true });
	const model = await startModelDouble();
	let runtime;
	let page;
	try {
		runtime = await createSqaTestServer(directory, { env: {
			QASE_QA_ENGINE: predefined ? 'player' : 'adaptive',
			QASE_BO001_TASK_URL: app.url, QASE_BO001_BUILD_SHA: revision, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
			QASE_API_KEY: 'fixture-key', QASE_PROVIDER: 'custom', QASE_MODEL: 'fixture-reasoner', QASE_BASE_URL: model.base,
			QASE_REASONER_MODEL: 'fixture-reasoner', QASE_REASONER_BASE_URL: model.base,
			QASE_QA_DRIVER: 'reasoner', QASE_QA_JEV: 'false', QASE_QA_REASONER_CALLS: '25',
			QASE_QA_VISION_PROBE: '7:red',
			QASE_REPLAY: 'false', QASE_PLAYER_PLANNER: 'off',
			QASE_QA_MAX_PAGES: '1', QASE_QA_MAX_MINUTES: '5', QASE_QA_EXPLORE_STEPS: '7',
			QASE_QA_JOURNEYS: '1', QASE_QA_SCROLLING_PAGES: '0', QASE_QA_ASK_CREDENTIALS: 'false'
		} });
		await runtime.start();
		const { base } = runtime;
		page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
		page.setDefaultTimeout(16000);
		await page.addLocatorHandler(page.locator('#feedback-modal[open]'), dialog => dialog.locator('#feedback-close').click());
		const { id, started } = await launch(page, base, app.url, app.accounts[0], predefined);
		const sessionUrl = base + '/api/sessions/' + id;
		const result = await complete(sessionUrl);
		assert.equal(result.hybrid.architecture, predefined ? 'player' : 'adaptive');
		assert.deepEqual(result.selectedTests, ['forms']);
		await page.goto(base + '/#/runs/' + id + '/results');
		await page.locator('#pane-report.is-active .qe-card').first().waitFor();
		const firstResultsMs = Math.round(performance.now() - started);
		await page.reload();
		await page.locator('#pane-report.is-active .qe-card').first().waitFor();
		const refreshedResultsMs = Math.round(performance.now() - started);
		await page.screenshot({ path: join(directory, 'results.png') });
		const saved = await json(sessionUrl, 200);
		assert.deepEqual(saved.report, result.report);
		assert.equal(result.report.qaEngine.coverage.securityChecks ?? 0, 0);

		const scenarios = result.report?.qaEngine?.plan?.scenarios ?? [];
		assert.equal(scenarios.length, 1, 'Only the requested workflow belongs in this comparison.');
		const check = scenarios.find(item => predefined ? item.reviewedCase : item.id === 'workflow:requested');
		assert.ok(check, 'The report must contain the requested case or workflow.');
		const storedRuns = JSON.parse(await readFile(join(directory, '.qase/sessions.json'), 'utf8'));
		const persistedRun = storedRuns.find(item => item.id === id);
		const rawCheck = persistedRun?.hybrid?.plan?.scenarios?.find(item => item.id === check.id);
		const outcome = check.reviewedCase?.businessOutcome;
		const workflow = check.workflowVerdict ?? rawCheck?.workflowVerdict;
		const rows = outcome?.facts?.afterReload?.rows?.length;
		const evidence = await saveEvidence(directory, sessionUrl, predefined
			? check.reviewedCase.steps.map(step => ({ step: step.id.split(':').at(-1), artifactId: step.artifactId }))
			: [{ step: 'workflow-after-reload', artifactId: workflow?.artifactId ?? check.artifactId }]);
		const { attempts, records } = app.getWriteSnapshot();
		const reloads = app.getReadSnapshot().filter(read => read.afterCreate).map(read => ({
			method: read.method, account: read.account, ready: read.ready,
			matchingRows: read.references.filter(id => id === records[0]?.id).length
		}));
		const expected = variant === 'healthy' ? 'pass' : 'fail';
		const modelRecord = model.snapshot();
		const comparison = {
			revision, route, variant, runId: id, expected, verdict: result.report.verdict, checkState: check.state,
			checkReason: check.reason, reloadMatches: rows, workflow: workflow && { completed: workflow.completed, persisted: workflow.persisted },
			coverageGaps: result.report.notCovered ?? [],
			runtime: { firstResultsMs, refreshedResultsMs, engine: result.runtimeFacts?.launchedEngineId,
				browserVersion: result.runtimeFacts?.browserVersion, viewport: result.runtimeFacts?.viewport },
			model: modelRecord, modelCalls: Object.values(modelRecord.calls).reduce((sum, value) => sum + value, 0),
			createRequests: attempts.length, writes: records.length, createStatuses: attempts.map(item => item.status),
			storedTaskMatchesInput: records.length === 1 && records[0].account === 'A'
				&& records[0].title === (predefined ? 'Task ' + id : taskTitle),
			reloads, findings: (result.findings ?? []).map(item => ({ title: item.title, detector: item.detector, artifactId: item.artifactId })),
			formOutcomes: (result.report.qaEngine?.formOutcomes ?? []).map(item => ({
				validation: Boolean(item.validation), receipt: Boolean(item.receipt), artifactId: item.receipt?.artifactId
			})),
			workflowEvidence: check.evidence, evidence, directory: route + '-' + variant
		};
		await writeFile(join(directory, 'observation.json'), JSON.stringify(comparison, null, 2) + '\n');
		console.log(JSON.stringify(comparison));
		assert.equal(comparison.createRequests, 1);
		assert.equal(comparison.writes, 1);
		assert.ok(comparison.storedTaskMatchesInput);
		assert.equal(reloads.length, 1);
		assert.deepEqual(reloads[0], { method: 'GET', account: 'A', ready: true, matchingRows: variant === 'healthy' ? 1 : 0 });
		assert.equal(modelRecord.calls.error ?? 0, 0);
		if (predefined) {
			assert.equal(comparison.verdict, expected);
			assert.equal(comparison.modelCalls, 0);
			assert.ok(evidence.some(item => item.step === 'receipt') && evidence.some(item => item.step === 'afterReload'));
		} else {
			assert.equal(modelRecord.taskActions, 3);
			assert.equal(modelRecord.calls.reloadReview, 1);
			assert.equal(workflow?.persisted, 'unknown');
			assert.ok(modelRecord.receiptSeen && evidence.some(item => item.step === 'workflow-after-reload'));
		}
		return comparison;
	} finally {
		await page?.close();
		await runtime?.stop();
		await model.close();
		await app.close();
	}
}

await mkdir(output, { recursive: true });
const browser = await launchSqaTestBrowser('chromium');
try {
	const only = process.env.QASE_TASK_COMPARISON_PATH;
	assert.ok(only === undefined || ['predefined', 'adaptive'].includes(only));
	const results = [];
	for (const route of only ? [only] : ['predefined', 'adaptive']) {
		for (const variant of ['healthy', 'missing']) {
			results.push(await compareRun(browser, { route, variant }));
		}
	}
	await writeFile(join(output, 'comparison.json'), JSON.stringify(results, null, 2) + '\n');
} finally {
	await browser.close();
}
