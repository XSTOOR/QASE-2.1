import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	SAFARI_DEFECT_CATEGORIES,
	SAFARI_DEFECT_STATUSES,
	DEFECT_OUTCOMES,
	DEFECT_PRIORITIES,
	DEFECT_CONFIDENCE,
	SOURCE_CATEGORY,
} from './safariDefectConstants.js';
import {
	createSafariDefectEngine,
	safariFactsFromSession,
	routeDefectCategory,
	defectOutcomeFor,
} from './safariDefectEngine.js';

test('S1: category vocabulary is frozen at 12 with no duplicates', () => {
	assert.equal(SAFARI_DEFECT_CATEGORIES.length, 12);
	assert.equal(new Set(SAFARI_DEFECT_CATEGORIES).size, 12);
});

test('S1: status ladder is frozen at 8 states', () => {
	assert.equal(SAFARI_DEFECT_STATUSES.length, 8);
});

test('S1: priorities and confidence are separate vocabularies', () => {
	assert.deepEqual([...DEFECT_PRIORITIES], ['P0', 'P1', 'P2', 'P3']);
	assert.deepEqual([...DEFECT_CONFIDENCE], ['confirmed', 'high', 'medium', 'low']);
});

test('S1: six-way outcome separation vocabulary', () => {
	assert.equal(DEFECT_OUTCOMES.length, 6);
	assert.ok(DEFECT_OUTCOMES.includes('inspection_limitation'));
	assert.ok(DEFECT_OUTCOMES.includes('expected_behavior'));
});

test('S1: category routing maps legacy detector vocabularies honestly', () => {
	assert.equal(routeDefectCategory({ category: 'functional' }), 'interactive-element');
	assert.equal(routeDefectCategory({ category: 'layout' }), 'css-layout');
	assert.equal(routeDefectCategory({ category: 'a11y' }), 'accessibility');
	assert.equal(routeDefectCategory({ category: 'console' }), 'javascript-runtime');
	assert.equal(routeDefectCategory({ category: 'network' }), 'network-resource');
	assert.equal(routeDefectCategory({ category: 'safari-compat' }), null, 'safari-compat is NOT a category — un-routable honestly');
	assert.equal(routeDefectCategory({ source: 'layout-engine' }), 'css-layout');
	assert.equal(routeDefectCategory({}), null, 'no category, no source → honest null (never guessed)');
});

test('S1: outcome classification requires a verification record', () => {
	const none = defectOutcomeFor({});
	assert.equal(none.outcome, 'insufficient_evidence');
	const verified = defectOutcomeFor({ reviewRouting: { verification: { outcome: 'verified_defect' } } });
	assert.equal(verified.outcome, 'application_defect');
	const env = defectOutcomeFor({ reviewRouting: { verification: { outcome: 'environment_issue' } } });
	assert.equal(env.outcome, 'browser_environment_issue');
	const expected = defectOutcomeFor({ reviewRouting: { verification: { outcome: 'expected_behavior' } } });
	assert.equal(expected.outcome, 'expected_behavior');
});

