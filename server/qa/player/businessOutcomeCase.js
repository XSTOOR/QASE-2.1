import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveSecrets } from '../../secrets.js';
import { createQaBrowser } from '../browser.js';
import { captureNotebookEvidence } from '../businessOutcomes/notebookEvidence.js';
import { resolveNotebookTarget } from '../businessOutcomes/notebookTargets.js';
import { playerNotebookTag, playerTaskTag, selectsTaskCase } from '../../../public/qaPlayerPilotCases.js';

export { selectsBusinessOutcomeCase } from '../../../public/qaPlayerPilotCases.js';
const labels = {
	before: 'Verify the approved account and starting list',
	submission: 'Submit one authorized notebook save',
	receipt: 'Match the new receipt to the save response',
	afterSave: 'Find the saved note exactly once',
	afterReload: 'Verify the same note after a read-only refresh'
};

export const notebookCase = Object.freeze({
	title: 'Verify a notebook save survives refresh',
	steps: Object.freeze(Object.values(labels)),
	expected: 'The approved account shows the same new record and title exactly once after saving and after refreshing.',
	tags: Object.freeze([playerNotebookTag]),
	reviewStatus: 'approved'
});

const taskLabels = {
	...labels,
	submission: 'Submit one authorized task save',
	afterSave: 'Find the saved task exactly once',
	afterReload: 'Verify the same task after a read-only refresh'
};

export const taskCase = Object.freeze({
	...notebookCase, title: 'Verify a task save survives refresh',
	steps: Object.freeze(Object.values(taskLabels)), tags: Object.freeze([playerTaskTag])
});

export const businessOutcomeCaseFor = record => selectsTaskCase(record) ? taskCase : notebookCase;

function isReviewed(record) {
	const definition = businessOutcomeCaseFor(record);
	return record?.reviewStatus === 'approved' && !record.deleted && !record.generation
		&& record.title === definition.title && record.expected === definition.expected
		&& JSON.stringify(record.tags) === JSON.stringify(definition.tags)
		&& JSON.stringify(record.steps) === JSON.stringify(definition.steps);
}

export function validateBusinessOutcomeLaunch({ env, record, profile, checks, account, allowWrites, signedInJourney, fanout }) {
	const task = selectsTaskCase(record);
	const target = task ? env.QASE_BO001_TASK_URL : env.QASE_BO001_NOTEBOOK_URL;
	const buildSha = env.QASE_BO001_BUILD_SHA;
	if ((env.QASE_RUN_STORE ?? 'local') !== 'local' || (env.QASE_EXECUTION_MODE ?? 'local') !== 'local'
		|| !target || !/^[0-9a-f]{40}$/.test(buildSha ?? '')) {
		throw new Error('BO-001 requires a configured disposable target and build revision on a local QA Player.');
	}
	const { target: url, profile: targetProfile } = resolveNotebookTarget(target);
	if (url.href !== target || (targetProfile.recordType === 'task') !== task || !isReviewed(record) || profile !== 'focused'
		|| checks?.length !== 1 || checks[0] !== 'forms' || signedInJourney || fanout) {
		throw new Error('Choose the approved BO-001 case in a focused Player run with only Forms selected.');
	}
	if (!allowWrites || !account?.authorized || account.loginUrl !== url.origin + targetProfile.loginPath
		|| (account.expectedUrl !== undefined && account.expectedUrl !== target)) {
		throw new Error('Approve one test save and provide an authorized account with the configured login and target URLs.');
	}
	return { target, buildSha };
}

function describeStep(step, facts) {
	const view = facts[step];
	if (step === 'submission') return 'HTTP ' + (view.status ?? 'unknown');
	if (step === 'receipt') return 'Receipt ' + (view.reference ?? 'unverified');
	const matching = view.rows.filter(row => row.reference === facts.submission.reference).length;
	return 'Account ' + (view.account ?? 'unverified') + ' · ' + matching + ' matching rows';
}

