/**
 * DOM Phase Execution Controller — Phase A (#23200): phase catalog.
 *
 * Single data-driven source for the 15 Safari DOM Intelligence Engine
 * implementation phases, seeded VERBATIM from the project's Safari roadmap:
 * `.drytis/specs/safari-00-roadmap.md` (Safari 00, Prompt 00 deliverable D,
 * tickets #23193–#23199).
 *
 * History (recorded for honesty): the original Phase A build seeded the
 * catalog from `docs/dom-engine-tracking.md` (the generic DOM Intelligence
 * ledger) because no Safari-specific phase definitions existed at planning
 * time. Safari 00 landed `.drytis/specs/safari-00-roadmap.md` while this
 * ticket was in progress; the catalog was reseeded from the roadmap — the
 * data-driven design (`definePhaseCatalog`) made that a data change, not a
 * controller change. On 2026-12-08 the user's Phase 04 implementation
 * prompt redefined phase 4 as "Advanced Shadow DOM, Iframe and Navigation
 * Inspection" (snapshot/change moving later in the phase ladder); the
 * phase-4 title/description/moduleMap were updated accordingly — same
 * data-change convention: no renumbering, no dependency edits, 14 phases
 * preserved verbatim. On 2026-12-09 the user's Phase 05 implementation
 * prompt performed the announced reconciliation: snapshot/change detection
 * now occupies phase 05 (the roadmap's original phase-4 scope), the former
 * phases 05–13 shift to 06–14 (CSS/layout → 06 now depends on 05, matching
 * the Phase 05 prompt's own ladder), and E2E validation becomes phase 15 —
 * 15 phases total, statuses Not Started for 05–15, live phase-state rows
 * re-keyed by the phase-state shift (phaseState.js reconcilePhaseNumbers),
 * phases 1–4 untouched. On 2026-12-09 the user's Phase 07 prompt redefined
 * phase 7 as the "Advanced Accessibility Analysis Engine" (12 service areas,
 * axe-core, WCAG 2.2 A/AA, real WebDriver keyboard testing); the phase-7
 * title/description/moduleMap were updated under the same data-change
 * convention — no renumbering, no dependency edits, 15 phases preserved.
 *
 * The catalog is DATA ONLY — like domIntelligence/orchestration/registry.js
 * it never imports the modules it describes. It never mutates phase status:
 * live status lives in the phase-state store (phaseState.js / repository),
 * keyed by the phase numbers defined here.
 */

export const PHASE_CATALOG_VERSION = '3.0.0';

/**
 * Sub-status vocabulary for the registry's three separate tracks
 * (implementation, integration, testing). `Verified` and `N/A` extend the
 * Prompt 01 §Phase 05 primary list for completed-code-with-evidence and
 * honestly-not-applicable tracks.
 */
export const SUB_STATUS_VOCABULARY = Object.freeze([
	'Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation', 'Verified', 'N/A',
]);

/** Primary phase status vocabulary (Prompt 01 §Phase 05). */
export const PHASE_STATUS_VOCABULARY = Object.freeze([
	'Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation',
]);

/** Dependency status vocabulary (Prompt 01 §Phase 04). */
export const DEPENDENCY_STATUS_VOCABULARY = Object.freeze([
	'Dependency Satisfied', 'Dependency Incomplete', 'Dependency Failed', 'Dependency Missing',
	'Dependency Requires Revalidation', 'Dependency Environment Unavailable',
]);

/**
 * The 15 Safari DOM implementation phases.
 *
 * 01–04 verbatim from safari-00-roadmap.md (with the documented 2026-12-08
 * phase-4 title update). 05–15 reflect the user's Phase 05 prompt
 * (2026-12-09): snapshot/change detection takes phase 05; the roadmap's
 * former 05–13 shift to 06–14; E2E validation becomes 15.
 *
 * Dependencies follow the ladder:
 *
 *   01 (done in Safari 00) ─► 02 WebDriver connection ─► 03 DOM inspection ─► 04 advanced inspection ─► 05 snapshot/change
 *                                │                          │
 *                                ├─► 08 interaction ────────┤─► 09 dynamic DOM
 *                                ├─► 06 CSS/layout ─────────┤─► (needs 05 snapshot data)
 *                                ├─► 07 accessibility ──────┤
 *                                ├─► 10 network/runtime ────┘
 *                                └─► 12 bug detection/evidence
 *   11 AI test generation (needs 03–10 data contracts) ─► 13 integration/optimization ─► 14 orchestration ─► 15 E2E validation
 *
 * `moduleMap` names the implementation roots the roadmap assigns to each
 * phase (Safari 00 foundation modules + the reusable Chrome-era modules the
 * roadmap explicitly marks reusable). `testSuites` names the real suites an
 * execution of the phase runs (node --test globs, repo-root relative). Safari
 * environment availability is a DEPENDENCY concern, validated by
 * dependencyValidator.js (Phase B) — phases 02+ are blocked until
 * QASE_SAFARI_WEBDRIVER_URL (real macOS endpoint) is configured.
 */
