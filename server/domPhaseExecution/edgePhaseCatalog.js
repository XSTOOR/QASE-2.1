/**
 * Edge DOM Intelligence Engine — 14-phase catalog
 * (Prompt 01 §3 table, ticket #24337 E2; registration also serves
 * PROMPT 00 §5, ticket #24335).
 *
 * Registered through the SHARED phase framework's definePhaseCatalog()
 * (server/domPhaseExecution/phaseCatalog.js): unique numbers, existing
 * dependencies, DAG (no cycles), status vocabulary. Data only — the phases
 * are NOT implemented and NOT auto-executed; every phase remains Not Started
 * and requires explicit customer authorization. definePhaseCatalog()
 * deep-freezes per-phase rows, so the shared PHASE_CATALOG_VERSION is used
 * (per-row data, not an owned mutable version) — no cross-catalog mutation
 * is possible.
 *
 * Phase numbers 1–14, ids edge-dom-01 … edge-dom-14, matching the customer's
 * phase tables verbatim (Prompt 01 §3 names + dependency ladder). State lives
 * in a separate Edge-track file (.qase/edgeDomPhaseState.json) via
 * createLocalPhaseStateBackend — Safari state is never touched.
 *
 * browserGated (catalog-declared, replacing the Safari legacy
 * phaseNumber>=2 hard gate): phases that require a real Microsoft Edge
 * browser. Phase 01 is an architecture audit (config + registry facts) and
 * phase 11 is AI test generation from inspection data — neither needs a live
 * browser, so they are not gated. All other phases are gated.
 */
import { definePhaseCatalog, PHASE_CATALOG_VERSION } from './phaseCatalog.js';

const NOT_STARTED = { implementation: 'Not Started', integration: 'Not Started', testing: 'Not Started' };

/**
 * The 14 Microsoft Edge DOM implementation phases (Prompt 01 §3 table).
 * dependencies reference phase NUMBERS within this catalog.
 */
