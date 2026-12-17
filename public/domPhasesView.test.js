import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomPhasesView, } from './domPhasesView.js';

/** Minimal fake-DOM sufficient for the view's createElement usage. */
function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', value: '', hidden: false, disabled: false,
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		append(...items) { this.children.push(...items); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; }
	});
	return { createElement: make };
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

function makeElements(doc) {
	const el = () => doc.createElement('div');
	return {
		notice: el(), summary: el(), trackTabs: el(), table: el(), tbody: el(), empty: el(), refresh: el(),
		drawer: doc.createElement('dialog'), drawerBody: el(), drawerClose: el()
	};
}

const phaseRow = (overrides = {}) => ({
	phaseNumber: 5,
	phaseName: 'CSS/layout',
	phaseDescription: 'CSS and layout analysis module',
	primaryStatus: 'Not Started',
	implementationStatus: 'Not Started',
	integrationStatus: 'Not Started',
	testingStatus: 'Not Started',
	dependencyStatus: 'Environment Unavailable',
	dependencyBlockedReasons: ['QASE_SAFARI_WEBDRIVER_URL not configured'],
	dependencies: [3],
	retryCount: 0,
	knownIssues: [],
	...overrides
});

function makeHarness({ phases = [phaseRow()], role = 'developer', apiImpl } = {}) {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const calls = { api: [] };
	const view = createDomPhasesView({
		documentRef: doc, elements,
		api: async (path, options) => {
			calls.api.push({ path, options });
			if (apiImpl) return apiImpl(path, options, calls);
			return { phases };
		},
		toast: () => {}, fail: error => { calls.failed = error; },
		role: () => role
	});
	return { view, elements, calls, doc };
}

test('registry renders 14 rows with three sub-status chips and the dependency chip', async () => {
	const rows = [];
	for (let i = 1; i <= 14; i++) rows.push(phaseRow({ phaseNumber: i }));
	const { view, elements, calls } = makeHarness({ phases: rows });
	await view.load();
	assert.equal(calls.api[0].path, '/dom-phases');
	assert.equal(elements.tbody.children.length, 14);
	const row5 = elements.tbody.children[4];
	const html = JSON.stringify(row5.children);
	assert.match(text(row5), /CSS\/layout/);
	// Three sub-status chips + primary.
	const chips = findAll(row5, node => String(node.className).includes('status-chip'));
	assert.ok(chips.length >= 4, 'primary + 3 sub chips');
	assert.match(html, /Impl Not Started/);
	assert.match(html, /Intg Not Started/);
	assert.match(html, /Test Not Started/);
	// Dependency chip with the honest Environment Unavailable status.
	assert.match(text(row5), /Dependency Environment Unavailable/);
	// No invented timestamps when nothing has run.
	assert.match(text(row5), /—/);
});

test('read-only role gets a notice and actions still render (server gates mutations)', async () => {
	const { view, elements } = makeHarness({ role: 'viewer' });
	await view.load();
	assert.match(elements.notice.textContent, /read-only role/);
	const buttons = findAll(elements.tbody, node => node.tagName === 'BUTTON');
	assert.ok(buttons.length > 0, 'buttons render; the server is the enforcement point');
});

test('execute action posts to the real endpoint and reloads the registry', async () => {
	const { view, elements, calls } = makeHarness();
	await view.load();
	const buttons = findAll(elements.tbody, node => node.tagName === 'BUTTON');
	const execute = buttons.find(node => node.textContent === 'Execute');
	assert.ok(execute, 'Execute button present');
	let secondLoad = 0;
	calls.api.push; // no-op
	const originalApiCalls = calls.api.length;
	// Override api for the action call: the harness apiImpl only covers the first load.
	// Instead, re-run through act() with a fresh harness whose api handles both.
	const doc = fakeDocument();
	const elements2 = makeElements(doc);
	let executed = false;
	const view2 = createDomPhasesView({
		documentRef: doc, elements: elements2,
		api: async path => {
			if (path === '/dom-phases/5/execute') { executed = true; return { report: { outcome: 'completed' }, execution: { executionId: 'abc-123' } }; }
			return { phases: [phaseRow({ primaryStatus: 'Completed', implementationStatus: 'Completed', integrationStatus: 'Completed', testingStatus: 'Completed' })] };
		},
		toast: () => {}, fail: () => {}, role: () => 'developer'
	});
	await view2.load();
	const buttons2 = findAll(elements2.tbody, node => node.tagName === 'BUTTON');
	await view2.act(elements2._phase ?? phaseRow(), 'execute', 'Executing');
	assert.ok(executed, 'POST /dom-phases/5/execute issued');
	assert.match(elements2.notice.textContent, /completed/);
	assert.match(elements2.notice.textContent, /abc-123/);
});

