/**
 * Edge orchestration module registry (PROMPT A §3, ticket #24971).
 *
 * Registers the 11 Edge DOM modules (EDGE-01..EDGE-11) with full §3.2
 * metadata. This is the Edge counterpart of the shared registry at
 * server/domIntelligence/orchestration/registry.js — it REUSES that
 * registry's shapes and the recovery.js retry taxonomy; it does not
 * duplicate the shared registry (which keeps serving the shared
 * domIntelligence modules untouched).
 *
 * Readiness classes come from docs/edge-orchestration-audit.md (O1).
 * Gate awareness: enabled reflects the EXISTING env gates at read time —
 * the registry reports honest enabled:false + reason rather than dropping
 * the module silently.
 */
import { RETRY_POLICY } from '../domIntelligence/orchestration/recovery.js';

export const EDGE_REGISTRY_VERSION = '1.0.0';

/**
 * The frozen 14-value §7.3 MODULE RESULT vocabulary — what a module reports
 * when its execution finishes. Kept STRICTLY distinct from the lifecycle
 * state vocabulary below (a module that is 'Running' has no result yet; a
 * module with result 'Failed' is no longer running).
 */
export const MODULE_RESULT_STATUSES = Object.freeze([
	'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported',
	'Timed Out', 'Cancelled', 'Invalid', 'Errored', 'Recoverable Failure',
	'Interrupted', 'Partially Completed', 'Never Ran',
]);

/** Legacy alias (result vocabulary — NOT lifecycle states). */
export const MODULE_STATUSES = MODULE_RESULT_STATUSES;

/**
 * Lifecycle states (§3.3) — registry/initialize/run bookkeeping, never used
 * as module results.
 */
export const MODULE_LIFECYCLE_STATES = Object.freeze([
	'registered', 'initialized', 'running', 'paused', 'cancelled', 'disabled', 'completed',
]);

/** Readiness classes (O1 audit). */
export const READINESS_CLASSES = Object.freeze([
	'Ready for Integration', 'Partially Implemented', 'Missing Dependencies',
	'Requires Fix', 'Not Available', 'Integration Validated',
]);

const GATE_ENV_NAMES = Object.freeze({
	edge: 'QASE_EDGE_ENABLED',
	interaction: 'QASE_EDGE_INTERACTION_ENABLED',
	networkRuntime: 'QASE_NETWORK_RUNTIME_VALIDATION',
	bugDetection: 'QASE_BUG_DETECTION',
});

/**
 * Module definitions. Dependency defaults follow PROMPT A §5.1 adapted to the
 * actual interfaces (documented in the O1 audit):
 *   EDGE-01 none; EDGE-02..08 [01, 02]; EDGE-09 [01] only;
 *   EDGE-10 requires outputs of 02-09 (required: 02; optional: 03-09);
 *   EDGE-11 consumes validated findings of 02-10 (required: 02, 10; optional rest).
 */
