/**
 * Phase 3.3 (#24829/#24830) regression tests — tool outcomes, status
 * normalization, blocker presentation, browser metadata, evidence
 * association, and the four tool presentations. Pure-function tests over
 * the recorded run shapes the engine actually serves (pattern of
 * layoutFindingsView.test.js / qaEvidenceView.navigationFailure.render.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	normalizeToolCheckStatus,
	toolCheckRows,
	blockerRows,
	browserRuntimeMetadata,
	appendToolOutcomesCard,
	appendBlockersCard,
	appendBrowserMetadataCard,
	appendPlanReconciliationCard,
	planStateCounts,
	PLAN_STATE_LABELS,
	TOOL_CHECK_STATUS,
	BLOCKER_CATEGORIES
} from './toolOutcomesView.js';

/* ── DOM stub (same harness pattern as the other view tests) ────────── */
class El {
	constructor(tag, className) {
		this.tag = tag; this.className = className ?? ''; this.children = [];
		this.attrs = {}; this.dataset = {}; this.style = {}; this.href = '';
		this.classList = { add() {}, remove() {}, toggle() {} };
	}
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	setAttribute(k, v) { this.attrs[k] = v; this.dataset[k] = v; }
	get textContent() { return this.children.map(c => c.textContent ?? (typeof c === 'string' ? c : '')).join(''); }
	set textContent(v) { this.children = [{ textContent: String(v) }]; }
}
const makeCreate = () => (tag, className, text) => {
	const node = new El(tag, className);
	if (text != null) node.textContent = text;
	return node;
};
const collectText = el => {
	const out = [el.textContent ?? ''];
	for (const child of el.children ?? []) if (child instanceof El) out.push(...collectText(child));
	return out;
};

/* ── §3 status contract ─────────────────────────────────────────────── */

test('all six result-contract statuses are representable', () => {
	assert.equal(TOOL_CHECK_STATUS.PASSED, 'Passed');
	assert.equal(TOOL_CHECK_STATUS.FAILED, 'Failed');
	assert.equal(TOOL_CHECK_STATUS.INCONCLUSIVE, 'Inconclusive');
	assert.equal(TOOL_CHECK_STATUS.BLOCKED, 'Blocked');
	assert.equal(TOOL_CHECK_STATUS.INCOMPLETE, 'Incomplete');
	assert.equal(TOOL_CHECK_STATUS.NOT_APPLICABLE, 'Not Applicable');
});

test('engine statuses map onto the contract', () => {
	assert.equal(normalizeToolCheckStatus('PASSED'), 'Passed');
	assert.equal(normalizeToolCheckStatus('FAILED'), 'Failed');
	assert.equal(normalizeToolCheckStatus('NOT_APPLICABLE'), 'Not Applicable');
	assert.equal(normalizeToolCheckStatus('ERROR'), 'Blocked');
	assert.equal(normalizeToolCheckStatus('blocked'), 'Blocked');
	assert.equal(normalizeToolCheckStatus('not_executed'), 'Incomplete');
	assert.equal(normalizeToolCheckStatus('pending'), 'Incomplete');
	assert.equal(normalizeToolCheckStatus(undefined), 'Incomplete');
	assert.equal(normalizeToolCheckStatus('weird'), 'Inconclusive');
});

test('a blocked or never-executed required check is never classified as Passed', () => {
	for (const status of ['BLOCKED', 'blocked', 'ERROR', 'not_executed', 'never_executed', 'pending', 'unsupported', null, '', 'garbage', 'pass ed']) {
		assert.notEqual(normalizeToolCheckStatus(status), 'Passed', `status "${status}" must never be Passed`);
	}
});

/* ── §1/§2 four-tool rows with the full field set ───────────────────── */

