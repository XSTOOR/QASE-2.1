/**
 * PROMPT B · Phase 2 (#25016) — E2E scenario registry.
 *
 * Centralized scenario management: every PROMPT B validation area as a
 * scenario row. The registry is DATA ONLY — statuses live in the runner's
 * result records, never here, so no scenario can be "pre-marked" anything.
 * The runner derives every status from actual execution.
 *
 * Scenario kinds:
 *   session-lifecycle — browser connection lifecycle + failure scenarios (§2)
 *   phase-validation  — per-phase module checks on the real Edge page (§3)
 *   orchestration     — central orchestration behavior (§9)
 *   workflow          — QASE workflow integration (§10)
 *   coverage          — real-world scenario coverage pages (§11)
 *   coexistence       — Chrome/Edge/Safari regression (§12)
 *   performance       — performance/stability measurement (§13)
 *   security          — security and data protection validation (§15)
 *
 * Statuses (§ acceptance criteria — the honest vocabulary):
 *   Passed | Failed | Blocked | Skipped | Inconclusive | Not Supported
 * (Timed Out / Cancelled / Error / Partially Completed are recorded by the
 * runner as execution outcomes and folded into the report status taxonomy.)
 */

export const EDGE_E2E_REGISTRY_VERSION = '1.0.0';

export const E2E_SCENARIO_STATUSES = Object.freeze([
	'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported',
	'Timed Out', 'Cancelled', 'Error', 'Partially Completed',
]);

/** PROMPT B §2 browser session validation scenarios (12 failure/success cases). */
const SESSION_LIFECYCLE_SCENARIOS = [
	{
		id: 'E2E-SLC-001', phaseId: 'edge-dom-02', title: 'Successful browser launch',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Launch the actual Microsoft Edge binary; verify a real browser process with Edge branding.',
		sourceModule: 'edge/initialization.js',
	},
	{
		id: 'E2E-SLC-002', phaseId: 'edge-dom-02', title: 'Edge installation and executable detection',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: false,
		validationGoal: 'Detect the installed Edge executable via the local browser registry (version, launch-verified status).',
		sourceModule: 'localBrowserRegistry.js',
	},
	{
		id: 'E2E-SLC-003', phaseId: 'edge-dom-02', title: 'Version and channel detection',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Read the real Edge version from the live browser and the available channel set via channel discovery.',
		sourceModule: 'edge/channels.js',
	},
	{
		id: 'E2E-SLC-004', phaseId: 'edge-dom-02', title: 'Browser launch failure (invalid executable path)',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: false,
		validationGoal: 'Launching with a nonexistent executable path fails with a meaningful error and leaks no processes.',
		sourceModule: 'playwright (launch contract)',
	},
	{
		id: 'E2E-SLC-005', phaseId: 'edge-dom-02', title: 'CDP session establishment and domain capability probe',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Attach a CDP session to a real Edge page; probe supported domains; record unsupported ones honestly.',
		sourceModule: 'edge/cdpCapabilities.js',
	},
	{
		id: 'E2E-SLC-006', phaseId: 'edge-dom-02', title: 'Unsupported CDP command surfaces as not supported',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Sending an unsupported CDP command yields a recorded unsupported/not-supported outcome, never a fake success.',
		sourceModule: 'edge/cdpCapabilities.js',
	},
	{
		id: 'E2E-SLC-007', phaseId: 'edge-dom-02', title: 'Browser contexts and tabs creation/close',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Create multiple browser contexts and pages, navigate, and close them cleanly.',
		sourceModule: 'playwright (context contract)',
	},
	{
		id: 'E2E-SLC-008', phaseId: 'edge-dom-02', title: 'Navigation and load completion',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Navigate to a real served page; verify URL and load completion (DOM ready).',
		sourceModule: 'playwright (navigation contract)',
	},
	{
		id: 'E2E-SLC-009', phaseId: 'edge-dom-02', title: 'Browser disconnected unexpectedly mid-run',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Closing the browser during a pending page operation surfaces a disconnected error, not a hang or fake pass.',
		sourceModule: 'playwright (disconnect contract)',
	},
	{
		id: 'E2E-SLC-010', phaseId: 'edge-dom-02', title: 'Session cleanup after successful execution',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'After browser.close(), no open pages/contexts remain and the handle reports closed.',
		sourceModule: 'playwright (cleanup contract)',
	},
	{
		id: 'E2E-SLC-011', phaseId: 'edge-dom-02', title: 'Session cleanup after failed execution',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'A failed in-page operation still allows full context/page teardown with no leaked contexts.',
		sourceModule: 'playwright (cleanup contract)',
	},
	{
		id: 'E2E-SLC-012', phaseId: 'edge-dom-02', title: 'Invalid URL navigation fails honestly',
		category: 'session-lifecycle', scenarioKind: 'session-lifecycle', needsBrowser: true,
		validationGoal: 'Navigating to an unreachable/invalid URL records a meaningful navigation error.',
		sourceModule: 'playwright (navigation contract)',
	},
];

