import { createHash } from 'node:crypto';
import { PLAYER_PILOT_CASES, playerPilotCaseInput, playerPilotTag, playerPilotTags } from '../../../public/qaPlayerPilotCases.js';
import { openOverlays } from '../overlays.js';
import { buildCaseExecutionRecord, stampCaseExecution } from '../testCaseExecution.js';

function revisionOf(record) {
	return createHash('sha256').update(JSON.stringify([
		record.id, record.caseNumber, record.updatedAt, record.title, record.steps,
		record.expected, record.tags, record.reviewStatus, record.environmentIds
	])).digest('hex');
}

function reviewed(record, definition) {
	if (!record || record.deleted || record.generation || record.reviewStatus !== 'approved' || !definition) return false;
	const expected = playerPilotCaseInput(definition);
	return record.title === expected.title && record.expected === expected.expected
		&& JSON.stringify(record.steps) === JSON.stringify(expected.steps);
}

// Stamp the case's own outcome. A separate finding on the same run is not a case failure.
export async function recordPilotExecution(runStore, session, result) {
	const cases = runStore.testCases?.();
	if (!cases?.recordExecution || !result.recordRevision) return;
	const current = await cases.get(result.caseNumber);
	if (!current || current.deleted || revisionOf(current) !== result.recordRevision) return;
	const status = { passed: 'Passed', failed: 'Failed', blocked: 'Blocked', not_executed: 'Skipped' }[result.state] ?? 'Inconclusive';
	const detail = result.steps.filter(step => step.actual).map(step => step.id + ' ' + JSON.stringify(step.actual)).join(' · ');
	const caseSession = result.optional ? {
		id: session.id, engine: session.engine, runtimeFacts: session.runtimeFacts,
		targetUrl: new URL(result.path, session.targetUrl).href, testCaseSnapshot: current
	} : session;
	const execution = buildCaseExecutionRecord({
		caseNumber: result.caseNumber, session: caseSession, status, result: { detail }, error: result.reason, checkId: result.id
	});
	await stampCaseExecution(cases, result.caseNumber, execution);
}

function expectedValues(step) {
	const { items, query, category, from, to, item } = step;
	return item ? { item } : { items, ...(query !== undefined ? { query } : {}), ...(category ? { category } : {}), ...(from ? { from, to } : {}) };
}

export function pilotCaseFor(record) {
	const tags = playerPilotTags(record);
	if (!tags.length) return undefined;
	const definition = tags.length === 1 && PLAYER_PILOT_CASES.find(item => playerPilotTag(item) === tags[0]);
	const result = {
		id: 'case:' + record.caseNumber,
		caseNumber: record.caseNumber,
		title: record.title,
		state: 'pending',
		steps: []
	};
	if (!reviewed(record, definition)) {
		result.state = 'unsupported';
		result.reason = 'The saved case does not match a reviewed Player pilot revision.';
		return { result };
	}
	Object.assign(result, {
		pilotId: definition.id,
		definitionRevision: definition.revision,
		recordRevision: revisionOf(record),
		steps: definition.steps.map(step => ({
			id: definition.id + ':' + step.id,
			label: step.label,
			expected: expectedValues(step),
			state: 'not_executed'
		}))
	});
	return { definition, result };
}

const controls = {
	query: 'input[data-qa-pilot-search]',
	clear: 'button[data-qa-pilot-clear]',
	category: 'select[data-qa-pilot-category]',
	from: 'input[data-qa-pilot-from]',
	to: 'input[data-qa-pilot-to]',
	apply: 'button[data-qa-pilot-apply]'
};