function stepRows({ decision, facts, records }, stepLabels) {
	const counted = new Set(decision.evidenceIds);
	const steps = Object.keys(stepLabels);
	return steps.map((step, index) => {
		const evidence = records.find(record => record.step === step);
		const decisive = step === decision.step;
		const verified = index < steps.indexOf(decision.step) && counted.has(evidence?.id);
		let state = evidence ? 'inconclusive' : 'not_executed';
		if (verified) state = 'passed';
		if (decisive) state = decision.verdict;
		const actual = decisive ? decision.observed : evidence ? describeStep(step, facts) : null;
		return {
			id: 'BO-001:' + step, label: stepLabels[step], state,
			expected: { outcome: decisive ? decision.expected : stepLabels[step] },
			...(actual ? { actual: { outcome: actual } } : {}),
			...(evidence?.artifactId ? { artifactId: evidence.artifactId } : {})
		};
	});
}

const failureTitles = {
	missing_after_save: 'is missing from the list',
	missing_after_refresh: 'is missing after refresh',
	duplicate_row: 'appears more than once',
	label_mismatch: 'has the wrong title'
};

export function notebookFinding(session, result, ts) {
	const outcome = result.businessOutcome;
	const decision = outcome?.decision;
	if (result.state !== 'failed' || decision?.verdict !== 'failed') return;
	const title = failureTitles[decision.reason];
	if (!title || !['afterSave', 'afterReload'].includes(decision.step)) return;
	const evidenceFor = step => outcome.records.find(record =>
		record.step === step && record.artifactId && decision.evidenceIds.includes(record.id));
	const receipt = evidenceFor('receipt');
	const list = evidenceFor(decision.step);
	if (!receipt || !list) return;
	const evidenceRef = (record, ref) => ({ type: 'screenshot', id: record.id, artifactId: record.artifactId, ref });
	return {
		id: decision.identity.attemptId,
		ts,
		title: `BO-001 · Saved ${result.recordType === 'task' ? 'task' : 'note'} ${title}`,
		category: 'functional',
		severity: 'medium',
		status: 'open',
		statusTs: ts,
		statusNote: '',
		source: 'workflow',
		detector: 'business_outcome.bo001',
		url: session.targetUrl,
		scenarioIds: [result.id],
		expected: decision.expected,
		actual: decision.observed,
		artifactId: list.artifactId,
		evidenceRefs: [
			evidenceRef(receipt, 'View save receipt'),
			evidenceRef(list, decision.step === 'afterReload' ? 'View reload evidence' : 'View saved list evidence')
		]
	};
}