test('409 blocked response surfaces the controller message verbatim', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const error = new Error('Phase 5 is blocked: prerequisite phase 3 (DOM inspection) is not completed. Complete it first.');
	error.status = 409;
	const view = createDomPhasesView({
		documentRef: doc, elements,
		api: async path => {
			if (path === '/dom-phases/5/execute') throw error;
			return { phases: [phaseRow()] };
		},
		toast: () => {}, fail: () => {}, role: () => 'developer'
	});
	await view.load();
	await view.act(phaseRow(), 'execute', 'Executing');
	assert.match(elements.notice.textContent, /prerequisite phase 3 \(DOM inspection\)/);
});

test('drawer renders append-only execution history with steps, tests and evidence', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) {
				return {
					executions: [
						{
							executionId: 'b0000000-1111-2222-3333-444444444444', requestedAction: 'execute', status: 'Completed',
							startedAt: '2026-12-07T10:00:00Z', durationMs: 4200,
							steps: [{ step: 1, name: 'identify-phase', status: 'completed', detail: 'phase 5' }],
							tests: { summary: { tests: 4, pass: 4, fail: 0, skipped: 0 } },
							evidence: [{ artifactId: 'ART-00000001', label: 'test output' }],
							error: null
						},
						{
							executionId: 'c0000000-1111-2222-3333-444444444444', requestedAction: 'retry', status: 'Failed',
							startedAt: '2026-12-06T09:00:00Z', durationMs: 1200,
							steps: [], tests: null, evidence: [],
							error: 'Test failures: 2 failing test(s).'
						}
					]
				};
			}
			return { phases: [phaseRow()] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow());
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Phase 5 — CSS\/layout/);
	assert.match(drawerText, /Dependencies: 3/);
	assert.match(drawerText, /b0000000/);
	assert.match(drawerText, /c0000000/); // append-only: BOTH records visible
	assert.match(drawerText, /4 total · 4 passed · 0 failed/);
	assert.match(drawerText, /ART-00000001/);
	assert.match(drawerText, /Error: Test failures: 2 failing test\(s\)\./);
});

test('drawer shows an honest empty state when no executions exist', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) return { executions: [] };
			return { phases: [phaseRow()] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow());
	assert.match(text(elements.drawerBody), /No executions recorded yet/);
});

// ---------------------------------------------------------------------------
// Phase 3 drawer · Safari inspection section (ticket #23535)
// HONESTY: mock api responses below are LABELED FAKES — they prove view
// rendering only, never real Safari inspection data.
// ---------------------------------------------------------------------------

const phase3Row = (overrides = {}) => phaseRow({
	phaseNumber: 3, phaseName: 'DOM inspection', phaseDescription: 'DOM inspection engine',
	dependencies: [2], ...overrides
});

test('phase 3 drawer renders the inspection section with real API data (labeled fake)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/3/executions')) return { executions: [] };
			if (path === '/safari/dom-inspection') {
				return {
					executed: true, status: 'initialized',
					inspection: {
						inspectionId: 'insp-123', documentUrl: 'https://example.com/target',
						extractedAt: '2026-12-08T00:00:00.000Z', elementCount: 2, restrictionCount: 1,
						summary: { inspectionStatus: 'partially completed' },
						selectorSummary: { 'valid-unique': 2, invalid: 0 }
					}
				};
			}
			if (path === '/safari/dom-inspection/restrictions') {
				return { executed: true, inspectionId: 'insp-123', restrictions: [{ contextId: 'ctx-frame-1', reason: 'cross-origin iframe: access restricted by browser security policy' }] };
			}
			if (path.startsWith('/safari/dom-inspection/elements')) {
				return { executed: true, inspectionId: 'insp-123', total: 2, elements: [
					{ elementId: 'safari-el-0', tagName: 'div', cssSelector: '#root', selectorStatuses: { combined: 'valid-unique' }, inspectionStatus: 'completed' },
					{ elementId: 'safari-el-1', tagName: 'button', cssSelector: '#submit-btn', selectorStatuses: { combined: 'valid-unique' }, inspectionStatus: 'completed' }
				] };
			}
			return { phases: [phase3Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase3Row());
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Safari DOM inspection/);
	assert.match(drawerText, /insp-123/);
	assert.match(drawerText, /elements: 2/);
	assert.match(drawerText, /partially completed/);
	assert.match(drawerText, /cross-origin iframe/);
	assert.match(drawerText, /safari-el-0 div — valid-unique \(completed\)/);
	assert.match(drawerText, /Selectors — valid-unique: 2/);
});