const SAFARI_ROADMAP_PHASES = Object.freeze([
	Object.freeze({
		phaseId: 'safari-dom-01',
		phaseNumber: 1,
		phaseName: 'Architecture audit',
		description: 'Component reuse matrix + architecture docs (safari-00-audit.md, safari-00-architecture.md). Objective: every claim file:line-verified. DONE in Safari 00.',
		dependencies: [],
		moduleMap: ['.drytis/specs/safari-00-audit.md', '.drytis/specs/safari-00-architecture.md', '.drytis/specs/safari-00-capability-matrix.md'],
		testSuites: [],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'N/A' },
		notes: 'Roadmap marks Phase 01 DONE in Safari 00 (analysis deliverable); testing honestly N/A.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-02',
		phaseNumber: 2,
		phaseName: 'Browser/WebDriver connection',
		description: 'Stable W3C WebDriver sessions against real Safari on macOS: session negotiation, timeouts, capabilities exchange, remote-endpoint health checks, bounded retry. Requires QASE_SAFARI_WEBDRIVER_URL on a macOS host.',
		dependencies: [1],
		moduleMap: ['server/safari/webDriverManager.js', 'server/safari/errors.js', 'server/safari/logging.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Roadmap: "cannot be accepted on this Linux host" — needs real macOS endpoint.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-03',
		phaseNumber: 3,
		phaseName: 'DOM inspection',
		description: 'Full 26-field element records (parity with server/dom/inspection.js FIELD_TYPES) incl. fingerprints, selector validation, context trees; in-page extraction via JS DOM APIs; iframe tree walker (same-origin); closed-shadow restriction records.',
		dependencies: [2],
		moduleMap: ['server/safari/domInspectionAdapter.js', 'server/dom/inspection.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Initialization foundation only (Safari 00); full 26-field parity is phase work.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-04',
		phaseNumber: 4,
		phaseName: 'Advanced Shadow DOM, Iframe and Navigation Inspection',
		description: 'Advanced DOM inspection for complex structures: nested open Shadow DOM, iframe documents, W3C WebDriver frame switching, cross-origin restriction handling, navigation monitoring, dynamic frame/DOM change detection, and a unified document relationship model. Snapshot/change detection moves later in the phase ladder (per the Phase 04 prompt).',
		dependencies: [3],
		moduleMap: ['server/safari/shadowInspection.js', 'server/safari/frameRegistry.js', 'server/safari/frameSwitching.js', 'server/safari/frameInspection.js', 'server/safari/navigationMonitor.js', 'server/safari/dynamicMonitor.js', 'server/safari/documentRelationships.js', 'server/safari/inspectionReport.js', 'server/safari/pageFacade.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Title/description updated 2026-12-08 from the user\u2019s Phase 04 prompt (documented catalog data change — no renumbering, dependencies unchanged, 14 phases preserved). Roadmap\u2019s original phase-4 scope (snapshot/change) is reconciled when its prompt arrives.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-05',
		phaseNumber: 5,
		phaseName: 'DOM Snapshot and Change Detection',
		description: 'DOM snapshot capture at execution points, stable element fingerprinting, structural comparison (added/removed/modified/moved/reordered/text/attribute), MutationObserver integration with separate open-shadow-root and iframe observers, visibility + interactive-state monitoring, layout change detection, change classification + configurable filtering, snapshot storage/history with retention, and DOM difference reports. Reuses the pure Chrome-era comparison/classification/report layers (server/dom/) with a Safari capture path over the page facade.',
		dependencies: [4],
		moduleMap: ['server/safari/snapshotService.js', 'server/safari/snapshotEngine.js', 'server/safari/snapshotRunService.js', 'server/safari/snapshotCompare.js', 'server/safari/snapshotObserver.js', 'server/safari/stateMonitor.js', 'server/safari/layoutMonitor.js', 'server/safari/snapshotClassify.js', 'server/safari/snapshotFilter.js', 'server/safari/snapshotStorage.js', 'server/safari/snapshotReport.js', 'server/safari/snapshotApi.js', 'docs/safari-phase05.md'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Phase-05 prompt reconciliation (2026-12-09): the roadmap\u2019s original phase-4 scope (snapshot/change) takes phase 05; former 05\u201313 shift to 06\u201314. CSS/layout (now 06) depends on 05 per the Phase 05 prompt\u2019s ladder.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-06',
		phaseNumber: 6,
		phaseName: 'CSS/layout',
		description: 'Computed-style, visibility, geometry analysis per element; getComputedStyle batch extraction script; layout-metric diffing against the record contract rect fields.',
		dependencies: [5],
		moduleMap: ['server/safari/pageFacade.js', 'server/safari/layoutConfig.js', 'server/safari/layoutScript.js', 'server/safari/cssInspection.js', 'server/safari/geometry.js', 'server/safari/viewportManager.js', 'server/layout/'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Analysis/bug rules in server/layout/ are pure and reusable; extraction script is Safari-specific. Former phase 05; now depends on the snapshot engine (Phase 05 prompt ladder).',
	}),
	Object.freeze({
		phaseId: 'safari-dom-07',
		phaseNumber: 7,
		phaseName: 'Advanced Accessibility Analysis Engine',
		description: 'Safari accessibility inspection: 12 service areas (semantic HTML, images, headings, forms, accessible names, ARIA validation, keyboard via real W3C WebDriver key events, focus visibility/order, WCAG 2.2 contrast, dialogs, navigation, tree capability assessment), axe-core injection via the facade, 14-category classification, 5 severities, WCAG 2.2 A/AA criterion mapping with automated/manual coverage split, three result statuses (Passed/Failed/Needs-Manual-Review), evidence with sensitive values excluded, and never a full-compliance claim.',
		dependencies: [3],
		moduleMap: ['server/safari/a11yExtractionScript.js', 'server/safari/a11yRecordMapper.js', 'server/safari/a11yStaticChecks.js', 'server/safari/a11yContrast.js', 'server/safari/a11yKeyboard.js', 'server/safari/a11yFocus.js', 'server/safari/a11yDialog.js', 'server/safari/a11yNavigation.js', 'server/safari/a11yAxe.js', 'server/safari/a11yTreeCapability.js', 'server/safari/a11yOrchestrator.js', 'server/safari/a11yReport.js', 'server/qa/accessibility/', 'server/accessibility/'],
		testSuites: ['server/safari/', 'server/accessibility/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Phase-07 prompt reconciliation (2026-12-09): title/description/moduleMap updated to the user\u2019s Phase 07 prompt definition (same documented data-change convention as phases 04/05). Reuse-first: the 7 pure Chrome static checks, classify/wcag/finding/dedupe/elementMap are imported unchanged; Safari adds the extraction spine, interaction probes and axe facade path. Keyboard evidence only from real key events (source token safari-keyboard); DOM-derived analysis never called accessibility-tree inspection; CDP AX-tree enrichment stays capability-gated OFF (Chromium-only) — honest partial.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-08',
		phaseNumber: 8,
		phaseName: 'Interaction Testing Engine',
		description: 'Safari DOM interaction testing: real W3C WebDriver interaction execution (click, type, keys, hover, scroll, select, submit) with element resolution from record selectors, explicit condition-based waits, before/after DOM state comparison (Phase 05 reuse), expected-vs-actual validation (Passed/Failed/Blocked/Skipped/Needs Review/Error), 15 failure categories × 5 severities, per-step logs with sensitive masking, screenshot/DOM evidence, and phase-drawer reporting. No synthetic pass without observed effect.',
		dependencies: [3],
		moduleMap: ['server/safari/webDriverManager.js', 'server/safari/interactionConfig.js', 'server/safari/elementLocator.js', 'server/safari/interactionActions.js', 'server/safari/interactionWait.js', 'server/safari/interactionValidation.js', 'server/safari/interactionDiff.js', 'server/safari/interactionDomains.js', 'server/safari/interactionLog.js', 'server/safari/interactionEvidence.js', 'server/safari/interactionErrors.js', 'server/safari/interactionClassify.js', 'server/safari/interactionReport.js', 'server/safari/interactionStorage.js', 'server/safari/interactionRunService.js', 'server/safari/interactionApi.js', 'server/functional/'],
		testSuites: ['server/safari/', 'server/functional/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Phase-08 prompt reconciliation (2026-12-10): title/description/moduleMap updated to the user\u2019s Phase 08 prompt definition (same documented data-change convention as phases 04/05/07). No synthetic pass without observed effect — a dispatched action is never success without its observed effect. Former phase 07. Destructive actions refused without explicit authorization; external navigation off by default; sensitive values masked.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-09',
		phaseNumber: 9,
		phaseName: 'Dynamic DOM/animation',
		description: 'Async content, spinners, animation-aware waits; in-page observers (Phase 04 extension) + WebDriver waits; animation settle detection via requestAnimationFrame sampling script.',
		dependencies: [3],
		moduleMap: ['server/safari/pageFacade.js', 'server/dynamic/'],
		testSuites: ['server/safari/', 'server/dynamic/'],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Engine + SF1-SF8 shipped (commit 2e095f2): server/dynamic/ 33 modules (recorder, animation/lifecycle, rendering defects, layoutShift + layoutStability WebKit approximation, navigation animation, skeleton, lazyLoading, infiniteScroll, classify, evidence, safDynRunner) on Chromium + WebKit (Playwright channel = Safari engine). Real macOS WebDriver scenarios stay Blocked pending QASE_SAFARI_WEBDRIVER_URL. Reporting integration + hygiene per #23931-#23934. Former phase 08.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-10',
		phaseNumber: 10,
		phaseName: 'Network/runtime',
		description: 'Request observation, console/runtime errors via JS-injected PerformanceObserver + Resource Timing collectors; console/error hooks via facade evaluate. Chrome parity gap: no CDP Network/Runtime — limitation surfaces as partially_supported; network emulation is capability_unsupported (executor stays Chromium-gated).',
		dependencies: [3],
		moduleMap: ['server/safari/pageFacade.js', 'server/runtime/'],
		testSuites: ['server/safari/', 'server/runtime/'],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Shipped in 11b1b78 + f274f96: server/runtime/ (providerMonitor multi-provider architecture, inPageCollector Layer-1 fetch/XHR/Resource-Timing + error/unhandledrejection listeners, slowApi bands, securityClasses CORS/mixed-content, correlate + confidence, reproSteps/repeatAnalysis, monitoringSession), three-engine bridge wiring, persistence migration 049, full WebKit matrix. Limitation entries must appear in every report; no emulation claimed. Former phase 09.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-11',
		phaseNumber: 11,
		phaseName: 'AI test generation',
		description: 'Test-case generation from Safari DOM intelligence data: prompt/data assembly from record/snapshot/dynamic outputs into the existing autogen pipeline.',
		dependencies: [3, 4, 5, 6, 7, 8, 9, 10],
		moduleMap: ['server/qa/domTestGen/'],
		testSuites: ['server/qa/domTestGen/'],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Shipped in f6f5ac3: server/qa/domTestGen/ (context assembly from inspections/a11y/snapshots/dynamic/runtime cycles with fail-closed redaction, prompts v1.1.0 with JSON-schema validation and prompt-injection rules, deterministic scenario generators, workflow risk with explainable levels, duplicate detection never auto-deleting, 7-state review ladder), persisted into existing test_cases with source auto + reviewStatus draft (no separate test management system), API surface POST/GET /api/test-cases/generate (+ preview, cancel, batch, review, bulk-review, save) via serviceFactory single-flight. Migration 061: 5 ai_test_* tables (generation jobs, dom mappings, review history, duplicate matches, metadata) — documented design decision: 5 tables not the 7 suggested, cases live in existing test_cases. Local mode honestly 503s the job repository (postgres required for job history). 228/228 domTestGen tests green incl. 26-ID matrix. Former phase 10 (deps renumbered with the shift).',
	}),
	Object.freeze({
		phaseId: 'safari-dom-12',
		phaseNumber: 12,
		phaseName: 'Bug detection & evidence',
		description: 'Bug rules on Safari data + Safari-only evidence: bugDetection pipeline reuse + screenshotAdapter (viewport; full-page via explicit opt-in when authorized). Evidence is ONLY actual Safari screenshots — never Chrome, never samples.',
		dependencies: [3],
		moduleMap: ['server/safari/screenshotAdapter.js', 'server/domIntelligence/bugDetection.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Roadmap edge: 02→12 (WebDriver foundation). Unavailable capture → honest status, no artifact. Former phase 11.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-13',
		phaseNumber: 13,
		phaseName: 'Integration & optimization',
		description: 'Wire Safari into QA Run execution end-to-end: run-time browser dispatch (browser selection → adapter), QA Run association, session tracking, results/bugs/evidence/history through the EXISTING runStore/artifactStore seams; capability-report caching; per-session resource limits. Chrome dispatch additive — Chrome path untouched.',
		dependencies: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
		moduleMap: ['server/safari/adapter.js', 'server/safari/executionManager.js', 'server/safari/capabilities.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'Roadmap edge: 11→13. Full Chrome regression is the acceptance gate. Former phase 12 (deps renumbered with the shift).',
	}),
	Object.freeze({
		phaseId: 'safari-dom-14',
		phaseNumber: 14,
		phaseName: 'Security, performance, reliability & production',
		description: 'Safari DOM hardening and production deployment of Phases 01–13: SafariDriver communication restricted to authorized backend services; session security (ownership, inactivity timeout, concurrency cap, isolation); URL validation with SSRF/DNS-rebinding/redirect revalidation; trusted-script-only JS execution; sensitive-data masking; security audit logging; evidence protection with retention; performance baselines, large-DOM guards and execution cleanup; unified 12-category error taxonomy with recovery; kill-switch rollback; production readiness assessment (Passed / Passed-with-Warnings / Failed / Blocked / Not Executed — never partial-as-complete).',
		dependencies: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
		moduleMap: ['server/safari/securityConfig.js', 'server/safari/auditLog.js', 'server/safari/killSwitch.js', 'server/safari/urlGuard.js', 'server/safari/sessionSecurity.js', 'server/safari/scriptTrust.js', 'server/safari/sensitiveMask.js', 'server/safari/reliability.js', 'server/safari/perfMonitor.js', 'server/safari/evidenceGuard.js', 'server/safari/infraValidation.js', 'server/safari/readiness.js'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Phase-14 prompt reconciliation (2026-12-10): title/description/moduleMap updated to the user\u2019s Phase 14 prompt definition (same documented catalog data-change convention as phases 04/05/07/08; no renumbering, 15 phases preserved, former dependencies [12] widened to the hardening scope over 01–13). The roadmap\u2019s central-orchestration scope remains covered by the orchestrator registry work under safari-dom-13 integration. seedStatus Completed #24237 (restores #24229): production adapter-registry wiring (orchestration/adapterRegistry.js) registers the safari-webdriver adapter over the REAL server/safari/ layer + the playwright engine adapter; live registration + honest blocked resolution verified via GET /api/safari/status orchestration block; resolution never fabricates real Safari. Real Safari execution honestly requires a macOS WebDriver endpoint — no simulated success. QASE_SAFARI_* env conventions, SAF-DOM-14xx numbering.',
	}),
	Object.freeze({
		phaseId: 'safari-dom-15',
		phaseNumber: 15,
		phaseName: 'E2E validation',
		description: 'Full-journey proof on real Safari: E2E suite against a live macOS Safari endpoint; Chrome-vs-Safari comparison reports on the same fixtures; limitation ledger.',
		dependencies: [14],
		moduleMap: ['server/safari/'],
		testSuites: ['server/safari/'],
		browserGated: false,
		seedStatus: { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' },
		notes: 'iOS Safari (Appium/XCUITest/WebDriverAgent) remains a separate future track — not marked implemented until real-device verified. Former phase 14 (renumbered by the Phase 05 prompt ladder).',
	}),
]);

/**
 * Build a catalog from a raw phase list (validation + freeze). Exported so a
 * future phase-definition set can be registered verbatim through the same
 * rules — unique phase numbers, dependency numbers must exist, no cycles,
 * seed statuses from the controlled vocabulary.
 */
export function definePhaseCatalog(phases, { version = PHASE_CATALOG_VERSION } = {}) {
	if (!Array.isArray(phases) || phases.length === 0) {
		throw new TypeError('A phase catalog requires a non-empty phase list.');
	}
	const byNumber = new Map();
	for (const phase of phases) {
		const number = phase?.phaseNumber;
		if (!Number.isInteger(number) || number < 1) {
			throw new TypeError(`Phase number must be a positive integer (received ${JSON.stringify(number)}).`);
		}
		if (byNumber.has(number)) {
			throw new TypeError(`Duplicate phase number ${number} — the catalog must keep one entry per phase.`);
		}
		const name = phase?.phaseName;
		if (typeof name !== 'string' || name.trim() === '') {
			throw new TypeError(`Phase ${number} requires a non-empty phaseName.`);
		}
		const id = phase?.phaseId;
		if (typeof id !== 'string' || id.trim() === '') {
			throw new TypeError(`Phase ${number} requires a non-empty phaseId.`);
		}
		const deps = phase?.dependencies;
		if (!Array.isArray(deps) || deps.some(dep => !Number.isInteger(dep) || dep < 1)) {
			throw new TypeError(`Phase ${number} dependencies must be an array of positive phase numbers.`);
		}
		const seed = phase?.seedStatus;
		for (const key of ['implementation', 'integration', 'testing']) {
			const value = seed?.[key];
			if (!SUB_STATUS_VOCABULARY.includes(value)) {
				throw new TypeError(`Phase ${number} seedStatus.${key} "${value}" is outside the status vocabulary.`);
			}
		}
		byNumber.set(number, Object.freeze({
			phaseId: id,
			phaseNumber: number,
			phaseName: name,
			description: typeof phase.description === 'string' ? phase.description : '',
			dependencies: Object.freeze([...deps]),
			moduleMap: Object.freeze((Array.isArray(phase.moduleMap) ? phase.moduleMap : []).map(String)),
			testSuites: Object.freeze((Array.isArray(phase.testSuites) ? phase.testSuites : []).map(String)),
			browserGated: phase.browserGated === true,
			seedStatus: Object.freeze({
				implementation: seed.implementation,
				integration: seed.integration,
				testing: seed.testing,
			}),
			notes: typeof phase.notes === 'string' ? phase.notes : '',
		}));
	}
	// Dependencies must reference existing phases and form a DAG.
	for (const phase of byNumber.values()) {
		for (const dep of phase.dependencies) {
			if (!byNumber.has(dep)) {
				throw new TypeError(`Phase ${phase.phaseNumber} depends on phase ${dep}, which is not in the catalog.`);
			}
		}
	}
	const cycles = findCycles(byNumber);
	if (cycles.length > 0) {
		throw new TypeError(`The phase dependency graph contains a cycle: ${cycles.map(c => c.join(' → ')).join(' ; ')}`);
	}
	return Object.freeze({
		version,
		phases: Object.freeze([...byNumber.values()]),
		get(number) {
			return byNumber.get(number) ?? null;
		},
		/** Direct dependents of a phase (phases that list it as a dependency). */
		dependentsOf(number) {
			const direct = [...byNumber.values()].filter(p => p.dependencies.includes(number)).map(p => p.phaseNumber);
			return Object.freeze(direct);
		},
	});
}

/** Depth-first cycle detection; returns every cycle found as a number path. */
export function findCycles(phases) {
	const map = phases instanceof Map ? phases : new Map([...phases].map(p => [p.phaseNumber, p]));
	const visiting = new Set();
	const done = new Set();
	const cycles = [];
	function walk(number, trail) {
		if (done.has(number)) return;
		if (visiting.has(number)) {
			cycles.push([...trail.slice(trail.indexOf(number)), number]);
			return;
		}
		visiting.add(number);
		const phase = map.get(number);
		if (phase) {
			for (const dep of phase.dependencies) {
				walk(dep, [...trail, number]);
			}
		}
		visiting.delete(number);
		done.add(number);
	}
	for (const number of map.keys()) {
		walk(number, []);
	}
	return cycles;
}

/** The Safari-roadmap-seeded catalog (the 15 Safari DOM implementation phases). Immutable. */
export const PHASE_CATALOG = definePhaseCatalog(SAFARI_ROADMAP_PHASES);

export const PHASE_COUNT = PHASE_CATALOG.phases.length;