async function perform(step, { page, browser, log, target, timeout }) {
	const locate = key => page.locator('[data-qa-pilot-catalog="v1"] ' + controls[key]);
	switch (step.id) {
	case 'open': {
		const response = await browser.goto(page, target, log, { timeoutMs: timeout(), quietMs: 100, resolveEntryAlias: false });
		if (!response?.ok()) throw new Error('Catalog did not return a successful document.');
		break;
	}
	case 'search':
		await locate('query').fill(step.query, { timeout: timeout() });
		break;
	case 'clear':
		await locate('clear').click({ timeout: timeout() });
		break;
	case 'filter':
		await locate('category').selectOption(step.category, { timeout: timeout() });
		break;
	case 'detail': {
		const entry = new URL(target);
		const detail = new URL(entry.pathname.replace(/\/$/, '') + '/items/' + step.item, entry);
		const link = page.locator('[data-qa-pilot-catalog="v1"] a[data-qa-pilot-item="' + step.item + '"]');
		const href = await link.getAttribute('href', { timeout: timeout() });
		if (!href || new URL(href, page.url()).href !== detail.href || !browser.inScope(detail.href)) {
			throw new Error('The reviewed item destination could not be confirmed.');
		}
		await link.click({ timeout: timeout() });
		await page.waitForURL(detail.href, { timeout: timeout(), waitUntil: 'domcontentloaded' });
		break;
	}
	case 'back':
		await page.goBack({ timeout: timeout(), waitUntil: 'domcontentloaded' });
		await page.waitForURL(target, { timeout: timeout(), waitUntil: 'domcontentloaded' });
		break;
	case 'dates':
		await locate('from').fill(step.from, { timeout: timeout() });
		await locate('to').fill(step.to, { timeout: timeout() });
		await locate('apply').click({ timeout: timeout() });
		break;
	default:
		throw new Error('Unsupported pilot step.');
	}
}

async function observe(step, { page, timeout }) {
	if (step.item) {
		const detail = page.locator('[data-qa-pilot-detail]');
		await detail.waitFor({ state: 'visible', timeout: timeout() });
		return { item: await detail.getAttribute('data-qa-pilot-detail', { timeout: timeout() }) };
	}
	const catalog = page.locator('[data-qa-pilot-catalog="v1"] [data-qa-pilot-results="ready"]');
	await catalog.waitFor({ state: 'visible', timeout: timeout() });
	const items = await catalog.locator('[data-qa-pilot-item]:visible').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-qa-pilot-item')).sort());
	const actual = { items };
	for (const key of ['query', 'category', 'from', 'to']) {
		if (step[key] !== undefined) actual[key] = await page.locator('[data-qa-pilot-catalog="v1"] ' + controls[key]).inputValue({ timeout: timeout() });
	}
	return actual;
}

