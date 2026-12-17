/**
 * Edge orchestration module I/O contracts (PROMPT A §7, ticket #24971).
 *
 * buildModuleInput(): the validated §7.1 execution context handed to a module.
 * validateModuleOutput()/validateModuleInput(): runtime-validated contracts —
 * malformed module communication throws a clear error (recorded by the
 * controller as an Error result, never a silent pass).
 *
 * The 14-value result vocabulary (§7.3) is frozen and never conflated with
 * lifecycle states: lifecycle states (registered/running/…) describe the
 * module's bookkeeping; result statuses describe what execution produced.
 */
import { EDGE_MODULE_ROWS, MODULE_RESULT_STATUSES, getEdgeModuleRow } from './edgeModuleRegistry.js';

export { MODULE_RESULT_STATUSES as MODULE_STATUSES, EDGE_MODULE_ROWS };
export const EDGE_CONTRACTS_VERSION = '1.0.0';

const RESULT_INDEX = new Set(MODULE_RESULT_STATUSES);

/** Terminal results: no further transition expected. */
const TERMINAL_RESULTS = new Set([
	'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported',
	'Timed Out', 'Cancelled', 'Invalid', 'Errored', 'Partially Completed', 'Never Ran',
]);
/** Failure results: the module did not achieve its contract. */
const FAILURE_RESULTS = new Set(['Failed', 'Errored', 'Recoverable Failure', 'Partially Completed']);
/** Results that block dependents (required-dep semantics, §5.4). */
const BLOCKING_RESULTS = new Set(['Failed', 'Errored', 'Timed Out', 'Blocked', 'Invalid']);

export function isTerminal(status) {
	return TERMINAL_RESULTS.has(status);
}

export function isFailure(status) {
	return FAILURE_RESULTS.has(status);
}

export function isBlocking(status) {
	return BLOCKING_RESULTS.has(status);
}

/**
 * Build and validate the §7.1 module input context.
 * @param {object} executionCtx - {executionId, runId, projectId, browserSessionId, browserConfig, targetUrl, evidence (ids recorded in the session evidence store), cancellation, moduleConfig, dependencyOutputs}
 * @param {object} module - registry row
 * @param {object} [extra] - per-module config merge
 */
export function buildModuleInput(executionCtx, module, extra = {}) {
	if (!executionCtx || typeof executionCtx !== 'object') {
		throw new Error('buildModuleInput: executionCtx object required');
	}
	if (!module || typeof module !== 'object' || !module.id) {
		throw new Error('buildModuleInput: module with id required');
	}
	const requiredCtx = ['executionId', 'targetUrl'];
	for (const key of requiredCtx) {
		if (!executionCtx[key]) throw new Error(`buildModuleInput: executionCtx.${key} is required`);
	}
	const depOutputs = {};
	const blockedChecks = [];
	const deps = [...(module.requiredDeps ?? []), ...(module.optionalDeps ?? [])];
	for (const depId of deps) {
		const out = executionCtx.dependencyOutputs?.[depId];
		if (out === undefined || out === null) {
			blockedChecks.push({
				dependency: depId,
				required: (module.requiredDeps ?? []).includes(depId),
				reason: 'no output recorded for dependency',
			});
		} else {
			depOutputs[depId] = out;
		}
	}
	return Object.freeze({
		executionId: executionCtx.executionId,
		runId: executionCtx.runId ?? null,
		projectId: executionCtx.projectId ?? null,
		browserSessionId: executionCtx.browserSessionId ?? null,
		browserConfig: executionCtx.browserBrowserConfig ?? null,
		browser: Object.freeze(executionCtx.browser ?? null),
		sharedBrowser: Object.freeze(executionCtx.sharedBrowser ?? null),
		targetUrl: executionCtx.targetUrl,
		module: Object.freeze({ id: module.id, version: module.version, name: module.name }),
		moduleConfig: Object.freeze({ ...(executionCtx.moduleConfig?.[module.id] ?? {}), ...extra }),
		dependencyOutputs: Object.freeze(depOutputs),
		blockedDependencyChecks: Object.freeze(blockedChecks), // safe handling — never crashes
		sharedEvidenceRefs: Object.freeze(executionCtx.evidence ?? []),
		timeoutMs: module.timeoutMs,
		cancellation: executionCtx.cancellation ?? { cancelled: false },
		loggingContext: Object.freeze({
			executionId: executionCtx.executionId,
			moduleId: module.id,
			...(executionCtx.log ?? {}),
		}),
	});
}