export const EDGE_MODULE_ROWS = Object.freeze([
	{
		id: 'EDGE-01',
		name: 'Browser Connection',
		description: 'Launches and validates the shared Microsoft Edge browser session: channel resolution, launch, health, capability probing, disconnect detection.',
		phaseId: 'edge-dom-02',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'], channels: ['stable', 'beta', 'dev', 'canary'] },
		gate: 'edge',
		requiredDeps: [],
		optionalDeps: [],
		capabilities: ['launch', 'channel-resolution', 'health-check', 'capability-probe', 'disconnect-detection'],
		inputSchema: { browserConfig: 'object', targetUrl: 'string' },
		outputSchema: { status: 'string', browser: 'object', capabilities: 'object' },
		priority: 100,
		timeoutMs: 20000,
		retry: { maxRetries: 0, backoffBaseMs: 250, note: 'connection is the primitive — failures surfaced honestly, single relaunch handled by session recovery' },
		safeParallel: false,
		requiresBrowserSession: false, // it CREATES the session
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-02',
		name: 'DOM Inspection',
		description: 'Inspects page elements and structure: hierarchy, attributes, ARIA, shadow DOM, frames, visibility, bounding boxes, inspection evidence per element.',
		phaseId: 'edge-dom-03',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01'],
		optionalDeps: [],
		capabilities: ['dom-hierarchy', 'attributes', 'aria', 'shadow-dom', 'frames', 'visibility', 'bounding-boxes', 'element-evidence'],
		inputSchema: { page: 'object', config: 'object', budget: 'object' },
		outputSchema: { elements: 'array', evidence: 'object' },
		priority: 90,
		timeoutMs: 30000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true,
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-03',
		name: 'Shadow DOM and Frame Inspection',
		description: 'Walks accessible shadow roots and iframes, collecting per-root element inventories.',
		phaseId: 'edge-dom-04',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['shadow-roots', 'iframes', 'per-root-elements'],
		inputSchema: { page: 'object', inspection: 'object', budget: 'object' },
		outputSchema: { roots: 'array', elements: 'array', evidence: 'object' },
		priority: 80,
		timeoutMs: 20000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true,
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective', 'conditional'],
		conditional: 'runs only when the DOM inspection recorded shadow roots or frames',
	},
	{
		id: 'EDGE-04',
		name: 'Snapshot and Change Detection',
		description: 'Captures DOM snapshots and compares against prior snapshots to detect structural drift.',
		phaseId: 'edge-dom-05',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['snapshot-capture', 'snapshot-diff', 'change-reports'],
		inputSchema: { page: 'object', inspection: 'object', priorSnapshot: 'object?' },
		outputSchema: { snapshots: 'array', diffs: 'array' },
		priority: 75,
		timeoutMs: 25000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: false, // snapshot must be atomic vs page state — serialized
		requiresBrowserSession: true,
		pageChanging: true,
		supportedExecutionModes: ['sequential', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-05',
		name: 'CSS and Layout Analysis',
		description: 'Computes layout and CSS metrics to detect visual/layout defects (overflow, clipping, contrast-adjacent layout issues).',
		phaseId: 'edge-dom-06',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['computed-css', 'layout-metrics', 'layout-defect-detection'],
		inputSchema: { page: 'object', inspection: 'object', budget: 'object' },
		outputSchema: { findings: 'array', evidence: 'object' },
		priority: 70,
		timeoutMs: 25000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true,
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-06',
		name: 'Accessibility Analysis',
		description: 'Validates WCAG accessibility requirements on the inspected page (findings with severity and evidence).',
		phaseId: 'edge-dom-07',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['wcag-checks', 'a11y-findings', 'a11y-reports'],
		inputSchema: { page: 'object', inspection: 'object', config: 'object' },
		outputSchema: { findings: 'array', report: 'object' },
		priority: 70,
		timeoutMs: 30000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true,
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-07',
		name: 'Interaction Testing',
		description: 'Tests buttons, links, forms and controls against approved test cases — page-MUTATING, requires the page-interaction lock and never auto-retried.',
		phaseId: 'edge-dom-08',
		version: '1.0.0',
		readiness: 'Partially Implemented',
		readinessNote: 'shipped engine; needs page-interaction lock integration + interactionMaxRetries=0 policy in the orchestrated path',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'interaction',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['button-interaction', 'form-validation', 'link-navigation', 'screenshot-on-result'],
		inputSchema: { page: 'object', inspection: 'object', testCases: 'array' },
		outputSchema: { results: 'array', findings: 'array' },
		priority: 60,
		timeoutMs: 60000,
		retry: { maxRetries: RETRY_POLICY.interactionMaxRetries, backoffBaseMs: 250, note: 'irreversible page actions are never auto-retried' },
		safeParallel: false,
		requiresBrowserSession: true,
		pageChanging: true,
		supportedExecutionModes: ['sequential', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-08',
		name: 'Dynamic DOM and Animation Monitoring',
		description: 'Monitors DOM mutations and animation/transition behavior, detecting unexpected changes and animation defects.',
		phaseId: 'edge-dom-09',
		version: '1.0.0',
		readiness: 'Ready for Integration',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-01', 'EDGE-02'],
		optionalDeps: [],
		capabilities: ['mutation-monitoring', 'animation-diagnostics', 'dyn-issues'],
		inputSchema: { page: 'object', config: 'object' },
		outputSchema: { issues: 'array', diagnostics: 'object' },
		priority: 50,
		timeoutMs: 45000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true, // observer-style: attaches MutationObserver; passive while other read-only checks run
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective', 'conditional'],
	},
	{
		id: 'EDGE-09',
		name: 'Network and Runtime Validation',
		description: 'Monitors HTTP requests/responses, console errors and JS failures via the shared page CDP session; classifies network/runtime issues.',
		phaseId: 'edge-dom-10',
		version: '1.0.0',
		readiness: 'Partially Implemented',
		readinessNote: 'shipped engine; standalone path launches a dedicated second Edge — orchestration converges it onto the shared session CDP',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'networkRuntime',
		requiredDeps: ['EDGE-01'],
		optionalDeps: [],
		capabilities: ['network-monitoring', 'console-errors', 'js-exceptions', 'issue-classification'],
		inputSchema: { page: 'object', cdpSession: 'object?', config: 'object' },
		outputSchema: { issues: 'array', networkMetadata: 'object' },
		priority: 50,
		timeoutMs: 45000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: true,
		requiresBrowserSession: true,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'parallel', 'hybrid', 'selective', 'conditional'],
		conditional: 'Not Supported (honest) when no CDP session can be attached to the shared page',
	},
	{
		id: 'EDGE-10',
		name: 'AI Test Generation',
		description: 'Generates evidence-based DOM test cases from the stored inspection/a11y/interaction/dynamic/network evidence; staged for QA review — never executed automatically.',
		phaseId: 'edge-dom-11',
		version: '1.0.0',
		readiness: 'Integration Validated',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'edge',
		requiredDeps: ['EDGE-02'],
		optionalDeps: ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09'],
		capabilities: ['dom-analysis', 'test-case-generation', 'staging', 'duplicate-detection', 'coverage-gaps'],
		inputSchema: { sessionEvidence: 'object', config: 'object' },
		outputSchema: { stagedCases: 'array', metrics: 'object' },
		priority: 30,
		timeoutMs: 120000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: false,
		requiresBrowserSession: false, // consumes STORED evidence, not the live page
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'hybrid', 'selective'],
	},
	{
		id: 'EDGE-11',
		name: 'Bug Detection and Evidence',
		description: 'Collects validated findings across modules, correlates them (incl. networkRuntime issues), and prepares QASE bug reports for QA approval — bugs are never auto-created.',
		phaseId: 'edge-dom-12',
		version: '1.0.0',
		readiness: 'Partially Implemented',
		readinessNote: 'shipped engine; networkRuntime issues are not yet collected as candidates — orchestration correlation (O6) closes the gap',
		browserCompatibility: { engines: ['edge'], families: ['chromium'] },
		gate: 'bugDetection',
		requiredDeps: ['EDGE-02', 'EDGE-10'],
		optionalDeps: ['EDGE-03', 'EDGE-04', 'EDGE-05', 'EDGE-06', 'EDGE-07', 'EDGE-08', 'EDGE-09'],
		capabilities: ['finding-collection', 'correlation', 'dedupe', 'bug-report-preparation', 'evidence-collection'],
		inputSchema: { findings: 'array', correlationGroups: 'array?', config: 'object' },
		outputSchema: { candidates: 'array', bugs: 'array' },
		priority: 20,
		timeoutMs: 60000,
		retry: { maxRetries: RETRY_POLICY.passiveMaxRetries, backoffBaseMs: 250 },
		safeParallel: false,
		requiresBrowserSession: false,
		pageChanging: false,
		supportedExecutionModes: ['sequential', 'hybrid', 'selective'],
	},
]);