const navRun = {
	id: 'run-3311', engine: 'chromium',
	environmentSnapshot: { device: 'Desktop', browserCode: 'chrome', browserVersion: '151.0' },
	runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '151.0.7922.34', platform: 'Linux x86_64', viewport: { width: 1280, height: 720 }, devicePixelRatio: 1, executionLevel: 'emulated' },
	hybrid: {
		plan: { scenarios: [] },
		navigationChecks: [
			{ checkId: 'NAV-001', label: 'Contact', status: 'FAILED', outcome: 'destination_mismatch', expected: 'https://lab.test/contact', actual: 'https://lab.test/about', observedHeading: 'About us', sourceUrl: 'https://lab.test/', dom: { tag: 'a', navRegion: 'header' }, screenshot: 'NAV-001-failure.png', browser: 'chromium', browserVersion: '151.0' }
		],
		scrollingChecks: [
			{ checkId: 'SCR-001', type: 'vertical', status: 'PASSED', outcome: null, initialPosition: { scrollTop: 0, maxScrollTop: 4000 }, finalPosition: { scrollTop: 4000, maxScrollTop: 4000 }, sourceUrl: 'https://lab.test/', browser: 'chromium', browserVersion: '151.0' }
		]
	},
	report: {
		qaEngine: {
			formValidation: [
				{ path: '/contact', form: 'contact', field: 'email', status: 'passed', detail: 'Required-field message appeared.', artifactId: 'ART-00000111' }
			]
		}
	}
};

const layoutEvidence = {
	layoutAnalyses: [
		{ url: 'https://lab.test/', records: [ { checkId: 'LAY-001', rule: 'overlapping-interactive', specCategory: 'Element Overlap', detectionStatus: 'Detected', actual: 'Two buttons overlap by 30px.', artifactId: 'ART-00000222' } ] }
	]
};

test('navigation checks render with run id, check id, tool, URL, section, expected, actual, status, evidence', () => {
	const rows = toolCheckRows(navRun, {});
	const nav = rows.find(r => r.checkId === 'NAV-001');
	assert.ok(nav, 'NAV row exists');
	assert.equal(nav.runId, 'run-3311');
	assert.equal(nav.tool, 'Navigation testing');
	assert.equal(nav.url, 'https://lab.test/');
	assert.equal(nav.pageSection, 'header');
	assert.ok(String(nav.expected).includes('contact'));
	assert.ok(String(nav.actual).includes('/about'));
	assert.ok(String(nav.actual).includes('About us'));
	assert.equal(nav.status, 'Failed');
	assert.equal(nav.evidenceRef, 'NAV-001-failure.png');
});

test('scrolling checks render the scroll type as page section and honest outcome text', () => {
	const rows = toolCheckRows(navRun, {});
	const scr = rows.find(r => r.checkId === 'SCR-001');
	assert.ok(scr);
	assert.equal(scr.tool, 'Scrolling testing');
	assert.equal(scr.pageSection, 'scroll type: vertical');
	assert.equal(scr.status, 'Passed');
	assert.equal(scr.url, 'https://lab.test/');
});

test('form validation checks render with form/field section and artifact evidence', () => {
	const rows = toolCheckRows(navRun, {});
	const form = rows.find(r => r.tool === 'Form validation testing');
	assert.ok(form);
	assert.equal(form.checkId, 'FORM--contact-contact-email');
	assert.ok(String(form.pageSection).includes('form contact'));
	assert.equal(form.status, 'Passed');
	assert.equal(form.evidenceRef, 'ART-00000111');
});

test('layout analysis records render as tool outcome rows', () => {
	const rows = toolCheckRows(navRun, layoutEvidence);
	const lay = rows.find(r => r.checkId === 'LAY-001');
	assert.ok(lay);
	assert.equal(lay.tool, 'Layout testing');
	assert.equal(lay.pageSection, 'Element Overlap');
	assert.equal(lay.status, 'Inconclusive'); // 'Detected' is unknown → honest, never Passed
	assert.equal(lay.evidenceRef, 'ART-00000222');
});

test('a run with no tool check records produces no rows (legacy shape)', () => {
	assert.deepEqual(toolCheckRows({ id: 's', hybrid: { plan: { scenarios: [] } } }, {}), []);
});

test('tool outcomes card renders all four tools and the status chips', () => {
	const card = new El('section');
	appendToolOutcomesCard(card, makeCreate(), navRun, layoutEvidence);
	const text = collectText(card).join(' ');
	for (const tool of ['Navigation testing', 'Form validation testing', 'Scrolling testing', 'Layout testing']) {
		assert.ok(text.includes(tool), `${tool} rendered`);
	}
	assert.ok(text.includes('NAV-001'));
	assert.ok(text.includes('run-3311'.slice(0, 12)));
	assert.ok(text.includes('Failed'));
	assert.ok(text.includes('no evidence recorded')); // SCR-001 passed row has no screenshot
});