export async function runPilotCase({ pilot, runStore, session, launchPlan, browser, view, target, deadline, stopped, signal, save, onStep }) {
	const { definition, result } = pilot;
	const finish = (state, reason) => Object.assign(result, { state, reason });
	if (!definition) return result;
	if (!launchPlan || !definition.checks.every(check => launchPlan.checks.includes(check))) {
		return finish('blocked', 'The saved scope is missing required checks: ' + definition.checks.join(', ') + '.');
	}
	if (session.qaAuth?.authorized || session.hybrid.signedIn || session.hybrid.allowWrites || session.hybrid.loginWall) {
		return finish('blocked', 'The reviewed catalog pilot requires a public run with test writes disabled.');
	}
	const current = await runStore.testCases?.()?.get(result.caseNumber).catch(() => undefined);
	if (!reviewed(current, definition) || revisionOf(current) !== result.recordRevision || (result.optional &&
		(session.environmentId || current.environmentIds?.length) && !current.environmentIds?.includes(session.environmentId))) {
		return finish('blocked', 'The reviewed case changed after launch or could not be loaded.');
	}
	if (stopped() || Date.now() >= deadline || !browser.inScope(target)) {
		return finish('not_executed', 'The run ended or the target is outside the saved browser scope.');
	}
	const origin = new URL(target).origin;
	if (result.optional) result.path = new URL(target).pathname;
	const timeout = () => {
		const remaining = deadline - Date.now();
		if (stopped() || remaining <= 0) throw new Error('Case execution stopped or reached the run deadline.');
		return Math.min(remaining, 5000);
	};
	let page;
	const close = () => { void page?.close().catch(() => {}); };
	try {
		const opened = await browser.openPage(view.profile, { isolated: true, anonymous: true });
		({ page } = opened);
		signal?.addEventListener('abort', close, { once: true });
		await page.route('**/*', route => {
			const request = route.request();
			if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || new URL(request.url()).origin !== origin) return route.abort();
			return route.fallback();
		});
		result.view = { key: view.key, label: view.label, engine: view.engine, viewport: view.profile.viewport };
		result.state = 'running';
		for (const [index, step] of definition.steps.entries()) {
			const row = result.steps[index];
			try {
				timeout();
				if (index > 0) {
					const live = await runStore.testCases().get(result.caseNumber);
					if (!reviewed(live, definition) || revisionOf(live) !== result.recordRevision) {
						row.state = 'blocked';
						throw new Error('The reviewed case changed during execution.');
					}
					const previous = result.steps[index - 1];
					const currentUrl = new URL(page.url());
					if (currentUrl.pathname !== previous.path || currentUrl.origin !== origin || currentUrl.search || currentUrl.hash) {
						throw new Error('The browser left the verified page before the next step.');
					}
					if ((await openOverlays(page)).some(overlay => overlay.modal)) {
						row.state = 'blocked';
						throw new Error('A dialog covers the reviewed control.');
					}
					if (result.optional && step.id !== 'back') {
						const fields = { search: ['query'], clear: ['clear'], filter: ['category'], dates: ['from', 'to', 'apply'] };
						const selectors = step.item ? ['a[data-qa-pilot-item="' + step.item + '"]'] : fields[step.id].map(key => controls[key]);
						const catalog = page.locator('[data-qa-pilot-catalog="v1"]');
						for (const selector of selectors) {
							const control = catalog.locator(selector);
							if (await control.count() !== 1 || !await control.isVisible()) {
								row.state = 'blocked';
								throw new Error('The reviewed control is missing, hidden or ambiguous.');
							}
						}
					}
				}
				const context = { page, browser, log: opened.log, target, timeout };
				await perform(step, context);
				timeout();
				if (!browser.inScope(page.url()) || new URL(page.url()).origin !== origin || (!step.item && page.url() !== target)) {
					throw new Error('The browser did not reach the expected page.');
				}
				row.actual = await observe(step, context);
				timeout();
				row.path = new URL(page.url()).pathname;
				row.state = JSON.stringify(row.actual) === JSON.stringify(row.expected) ? 'passed' : 'failed';
			} catch (error) {
				if (row.state !== 'blocked') row.state = 'inconclusive';
				row.reason = error instanceof Error && error.name !== 'TimeoutError' && !/\n/.test(error.message)
					? error.message.slice(0, 140) : 'The browser did not complete or verify this step.';
			}
			if (!stopped() && Date.now() < deadline && browser.inScope(page.url()) && new URL(page.url()).origin === origin) {
				const image = await page.screenshot({ timeout: Math.min(2500, Math.max(1, deadline - Date.now())) }).catch(() => undefined);
				if (image) row.artifactId = await save(image, row.label, row.id);
			}
			if (result.optional && row.state === 'passed' && !row.artifactId) {
				row.state = 'inconclusive';
				row.reason = 'The step could not be verified with a saved screenshot.';
			}
			if (row.state !== 'passed') finish(row.state, row.reason ?? 'A verified step did not match its expected result.');
			await onStep();
			if (row.state !== 'passed') return result;
		}
		return finish('passed');
	} catch {
		return finish('inconclusive', 'The reviewed case browser could not be prepared.');
	} finally {
		signal?.removeEventListener('abort', close);
		await page?.close().catch(() => {});
	}
}