test('phase 3 drawer shows the honest not-executed state (no fabricated data)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/3/executions')) return { executions: [] };
			if (path === '/safari/dom-inspection') {
				return { executed: false, status: 'not_executed', reason: 'No Safari DOM inspection has been recorded yet (a real macOS WebDriver endpoint is required to execute Phase 03 live).' };
			}
			return { phases: [phase3Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase3Row());
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No inspection on record/);
	assert.match(drawerText, /macOS WebDriver endpoint/);
	// No fabricated records sneak in.
	assert.ok(!/safari-el-/.test(drawerText));
	assert.ok(!/restrictions:/i.test(drawerText.replace(/Dependencies:/, '')));
});

test('phase 3 drawer renders API errors verbatim (never silent)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/3/executions')) return { executions: [] };
			if (path === '/safari/dom-inspection') throw new Error('SAFARI_INSPECTION_UNAVAILABLE: store not wired');
			return { phases: [phase3Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase3Row());
	assert.match(text(elements.drawerBody), /Inspection data unavailable: SAFARI_INSPECTION_UNAVAILABLE/);
});

test('phase 5 drawer renders the snapshot section with stored snapshots and diff summaries', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) return { executions: [] };
			if (path === '/safari/dom-snapshots') return {
				executed: true, count: 2, runId: 'run-1', snapshots: [
					{ snapshotId: 's1', sequenceNumber: 1, status: 'completed', elements: 42, pageUrl: 'https://example.test/', capturedAt: '2026-12-10T10:00:00Z' },
					{ snapshotId: 's2', sequenceNumber: 2, status: 'completed', elements: 45, pageUrl: 'https://example.test/', capturedAt: '2026-12-10T10:00:02Z' }
				]
			};
			if (path === '/safari/dom-diffs') return {
				executed: true, count: 1, diffs: [{
					diffId: 'diff-s2<-s1',
					report: {
						snapshotPair: { previous: { snapshotId: 's1' }, current: { snapshotId: 's2' } },
						totalChanges: 3, counts: { added: 1, removed: 1, 'text-change': 1 }, potentialDefectCount: 1
					}
				}]
			};
			return { phases: [phaseRow({ phaseName: 'DOM Snapshot and Change Detection' })] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow({ phaseName: 'DOM Snapshot and Change Detection' }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Safari DOM snapshots \(Phase 05\)/);
	assert.match(drawerText, /2 stored snapshot\(s\) for run run-1/);
	assert.match(drawerText, /s1 · #1 · completed \(42 elements\)/);
	assert.match(drawerText, /Difference reports \(1\)/);
	assert.match(drawerText, /diff-s2<-s1 \(s1 → s2\)/);
	assert.match(drawerText, /3 change\(s\) \(added: 1 · removed: 1 · text-change: 1\)/);
	assert.match(drawerText, /1 potential defect\(s\)/);
});

test('phase 5 drawer renders the honest empty state (no snapshots on record)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) return { executions: [] };
			if (path === '/safari/dom-snapshots') return { executed: false, reason: 'No Safari DOM snapshots have been stored yet.', snapshots: [], count: 0 };
			return { phases: [phaseRow({ phaseName: 'DOM Snapshot and Change Detection' })] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow({ phaseName: 'DOM Snapshot and Change Detection' }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No snapshots on record — No Safari DOM snapshots have been stored yet/);
	assert.ok(!/Difference reports/.test(drawerText));
	// No fabricated snapshot ids sneak in.
	assert.ok(!/s-\d/.test(drawerText));
});

test('phase 5 drawer renders API errors verbatim (never silent)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) return { executions: [] };
			if (path === '/safari/dom-snapshots') throw new Error('SAFARI_INSPECTION_UNAVAILABLE: storage not wired');
			return { phases: [phaseRow({ phaseName: 'DOM Snapshot and Change Detection' })] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow({ phaseName: 'DOM Snapshot and Change Detection' }));
	assert.match(text(elements.drawerBody), /Phase 05 data unavailable: SAFARI_INSPECTION_UNAVAILABLE/);
});

test('phase 5 drawer does NOT render the phase-3 inspection section (phase gating)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/5/executions')) return { executions: [] };
			return { phases: [phaseRow({ phaseName: 'DOM Snapshot and Change Detection' })] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow({ phaseName: 'DOM Snapshot and Change Detection' }));
	assert.ok(!/Safari DOM inspection/.test(text(elements.drawerBody)));
});

const phase7Row = (overrides = {}) => phaseRow({
	phaseNumber: 7, phaseName: 'Accessibility Analysis Engine', phaseDescription: 'Safari accessibility analysis',
	dependencies: [3], ...overrides
});