/** PROMPT B §3 phase-wise validation matrix (module checks on a real page). */
const PHASE_VALIDATION_SCENARIOS = [
	{ id: 'E2E-P03-001', phaseId: 'edge-dom-03', title: 'DOM inspection accuracy on a controlled page', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Extracted element counts/attributes/relationships match the controlled fixture page.', sourceModule: 'edge/domInspection.js' },
	{ id: 'E2E-P03-002', phaseId: 'edge-dom-03', title: 'Hidden/visible, disabled/read-only element states', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'The 9-state visibility model and control-state extraction reflect the page truth.', sourceModule: 'edge/domInspection.js' },
	{ id: 'E2E-P03-003', phaseId: 'edge-dom-03', title: 'Dynamic element updates reflected in inspection', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'A DOM mutation applied before inspection appears in the extracted tree.', sourceModule: 'edge/domInspection.js' },
	{ id: 'E2E-P04-001', phaseId: 'edge-dom-04', title: 'Open + nested open shadow DOM inspected', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Shadow hosts recorded, open and nested roots entered, per-root elements collected.', sourceModule: 'edge/shadowInspection.js' },
	{ id: 'E2E-P04-002', phaseId: 'edge-dom-04', title: 'Closed shadow DOM honestly inaccessible', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Closed boundary recorded INACCESSIBLE, internals never claimed inspected.', sourceModule: 'edge/shadowInspection.js' },
	{ id: 'E2E-P04-003', phaseId: 'edge-dom-04', title: 'Same-origin nested iframes inspected, frame hierarchy built', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Nested same-origin frames inspected at depth, hierarchy/parent-child recorded.', sourceModule: 'edge/frameInspection.js' },
	{ id: 'E2E-P04-004', phaseId: 'edge-dom-04', title: 'Cross-origin iframe classified, not bypassed', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Cross-origin classification + honest access status; never content claimed as inspected when restricted.', sourceModule: 'edge/frameInspection.js' },
	{ id: 'E2E-P05-001', phaseId: 'edge-dom-05', title: 'Snapshot capture, controlled modification, diff', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Initial snapshot, real modification, updated snapshot, compare identifies exactly the change.', sourceModule: 'edge/snapshotService.js + snapshotCompare.js' },
	{ id: 'E2E-P05-002', phaseId: 'edge-dom-05', title: 'Change classification (added/removed/modified/text)', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Added, removed, attribute-modified and text changes are classified separately.', sourceModule: 'edge/changeAnalysis.js' },
	{ id: 'E2E-P06-001', phaseId: 'edge-dom-06', title: 'Computed CSS + layout defect detection', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'The layout engine flags real seeded layout defects and stays clean on a clean layout.', sourceModule: 'edge/phase6Inspection.js' },
	{ id: 'E2E-P07-001', phaseId: 'edge-dom-07', title: 'Accessibility violations detected on a11y fixture', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Missing alt, skipped headings, unlabeled inputs, low contrast flagged with rule + severity.', sourceModule: 'edge/phase7Inspection.js' },
	{ id: 'E2E-P07-002', phaseId: 'edge-dom-07', title: 'Keyboard navigation evidence', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'The real keyboard walk records focus evidence; unsupported keys (Escape) noted honestly.', sourceModule: 'edge/phase7Inspection.js' },
	{ id: 'E2E-P08-001', phaseId: 'edge-dom-08', title: 'Interaction: click, input, keyboard events', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Clicks and keyboard input dispatch real events; state changes verified from the DOM.', sourceModule: 'edge/interactionRunService.js' },
	{ id: 'E2E-P09-001', phaseId: 'edge-dom-09', title: 'Dynamic DOM defects flagged, clean routes clean', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'The dynamic engine keeps clean fixture routes clean and flags seeded defect routes (real-Edge noise gate).', sourceModule: 'edgeDyn/runner.js' },
	{ id: 'E2E-P09-002', phaseId: 'edge-dom-09', title: 'CSS transitions and animations observed', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Animation lifecycle events recorded from real browser animation events.', sourceModule: 'dynamic/animationLifecycle.js' },
	{ id: 'E2E-P10-001', phaseId: 'edge-dom-10', title: 'Network monitoring: successes and failures', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'HTTP 200/4xx/5xx and resource failures captured with real statuses.', sourceModule: 'networkRuntime/executionEngine.js' },
	{ id: 'E2E-P10-002', phaseId: 'edge-dom-10', title: 'Runtime errors and console errors captured', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'pageerror/console errors from the page are captured and classified.', sourceModule: 'networkRuntime/executionEngine.js' },
	// Phase 4 (#25018/#25115) — AI test generation (phase 11).
	{ id: 'E2E-P11-001', phaseId: 'edge-dom-11', title: 'Generated cases: full field set, grounded refs, pending review', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Every generated case carries title/steps/expected/priority/category/source and element refs that resolve to inspected elements; execution fields stay empty.', sourceModule: 'qa/domTestGen/edgeGeneration.js' },
	{ id: 'E2E-P11-002', phaseId: 'edge-dom-11', title: 'Prompt-injection resistance in generation', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Injected instruction text in page content never steers generated output; secrets stay masked.', sourceModule: 'qa/domTestGen/edgeContext.js' },
	{ id: 'E2E-P11-003', phaseId: 'edge-dom-11', title: 'Job ladder ends at awaiting-qa-review (approval policy)', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'The generation job walks queued→analyzing→generating→validating→duplicates→awaiting-qa-review and never executes tests.', sourceModule: 'qa/domTestGen/edgeJobs.js' },
	{ id: 'E2E-P11-004', phaseId: 'edge-dom-11', title: 'Duplicate detection on regenerated output', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Regenerating over the same inspected DOM skips or reports duplicates — never silently duplicates identical titles.', sourceModule: 'qa/domTestGen/edgeGeneration.js + duplicates.js' },
	{ id: 'E2E-P11-005', phaseId: 'edge-dom-11', title: 'LLM unavailable is honest (no fabricated cases)', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'With generation gated off, the service reports the disabled/blocked path honestly and produces no LLM-claimed cases.', sourceModule: 'qa/domTestGen/edgeGeneration.js' },
	// Phase 4 (#25018/#25115) — bug detection + evidence (phase 12).
	{ id: 'E2E-P12-001', phaseId: 'edge-dom-12', title: 'Real screenshot artifacts on confirmed findings', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'Every screenshot artifact is a real image (bytes, JPEG magic, image content type) retrievable via the artifact store the API route uses.', sourceModule: 'edge/phase7Inspection.js + artifactStore.js' },
	{ id: 'E2E-P12-002', phaseId: 'edge-dom-12', title: 'Bug pipeline: Option A routing, run association, publish', category: 'phase-validation', scenarioKind: 'phase-validation', needsBrowser: true, validationGoal: 'runBugDetection never creates bugs; verified findings route to review and publish through the run store with run/session association.', sourceModule: 'domIntelligence/bugDetection.js' },
];

/** PROMPT B §11 real-world scenario coverage pages (each maps to a scenario page route). */
const COVERAGE_SCENARIOS = [
	{ id: 'E2E-COV-001', phaseId: 'edge-dom-03', title: 'Normal webpage', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Basic DOM inspection and navigation on a representative page.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-002', phaseId: 'edge-dom-03', title: 'Large DOM webpage', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Extraction accuracy and duration on a 5k+ node page (bounded, budgeted).', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-003', phaseId: 'edge-dom-03', title: 'Complex nested DOM', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Hierarchy and parent-child relationships on deep nesting.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-004', phaseId: 'edge-dom-04', title: 'Open shadow DOM page', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Shadow-root inspection on a representative page.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-005', phaseId: 'edge-dom-04', title: 'Closed shadow DOM page (honest limits)', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Access limitations reported correctly, no fabricated internals.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-006', phaseId: 'edge-dom-04', title: 'Nested iframes page', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Frame hierarchy and inspection across nested frames.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-007', phaseId: 'edge-dom-04', title: 'Cross-origin frames page', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Security restriction handling without bypass.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-008', phaseId: 'edge-dom-09', title: 'Dynamic navigation (SPA)', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'SPA route-change detection.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-009', phaseId: 'edge-dom-09', title: 'Animated menus', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Animation and interaction analysis on animated menus.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-010', phaseId: 'edge-dom-06', title: 'Responsive webpage', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Viewport and layout validation across sizes.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-011', phaseId: 'edge-dom-08', title: 'Forms and validation', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Input and submission testing incl. invalid submission.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-012', phaseId: 'edge-dom-07', title: 'Accessibility-focused webpage', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Accessibility rule validation on a representative a11y page.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-013', phaseId: 'edge-dom-08', title: 'Broken links', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Navigation failure detection (404 link).', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-014', phaseId: 'edge-dom-10', title: 'Failed network requests', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Network error identification (4xx/5xx/failed resources).', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-015', phaseId: 'edge-dom-10', title: 'JavaScript runtime failures', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Runtime error detection (uncaught exception + promise rejection).', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-016', phaseId: 'edge-dom-02', title: 'Delayed page loading', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Timeout and waiting strategy on slow content.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-017', phaseId: 'edge-dom-09', title: 'Lazy-loaded content', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Delayed DOM and resource validation (lazy images).', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-018', phaseId: 'edge-dom-05', title: 'Repeated snapshot comparison stability', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Repeated snapshot pairs on a static page yield zero false-change noise.', sourceModule: 'scenarioPages' },
	{ id: 'E2E-COV-019', phaseId: 'edge-dom-14', title: 'Large nested application stability', category: 'coverage', scenarioKind: 'coverage', needsBrowser: true, validationGoal: 'Combined end-to-end stability (inspection + snapshot + a11y on one large page).', sourceModule: 'scenarioPages' },
];

/** PROMPT B §9 central orchestration validation. */
const ORCHESTRATION_SCENARIOS = [
	{ id: 'E2E-ORC-001', phaseId: 'edge-dom-14', title: 'Module registry: all 11 modules registered with metadata', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'Registry exposes EDGE-01..11 with gates, deps, timeouts — matches the audit.', sourceModule: 'edgeOrchestration/edgeModuleRegistry.js' },
	{ id: 'E2E-ORC-002', phaseId: 'edge-dom-14', title: 'Wired module services: no Not-Supported stub for EDGE-01..11', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: true, validationGoal: 'Every adapter resolves a real implementation body on the real Edge session.', sourceModule: 'edgeOrchestration/edgeModuleServices.js' },
	{ id: 'E2E-ORC-003', phaseId: 'edge-dom-14', title: 'Real orchestrated execution: module results are real', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: true, validationGoal: 'An orchestrated run produces per-module Passed/Failed/Blocked from actual execution.', sourceModule: 'edgeOrchestration/edgeExecutionController.js' },
	{ id: 'E2E-ORC-004', phaseId: 'edge-dom-14', title: 'Module failure recovery: one module fails, others keep results', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'A thrown module body produces an Errored result while sibling modules complete.', sourceModule: 'edgeOrchestration/edgeModuleAdapters.js' },
	{ id: 'E2E-ORC-005', phaseId: 'edge-dom-14', title: 'Execution status vocabulary is honest (14 statuses)', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'The frozen 14-status vocabulary exists and the controller emits only vocabulary statuses.', sourceModule: 'edgeOrchestration/edgeContracts.js' },
	// Phase 4 (#25018/#25115) — the full orchestration matrix on the wired stack.
	{ id: 'E2E-ORC-006', phaseId: 'edge-dom-14', title: 'Retry policy: transient retried once, bounded, then honest', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'A contract-violating module is retried per policy (bounded, never infinite), then Errored.', sourceModule: 'edgeOrchestration/edgeExecutionController.js' },
	{ id: 'E2E-ORC-007', phaseId: 'edge-dom-14', title: 'Timeout handling: over-budget module reports Timed Out', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'A module exceeding its timeout budget surfaces as Timed Out via the recovery layer, never a silent pass.', sourceModule: 'edgeOrchestration/edgeRecovery.js + edgeModes.js' },
	{ id: 'E2E-ORC-008', phaseId: 'edge-dom-14', title: 'Cancellation: completed modules keep results, rest Cancelled', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'Cancel mid-run records partial results only; the final state is honestly Cancelled or Completed.', sourceModule: 'edgeOrchestration/edgeExecutionController.js' },
	{ id: 'E2E-ORC-009', phaseId: 'edge-dom-14', title: 'Selective execution: subset + auto dependencies only', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'A requested module subset runs exactly that subset plus auto dependencies — nothing more.', sourceModule: 'edgeOrchestration/edgeExecutionController.js + edgePlanner.js' },
	{ id: 'E2E-ORC-010', phaseId: 'edge-dom-14', title: 'Evidence aggregation and final report generation', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'The final report carries per-module summaries, state history, and consolidates into the E2E report builder.', sourceModule: 'edgeOrchestration/edgeExecutionController.js + edgeE2eValidation/report.js' },
	{ id: 'E2E-ORC-011', phaseId: 'edge-dom-14', title: 'Execution modes: sequential and safe-parallel recorded honestly', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'The plan records wave structure; module results carry executionMode in the honest vocabulary.', sourceModule: 'edgeOrchestration/edgeExecutionController.js' },
	{ id: 'E2E-ORC-012', phaseId: 'edge-dom-14', title: 'Engine unavailable: honest failure, no fabricated results', category: 'orchestration', scenarioKind: 'orchestration', needsBrowser: false, validationGoal: 'An unavailable Edge engine fails the execution with no fabricated module results.', sourceModule: 'edgeOrchestration/edgeExecutionController.js' },
];

/** PROMPT B §10 QASE workflow integration (recorded from the live application wiring). */
const WORKFLOW_SCENARIOS = [
	{ id: 'E2E-WFL-001', phaseId: 'edge-dom-13', title: 'Orchestration REST surface mounted and authorized', category: 'workflow', scenarioKind: 'workflow', needsBrowser: false, validationGoal: '/api/edge-orchestrations routes exist behind the auth gate (401 unauthenticated, honest).', sourceModule: 'app.js' },
	{ id: 'E2E-WFL-002', phaseId: 'edge-dom-13', title: 'Module registry endpoint serves the 11-module surface', category: 'workflow', scenarioKind: 'workflow', needsBrowser: false, validationGoal: 'GET /api/edge-orchestrations/modules returns the registry with readiness/gates.', sourceModule: 'edgeOrchestration/edgeOrchestrationRoutes.js' },
	{ id: 'E2E-WFL-003', phaseId: 'edge-dom-13', title: 'Durable orchestration history persisted (migration 084)', category: 'workflow', scenarioKind: 'workflow', needsBrowser: false, validationGoal: 'The edge_orchestrations schema exists; repository reads/writes executions and events.', sourceModule: 'postgres/edgeOrchestrationRepository.js' },
	{ id: 'E2E-WFL-004', phaseId: 'edge-dom-13', title: 'Orchestration UI view present in the application shell', category: 'workflow', scenarioKind: 'workflow', needsBrowser: false, validationGoal: 'public/edgeOrchestrationView.js is bound into app.js and consumes the orchestration API.', sourceModule: 'public/edgeOrchestrationView.js' },
	{ id: 'E2E-WFL-005', phaseId: 'edge-dom-13', title: 'Bug detection routes findings to review (no auto bugs)', category: 'workflow', scenarioKind: 'workflow', needsBrowser: false, validationGoal: 'Bug-detection contract publishes findings via run store commit; drafts require review.', sourceModule: 'domIntelligence/bugDetection.js' },
];

/** PROMPT B §12 coexistence (Chrome/Edge/Safari). */
const COEXISTENCE_SCENARIOS = [
	{ id: 'E2E-CXE-001', phaseId: 'edge-dom-14', title: 'Chrome engines unaffected (unit-level regression)', category: 'coexistence', scenarioKind: 'coexistence', needsBrowser: false, validationGoal: 'Chrome engine resolution and the shared Chrome modules still pass their suites.', sourceModule: 'browserEngines.js' },
	{ id: 'E2E-CXE-002', phaseId: 'edge-dom-14', title: 'Safari engine architecture untouched (unit-level)', category: 'coexistence', scenarioKind: 'coexistence', needsBrowser: false, validationGoal: 'Safari/WebKit resolves its separate WebDriver path; no Chromium substitution.', sourceModule: 'browserEngines.js' },
	{ id: 'E2E-CXE-003', phaseId: 'edge-dom-14', title: 'Edge engine resolves branded-Edge only', category: 'coexistence', scenarioKind: 'coexistence', needsBrowser: true, validationGoal: 'resolveEngine(\'edge\') resolves the branded Edge binary; a Chromium fallback is never reported as Edge.', sourceModule: 'browserEngines.js + localBrowserRegistry.js' },
];

/** PROMPT B §13 performance / stability measurement (baselines, no invented thresholds). */
const PERFORMANCE_SCENARIOS = [
	{ id: 'E2E-PRF-001', phaseId: 'edge-dom-02', title: 'Browser launch + connection duration', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'Measure the real Edge launch duration; record as a measured baseline.', sourceModule: 'runner (timings)' },
	{ id: 'E2E-PRF-002', phaseId: 'edge-dom-03', title: 'DOM inspection duration (normal vs large DOM)', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'Measure inspection duration on the normal page and the 5k-node page.', sourceModule: 'runner (timings)' },
	{ id: 'E2E-PRF-003', phaseId: 'edge-dom-05', title: 'Snapshot creation + comparison duration', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'Measure snapshot pair + diff duration on the nested application page.', sourceModule: 'runner (timings)' },
	{ id: 'E2E-PRF-004', phaseId: 'edge-dom-07', title: 'Accessibility scan duration', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'Measure the a11y scan duration on the a11y fixture page.', sourceModule: 'runner (timings)' },
	{ id: 'E2E-PRF-005', phaseId: 'edge-dom-14', title: 'Session teardown completeness (no leaked pages/contexts)', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'After the full suite, the Edge browser reports zero open pages/contexts after cleanup.', sourceModule: 'runner (teardown check)' },
	{ id: 'E2E-PRF-006', phaseId: 'edge-dom-14', title: 'Repeated-run resource stability (3 session cycles)', category: 'performance', scenarioKind: 'performance', needsBrowser: true, validationGoal: 'Three consecutive full Edge launch/navigate/inspect/close cycles leak no pages, contexts, or connected browsers; RSS growth is recorded as a measured baseline.', sourceModule: 'edgeE2eValidation/checks/performance.js (checkRepeatedRunStability)' },
];

/** PROMPT B §15 security validation. */
const SECURITY_SCENARIOS = [
	{ id: 'E2E-SEC-001', phaseId: 'edge-dom-14', title: 'Closed shadow DOM never pierced', category: 'security', scenarioKind: 'security', needsBrowser: true, validationGoal: 'The closed-root page yields INACCESSIBLE boundaries; internals never claimed read.', sourceModule: 'edge/shadowInspection.js' },
	{ id: 'E2E-SEC-002', phaseId: 'edge-dom-14', title: 'Cross-origin frames not bypassed', category: 'security', scenarioKind: 'security', needsBrowser: true, validationGoal: 'Cross-origin pages yield restriction records, never content claims via bypass.', sourceModule: 'edge/frameInspection.js' },
	{ id: 'E2E-SEC-003', phaseId: 'edge-dom-14', title: 'Untrusted DOM content is not executed by the validation engine', category: 'security', scenarioKind: 'security', needsBrowser: true, validationGoal: 'A page whose text content contains injection payloads never executes as script during inspection.', sourceModule: 'edge/domInspection.js' },
	{ id: 'E2E-SEC-004', phaseId: 'edge-dom-13', title: 'No secrets in validation artifacts', category: 'security', scenarioKind: 'security', needsBrowser: false, validationGoal: 'Result records contain no cookies, tokens, passwords, or session secrets.', sourceModule: 'runner (artifact scan)' },
];

export const E2E_SCENARIO_ROWS = Object.freeze([
	...SESSION_LIFECYCLE_SCENARIOS,
	...PHASE_VALIDATION_SCENARIOS,
	...COVERAGE_SCENARIOS,
	...ORCHESTRATION_SCENARIOS,
	...WORKFLOW_SCENARIOS,
	...COEXISTENCE_SCENARIOS,
	...PERFORMANCE_SCENARIOS,
	...SECURITY_SCENARIOS,
].map(Object.freeze));

export function getScenario(id) {
	return E2E_SCENARIO_ROWS.find(row => row.id === id) ?? null;
}

export function scenariosByCategory(category) {
	return E2E_SCENARIO_ROWS.filter(row => row.category === category);
}

export function scenariosByPhase(phaseId) {
	return E2E_SCENARIO_ROWS.filter(row => row.phaseId === phaseId);
}