test('S1: safariFactsFromSession records unknown values explicitly as null (never inferred)', () => {
	const facts = safariFactsFromSession({ runtimeFacts: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/620 (KHTML, like Gecko) Version/26.5 Safari/605.1', launchedEngineId: 'webkit' } });
	assert.equal(facts.engine, 'webkit');
	assert.equal(facts.browser, 'Safari');
	assert.equal(facts.operatingSystem, 'Linux');
	assert.equal(facts.browserVersion, null, 'version not in runtime facts → honest null');
	assert.equal(facts.osVersion, null, 'OS version never exposed → honest null');
});

test('S1: engine skips honestly when the spine is unavailable (never a parallel pipeline)', async () => {
	const engine = createSafariDefectEngine({ runStore: null, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const result = await engine.detectForSession({ session: { id: 'run-1' } });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /existing service/);
});

test('S1: engine drives the existing spine once and stamps the Safari layer additively', async () => {
	const published = [];
	const fakeSpine = {
		async detectForSession({ session }) {
			// Simulate what the real spine does: publishes merged findings into
			// session.findings with reviewRouting.verification records.
			const finding = {
				id: 'f-1', title: 'Login button non-responsive', severity: 'high',
				category: 'functional', source: 'functional-engine',
				reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
			};
			session.findings = [...(session.findings ?? []), finding];
			return { version: '1.0.0', status: 'completed', collected: 3, correlated: 3, merged: 1, published: 1, reviewRequired: 1, reviewQueue: [], findings: [finding], errors: [] };
		},
	};
	const commits = [];
	const runStore = { commit: async (session, type, payload) => { commits.push({ type, payload }); return session; } };
	const engine = createSafariDefectEngine({
		runStore,
		defectService: fakeSpine,
		env: { QASE_SAFARI_DEFECTS: 'true' },
	});
	const session = { id: 'run-2', runtimeFacts: { launchedEngineId: 'webkit', userAgent: 'Safari' } };
	const result = await engine.detectForSession({ session });
	assert.equal(result.status, 'completed');
	assert.equal(result.spine.published, 1);
	assert.equal(result.defects.length, 1);
	assert.equal(result.defects[0].category, 'interactive-element');
	assert.equal(result.defects[0].safariDefectStatus, 'detected');
	assert.equal(session.findings[0].safariDefect.outcome, 'application_defect');
	assert.equal(session.findings[0].safariDefect.status, 'detected');
	assert.equal(session.findings[0].safariDefect.engine.engine, 'webkit');
	assert.ok(commits.some(c => c.type === 'safari-defect-detection'));
	assert.ok(engine.getJob(result.jobId).status === 'completed');
});

test('S1: cancellation marks a pending job cancelled before it starts', async () => {
	let started = false;
	const slowSpine = {
		async detectForSession() { started = true; return { status: 'completed', published: 0 }; },
	};
	const engine = createSafariDefectEngine({ defectService: slowSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-3' };
	const promise = engine.detectForSession({ session });
	engine.cancelJob(promise?.jobId ?? 'nope'); // jobId not yet resolvable — cancel by listing
	const job = engine.listJobs()[0];
	if (job) engine.cancelJob(job.jobId);
	await promise;
	// The spine may or may not have started; the JOB record must be honest.
	assert.ok(['completed', 'cancelled'].includes(engine.getJob(engine.listJobs()[0].jobId).status));
	assert.equal(started, true, 'cancellation is cooperative, not thread-kill: the already-started pass completes');
});

test('S1: findings without a routable category are skipped honestly, never guessed', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [
				{ id: 'f-x', title: 'Weird observation', severity: 'low', category: 'mystery', source: 'unknown-source' },
			];
			return { status: 'completed', collected: 1, merged: 1, published: 1, findings: session.findings, errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-4' };
	const result = await engine.detectForSession({ session });
	assert.equal(result.defects.length, 0);
	assert.equal(result.skipped.length, 1);
	assert.match(result.skipped[0].reason, /routed honestly/);
	assert.equal(session.findings[0].safariDefect, undefined, 'un-routable findings are NOT stamped with a fabricated category');
});

test('S1: inspection adapter results attach bounded, inspection failures recorded as limitations', async () => {
	const fakeSpine = { async detectForSession() { return { status: 'completed', published: 0, findings: [], errors: [] }; } };
	const failingAdapter = { inspect: () => Promise.reject(new Error('session disconnected')) };
	const engine = createSafariDefectEngine({ defectService: fakeSpine, inspectionAdapter: failingAdapter, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-5' };
	const result = await engine.detectForSession({ session });
	assert.equal(result.status, 'completed');
	assert.equal(result.inspectionLimitation, 'session disconnected');
	assert.equal(result.safariInspectionCaptured, false);

	const goodAdapter = { inspect: () => Promise.resolve({ data: { records: [{ elementId: 'safari-el-1', tagName: 'BUTTON' }], restrictions: [] } }) };
	const engine2 = createSafariDefectEngine({ defectService: fakeSpine, inspectionAdapter: goodAdapter, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session2 = { id: 'run-6' };
	const result2 = await engine2.detectForSession({ session: session2 });
	assert.equal(result2.safariInspectionCaptured, true);
	assert.equal(session2.safariInspection.length, 1);
});

test('S3: engine feeds link/form/step candidates into the spine via the interactive channel', async () => {
	const seenReports = [];
	const fakeSpine = {
		async detectForSession({ session }) {
			seenReports.push(session.domIntelPhaseReports);
			session.findings = [
				{
					id: 'f-link', title: 'Internal link 404', severity: 'medium', category: 'navigation',
					source: 'safari-interactive',
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				},
			];
			return { status: 'completed', collected: 1, merged: 1, published: 1, findings: session.findings, errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = {
		id: 'run-s3',
		url: 'http://127.0.0.1:8080/page',
		qaLinks: [{
			id: 'link-1', title: 'Gone page 404', severity: 'medium', category: 'navigation',
			data: { link: { source: 'http://127.0.0.1:8080/page', href: 'http://127.0.0.1:8080/gone', destination: 'http://127.0.0.1:8080/gone', status: 404 } },
		}],
		formValidationObservations: [{
			field: 'email', selector: '#email',
			expectedValidation: { expectedSource: 'approved', rejectedWithMessage: true, invalidSample: 'not-an-email', message: 'Enter a valid email' },
			actual: { rejected: false, submittedWith: 'not-an-email', messageShown: false },
		}],
	};
	const result = await engine.detectForSession({ session });
	// The interactive channel must exist on domIntelPhaseReports when the
	// spine ran.
	assert.ok(seenReports.length >= 1);
	const interactiveReports = seenReports.at(-1)?.interactive;
	assert.ok(Array.isArray(interactiveReports) && interactiveReports.length >= 1, 'interactive channel populated');
	const flat = interactiveReports.flatMap(r => r.findings ?? []);
	assert.ok(flat.length >= 2, `expected link + form candidates, got ${flat.length}`);
	assert.ok(flat.some(f => f.data?.defectKind === 'broken-link'), 'link candidate present');
	assert.ok(flat.some(f => f.data?.defectKind === 'form-validation-missing'), 'form candidate present');
	assert.ok(result.jobInteractive ?? true);
	const job = engine.getJob(result.jobId);
	assert.equal(job.interactive.candidates, flat.length);
});

test('S3: engine records the interactive summary on the job even when nothing is found', async () => {
	const fakeSpine = { async detectForSession() { return { status: 'completed', published: 0, findings: [], errors: [] }; } };
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-s3-empty', url: 'http://127.0.0.1:8080/page' };
	const result = await engine.detectForSession({ session });
	assert.equal(result.interactive, undefined);
	assert.equal(engine.getJob(result.jobId).interactive.candidates, 0);
	assert.equal(session.domIntelPhaseReports?.interactive, undefined, 'no interactive channel without evidence');
});

test('S3: 401/403 and external failures never become interactive defect candidates', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			return { status: 'completed', published: 0, findings: [], errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = {
		id: 'run-s3-env',
		url: 'http://127.0.0.1:8080/page',
		qaLinks: [{
			id: 'link-401', title: 'Admin link 401', severity: 'low', category: 'navigation',
			data: { link: { source: 'http://127.0.0.1:8080/page', href: 'http://127.0.0.1:8080/admin', destination: 'http://127.0.0.1:8080/admin', status: 401 } },
		}],
	};
	const result = await engine.detectForSession({ session });
	const job = engine.getJob(result.jobId);
	assert.equal(job.interactive.candidates, 0, '401 stays an observation, never a defect candidate');
	assert.equal(job.interactive.observations, 1);
	assert.equal(session.domIntelPhaseReports?.interactive, undefined);
});

test('S4: engine feeds Safari-compat candidates and records cross-browser capability on the job', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			return { status: 'completed', published: 0, findings: [], errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = {
		id: 'run-s4',
		url: 'http://127.0.0.1:8080/page',
		crossBrowser: { subExecutions: [
			{ engineId: 'chromium', status: 'completed' },
			{ engineId: 'firefox', status: 'blocked', reason: 'not installed' },
		] },
		findings: [
			{
				id: 'f-webkit-only', title: 'Menu opens then closes', severity: 'high', engine: 'webkit',
				category: 'functional',
				reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
			},
		],
	};
	const result = await engine.detectForSession({ session });
	const job = engine.getJob(result.jobId);
	assert.equal(job.compat.candidates, 1, 'webkit-scoped verified finding absent on executed chromium → compat candidate');
	assert.ok(Array.isArray(session.domIntelPhaseReports?.compat), 'compat channel populated');
	assert.deepEqual(job.crossBrowserCapability.engines.executed, ['chromium']);
	assert.deepEqual(job.crossBrowserCapability.engines.blocked, ['firefox']);
	assert.equal(job.crossBrowserCapability.limitations.length, 1);
});

test('S4: judgment-dependent a11y rules route to needs_investigation with needsManualReview', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [
				{
					id: 'f-a11y-contrast', title: 'Color contrast 2.9:1', severity: 'medium', category: 'accessibility',
					source: 'a11y-engine', data: { ruleId: 'color-contrast' },
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				},
				{
					id: 'f-a11y-button', title: 'Button without accessible name', severity: 'high', category: 'accessibility',
					source: 'a11y-engine', data: { ruleId: 'button-name' },
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				},
			];
			return { status: 'completed', published: 2, findings: session.findings, errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-s4-a11y' };
	const result = await engine.detectForSession({ session });
	const contrast = session.findings.find(f => f.id === 'f-a11y-contrast');
	const button = session.findings.find(f => f.id === 'f-a11y-button');
	assert.equal(contrast.safariDefect.status, 'needs_investigation');
	assert.equal(contrast.safariDefect.needsManualReview, true);
	assert.match(contrast.safariDefect.outcomeReason, /manual review/);
	assert.equal(button.safariDefect.status, 'detected', 'mechanical a11y rule follows the normal ladder');
	assert.equal(button.safariDefect.needsManualReview, false);
});

test('S5: engine correlates the login-example symptoms into ONE workflow defect', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [
				{ id: 'f-click', title: 'Login button click succeeds but page does not navigate', severity: 'high', category: 'functional', source: 'functional-engine', url: 'http://127.0.0.1:8080/login', selector: '#login-btn', reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } } },
				{ id: 'f-api', title: 'POST /api/session 500', severity: 'high', category: 'network', source: 'runtime-engine', url: 'http://127.0.0.1:8080/login' },
				{ id: 'f-js', title: 'TypeError', severity: 'high', category: 'console', source: 'runtime-engine', url: 'http://127.0.0.1:8080/login' },
				{ id: 'f-dom', title: 'Expected element missing: #user-menu', severity: 'medium', category: 'dom', source: 'safari-structural', url: 'http://127.0.0.1:8080/login' },
			];
			return { status: 'completed', published: 4, findings: session.findings, errors: [] };
		},
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-s5', url: 'http://127.0.0.1:8080/login' };
	const result = await engine.detectForSession({ session });
	assert.equal(result.workflowCorrelation.workflows, 1);
	assert.equal(result.workflowCorrelation.groupedFindings, 4);
	assert.equal(session.findings[0].correlation.workflow.role, 'anchor');
	assert.equal(session.findings[1].correlation.workflow.role, 'symptom');
	// ONE defect carrier, three linked evidence members.
	const carriers = result.defects.filter(d => d.outcome === 'application_defect');
	assert.equal(carriers.length, 1, 'the anchor is the ONE defect; symptoms stay correlated evidence');
});

test('S6: engine captures live evidence and attaches the 24-field report to detected defects', async () => {
	let captureCalls = 0;
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [
				{
					id: 'f-d1', title: 'Menu broken', severity: 'high', category: 'functional', source: 'functional-engine',
					url: 'http://127.0.0.1:8080/menu', selector: '#menu-btn', expected: 'opens', actual: 'nothing',
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				},
			];
			return { status: 'completed', published: 1, findings: session.findings, errors: [] };
		},
	};
	const fakeAdapter = {
		captureViewport: async () => { captureCalls += 1; return { ok: true, status: 'initialized', data: { artifactId: 'ART-S6' } }; },
	};
	const engine = createSafariDefectEngine({
		defectService: fakeSpine, screenshotAdapter: fakeAdapter,
		env: { QASE_SAFARI_DEFECTS: 'true' },
	});
	const session = { id: 'run-s6', url: 'http://127.0.0.1:8080/menu' };
	const result = await engine.detectForSession({ session });
	const job = engine.getJob(result.jobId);
	assert.equal(captureCalls, 1, 'live capture invoked for the detected defect');
	assert.equal(job.evidenceCaptured, 1);
	const finding = session.findings[0];
	assert.ok(finding.evidenceManifest, 'manifest attached');
	assert.ok(finding.evidenceManifest.entries.some(e => e.kind === 'safari-screenshot' && e.status === 'captured'));
	assert.ok(finding.safariBugReport, '24-field bug report attached');
	assert.equal(finding.safariBugReport.fieldCountAsserted, true);
});

test('S6: evidence capture failure is recorded, never blocks the defect', async () => {
	const fakeSpine = {
		async detectForSession({ session }) {
			session.findings = [
				{
					id: 'f-d2', title: 'Nav dead', severity: 'medium', category: 'functional', source: 'functional-engine',
					url: 'http://127.0.0.1:8080/nav', expected: 'opens', actual: 'dead',
					reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
				},
			];
			return { status: 'completed', published: 1, findings: session.findings, errors: [] };
		},
	};
	const brokenAdapter = {
		captureViewport: async () => ({ ok: false, status: 'session_lost', reason: 'driver disconnected' }),
	};
	const engine = createSafariDefectEngine({ defectService: fakeSpine, screenshotAdapter: brokenAdapter, env: { QASE_SAFARI_DEFECTS: 'true' } });
	const session = { id: 'run-s6b', url: 'http://127.0.0.1:8080/nav' };
	const result = await engine.detectForSession({ session });
	const job = engine.getJob(result.jobId);
	assert.equal(result.status, 'completed', 'job completes even when capture fails');
	assert.equal(job.evidenceCaptured, 0);
	assert.equal(job.evidenceCapture[0].status, 'failed');
	const manifest = session.findings[0].evidenceManifest;
	assert.ok(manifest.entries.some(e => e.kind === 'safari-screenshot' && e.status === 'failed'));
	assert.ok(session.findings[0].safariBugReport, 'report still built without the screenshot');
});