export const EDGE_PHASE_ROWS = [
	{
		phaseId: 'edge-dom-01', phaseNumber: 1,
		phaseName: 'Edge Architecture and Compatibility Audit',
		description: 'Audit the Edge launch path end-to-end: channel vs registry executable resolution, version reporting, Playwright compatibility, and CDP domain availability on the deployed Edge build. Purpose: prove real-Edge facts before any DOM feature builds on them.',
		dependencies: [],
		moduleMap: ['server/edge/', 'server/browserSupportResolution.js'],
		testSuites: ['server/edge/adapter.test.js', 'server/edge/adapter.browser.test.js'],
		browserGated: false,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: Edge configuration + registry. Outputs: architecture audit report with capability matrix.',
	},
	{
		phaseId: 'edge-dom-02', phaseNumber: 2,
		phaseName: 'Edge Browser Connection',
		description: 'Full Edge session lifecycle through the QA browser bridge: context/page management, viewport and device configuration, navigation and load states, controlled shutdown, duplicate-session prevention, and run-pipeline wiring for Edge-designated runs. CDP session creation where the capability layer verified it.',
		dependencies: [1],
		moduleMap: ['server/edge/', 'server/qa/browser.js', 'server/runRuntime.js'],
		testSuites: ['server/edge/adapter.test.js', 'server/edge/adapter.browser.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: run environment + Edge config. Outputs: Edge sessions in run evidence with provenance real-microsoft-edge-playwright.',
	},
	{
		phaseId: 'edge-dom-03', phaseNumber: 3,
		phaseName: 'DOM Inspection Engine',
		description: 'DOM structural inspection on real Edge through the shared engine-independent core (server/dom/) plus the Edge adapter contract: element extraction, selectors, frame/shadow traversal roots. Playwright APIs primary, CDP enrichment optional.',
		dependencies: [2],
		moduleMap: ['server/edge/', 'server/dom/', 'server/domIntelligence/orchestration/browserAdapters.js'],
		testSuites: ['server/edge/domInspection.edge.test.js', 'server/dom/extract.test.js', 'server/dom/contextService.test.js', 'server/edge/adapter.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: live Edge page. Outputs: DOM inspection results in the existing evidence format.',
	},
	{
		phaseId: 'edge-dom-04', phaseNumber: 4,
		phaseName: 'Shadow DOM and Iframe Inspection',
		description: 'Shadow DOM piercing, iframe tree traversal and SPA navigation observation on Edge, reusing the Chrome engine patterns where they are Chromium-family shared, honestly diverging where Edge differs.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/dom/frames.js', 'server/dom/shadow.js'],
		testSuites: ['server/edge/shadowInspection.edge.test.js', 'server/edge/frameInspection.edge.test.js', 'server/edge/frameLifecycle.edge.test.js', 'server/edge/navigationMonitor.edge.test.js', 'server/edge/unifiedHierarchy.edge.test.js', 'server/edge/phase4Inspection.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: pages with shadow roots + iframes. Outputs: full-depth element inventory.',
	},
	{
		phaseId: 'edge-dom-05', phaseNumber: 5,
		phaseName: 'DOM Snapshots and Change Detection',
		description: 'DOM snapshot capture, fingerprinting, diff classification and change detection on Edge pages, wired into the existing snapshot services and artifact store for evidence.',
		dependencies: [4],
		moduleMap: ['server/edge/', 'server/dom/snapshot*.js', 'server/artifactStore.js'],
		testSuites: ['server/dom/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: mutating pages. Outputs: snapshots + classified change records + artifacts.',
	},
	{
		phaseId: 'edge-dom-06', phaseNumber: 6,
		phaseName: 'CSS and Layout Analysis',
		description: 'Computed styles, box models, layout geometry, responsive behavior and scroll/typography analysis on Edge via the layout engine with CDP CSS domain enrichment where the capability detection verified it.',
		dependencies: [5],
		moduleMap: ['server/edge/', 'server/layout/'],
		testSuites: ['server/layout/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: styled pages. Outputs: layout analysis reports + CSS evidence.',
	},
	{
		phaseId: 'edge-dom-07', phaseNumber: 7,
		phaseName: 'Accessibility Analysis',
		description: 'Axe-core injection and a11y violation analysis on Edge pages through the shared accessibility services; CDP Accessibility domain enrichment only where verified on the Edge build.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/accessibility/', 'server/qa/accessibility/'],
		testSuites: ['server/accessibility/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: live pages. Outputs: a11y violation reports with severity + evidence.',
	},
	{
		phaseId: 'edge-dom-08', phaseNumber: 8,
		phaseName: 'Browser Interaction Testing',
		description: 'Click, type, hover, drag, keyboard and form interaction testing on Edge through the interaction services, with interaction evidence and failure capture.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/functional/actions.js', 'server/qa/runtimeDiagnostics.js'],
		testSuites: [
			'server/edge/interactionConfig.test.js',
			'server/edge/elementLocator.test.js',
			'server/edge/interactionActions.test.js',
			'server/edge/interactionRuntimeMonitor.test.js',
			'server/edge/interactionRunService.test.js',
			'server/edge/interactionApi.test.js',
		],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Real Edge interaction suites: config, intelligent locator (ladder + ambiguous), actions & validation (expected vs actual), runtime monitor, run service (5 modes), API routes. Fixtures are in-test controlled pages — never external sites. Expected inputs: interaction scripts + targets. Outputs: interaction results + evidence.',
	},
	{
		phaseId: 'edge-dom-09', phaseNumber: 9,
		phaseName: 'Dynamic DOM and Animation Monitoring',
		description: 'MutationObserver-based dynamic DOM recording and animation monitoring on Edge through the dynamic engine, network-correlated where phase 10 provides it.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/dynamic/'],
		testSuites: ['server/dynamic/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: dynamic pages. Outputs: mutation/animation timelines.',
	},
	{
		phaseId: 'edge-dom-10', phaseNumber: 10,
		phaseName: 'Network and Runtime Diagnostics',
		description: 'Network request/response monitoring, console and runtime diagnostics on Edge: CDP Network/Log/Runtime domains where capability detection verified them, Playwright API fallbacks otherwise — never assuming unsupported methods.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/qa/cdp/', 'server/runtime/'],
		testSuites: ['server/runtime/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: live pages with network activity. Outputs: network + runtime diagnostic reports.',
	},
	{
		phaseId: 'edge-dom-11', phaseNumber: 11,
		phaseName: 'AI-Based Test Generation',
		description: 'AI-generated test cases from Edge DOM inspection results through the existing domCaseGenerator + LLM provider config (QASE_API_KEY gateway), with human review promotion.',
		dependencies: [3, 4, 5, 6, 7, 8, 9, 10],
		moduleMap: ['server/qa/domTestGen/', 'server/domCaseGenerator.js'],
		testSuites: ['server/qa/domTestGen/*.test.js', 'server/edgeTestGeneration.integration.test.js'],
		browserGated: false,
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Built as tickets #24930–#24935 (Edge track of the SHARED domTestGen engine — no duplicate AI infrastructure, no second test-case store). Completed: edgeContext/edgeClassification (P1), edgeValidation/edgeGeneration/edgePrompts/edgeScenarios (P2), edgeJobs/edgeTraceability/edgeCoverage + duplicates wiring (P3), staging/QA-review/QASE persistence (P4, shared flows), dashboard+report modules (P5), integration test + migration 083 (P6). Run-state seed: all three tracks verified by the 326-test domTestGen suite + integration test.',
	},
	{
		phaseId: 'edge-dom-12', phaseNumber: 12,
		phaseName: 'Automated Bug Detection and Evidence',
		description: 'Cross-phase bug detection correlating snapshot, layout, a11y, interaction, dynamic and network evidence from Edge runs, with deduplication, classification and the existing evidence/bug services.',
		dependencies: [3],
		moduleMap: ['server/edge/', 'server/domIntelligence/bugDetection.js', 'server/bugService.js'],
		testSuites: ['server/qa/bugDetection/*.test.js'],
		browserGated: true,
		seedStatus: NOT_STARTED,
		notes: 'Expected inputs: inspection + interaction evidence. Outputs: classified bug records with evidence links.',
	},
	{
		phaseId: 'edge-dom-13', phaseNumber: 13,
		phaseName: 'QASE Workflow Integration and Optimization',
		description: 'Wire Edge execution into the run pipeline, reports, UI and workflow selection: browser pickers, run evidence surfaces, provenance labeling — always real-Edge-honest, never engine-equivalent mislabeled.',
		dependencies: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
		moduleMap: ['server/edge/', 'server/serviceFactory.js', 'server/qa/executors.js', 'public/'],
		testSuites: ['server/qa/*.test.js', 'public/*.test.js'],
		browserGated: true,
		// Completed as PROMPT A #24976/#24997: the Edge orchestration surface
		// (REST /api/edge-orchestrations + SSE riding the existing run stream
		// + the public/edgeOrchestrationView launcher/dashboard) rides the
		// existing QA workflows — verified by routes/view/service tests and
		// live browser E2E on the preview.
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Completed: QASE interface with real backend controls (O7) — module registry surface, execution config, dashboard, dependency auto-include display; Edge DOM integration into QASE workflows (Phase 13 tickets #24989–#24997). Verified by edgeOrchestrationRoutes (17), edgeOrchestrationView (27), app.test.js (51) + live E2E.',
	},
	{
		phaseId: 'edge-dom-14', phaseNumber: 14,
		phaseName: 'Centralized Orchestration and Deployment',
		description: 'Central orchestration of all Edge phases, health monitoring, kill switch, cleanup verification, deployment readiness and production hardening — mirroring the Safari Phase 14 pattern.',
		dependencies: [13],
		moduleMap: ['server/edge/', 'server/domPhaseExecution/'],
		testSuites: ['server/domPhaseExecution/*.test.js'],
		browserGated: true,
		// Completed as PROMPT A #24970–#24978: module registry (EDGE-01..11),
		// contracts, shared session + page lock, central controller, scheduler
		// + modes, timeouts/recovery, 13-state lifecycle + persistence
		// (migration 084), correlation + AI advisory, consolidated 22-section
		// reporting, real-Edge E2E + validation report (O9).
		seedStatus: { implementation: 'Completed', integration: 'Completed', testing: 'Completed' },
		notes: 'Completed: central orchestration engine in server/edgeOrchestration/ (O1–O9). Verified by the 212-test edgeOrchestration suite (221 incl. the 9 gated E2E — 9/9 pass with QASE_BROWSER_TESTS=1 on the branded Edge binary) + zero-failure cross-suite regression run (O9 report docs/edge-orchestration-validation-report.md).',
	},
];

/** The Edge phase catalog (frozen, validated by definePhaseCatalog; shared catalog version). */
export const EDGE_PHASE_CATALOG = definePhaseCatalog(EDGE_PHASE_ROWS, { version: PHASE_CATALOG_VERSION });

export const EDGE_PHASE_COUNT = EDGE_PHASE_CATALOG.phases.length;

/** Phase numbers that require a real Microsoft Edge browser (catalog-declared gating). */
export const EDGE_BROWSER_GATED_PHASES = Object.freeze(
	EDGE_PHASE_CATALOG.phases.filter(p => p.browserGated).map(p => p.phaseNumber)
);

export default EDGE_PHASE_CATALOG;