test('phase 7 drawer renders the a11y section with real API data (labeled fake)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/7/executions')) return { executions: [] };
			if (path === '/safari/a11y') {
				return {
					executed: true, scanId: 'scan-77', pageUrl: 'https://example.com/target', safariVersion: '18.2',
					scanStatus: 'partially-completed',
					summary: { findings: 3, bySeverity: { critical: 1, high: 1, medium: 1 }, checksExecuted: 6, checksBlocked: 3 },
					noConformanceClaim: { disclaimer: 'Automated accessibility testing cannot establish WCAG conformance — manual review is required.' }
				};
			}
			if (path === '/safari/a11y/checks') {
				return { executed: true, checksExecuted: 6, checksBlocked: 3, checks: {
					extraction: { status: 'Passed' },
					keyboard: { status: 'Needs Manual Review' },
					axe: { status: 'Passed' }
				} };
			}
			if (path.startsWith('/safari/a11y/findings')) {
				return { executed: true, total: 3, findings: [
					{ finding_id: 'f1', severity: 'critical', category: 'WCAG Violation', status: 'Failed', wcag_criteria: ['WCAG 2.1 4.1.2'], element: { selector: 'button:nth-child(2)' } },
					{ finding_id: 'f2', severity: 'medium', category: 'Manual Verification Required', status: 'Needs Manual Review', wcag_criteria: [] }
				] };
			}
			return { phases: [phase7Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase7Row());
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Safari accessibility scan \(Phase 07\)/);
	assert.match(drawerText, /scan-77/);
	assert.match(drawerText, /Safari 18\.2/);
	assert.match(drawerText, /critical: 1/);
	assert.match(drawerText, /keyboard — Needs Manual Review/);
	assert.match(drawerText, /WCAG 2\.1 4\.1\.2/);
	assert.match(drawerText, /manual review is required/i);
});

test('phase 7 drawer shows the honest not-executed state with tree-capability disclosure', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/7/executions')) return { executions: [] };
			if (path === '/safari/a11y') {
				return { executed: false, status: 'not_executed', reason: 'No Safari Phase 07 accessibility scan has been recorded yet (a real macOS WebDriver endpoint is required to execute it live).', capability: 'accessibility-tree-inspection: not_supported' };
			}
			return { phases: [phase7Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase7Row());
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No Phase 07 scan on record/);
	assert.match(drawerText, /macOS WebDriver endpoint/);
	assert.match(drawerText, /not supported by Safari WebDriver/);
	assert.ok(!/critical:/.test(drawerText), 'no fabricated severity data');
});

test('phase 7 drawer renders API errors verbatim (never silent)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/7/executions')) return { executions: [] };
			if (path === '/safari/a11y') throw new Error('SAFARI_A11Y_UNAVAILABLE: store not wired');
			return { phases: [phase7Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase7Row());
	assert.match(text(elements.drawerBody), /Phase 07 data unavailable: SAFARI_A11Y_UNAVAILABLE/);
});

test('phase 7 drawer does NOT render the phase-3 inspection section (phase gating)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/dom-phases/7/executions')) return { executions: [] };
			return { phases: [phase7Row()] };
		}
	});
	await view.load();
	await view.openDrawer(phase7Row());
	assert.ok(!/Safari DOM inspection/.test(text(elements.drawerBody)));
});

// ---------------------------------------------------------------------------
// Edge track switcher (Prompt 01 · #24340). HONESTY: mock api responses are
// LABELED FAKES proving view wiring only — the real data comes from the
// Phase Execution Controller's Edge routes (/api/dom-phases/edge).
// ---------------------------------------------------------------------------

const edgePhaseRow = (overrides = {}) => phaseRow({
	phaseName: 'Edge Browser Connection',
	phaseDescription: 'Real Microsoft Edge (msedge channel) connection and capability verification',
	dependencyStatus: 'Environment Unavailable',
	dependencyBlockedReasons: ['Dependency Environment Unavailable: No Microsoft Edge binary found on the host.'],
	dependencies: [1],
	...overrides
});

test('track tabs render Safari and Edge, Safari active by default (no change for existing users)', async () => {
	const { view, elements, calls } = makeHarness({ phases: [phaseRow()] });
	await view.load();
	assert.equal(calls.api[0].path, '/dom-phases');
	const tabs = elements.trackTabs.children;
	assert.equal(tabs.length, 2);
	assert.match(tabs[0].textContent, /Safari phases/);
	assert.match(tabs[1].textContent, /Edge phases/);
	assert.equal(String(tabs[0].className), 'dp-tab dp-tab-active');
	assert.equal(String(tabs[1].className), 'dp-tab');
	assert.equal(tabs[0].attributes['aria-current'], 'true');
	assert.equal(tabs[1].attributes['aria-current'], undefined);
});

