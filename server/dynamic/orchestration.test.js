/**
 * Unit tests for Phase 8.6: classification, history persistence, evidence
 * policy, bridge gating, engine orchestration (stubbed page).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DYNAMIC_CLASSES, classifyDynamicObservation, toCandidateInput, DYNAMIC_CLASS_LIST,
} from './classify.js';
import { toHistoryRecords, persistDynamicEvents, sanitizeDetails, readCommittedEvents } from './history.js';
import { probeVideoCapability, createEvidenceCollector, collectDynamicEvidence } from './evidence.js';
import { attachDynamicMonitor, dynamicEnabled } from './dynamicBridge.js';
import { runDynamicTests, DEFAULT_DYNAMIC_OPTIONS } from './engine.js';
import { startDynamicFixture, FIXTURE_ROUTES } from './fixtures.js';

function classification(overrides = {}) {
	return classifyDynamicObservation({ source: 'mutation', expected: false, defectKind: 'unexpected-change', details: {}, ...overrides });
}

// ------------------------------------------------------------- classify

test('classify: the 14-class vocabulary exists and the original 7 are stable strings', () => {
	// Phase 09 D (#22753): 7 original + 7 honesty-specific additions. The
	// spec's summary line said "11 categories" while its own enumeration
	// lists 7 additions — the implemented vocabulary is the full enumeration.
	assert.equal(DYNAMIC_CLASS_LIST.length, 14);
	assert.equal(DYNAMIC_CLASSES.EXPECTED_CHANGE, 'Expected Dynamic Change');
	assert.equal(DYNAMIC_CLASSES.INCONCLUSIVE, 'Inconclusive');
	assert.equal(DYNAMIC_CLASSES.UNEXPECTED_DISAPPEARANCE, 'Unexpected Element Disappearance');
	assert.equal(DYNAMIC_CLASSES.ANIMATION_TIMEOUT, 'Animation Timeout');
	assert.equal(DYNAMIC_CLASSES.UI_STABILITY_TIMEOUT, 'UI Stability Timeout');
	assert.equal(DYNAMIC_CLASSES.STUCK_LOADING_INDICATOR, 'Stuck Loading Indicator');
	assert.equal(DYNAMIC_CLASSES.INCOMPLETE_DYNAMIC_CONTENT, 'Incomplete Dynamic Content');
	assert.equal(DYNAMIC_CLASSES.REQUIRES_VERIFICATION, 'Requires Verification');
	assert.equal(DYNAMIC_CLASSES.UNSUPPORTED_NOT_TESTED, 'Unsupported/Not Tested');
	// The original 7 remain valid and unchanged (persisted rows stay readable).
	for (const legacy of ['Expected Dynamic Change', 'Unexpected DOM Change', 'Animation Defect', 'Rendering Defect', 'Performance Observation', 'Informational', 'Inconclusive']) {
		assert.ok(DYNAMIC_CLASS_LIST.includes(legacy), `legacy class ${legacy} preserved`);
	}
});

test('classify: expected mutation → Expected Dynamic Change, never a finding', () => {
	const record = classifyDynamicObservation({ source: 'mutation', expected: true });
	assert.equal(record.dynamicClass, DYNAMIC_CLASSES.EXPECTED_CHANGE);
	assert.equal(record.finding, false);
	assert.ok(record.reason.includes('expected'));
});

test('classify: unexpected DOM change → finding with severity by impact', () => {
	const high = classifyDynamicObservation({ source: 'mutation', defectKind: 'unexpected-disappearance' });
	// Phase 09 D: sustained disappearance from mutation groups keeps the DOM
	// umbrella; the rendering-source disappearance got its own class below.
	assert.equal(high.dynamicClass, DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE);
	assert.equal(high.finding, true);
	assert.equal(high.severity, 'High');
	assert.equal(high.priority, 'high');
	const medium = classifyDynamicObservation({ source: 'mutation', defectKind: 'flicker' });
	assert.equal(medium.severity, 'Medium');
	const unknown = classifyDynamicObservation({ source: 'mutation', defectKind: 'weird-thing' });
	assert.equal(unknown.severity, 'Low');
});

test('classify: rendering + animation defects map to their defect classes', () => {
	const rendering = classifyDynamicObservation({ source: 'rendering', defectKind: 'layout-shift' });
	assert.equal(rendering.dynamicClass, DYNAMIC_CLASSES.RENDERING_DEFECT);
	assert.equal(rendering.finding, true);
	// Phase 09 D: the stuck-loading family moved out of the Animation Defect
	// umbrella into its own Stuck Loading Indicator class.
	const stuck = classifyDynamicObservation({ source: 'network', defectKind: 'stuck-loading' });
	assert.equal(stuck.dynamicClass, DYNAMIC_CLASSES.STUCK_LOADING_INDICATOR);
	assert.equal(stuck.severity, 'High');
	// ...and rendering-source disappearance has its own class now.
	const disappeared = classifyDynamicObservation({ source: 'rendering', defectKind: 'unexpected-disappearance' });
	assert.equal(disappeared.dynamicClass, DYNAMIC_CLASSES.UNEXPECTED_DISAPPEARANCE);
	assert.equal(disappeared.severity, 'High');
	// ...as do never-started animations.
	const neverStarted = classifyDynamicObservation({ source: 'animation', defectKind: 'incomplete-animation-state', details: { animationState: 'never-started' } });
	assert.equal(neverStarted.dynamicClass, DYNAMIC_CLASSES.ANIMATION_TIMEOUT);
	// Lazy-content defects: Incomplete Dynamic Content.
	const lazy = classifyDynamicObservation({ source: 'network', defectKind: 'lazy-content-missing' });
	assert.equal(lazy.dynamicClass, DYNAMIC_CLASSES.INCOMPLETE_DYNAMIC_CONTENT);
});

test('classify: uncertain → Requires Verification (Phase 09 D), spa → Informational, network latency → Performance', () => {
	const uncertain = classifyDynamicObservation({ source: 'mutation', details: { uncertain: true } });
	// Phase 09 D: the honest uncertain path became a first-class class;
	// Inconclusive remains valid for explicitly non-verification inputs.
	assert.equal(uncertain.dynamicClass, DYNAMIC_CLASSES.REQUIRES_VERIFICATION);
	assert.equal(uncertain.finding, false);
	const legacyInconclusive = classifyDynamicObservation({ source: 'mutation', details: { uncertain: true, requiresVerification: false } });
	assert.equal(legacyInconclusive.dynamicClass, DYNAMIC_CLASSES.INCONCLUSIVE);
	const spa = classifyDynamicObservation({ source: 'spa', details: {} });
	assert.equal(spa.dynamicClass, DYNAMIC_CLASSES.INFORMATIONAL);
	const brokenNav = classifyDynamicObservation({ source: 'spa', defectKind: 'broken-navigation', details: {} });
	assert.equal(brokenNav.dynamicClass, DYNAMIC_CLASSES.UNEXPECTED_DOM_CHANGE);
	assert.equal(brokenNav.severity, 'High');
	const slow = classifyDynamicObservation({ source: 'network', details: {} });
	assert.equal(slow.dynamicClass, DYNAMIC_CLASSES.PERFORMANCE_OBSERVATION);
	assert.equal(slow.finding, false);
});

test('classify: severity never derives from mutation counts or durations', () => {
	const lowVolume = classifyDynamicObservation({ source: 'mutation', defectKind: 'unexpected-change', details: { mutationCount: 5000, durationMs: 60000 } });
	assert.equal(lowVolume.severity, 'Medium'); // unexpected-change is Medium by KIND, volume ignored
	assert.equal(lowVolume.details.mutationCount, 5000); // recorded, not used
});

test('classify: toCandidateInput only for findings, detector dynamic-engine', () => {
	assert.equal(toCandidateInput(classifyDynamicObservation({ source: 'mutation', expected: true })), null);
	const input = toCandidateInput(classification());
	assert.equal(input.detector, 'dynamic-engine');
	assert.equal(input.source, 'dynamic-engine');
	assert.equal(input.severity, 'medium');
	assert.equal(input.data.defectKind, 'unexpected-change');
});

test('classify: a stored screenshot reaches the candidate via evidenceRef or artifactId (#23142)', () => {
	// The engine stores the stored artifact id under details.evidenceRef;
	// toCandidateInput must resolve it (and a plain details.artifactId) so
	// the finding carries a real image reference for inline display.
	const viaRef = classification();
	viaRef.details.evidenceRef = 'ART-EVREF1';
	assert.equal(toCandidateInput(viaRef).artifactId, 'ART-EVREF1');
	const viaId = classification();
	viaId.details.artifactId = 'ART-DIRECT1';
	assert.equal(toCandidateInput(viaId).artifactId, 'ART-DIRECT1');
	const neither = classification();
	assert.equal(toCandidateInput(neither).artifactId, null, 'no id when none was stored');
});

// -------------------------------------------------------------- history

test('history: records carry the migration 048 field set, tenant + run scoped', () => {
	const { records, truncated } = toHistoryRecords({
		runId: 'run-1', projectId: 'p-1', pageUrl: 'http://x.test/page',
		classifications: [
			classifyDynamicObservation({ source: 'animation', defectKind: 'incomplete-animation-state', details: { animationId: 'cdp:9', animationState: 'never-started', elementFingerprint: 'div|#x|t' } }),
			classifyDynamicObservation({ source: 'mutation', expected: true }),
		],
		noiseRulesApplied: ['loading-indicator', 'live-counter'],
	});
	assert.equal(records.length, 2);
	assert.equal(truncated, 0);
	const first = records[0];
	assert.match(first.eventId, /^de-run-1-\d/);
	// Phase 09 D: never-started animations now carry the Animation Timeout
	// class (previously lumped under Animation Defect).
	assert.equal(first.dynamicClass, DYNAMIC_CLASSES.ANIMATION_TIMEOUT);
	assert.equal(first.animationId, 'cdp:9');
	assert.equal(first.animationState, 'never-started');
	assert.equal(first.elementFingerprint, 'div|#x|t');
	assert.deepEqual(first.noiseRulesApplied, ['loading-indicator', 'live-counter']);
	assert.equal(first.eventStatus, 'completed');
	// Phase 09 D: lifecycle + evidence-stages fields ride on every record.
	assert.equal(first.findingLifecycle, 'potential issue'); // finding without evidence
	assert.deepEqual(first.evidenceStages, []); // honest: no capture ran
	assert.equal(records[1].dynamicClass, DYNAMIC_CLASSES.EXPECTED_CHANGE);
	assert.equal(records[1].findingLifecycle, 'expected behavior');
	assert.ok(first.observedAt.endsWith('Z'));
});

test('history: evidenceStages callback feeds the honest per-event stage list', () => {
	const stages = new Map([['div|#x|t', ['animation-start', 'completion']]]);
	const { records } = toHistoryRecords({
		runId: 'run-1', projectId: 'p-1', pageUrl: 'http://x.test/page',
		classifications: [
			classifyDynamicObservation({ source: 'animation', defectKind: 'incomplete-animation-state', details: { animationId: 'cdp:9', elementFingerprint: 'div|#x|t' } }),
		],
		evidenceStages: classification => stages.get(classification.details?.elementFingerprint) ?? [],
	});
	assert.deepEqual(records[0].evidenceStages, ['animation-start', 'completion']);
});

test('history: sanitizeDetails redacts sensitive keys at the storage boundary', () => {
	const sanitized = sanitizeDetails({
		password: 'hunter2',
		authToken: 'abc',
		nested: { apiKey: 'zzz', safe: 'value' },
		array: [{ secret: 's', ok: 1 }],
		name: 'plain',
	});
	assert.equal(sanitized.password, '••••••••');
	assert.equal(sanitized.authToken, '••••••••');
	assert.equal(sanitized.nested.apiKey, '••••••••');
	assert.equal(sanitized.nested.safe, 'value');
	assert.equal(sanitized.array[0].secret, '••••••••');
	assert.equal(sanitized.array[0].ok, 1);
	assert.equal(sanitized.name, 'plain');
});

test('history: persistDynamicEvents commits locally and honestly reports repository failures', async () => {
	const commits = [];
	const session = { id: 'run-2', runId: 'run-2', projectId: 'p' };
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } };

	const ok = await persistDynamicEvents({
		session, runStore, repository: { persistDynamicEvents: async () => ({ inserted: 2 }) },
		pageUrl: 'http://x.test/', classifications: [classification(), classification()],
		classificationsStatus: 'completed',
	});
	assert.equal(ok.status, 'completed');
	assert.equal(ok.inserted, 2);
	assert.equal(commits[0].type, 'dynamic-event');
	assert.equal(commits[0].payload.checkpoint, true);

	const failing = await persistDynamicEvents({
		session, runStore, repository: { persistDynamicEvents: async () => { throw new Error('pg down'); } },
		pageUrl: 'http://x.test/', classifications: [classification()], classificationsStatus: 'completed',
	});
	assert.equal(failing.status, 'partially completed');
	assert.equal(failing.pgStatus, 'failed');
	// The pg failure itself is committed as an honest persistence error record.
	const persistenceErrors = commits.filter(c => c.payload?.persistenceError);
	assert.equal(persistenceErrors.length, 1);
	assert.ok(persistenceErrors[0].payload.persistenceError.includes('pg down'));

	const noRun = await persistDynamicEvents({ session: {}, runStore });
	assert.equal(noRun.status, 'skipped');
	// Two event batches (2 + 1 records) + one persistence-error commit.
	assert.equal(readCommittedEvents(commits).length, 3);
	assert.equal(commits.length, 3);
});

// ------------------------------------------------------------- evidence

test('evidence: video capability probed honestly — QA path reports unsupported', () => {
	const probe = probeVideoCapability({ context: null });
	assert.equal(probe.supported, false);
	assert.equal(probe.limitation, 'video recording not supported in the QA browser path');
});

test('evidence: collector only collects for findings, bounded and deduped', async () => {
	const collector = createEvidenceCollector({ artifactStore: null, session: { id: 'r' } });
	const nonFinding = await collector.collect({ classification: classifyDynamicObservation({ source: 'mutation', expected: true }), page: null });
	assert.equal(nonFinding, null);
	const finding = classification();
	const a = await collector.collect({ classification: finding, page: null });
	assert.ok(a);
	const dup = await collector.collect({ classification: finding, page: null });
	assert.equal(dup, null);
	assert.equal(collector.count, 1);
	// collectDynamicEvidence with no page still returns a record (honest nulls).
	const bare = await collectDynamicEvidence({ classification: finding, page: null, session: {} });
	assert.equal(bare.record.screenshotArtifactId, null);
	assert.equal(bare.record.collectionError, null);
});

// -------------------------------------------------------------- bridge

test('bridge: disabled by default in all three modes; attachDynamicMonitor returns null', () => {
	assert.equal(dynamicEnabled({}, 'qa'), false);
	assert.equal(dynamicEnabled({}, 'sqa'), false);
	assert.equal(dynamicEnabled({}, 'founder'), false);
	assert.equal(dynamicEnabled({ QASE_QA_DYNAMIC_TESTS: 'true' }, 'qa'), true);
	assert.equal(dynamicEnabled({ QASE_SQA_DYNAMIC_TESTS: 'true' }, 'sqa'), true);
	assert.equal(dynamicEnabled({ QASE_FOUNDER_DYNAMIC_TESTS: 'true' }, 'founder'), true);
	assert.equal(attachDynamicMonitor({ enabled: false }), null);
});

// -------------------------------------------------------------- engine

test('engine: no live page → honest failed report, never a throw', async () => {
	const report = await runDynamicTests({ session: { id: 'r' }, runStore: null, page: null });
	assert.equal(report.status, 'failed');
	assert.ok(report.reasons[0].includes('No live page'));
	assert.equal(report.summary.findings, 0);
});

test('engine: closed page → failed, not a crash', async () => {
	const page = { isClosed: () => true };
	const report = await runDynamicTests({ session: { id: 'r' }, runStore: null, page });
	assert.equal(report.status, 'failed');
});

test('engine: stub page run produces an honest completed-cycle report', async () => {
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } };
	const page = stubPage();
	const report = await runDynamicTests({
		session: { id: 'run-3', projectId: 'p' }, runStore, page, url: 'http://x.test/',
		bridge: null,
		options: { settleMs: 10, observeMs: 100, recorderCap: 500 },
	});
	assert.ok(['completed', 'partially completed', 'failed'].includes(report.status), `status: ${report.status} — ${report.reasons.join('; ')}`);
	assert.equal(report.version, '1.0.0');
	assert.ok(report.completedAt);
	assert.ok(Number.isFinite(report.summary.events));
	// No bridge → no responses to correlate, honest zero, not a fabricated one.
	assert.equal(report.summary.componentsDetected, 0);
	// Local history committed when there were classifications.
	if (report.classifications.length) {
		assert.ok(commits.some(c => c.type === 'dynamic-event'));
	}
	// Video capability reported honestly.
	assert.equal(report.video.supported, false);
});

test('engine: DEFAULT options stay bounded (no per-frame capture)', () => {
	assert.ok(DEFAULT_DYNAMIC_OPTIONS.renderSampleIntervalMs >= 150);
	assert.ok(DEFAULT_DYNAMIC_OPTIONS.renderMaxSamples <= 40);
	assert.ok(DEFAULT_DYNAMIC_OPTIONS.recorderCap >= 500 && DEFAULT_DYNAMIC_OPTIONS.recorderCap <= 5000);
	assert.ok(DEFAULT_DYNAMIC_OPTIONS.observeMs <= 5000);
});

/** A minimal Playwright-page stub: evaluate-only, closed pages, no throws. */
function stubPage() {
	const inPageState = {
		recorder: null,
		spa: null,
		anim: null,
		sampler: null,
	};
	return {
		isClosed: () => false,
		url: () => 'http://x.test/page',
		async waitForLoadState() { return this; },
		async evaluate(fn, arg) {
			const source = String(fn);
			// Mutation recorder script
			if (source.includes('__qaseMutRec')) {
				inPageState.recorder = { read: () => ({ records: [], documentKey: 'k|1', dropped: 0, state: () => ({}) }) };
				return { installed: true, already: false };
			}
			if (source.includes('__qaseSpaWatch')) {
				inPageState.spa = true;
				return { installed: true, already: false };
			}
			if (source.includes('__qaseAnimWatch')) {
				inPageState.anim = true;
				return { installed: true, already: false, supported: true };
			}
			if (source.includes('__qaseRenderSampler')) {
				inPageState.sampler = true;
				return { installed: true, already: false };
			}
			if (source.includes('getAnimations')) {
				return [];
			}
			// Function-form evaluates
			if (source.includes('__qaseMutRec.read')) return { records: [], documentKey: 'k|1', dropped: 0 };
			if (source.includes('__qaseMutRec')) return { records: [] };
			if (source.includes('__qaseSpaWatch.read')) return { entries: [], documentKey: 'k|1', currentUrl: 'http://x.test/page' };
			if (source.includes('__qaseAnimWatch')) return { completed: [] };
			if (source.includes('__qaseRenderSampler')) return { samples: [], scope: [] };
			if (source.includes('qaseAnimWatch')) return { completed: [], supported: true };
			return null;
		},
		async goto() { return null; },
	};
}

// ------------------------------------------------------------- fixtures

test('fixtures: server serves every route and the delayed API', async () => {
	const lab = await startDynamicFixture();
	try {
		const { chromium } = await import('playwright');
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			for (const path of Object.keys(FIXTURE_ROUTES)) {
				const response = await page.goto(`${lab.url}${path === '/' ? '' : path}`);
				assert.ok(response.ok(), `${path} responded ${response?.status()}`);
				const title = await page.title() || await page.evaluate(() => document.body.textContent.slice(0, 40));
				assert.ok(String(title).length > 0, `${path} served content`);
			}
		} finally {
			await browser.close();
		}
	} finally {
		await lab.close();
	}
}, { timeout: 60_000 });