const ALL_IDS = Object.freeze(EDGE_MODULE_ROWS.map(m => m.id));
// Deep-freeze each row (and its nested arrays/objects) so no consumer can
// cross-mutate the catalog — throws on any mutation attempt.
function deepFreeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}
for (const row_ of EDGE_MODULE_ROWS) deepFreeze(row_);

function gateEnabled(env, gate) {
	const name = GATE_ENV_NAMES[gate];
	const raw = env?.[name];
	if (raw === undefined || raw === null || raw === '') return { enabled: true, gateName: name, reason: null };
	// Existing gate convention: 'true' enables, everything else disables.
	const enabled = String(raw).toLowerCase() === 'true';
	return {
		enabled,
		gateName: name,
		reason: enabled ? null : `${name} is not set to 'true' — module disabled by configuration`,
	};
}

/** Live health probe: registry row exists + gate on + (service probe hook when provided). */
function probeHealth(row, env, serviceProbes) {
	const gate = gateEnabled(env, row.gate);
		const serviceOk = serviceProbes?.[row.id] ? serviceProbes[row.id]() !== false : true;
	const healthy = gate.enabled && serviceOk;
	return {
		moduleId: row.id,
		enabled: gate.enabled,
		gateName: gate.gateName,
		reason: !gate.enabled ? gate.reason : (serviceOk ? null : `service probe for ${row.id} reported unavailable`),
		health: healthy ? 'healthy' : 'unhealthy',
	};
}

/**
 * Build the Edge module registry view (§3.2 metadata + live gate/health state).
 * The returned objects are frozen snapshots; lastExecution is carried in from
 * the runtime state store (null initially).
 */
export function buildEdgeModuleRegistry(env = process.env, options = {}) {
	const serviceProbes = options.serviceProbes ?? null;
	const lastExecution = options.lastExecution ?? {};
	const modules = EDGE_MODULE_ROWS.map(row => {
		const health = probeHealth(row, env, serviceProbes);
		return Object.freeze({
			...row,
			enabled: health.enabled,
			gateName: health.gateName,
			disabledReason: health.reason,
			healthStatus: health.health,
			lastExecutionTimestamp: lastExecution[row.id]?.timestamp ?? null,
			lastExecutionResult: lastExecution[row.id]?.result ?? null,
		});
	});
	return Object.freeze({
		registryVersion: EDGE_REGISTRY_VERSION,
		moduleIds: ALL_IDS,
		modules: Object.freeze(modules),
	});
}

export function getEdgeModuleRow(moduleId) {
	return EDGE_MODULE_ROWS.find(m => m.id === moduleId) ?? null;
}

export const EDGE_MODULE_IDS = ALL_IDS;
export { GATE_ENV_NAMES };