test('switching to the Edge track loads /dom-phases/edge and renders its phases', async () => {
	const calls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			calls.push(path);
			if (path === '/dom-phases') return { phases: [phaseRow()] };
			if (path === '/dom-phases/edge') {
				const rows = [];
				for (let i = 1; i <= 14; i++) rows.push(edgePhaseRow({ phaseNumber: i }));
				return { phases: rows };
			}
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	assert.ok(calls.includes('/dom-phases/edge'));
	assert.equal(elements.tbody.children.length, 14);
	// Edge row identity + honest blocked dependency chip.
	assert.match(text(elements.tbody.children[1]), /Edge Browser Connection/);
	assert.match(text(elements.tbody.children[1]), /Dependency Environment Unavailable/);
	assert.match(text(elements.tbody.children[1]), /No Microsoft Edge binary found/);
	// Active tab flips; Safari loses aria-current.
	const tabs = elements.trackTabs.children;
	assert.equal(String(tabs[1].className), 'dp-tab dp-tab-active');
	assert.equal(tabs[1].attributes['aria-current'], 'true');
	assert.equal(tabs[0].attributes['aria-current'], undefined);
});

test('Edge track actions post to the Edge routes (/dom-phases/edge/:number/:action)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const paths = [];
	const view = createDomPhasesView({
		documentRef: doc, elements,
		api: async path => {
			paths.push(path);
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 1, primaryStatus: 'Not Started', dependencyStatus: 'Satisfied', dependencies: [] })] };
			if (path === '/dom-phases/edge/1/execute') return { report: { outcome: 'completed' }, execution: { executionId: 'edge-exec-1' } };
			return { phases: [] };
		},
		toast: () => {}, fail: () => {}, role: () => 'developer'
	});
	await view.load();
	await view.selectTrack('edge');
	await view.act(edgePhaseRow({ phaseNumber: 1 }), 'execute', 'Executing');
	assert.ok(paths.includes('/dom-phases/edge/1/execute'));
	assert.match(elements.notice.textContent, /completed/);
	assert.match(elements.notice.textContent, /edge-exec-1/);
});

test('Edge track drawer reads Edge execution history and skips Safari detail sections', async () => {
	const safariCalls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/safari/dom-inspection') { safariCalls.push(path); return { executed: false }; }
			if (path.startsWith('/dom-phases/edge/3/executions')) {
				return { executions: [
					{ executionId: 'e0000000-1111-2222-3333-444444444444', requestedAction: 'execute', status: 'Blocked', startedAt: '2026-12-11T10:00:00Z', durationMs: 300, steps: [{ step: 4, name: 'dependency-validation', status: 'blocked', detail: 'environment unavailable' }], tests: null, evidence: [], error: 'Dependency Environment Unavailable: No Microsoft Edge binary found on the host.' }
				] };
			}
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 3 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 3, dependencies: [2] }));
	const drawerText = text(elements.drawerBody);
	// Append-only Edge history visible with the honest blocked error.
	assert.match(drawerText, /e0000000/);
	assert.match(drawerText, /No Microsoft Edge binary found/);
	assert.match(drawerText, /dependency-validation/);
	// The Safari /safari/* detail sections are NEVER called on the Edge track.
	assert.equal(safariCalls.length, 0);
	assert.ok(!/Safari DOM inspection/.test(drawerText));
});