test('tool outcomes card renders nothing without rows', () => {
	const card = new El('section');
	assert.equal(appendToolOutcomesCard(card, makeCreate(), { hybrid: { plan: { scenarios: [] } } }, {}), undefined);
	assert.equal(card.children.length, 0);
});

/* ── §5/§6 browser metadata: execution environment, not selection ───── */

test('browser metadata prefers observed runtime facts over selected configuration', () => {
	const session = {
		engine: 'chromium',
		environmentSnapshot: { device: 'iPhone 15', browserCode: 'safari', browserVersion: '17.0', platform: 'ios' },
		runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '151.0.7922.34', platform: 'Linux x86_64', viewport: { width: 390, height: 844 }, devicePixelRatio: 3, executionLevel: 'emulated' }
	};
	const rows = browserRuntimeMetadata(session);
	const map = Object.fromEntries(rows);
	assert.equal(map['Operating system'], 'Linux x86_64'); // ACTUAL, not ios
	assert.equal(map['Rendering engine'], 'Chromium (Blink)'); // actual engine
	assert.match(map['Viewport (observed)'], /390 × 844/);
	assert.match(map['Execution'], /Emulated/);
	assert.match(map['Selection note'], /Selected safari, executed chromium/);
});

test('branded-binary fallback is stated, never hidden', () => {
	const session = {
		engine: 'chromium',
		environmentSnapshot: { device: 'Desktop', browserCode: 'safari', browser: 'Safari' },
		runtimeFacts: { launchedEngineId: 'chromium', brandedBinary: { fallbackUsed: true, error: 'libgstreamer missing' } }
	};
	const map = Object.fromEntries(browserRuntimeMetadata(session));
	assert.match(map['Fallback'], /Safari browser failed to start/);
	assert.match(map['Fallback'], /bundled chromium engine/);
});

test('a session without runtime facts or snapshot renders no metadata card', () => {
	assert.deepEqual(browserRuntimeMetadata({}), []);
	const card = new El('section');
	assert.equal(appendBrowserMetadataCard(card, makeCreate(), {}), undefined);
});

test('browser metadata card renders the observed values with source note', () => {
	const card = new El('section');
	appendBrowserMetadataCard(card, makeCreate(), navRun);
	const text = collectText(card).join(' ');
	assert.ok(text.includes('Execution environment'));
	assert.ok(text.includes('151.0.7922.34'));
	assert.ok(text.includes('Linux x86_64'));
	assert.ok(text.includes('1280 × 720'));
	assert.ok(text.includes('not the selected configuration'));
});

/* ── §4 blockers, all seven categories from recorded data ───────────── */

test('all seven blocker categories are defined and renderable', () => {
	assert.equal(Object.keys(BLOCKER_CATEGORIES).length, 7);
	for (const key of Object.keys(BLOCKER_CATEGORIES)) assert.ok(BLOCKER_CATEGORIES[key].length > 0);
});

const blockedRun = {
	id: 'run-b1', engine: 'webkit',
	hybrid: {
		plan: { scenarios: [
			{ id: 's1', title: 'Contact form validation', state: 'unsupported', reason: 'Webkit is not supported for this journey.' },
			{ id: 's2', title: 'Search overlay', state: 'blocked', reason: 'A location permission popup covers the search controls.' }
		] },
		limitations: [
			{ message: 'The reasoning model is unavailable (reasoner disabled), so AI exploration was skipped.' },
			{ message: 'Geolocation permission was denied by the run policy.' },
			{ message: 'Unrelated note about coverage.' }
		],
		navigationChecks: [ { checkId: 'NAV-002', status: 'ERROR', outcome: 'engine_failure', type: 'nav' } ]
	},
	report: {
		navigationFailure: { category: 'browser_launch', browser: 'Safari', browserVersion: '26.5', originalError: 'error while loading shared libraries: libgstreamer-1.0.so.0' },
		qaEngine: {}
	},
	findings: [ { title: 'Broken submit button', status: 'new', data: { checkId: 'NAV-001' } } ] // no artifact → missing evidence
};