/**
 * Validate the module input protocol (§7). Throws on a module declaring a
 * page-changing action it may not perform, or an AI protocol that claims
 * execution authorization (AI recommends; only the controller authorizes).
 */
export function validateModuleInput(moduleId, input = {}) {
	const module = typeof moduleId === 'string' ? getEdgeModuleRow(moduleId) : moduleId;
	if (!module) throw new Error(`validateModuleInput: unknown module id '${moduleId}'`);
	if (input.context) {
		const ctx = input.context;
		if (!ctx.executionId || !ctx.targetUrl) {
			throw new Error('validateModuleInput: context requires executionId and targetUrl');
		}
	}
	if (input.intendedPageAction && module.pageChanging === false) {
		throw new Error(`validateModuleInput: module ${module.id} is not allowed to perform page-changing actions (intendedPageAction '${input.intendedPageAction}')`);
	}
	const protocol = input.protocol;
	if (protocol) {
		if (typeof protocol !== 'object') {
			throw new Error('validateModuleInput: protocol must be an object');
		}
		if (/ai/i.test(String(protocol.type)) && protocol.authorize === true) {
			throw new Error('validateModuleInput: AI cannot authorize execution — AI recommendations must be validated and authorized by the controller, never self-authorized');
		}
	}
	const v = buildModuleInput(input.context ?? input.executionCtx ?? {}, module);
	return { valid: true, moduleId: module.id, problems: [], normalizedInput: v };
}

/** Verdicts derived from a result status (never conflated with the status itself). */
const SUCCESSFUL_RESULTS = new Set(['Passed']);
const NON_FAILURE_RESULTS = new Set(['Passed', 'Skipped', 'Inconclusive', 'Not Supported', 'Cancelled', 'Never Ran']);
function verdictsFor(status) {
	const SUCCESS = status === 'Passed' ? true : (status === 'Never Ran' ? null : false);
	return Object.freeze({
		successful: SUCCESS,
		blocksDependents: isBlocking(status),
		terminal: isTerminal(status),
	});
}

/**
 * Validate + normalize a module's raw output into the §7.2 contract.
 * Throws a clear Error on malformed output (missing moduleId, unknown
 * status, missing timestamps) — the controller records it as an Errored
 * result, never a silent pass.
 */