export async function runBusinessOutcomeCase({ session, runStore, env, signal, artifactStore, views, result }) {
	const finish = (state, reason) => Object.assign(result, { state, reason });
	const state = session.hybrid;
	let approval;
	try {
		approval = validateBusinessOutcomeLaunch({
			env, record: session.testCaseSnapshot, profile: state.launchPlan?.profile,
			checks: state.launchPlan?.checks, account: state.auth, allowWrites: state.allowWrites === true,
			signedInJourney: state.approvedSignedInJourney, fanout: session.crossBrowserEngines?.length
		});
	} catch (error) {
		return finish('blocked', error.message);
	}
	const view = views[0];
	if (state.approvedBusinessOutcome?.target !== approval.target || state.approvedBusinessOutcome?.buildSha !== approval.buildSha
		|| session.targetUrl !== approval.target || views.length !== 1 || view.engine !== 'chromium'
		|| view.profile.name !== 'desktop' || view.profile.hasTouch || view.profile.isMobile) {
		return finish('blocked', 'BO-001 requires the saved case approval, exact target, and one desktop Chromium view.');
	}
	const email = resolveSecrets(session.id, '{{QA_USERNAME}}');
	const password = resolveSecrets(session.id, '{{QA_PASSWORD}}');
	if (!email || email === '{{QA_USERNAME}}' || !password || password === '{{QA_PASSWORD}}') {
		return finish('blocked', 'The secure test account is no longer available.');
	}
	const refreshApproval = async () => {
		if (signal?.aborted) return false;
		const current = await runStore.testCases?.()?.get(result.caseNumber).catch(() => undefined);
		return isReviewed(current) && current.id === session.testCaseSnapshot.id
			&& current.updatedAt === session.testCaseSnapshot.updatedAt && !signal?.aborted;
	};
	if (!await refreshApproval()) return finish('blocked', 'The reviewed BO-001 case changed or is unavailable.');
	// Local execution only. The same run retains its reservation across restarts.
	if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/.test(session.id)) {
		return finish('blocked', 'The saved Player run ID is invalid.');
	}
	const root = resolve(env.QASE_BO001_STATE_DIR || '.qase/business-outcomes');
	const directory = join(root, session.id);
	await mkdir(root, { recursive: true });
	try {
		await mkdir(directory);
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		return finish('inconclusive', 'This run already reserved a save. Its outcome requires review and the write will not be retried.');
	}
	let browser;
	const stop = () => { void browser?.close().catch(() => {}); };
	signal?.addEventListener('abort', stop, { once: true });
	try {
		signal?.throwIfAborted();
		browser = await createQaBrowser({
			session: { ...session, qaAuth: state.auth }, env, localOnly: true, allowWrites: true
		});
		signal?.throwIfAborted();
		const { page } = await browser.openPage(view.profile, { isolated: true, anonymous: true });
		page.setDefaultTimeout(8000);
		page.setDefaultNavigationTimeout(8000);
		const { target, profile: targetProfile } = resolveNotebookTarget(approval.target);
		const stepLabels = targetProfile.recordType === 'task' ? taskLabels : labels;
		const origin = target.origin;
		const loginUrl = origin + targetProfile.loginPath;
		let loginSubmitted = false;
		await page.route('**/*', route => {
			const request = route.request();
			const url = request.url();
			const method = request.method();
			if (method === 'GET' && (url === loginUrl || url === approval.target)) return route.fallback();
			if (method === 'POST' && url === loginUrl && page.url() === loginUrl
				&& request.isNavigationRequest() && !loginSubmitted && !signal?.aborted) {
				loginSubmitted = true;
				return route.fallback();
			}
			// The notebook's one-create guard runs first for its exact create endpoint.
			return route.abort();
		});
		const profile = view.profile;
		result.view = { ...result.view, engine: browser.engine, browserVersion: browser.version };
		session.runtimeFacts = {
			launchedEngineId: browser.engine, browserVersion: browser.version, executionLevel: browser.plan.executionLevel,
			provider: 'local', capturedAt: Date.now()
		};
		const identity = {
			schemaVersion: 1, caseId: 'BO-001', revision: 1, runId: session.id, attemptId: randomUUID(),
			buildSha: approval.buildSha, origin, viewKey: view.key.replaceAll(':', '-')
		};
		const { report } = await captureNotebookEvidence(page, {
			url: approval.target, account: { alias: 'A', email, password }, directory, identity, writeAllowed: true,
			async authorizeWrite() {
				const actual = await page.evaluate(() => ({
					viewport: { width: innerWidth, height: innerHeight }, devicePixelRatio: window.devicePixelRatio
				}));
				Object.assign(session.runtimeFacts, actual);
				return browser.engine === 'chromium' && actual.viewport.width === profile.viewport.width
					&& actual.viewport.height === profile.viewport.height && await refreshApproval();
			}
		});
		for (const record of report.records) {
			if (!record.image) continue;
			const checkId = 'BO-001:' + record.step;
			const bytes = await readFile(join(directory, record.image.file));
			record.artifactId = artifactStore.save(session, {
				type: 'screenshot', fileName: record.image.file, bytes, checkId, executionId: identity.attemptId,
				label: stepLabels[record.step], viewport: session.runtimeFacts.viewport ?? profile.viewport, url: approval.target,
				environment: { browser: browser.engine, browserVersion: browser.version, device: view.label }
			}).artifactId;
		}
		result.businessOutcome = report;
		result.steps = stepRows(report, stepLabels);
		return finish(report.decision.verdict, report.stop?.reason ?? report.navigation?.issue ?? report.decision.observed);
	} catch {
		return finish('inconclusive', signal?.aborted
			? 'The Player stopped before it could verify the save. The reserved write will not be repeated.'
			: 'The Player could not complete the business outcome observations or save their evidence. Review the reserved attempt before starting another run.');
	} finally {
		signal?.removeEventListener('abort', stop);
		await browser?.close().catch(() => {});
	}
}