test('blocker rows cover all seven categories from a recorded blocked run', () => {
	const rows = blockerRows(blockedRun, { findings: blockedRun.findings });
	const cats = new Set(rows.map(r => r.category));
	for (const key of ['ai_model_unavailable', 'browser_unsupported', 'browser_launch_failure', 'permission_restriction', 'tool_execution_failure', 'blocked_page_control', 'missing_evidence']) {
		assert.ok(cats.has(key), `category ${key} present`);
	}
});

test('an unavailable feature or failed page action does not imply a model outage', () => {
	const limitations = [
		'Screenshot interpretation is unavailable. JEV Decisions uses text inputs only. GLM-5.2 accepts text only.',
		'Screenshot interpretation is unavailable. Image input has not been verified for the configured reasoning model.',
		'Email validation failed.', 'JEV selected a link that failed to load.',
		'JEV decisions were unavailable (JEV action budget reached).',
		'JEV decisions were unavailable (QASE_QA_JEV_TRIAGE_RESERVE (2) covers the whole JEV call budget).'
	];
	assert.deepEqual(blockerRows({ hybrid: { limitations } }), []);
});

test('a later model failure is still reported once per check after successful calls', () => {
	const message = 'JEV decisions were unavailable (HTTP 503). Applicable deterministic tools continued.';
	const hybrid = { models: { jev: { calls: 5, failures: 1 } }, limitations: [
		{ checkId: 'a', message }, { checkId: 'a', message }, { checkId: 'b', message },
		'The reasoning model (the brain) was unavailable, so JEV tested without screen reviews.',
		'AI journeys were skipped: no reasoning model is configured.'
	] };
	const rows = blockerRows({ hybrid });
	assert.deepEqual(rows.map(row => row.checkId), ['a', 'b', null, null]);
	assert.ok(rows.every(row => row.category === 'ai_model_unavailable'));
});

test('blocked page control derives from the recorded popup reason', () => {
	const rows = blockerRows(blockedRun, { findings: blockedRun.findings });
	const bpc = rows.find(r => r.category === 'blocked_page_control');
	assert.ok(bpc);
	assert.match(bpc.detail, /location permission popup/);
});

test('missing evidence derives only from findings with no artifact or refs', () => {
	const rows = blockerRows(blockedRun, { findings: [ { title: 'T', status: 'new', artifactId: 'ART-1' } ] });
	assert.equal(rows.filter(r => r.category === 'missing_evidence').length, 0);
});

test('a clean run has no blocker rows and renders no blockers card', () => {
	const clean = { hybrid: { plan: { scenarios: [ { id: 's', title: 'x', state: 'passed' } ] }, limitations: [] }, report: {} };
	assert.deepEqual(blockerRows(clean, { findings: [ { title: 'T', artifactId: 'ART-1', status: 'new' } ] }), []);
	const card = new El('section');
	assert.equal(appendBlockersCard(card, makeCreate(), clean, {}), undefined);
});

test('blockers card renders categories with detail', () => {
	const card = new El('section');
	appendBlockersCard(card, makeCreate(), blockedRun, { findings: blockedRun.findings });
	const text = collectText(card).join(' ');
	assert.ok(text.includes('Blockers'));
	assert.ok(text.includes('Browser launch failure'));
	assert.ok(text.includes('Blocked page control'));
	assert.ok(text.includes('libgstreamer'));
});

/* ── evidence association ───────────────────────────────────────────── */

test('evidence refs follow check ids through the finding index', () => {
	const finding = { data: { checkId: 'NAV-001' }, evidenceRefs: [ { type: 'screenshot', id: 'ART-99', ref: 'NAV-001-failure.png' } ] };
	const rows = toolCheckRows({ id: 'r', hybrid: { navigationChecks: [ { checkId: 'NAV-001', status: 'FAILED', url: 'https://x.test/' } ] } }, { findings: [finding] });
	// Phase 2.3 (#24826): the finding's evidenceRefs ART- id is the fallback
	// evidence link when the check record carries no artifact id — this is
	// what makes real (engine-record) rows link to a resolvable artifact.
	assert.equal(rows[0].evidenceRef, 'ART-99', 'finding evidenceRef id used when record has none');
	const withFinding = toolCheckRows({ id: 'r', hybrid: { navigationChecks: [ { checkId: 'NAV-001', status: 'FAILED', url: 'https://x.test/', finding } ] } }, {});
	assert.equal(withFinding[0].evidenceRef, 'ART-99');
	// The check's OWN artifact id (Phase 2.3 engine fix) wins over the legacy
	// fileName so the artifacts route resolves it.
	const withArtifact = toolCheckRows({ id: 'r', hybrid: { navigationChecks: [ { checkId: 'NAV-001', status: 'FAILED', url: 'https://x.test/', screenshotArtifactId: 'ART-00000111', screenshot: 'NAV-001-failure.png' } ] } }, {});
	assert.equal(withArtifact[0].evidenceRef, 'ART-00000111', 'check record artifact id takes precedence');
});