test('read-only role notice persists on the Edge track (server remains the gate)', async () => {
	const { view, elements } = makeHarness({
		role: 'viewer',
		apiImpl: (path) => {
			if (path === '/dom-phases') return { phases: [phaseRow()] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow()] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	assert.match(elements.notice.textContent, /read-only role/);
	const buttons = findAll(elements.tbody, node => node.tagName === 'BUTTON');
	assert.ok(buttons.length > 0, 'buttons render; the server is the enforcement point');
});

test('switching tracks does not issue any mutating API call (EPC-020 at the UI surface)', async () => {
	const mutations = [];
	const { view } = makeHarness({
		apiImpl: (path, options) => {
			if (options?.method === 'POST') mutations.push(path);
			if (path === '/dom-phases') return { phases: [phaseRow()] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow()] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.selectTrack('safari');
	assert.equal(mutations.length, 0);
});

test('unknown track ids are ignored; onTrackChange fires only on a real switch', async () => {
	const changes = [];
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createDomPhasesView({
		documentRef: doc, elements,
		api: async path => (path === '/dom-phases/edge' ? { phases: [edgePhaseRow()] } : { phases: [phaseRow()] }),
		toast: () => {}, fail: () => {}, role: () => 'developer',
		onTrackChange: trackId => changes.push(trackId)
	});
	await view.load();
	await view.selectTrack('chrome'); // unknown — no-op
	await view.selectTrack('edge');
	await view.selectTrack('edge'); // same track — no-op
	assert.deepEqual(changes, ['edge']);
});

test('track switch API failure surfaces verbatim (never fabricated phases)', async () => {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	let failOnce = true;
	const view = createDomPhasesView({
		documentRef: doc, elements,
		api: async path => {
			if (path === '/dom-phases') return { phases: [phaseRow()] };
			if (path === '/dom-phases/edge' && failOnce) { failOnce = false; throw new Error('DOM_PHASE_UNAVAILABLE: Edge phase services not wired in this store mode.'); }
			return { phases: [edgePhaseRow()] };
		},
		toast: () => {}, fail: () => {}, role: () => 'developer'
	});
	await view.load();
	await view.selectTrack('edge').catch(() => {});
	// Honest state: no rows rendered from the failed load (the tab IS active
	// but the table shows the empty state, never invented Safari rows).
	assert.equal(elements.tbody.children.length, 0);
});

// ---------------------------------------------------------------------------
// Edge Phase 04 drawer section (#24458) — /api/edge/inspections/phase4
// ---------------------------------------------------------------------------

const edgePhase4Report = (overrides = {}) => ({
	executed: true,
	inspectionId: 'edge-p4-ui-1',
	status: 'completed',
	documentUrl: 'https://edge.example.test/app',
	extractedAt: '2026-12-12T10:00:00.000Z',
	sessionId: 'edge-s1',
	phase4: {
		hierarchy: {
			counts: { totalNodes: 42, shadowHosts: 2, shadowElements: 8, closedShadowBoundaries: 1, totalFrames: 2, inspectedFrames: 1, blockedFrames: 1, inaccessibleBoundaries: 2, partialScopes: 0 },
			status: { inspectionStatus: 'completed', reasons: [] },
			tree: [
				{ tagName: 'html', inspectionStatus: 'INSPECTED', children: [
					{ tagName: 'my-widget', inspectionStatus: 'INSPECTED', shadowRootId: 'sh-1', children: [] },
					{ tagName: 'iframe', inspectionStatus: 'INSPECTED', frameReference: { frameId: 'frame-1' }, children: [
						{ nodeType: 'frame-document', inspectionStatus: 'BLOCKED_BY_BROWSER_SECURITY', note: 'Cross-origin boundary (Content Not Accessible)', children: [] }
					] }
				] }
			]
		},
		shadowDom: { counts: { shadowHosts: 2, shadowElements: 8, closedBoundaries: 1 } },
		frames: { counts: { totalFrames: 2, inspected: 1, blockedByBrowserSecurity: 1 } },
		navigation: {
			status: 'MONITORED', eventCount: 3, droppedEvents: 0, initialUrl: 'https://edge.example.test/app', finalUrl: 'https://edge.example.test/app#x',
			events: [
				{ type: 'INITIAL_NAVIGATION', url: 'https://edge.example.test/app', at: '2026-12-12T10:00:00Z' },
				{ type: 'SPA_ROUTE_CHANGE', url: 'https://edge.example.test/app', at: '2026-12-12T10:00:01Z' },
				{ type: 'HASH_NAVIGATION', url: 'https://edge.example.test/app#x', at: '2026-12-12T10:00:02Z' }
			],
			failures: [], limitations: ['SPA route changes detected via the shared reversible in-page watch (no repeated injection).']
		},
		changes: { eventCount: 2, counts: { attached: 1, detached: 1 }, events: [], frameHistory: [] }
	},
	...overrides
});

test('Edge phase 4 drawer renders the inspection report with real counts and expandable tree', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase4') return edgePhase4Report();
			if (path.startsWith('/dom-phases/edge/4/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 4 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 4, dependencies: [3] }));
	const drawerText = text(elements.drawerBody);
	// Header + real counts from the report.
	assert.match(drawerText, /Edge shadow DOM, iframes & navigation/);
	assert.match(drawerText, /edge-p4-ui-1/);
	assert.match(drawerText, /nodes: 42/);
	assert.match(drawerText, /shadow hosts: 2/);
	assert.match(drawerText, /blocked frames: 1/);
	assert.match(drawerText, /closed boundaries: 1 \(INACCESSIBLE_CLOSED_SHADOW_ROOT — never bypassed\)/);
	// Expandable tree with real nodes and an honest cross-origin boundary.
	assert.match(drawerText, /Nested DOM hierarchy \(expandable\)/);
	assert.match(drawerText, /my-widget/);
	assert.match(drawerText, /BLOCKED_BY_BROWSER_SECURITY/);
	assert.match(drawerText, /Cross-origin boundary/);
	// Navigation events + lifecycle ledger.
	assert.match(drawerText, /Navigation — 3 event\(s\)/);
	assert.match(drawerText, /SPA_ROUTE_CHANGE/);
	assert.match(drawerText, /Frame lifecycle — 2 event\(s\)/);
});

test('Edge phase 4 drawer shows the honest not-executed state (no fabricated data)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase4') return { executed: false, status: 'not_executed', reason: 'No Edge Phase 04 inspection has been recorded yet.' };
			if (path.startsWith('/dom-phases/edge/4/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 4 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 4 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No Edge Phase 04 inspection on record/);
	assert.ok(!/nodes: \d+/.test(drawerText), 'no fabricated hierarchy counts');
	assert.ok(!/Navigation — \d+ event/.test(drawerText), 'no fabricated navigation events');
});

test('Edge phase 4 drawer renders API errors verbatim (never silent)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase4') throw new Error('EDGE_UNAVAILABLE: The Edge layer is not available.');
			if (path.startsWith('/dom-phases/edge/4/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 4 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 4 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Edge Phase 04 data unavailable: EDGE_UNAVAILABLE/);
});

test('Edge phase 4 section does NOT render for other Edge phases (phase gating)', async () => {
	const calls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase4') { calls.push(path); return edgePhase4Report(); }
			if (path.startsWith('/dom-phases/edge/5/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 5 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 5 }));
	assert.equal(calls.length, 0, 'phase4 endpoint never called for phase 5');
	assert.ok(!/Edge shadow DOM, iframes & navigation/.test(text(elements.drawerBody)));
});

test('Edge phase 4 section never calls Safari endpoints on the Edge track', async () => {
	const safariCalls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path.startsWith('/safari/')) { safariCalls.push(path); return { executed: false }; }
			if (path === '/edge/inspections/phase4') return edgePhase4Report();
			if (path.startsWith('/dom-phases/edge/4/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 4 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 4 }));
	assert.equal(safariCalls.length, 0);
	assert.match(text(elements.drawerBody), /Edge shadow DOM, iframes & navigation/);
});

test('Safari phase 4 drawer does NOT render the Edge section (track gating)', async () => {
	const edgeCalls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase4') { edgeCalls.push(path); return edgePhase4Report(); }
			if (path === '/safari/dom-inspection/phase4') return { executed: false };
			if (path.startsWith('/dom-phases/4/executions')) return { executions: [] };
			if (path === '/dom-phases') return { phases: [phaseRow({ phaseNumber: 4 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.openDrawer(phaseRow({ phaseNumber: 4 }));
	assert.equal(edgeCalls.length, 0, 'edge endpoint never called on the Safari track');
	const drawerText = text(elements.drawerBody);
	assert.ok(!/Edge shadow DOM, iframes & navigation/.test(drawerText));
});

// ---------------------------------------------------------------------------
// Edge Phase 6 (#24484): CSS & layout analysis drawer section. Mock api
// responses are LABELED FAKES proving view wiring only — real data comes
// from /api/edge/inspections/phase6 and the layout-analysis routes.
// ---------------------------------------------------------------------------

const edgePhase6Report = (overrides = {}) => ({
	executed: true,
	analysis: {
		inspectionId: 'edge-lay-6a', status: 'completed', sessionId: 'ses-p6',
		finishedAt: '2026-12-13T10:05:00Z', url: 'https://edge.example.test/',
		summary: { elements: 77, properties: 11, findings: 5, defects: 2 },
		layoutShift: { events: 1, cls: 0.02 },
		responsive: { viewports: [{ width: 320, height: 568, status: 'completed' }] }
	},
	...overrides
});

test('Edge phase 6 drawer renders analysis summary with real counts', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase6') return edgePhase6Report();
			if (path.startsWith('/dom-phases/edge/6/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 6 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 6 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Edge CSS & layout analysis \(Phase 06\)/);
	assert.match(drawerText, /edge-lay-6a/);
	assert.match(drawerText, /elements: 77/);
	assert.match(drawerText, /CSS properties: 11/);
	assert.match(drawerText, /findings: 5/);
	assert.match(drawerText, /defects: 2/);
	assert.match(drawerText, /layout shift events: 1 \(CLS 0\.02\)/);
	assert.match(drawerText, /responsive viewports: 1/);
});

test('Edge phase 6 drawer shows the honest not-executed state', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase6') return { executed: false, status: 'not_executed', reason: 'No Phase 06 layout analysis on record.' };
			if (path.startsWith('/dom-phases/edge/6/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 6 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 6 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No Edge Phase 06 layout analysis on record/);
	assert.match(drawerText, /No Phase 06 layout analysis on record/);
});

test('Edge phase 6 drawer renders API errors verbatim', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase6') throw Object.assign(new Error('EDGE_UNAVAILABLE'), { body: { error: 'EDGE_UNAVAILABLE: The Edge layer is not available.' } });
			if (path.startsWith('/dom-phases/edge/6/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 6 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 6 }));
	assert.match(text(elements.drawerBody), /Edge Phase 06 report unavailable: EDGE_UNAVAILABLE/);
});

test('Edge phase 6 section does NOT render for other Edge phases (phase gating)', async () => {
	const calls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/inspections/phase6') { calls.push(path); return edgePhase6Report(); }
			if (path.startsWith('/dom-phases/edge/5/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 5 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 5 }));
	assert.equal(calls.length, 0, 'phase6 endpoint never called for phase 5');
	assert.ok(!/Edge CSS & layout analysis/.test(text(elements.drawerBody)));
});

// ---------------------------------------------------------------------------
// Edge Phase 08 drawer section (#24494) — /api/edge/interactions/runs
// ---------------------------------------------------------------------------

const edgeInteractionRunsReport = () => ({
	ok: true,
	count: 1,
	runs: [
		{
			runId: 'edge-ir-ui-1', mode: 'steps', status: 'completed-with-failures',
			total: 2, startedAt: '2026-12-12T10:00:00.000Z',
			browser: { browser: 'Microsoft Edge', version: '124.0.2478.67' },
		},
	],
});

const edgeInteractionRunDetail = () => ({
	ok: true,
	report: {
		runId: 'edge-ir-ui-1', mode: 'steps', status: 'completed-with-failures',
		stepRecords: [
			{ testCaseId: 'b01-click', status: 'Passed', reason: 'The dispatched action produced the expected observable outcome.' },
			{ testCaseId: 'b01-fail', status: 'Failed', reason: 'The action dispatched but the expected outcome was NOT observed: textContains: expected "never-produced".' },
		],
		summary: { total: 2, byStatus: { Passed: 1, Failed: 1 }, failures: { appDefects: 1, automationFailures: 0, byCategory: { 'non-functional-button': 1 }, bySeverity: { High: 1 }, total: 1 } },
	},
});

test('Edge phase 8 drawer renders run reports with real step statuses and failure classification', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/interactions/runs') return edgeInteractionRunsReport();
			if (path === '/edge/interactions/runs/edge-ir-ui-1') return edgeInteractionRunDetail();
			if (path.startsWith('/dom-phases/edge/8/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 8 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 8 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Edge interaction testing/);
	assert.match(drawerText, /edge-ir-ui-1/);
	assert.match(drawerText, /mode steps/);
	assert.match(drawerText, /completed-with-failures/);
	// Real step statuses only — Passed and a Failed with honest reason.
	assert.match(drawerText, /Passed — b01-click/);
	assert.match(drawerText, /Failed — b01-fail/);
	assert.match(drawerText, /NOT observed/);
	// Failure classification split.
	assert.match(drawerText, /app defects: 1/);
	assert.match(drawerText, /automation failures: 0/);
	// Honesty note.
	assert.match(drawerText, /Screenshots are evidence, never proof/);
});

test('Edge phase 8 drawer shows the honest empty state (no fabricated runs)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/interactions/runs') return { ok: true, count: 0, runs: [] };
			if (path.startsWith('/dom-phases/edge/8/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 8 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 8 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /No Edge interaction run on record \(not executed\)/);
	assert.ok(!/app defects: \d+/.test(drawerText), 'no fabricated failure counts');
});

test('Edge phase 8 drawer renders API errors verbatim (never silent)', async () => {
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/interactions/runs') throw new Error('EDGE_INTERACTION_UNAVAILABLE: The Edge interaction testing engine is not available.');
			if (path.startsWith('/dom-phases/edge/8/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 8 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 8 }));
	const drawerText = text(elements.drawerBody);
	assert.match(drawerText, /Edge interaction runs unavailable: EDGE_INTERACTION_UNAVAILABLE/);
});

test('Edge phase 8 section does NOT render for other Edge phases (phase gating)', async () => {
	const calls = [];
	const { view, elements } = makeHarness({
		apiImpl: (path) => {
			if (path === '/edge/interactions/runs') { calls.push(path); return edgeInteractionRunsReport(); }
			if (path.startsWith('/dom-phases/edge/5/executions')) return { executions: [] };
			if (path === '/dom-phases/edge') return { phases: [edgePhaseRow({ phaseNumber: 5 })] };
			return { phases: [] };
		}
	});
	await view.load();
	await view.selectTrack('edge');
	await view.openDrawer(edgePhaseRow({ phaseNumber: 5 }));
	assert.equal(calls.length, 0, 'interaction endpoints never called for phase 5');
	assert.ok(!/Edge interaction testing/.test(text(elements.drawerBody)));
});