export function validateModuleOutput(moduleId, raw, context = {}) {
	const module = typeof moduleId === 'string' ? getEdgeModuleRow(moduleId) : moduleId;
	if (!module) throw new Error(`validateModuleOutput: unknown module id '${moduleId}'`);
	if (!raw || typeof raw !== 'object') {
		throw new Error(`validateModuleOutput: module ${module.id} produced no output object`);
	}
	if (raw.moduleId !== undefined && raw.moduleId !== module.id) {
		throw new Error(`validateModuleOutput: moduleId mismatch — expected ${module.id}, got ${raw.moduleId}`);
	}
	if (raw.status === undefined) {
		throw new Error(`validateModuleOutput: status is required (module ${module.id}) — the module must report one of the 14 contract result statuses`);
	}
	if (!RESULT_INDEX.has(raw.status)) {
		throw new Error(`validateModuleOutput: unknown module status '${raw.status}' (module ${module.id}) — must be one of the 14 contract result statuses`);
	}
	const start = raw.startedAt ?? context.startedAt;
	if (!start) {
		if (raw.completedAt === undefined && context.completedAt === undefined) {
			throw new Error(`validateModuleOutput: missing startedAt (module ${module.id}) — timestamps are mandatory contract fields`);
		}
		throw new Error(`validateModuleOutput: missing startedAt (module ${module.id}) — timestamps are mandatory contract fields`);
	}
	if (raw.completedAt === undefined && context.completedAt === undefined) {
		throw new Error(`validateModuleOutput: missing completedAt (module ${module.id}) — timestamps are mandatory contract fields`);
	}
	const end = raw.completedAt ?? context.completedAt ?? new Date().toISOString();
	if (new Date(end).getTime() < new Date(start).getTime()) {
		throw new Error(`validateModuleOutput: completedAt (${end}) is before startedAt (${start})`);
	}
	if (!raw.executionMode) {
		throw new Error(`validateModuleOutput: executionMode is required (module ${module.id}) — the mode the module actually ran in`);
	}
	if (raw.executionId !== undefined && context.executionId !== undefined && raw.executionId !== context.executionId) {
		throw new Error(`validateModuleOutput: executionId mismatch — expected ${context.executionId}, got ${raw.executionId}`);
	}
	if (raw.runId !== undefined && context.runId !== undefined && raw.runId !== context.runId) {
		throw new Error(`validateModuleOutput: runId mismatch — expected ${context.runId}, got ${raw.runId}`);
	}
	for (const f of raw.findings ?? []) {
		if (f && f.runId !== undefined && context.runId !== undefined && f.runId !== context.runId) {
			throw new Error(`validateModuleOutput: finding must cite runId (module ${module.id})`);
		}
	}
	for (const key of Object.keys(raw.counts ?? {})) {
		if (raw.counts[key] < 0) {
			throw new Error(`validateModuleOutput: counts must be non-negative (module ${module.id}, counts.${key})`);
		}
	}
	for (const artId of raw.evidenceIds ?? []) {
		const known = (context.evidence ?? []).includes(artId);
		if (!known) {
			throw new Error(`validateModuleOutput: evidence '${artId}' is not in the session evidence (module ${module.id}) — evidence must reference real stored artifacts`);
		}
	}
	const durationMs = typeof raw.durationMs === 'number'
		? raw.durationMs
		: Math.max(0, new Date(end).getTime() - new Date(start).getTime());
	const deps = [...(module.requiredDeps ?? []), ...(module.optionalDeps ?? [])];
	return Object.freeze({
		valid: true,
		problems: Object.freeze([]),
		verdicts: verdictsFor(raw.status),
		normalized: Object.freeze({
			executionId: raw.executionId ?? context.executionId ?? null,
			runId: raw.runId ?? context.runId ?? null,
			moduleId: module.id,
			moduleVersion: module.version,
			status: raw.status,
			executionMode: raw.executionMode,
			startedAt: start,
			completedAt: end,
			durationMs,
			findings: Object.freeze(raw.findings ?? []),
			testResults: Object.freeze(raw.testResults ?? []), // strictly separate from findings
			evidenceRefs: Object.freeze(raw.evidenceIds ?? raw.evidenceRefs ?? []),
			warnings: Object.freeze(raw.warnings ?? []),
			errors: Object.freeze(raw.errors ?? []),
			skippedChecks: Object.freeze(raw.skippedChecks ?? []),
			blockedChecks: Object.freeze(raw.blockedChecks ?? []),
			unsupportedCapabilities: Object.freeze(raw.unsupportedCapabilities ?? []),
			dependencies: Object.freeze(deps.map(id => ({
				id,
				status: context.dependencyStatuses?.[id] ?? null,
				required: (module.requiredDeps ?? []).includes(id),
			}))),
			summary: raw.summary ?? null,
			diagnostics: Object.freeze(raw.diagnostics ?? {}),
		}),
	});
}

/** Convenience constructor for the controller: a minimal valid output. */
export function makeModuleOutput(moduleId, status, startedAt, fields = {}) {
	if (!RESULT_INDEX.has(status)) {
		throw new Error(`makeModuleOutput: unknown status '${status}'`);
	}
	return {
		moduleId,
		status,
		startedAt,
		completedAt: fields.completedAt ?? new Date().toISOString(),
		executionMode: fields.executionMode ?? 'sequential',
		...fields,
	};
}

export const MODULE_RESULT_VERDICTS = Object.freeze(
	Object.fromEntries(MODULE_RESULT_STATUSES.map(s => [s, verdictsFor(s)])),
);