/* ── Dec-15 (#24838): Plan ↔ Results reconciliation ────────────────── */

test('planStateCounts: nonzero states only, plan-first order', () => {
	const counts = planStateCounts({ total: 10, passed: 6, failed: 2, blocked: 1, pending: 1, running: 0, not_executed: 0 });
	assert.deepEqual(counts.map(c => c.state), ['passed', 'failed', 'blocked', 'pending']);
	assert.deepEqual(counts.map(c => c.count), [6, 2, 1, 1]);
	assert.deepEqual(planStateCounts(null), []);
	assert.deepEqual(planStateCounts({}), []);
});

test('reconciliation card renders state chips, findings count, not-executed warning', () => {
	const card = new El('section');
	appendPlanReconciliationCard(card, makeCreate(), { hybrid: { plan: { summary: { total: 8, passed: 4, failed: 2, blocked: 1, pending: 1 } } } }, { findings: [{}, {}, {}] });
	const text = collectText(card).join(' ');
	assert.ok(text.includes('Plan'));
	assert.ok(text.includes('4 Passed'));
	assert.ok(text.includes('2 Failed'));
	assert.ok(text.includes('1 Blocked'));
	assert.ok(text.includes('1 Pending'));
	assert.ok(text.includes('Findings: 3'));
	assert.ok(/did not finish/.test(text));
	assert.ok(/NOT counted as Passed/.test(text));
});

test('reconciliation never folds pending/not-executed into Passed', () => {
	const card = new El('section');
	appendPlanReconciliationCard(card, makeCreate(), { hybrid: { plan: { summary: { total: 5, passed: 2, not_executed: 3 } } } }, { findings: [] });
	const text = collectText(card).join(' ');
	assert.ok(text.includes('2 Passed'));
	assert.ok(text.includes('3 Not executed'));
	assert.ok(!/3 Passed|5 Passed/.test(text));
	assert.ok(/NOT counted as Passed/.test(text));
});

test('reconciliation sums and unaccounted line', () => {
	const card = new El('section');
	// total 6 but only 5 states counted → unaccounted
	appendPlanReconciliationCard(card, makeCreate(), { hybrid: { plan: { summary: { total: 6, passed: 5 } } } }, { findings: [] });
	const text = collectText(card).join(' ');
	assert.ok(/unaccounted/.test(text));
	const complete = new El('section');
	appendPlanReconciliationCard(complete, makeCreate(), { hybrid: { plan: { summary: { total: 5, passed: 5 } } } }, { findings: [] });
	assert.ok(/All 5 planned scenarios/.test(collectText(complete).join(' ')));
});

test('player reconciliation uses recorded outcomes when the stored count omits an inconclusive check', () => {
	const recorded = [
		{ id: 'page-0', state: 'passed' },
		{ id: 'journey-0', state: 'inconclusive' }
	];
	const card = new El('section');
	appendPlanReconciliationCard(card, makeCreate(), {
		hybrid: { plan: { summary: { total: 2, passed: 1 } } },
		report: { qaEngine: { plan: { scenarios: recorded } } }
	});
	const text = collectText(card).join(' ');
	assert.match(text, /1 Passed/);
	assert.match(text, /1 Inconclusive/);
	assert.match(text, /All 2 planned scenarios reached a recorded state/);
	assert.doesNotMatch(text, /unaccounted/);
});

test('reconciliation renders nothing without a plan summary', () => {
	const card = new El('section');
	assert.equal(appendPlanReconciliationCard(card, makeCreate(), { hybrid: {} }, { findings: [] }), undefined);
	assert.equal(appendPlanReconciliationCard(card, makeCreate(), {}, { findings: [] }), undefined);
	assert.equal(appendPlanReconciliationCard(card, makeCreate(), null, { findings: [] }), undefined);
	assert.equal(card.children.length, 0);
});
