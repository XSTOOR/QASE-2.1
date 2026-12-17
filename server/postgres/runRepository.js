import { MAX_FULL_REVIEW_STATE_BYTES, normalizeFullReviewState } from '../fullReview/state.js';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_FOUNDER_STATE_BYTES, normalizeFounderState } from '../founder/state.js';
import { currentRequestActor } from '../requestActor.js';
import { normalizeQaScopeSelection, normalizeDomModuleSelection, normalizeNetworkRuntimeSelection, normalizeEdgeDynSelection, normalizeBackendDbSelection, normalizeUiConsistencySelection } from '../../public/qaScopeCatalog.js';
import { hybridStorage, hydrateHybrid } from '../hybridPersistence.js';

/**
 * PostgreSQL persistence for the current Qase run aggregate.
 *
 * The repository is deliberately transport-free: it commits normalized state
 * and durable run events, but never publishes SSE messages. The application
 * service may publish only after this transaction has committed.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const LIFECYCLE_CODE_PATTERN = /^[a-z0-9][a-z0-9_.:-]*$/;
const LIFECYCLE_REFERENCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/;
const CONTEXT_KEYS = [
	'organizationId', 'organizationSlug', 'organizationName',
	'projectId', 'projectSlug', 'projectName',
	'actorUserId', 'actorEmail', 'actorName', 'actorRole'
];
const UNTRUSTED_CONTEXT_KEYS = [
	'body', 'headers', 'params', 'query', 'request', 'tenant', 'tenantId'
];

const BEGIN = 'BEGIN';
const COMMIT = 'COMMIT';
const ROLLBACK = 'ROLLBACK';
const ACTOR_TYPES = new Set(['user', 'agent', 'system']);
const LIFECYCLE_POLICY_VERSION = 'qase-data-lifecycle/v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const CHILD_TABLES = Object.freeze({
	messages: 'qa_messages',
	activities: 'qa_activities',
	planItems: 'qa_plan_items',
	findings: 'qa_findings',
	reports: 'qa_reports'
});
const ALL_CHILD_GROUPS = Object.freeze(Object.keys(CHILD_TABLES));
const EVENT_CHILD_GROUPS = new Map([
	['message', Object.freeze(['messages'])],
	['message_done', Object.freeze(['messages'])],
	['activity', Object.freeze(['activities'])],
	['todos', Object.freeze(['planItems'])],
	['finding', Object.freeze(['findings'])],
	['finding_status', Object.freeze(['findings'])],
	['report', Object.freeze(['reports'])],
	['layout-analysis', Object.freeze(['findings', 'records'])],
	['browser', Object.freeze([])],
	['context', Object.freeze([])],
	['usage', Object.freeze([])],
	['hybrid.state', Object.freeze([])],
	['mode.reasoning', Object.freeze([])],
	['question', Object.freeze([])],
	['run.recovered', Object.freeze([])],
	['run.stop_requested', Object.freeze([])],
	['secrets', Object.freeze([])],
	['session', Object.freeze([])],
	['sqa', Object.freeze([])],
	['sqa.created', Object.freeze([])],
	['sqa.state', Object.freeze([])],
	['founder.observation', Object.freeze([])],
	['founder.finalized', Object.freeze([])],
	['founder.created', Object.freeze([])],
	['founder.state', Object.freeze([])],
	['founder.target_bound', Object.freeze([])],
	['full_review.state', Object.freeze([])],
	['drytis.review.created', Object.freeze([])],
	['drytis.review.start_requested', Object.freeze([])],
	['drytis.review.start_completed', Object.freeze([])],
	['drytis.review.start_failed', Object.freeze([])],
	['drytis.review.stop_requested', Object.freeze([])],
	['drytis.review.stopped', Object.freeze([])],
	['drytis.blackbox.started', Object.freeze([])],
	['drytis.blackbox.queued', Object.freeze([])],
	['drytis.blackbox.failed', Object.freeze([])],
	['drytis.blackbox.settled', Object.freeze([])],
	['drytis.delivery.requested', Object.freeze([])],
	['drytis.delivery.completed', Object.freeze([])],
	['drytis.delivery.failed', Object.freeze([])],
	['status', Object.freeze([])],
	['task_complete', Object.freeze([])]
]);

export class RunVersionConflictError extends Error {
	constructor(runId, expectedVersion) {
		super(`Run ${runId} changed after version ${expectedVersion}.`);
		this.name = 'RunVersionConflictError';
		this.code = 'QASE_RUN_VERSION_CONFLICT';
		this.runId = runId;
		this.expectedVersion = expectedVersion;
	}
}

export class TenantInactiveError extends Error {
	constructor(resource) {
		super(`The configured Qase ${resource} is not active.`);
		this.name = 'TenantInactiveError';
		this.code = 'QASE_TENANT_INACTIVE';
		this.resource = resource;
	}
}

function trustedTenantContext(value) {
	if (!value || typeof value !== 'object' || !Object.isFrozen(value)) {
		throw new TypeError('PostgreSQL run storage requires a frozen trusted tenant context.');
	}
	for (const key of UNTRUSTED_CONTEXT_KEYS) {
		if (Object.hasOwn(value, key)) {
			throw new TypeError('PostgreSQL run storage rejects request-supplied tenant context.');
		}
	}
	for (const key of CONTEXT_KEYS) {
		if (typeof value[key] !== 'string' || value[key].trim() === '') {
			throw new TypeError(`Trusted tenant context is missing ${key}.`);
		}
	}
	if (!UUID_PATTERN.test(value.organizationId)
		|| !UUID_PATTERN.test(value.projectId)
		|| !UUID_PATTERN.test(value.actorUserId)) {
		throw new TypeError('Trusted tenant context must contain canonical organization, project and actor UUIDs.');
	}
	return Object.freeze(Object.fromEntries(CONTEXT_KEYS.map(key => [key, value[key]])));
}

function nonNegativeInteger(value, label) {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0) {
		throw new TypeError(`${label} must be a non-negative safe integer.`);
	}
	return number;
}

function boundedInteger(value, fallback, minimum, maximum, label) {
	const number = value === undefined ? fallback : Number(value);
	if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
		throw new TypeError(`${label} must be an integer from ${minimum} through ${maximum}.`);
	}
	return number;
}

function lifecycleCode(value, label) {
	const result = String(value ?? '').trim();
	if (!result || result.length > 100 || !LIFECYCLE_CODE_PATTERN.test(result)) {
		throw new TypeError(`${label} must be a bounded machine-readable code.`);
	}
	return result;
}

function lifecycleReference(value) {
	if (value === undefined || value === null || value === '') return null;
	const result = String(value).trim();
	if (result.length > 200 || !LIFECYCLE_REFERENCE_PATTERN.test(result)) {
		throw new TypeError('referenceId must be a bounded opaque reference.');
	}
	return result;
}

function databaseDate(result, column = 'lifecycle_now') {
	const value = result?.rows?.[0]?.[column];
	if (value === undefined || value === null) {
		throw new Error('PostgreSQL did not return its lifecycle clock.');
	}
	return asDate(value);
}

function count(value) {
	const result = Number(value ?? 0);
	if (!Number.isSafeInteger(result) || result < 0) {
		throw new Error('PostgreSQL returned an invalid lifecycle resource count.');
	}
	return result;
}

function deletionManifest(tenant, runId, resourceCounts) {
	return createHash('sha256').update(JSON.stringify({
		version: 1,
		organizationId: tenant.organizationId,
		projectId: tenant.projectId,
		runId,
		policyVersion: LIFECYCLE_POLICY_VERSION,
		resourceCounts
	}), 'utf8').digest('hex');
}

function requireRun(session) {
	if (!session || typeof session !== 'object' || typeof session.id !== 'string' || !UUID_PATTERN.test(session.id)) {
		throw new TypeError('A run aggregate with a canonical UUID is required.');
	}
	const mode = session.mode === undefined ? 'qa' : session.mode;
	if (session.qaExecutionMode === 'hybrid') hybridStorage(session);
	if (mode !== 'qa' && mode !== 'sqa' && mode !== 'founder' && mode !== 'full') {
		throw new TypeError('Run mode must be qa, sqa, founder, or full.');
	}
	if (mode === 'full') {
		if (session.sqa !== undefined || session.founder !== undefined) throw new TypeError('A Full review run holds no SQA assessment or Founder review of its own.');
		if (!session.fullReview || typeof session.fullReview !== 'object' || Array.isArray(session.fullReview)) throw new TypeError('A Full review run requires its review state.');
		if (Buffer.byteLength(JSON.stringify(session.fullReview), 'utf8') >= MAX_FULL_REVIEW_STATE_BYTES) throw new TypeError('The Full review state exceeds the one-megabyte storage limit.');
	}
	if (mode === 'qa' && (session.sqa !== undefined || session.founder !== undefined)) {
		throw new TypeError('A QA run cannot contain an SQA assessment or Founder review.');
	}
	if (mode !== 'qa' && session.drytisIntegration !== undefined) {
		throw new TypeError('A Drytis integration can only be attached to a QA run.');
	}
	if (session.drytisIntegration !== undefined) {
		if (!session.drytisIntegration || typeof session.drytisIntegration !== 'object'
			|| Array.isArray(session.drytisIntegration)
			|| Buffer.byteLength(JSON.stringify(session.drytisIntegration), 'utf8') >= 1_000_000) {
			throw new TypeError('Drytis integration state must be a bounded JSON object.');
		}
	}
	if (mode === 'sqa') {
		if (session.founder !== undefined) {
			throw new TypeError('An SQA run cannot contain a Founder review.');
		}
		if (!session.sqa || typeof session.sqa !== 'object' || Array.isArray(session.sqa)) {
			throw new TypeError('An SQA run requires an SQA assessment object.');
		}
		const profiles = session.sqa?.scope?.profiles;
		if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 16
			|| profiles.some(profile => typeof profile !== 'string' || !profile.trim())) {
			throw new TypeError('An SQA run requires one through sixteen profile identifiers.');
		}
		if (Buffer.byteLength(JSON.stringify(session.sqa), 'utf8') > 1_000_000) {
			throw new TypeError('The SQA assessment exceeds the one-megabyte storage limit.');
		}
	}
	if (mode === 'founder') {
		if (session.sqa !== undefined) {
			throw new TypeError('A Founder run cannot contain an SQA assessment.');
		}
		if (!session.founder || typeof session.founder !== 'object' || Array.isArray(session.founder)) {
			throw new TypeError('A Founder run requires a Founder review object.');
		}
		if (Buffer.byteLength(JSON.stringify(session.founder), 'utf8') >= MAX_FOUNDER_STATE_BYTES) {
			throw new TypeError('The Founder review exceeds the one-megabyte storage limit.');
		}
	}
	return session;
}

function runMode(session) {
	return ['sqa', 'founder', 'full'].includes(session.mode) ? session.mode : 'qa';
}

/** The Full review state lives in its own column, written in the same transaction as the run. */
async function writeFullReview(client, tenant, session) {
	await client.query(
		'UPDATE qa_runs SET full_review = $4 WHERE organization_id = $1 AND project_id = $2 AND id = $3',
		[tenant.organizationId, tenant.projectId, session.id, runMode(session) === 'full' ? JSON.stringify(session.fullReview) : null]
	);
}

/**
 * Engine normalization for persistence. Defense in depth: unknown values
 * (including rows written before migration 014 existed, or by other
 * writers) fall back to the historical default rather than poisoning the
 * session handed to the agent.
 *
 * NOTE: this allowlist intentionally duplicates ENGINE_IDS from
 * browserEngines.js rather than importing it, keeping the persistence
 * layer transport/launcher-free. When a new engine id is added to
 * ENGINE_IDS, add it here too — otherwise Postgres persistence will
 * silently coerce it to chromium while the local store keeps it (the
 * exact parity class this migration fixed).
 */
function runEngine(session) {
	// UCB-04 (#24463): 'edge' joined the engine allowlist — the branded
	// Microsoft Edge binary. Keep this duplicate of ENGINE_IDS in sync (see
	// note above) or Postgres persistence silently coerces edge→chromium.
	return session?.engine === 'firefox' || session?.engine === 'webkit' || session?.engine === 'edge' ? session.engine : 'chromium';
}

function runDevice(session) {
	return typeof session?.device === 'string' && session.device ? session.device : 'desktop';
}

/** Analytics cohort ('pilot' or NULL) — read by the run_started/run_finished hooks. */
function runCohort(session) {
	return session?.cohort === 'pilot' ? 'pilot' : null;
}

/** Persisted QA coverage selection (whitelisted array) or NULL for legacy runs. */
function scopeSelectionJson(session) {
	const normalized = normalizeQaScopeSelection(session?.scopeSelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted DOM Intelligence module selection (#22953, PROMPT A §11). */
function domModuleSelectionJson(session) {
	const normalized = normalizeDomModuleSelection(session?.domModuleSelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted Network & Runtime subcategory selection (Phase 10N, #24353). */
function networkRuntimeSelectionJson(session) {
	const normalized = normalizeNetworkRuntimeSelection(session?.networkRuntimeSelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted Edge Dynamic DOM & Animation subcategory selection (Phase 09, #24366). */
function edgeDynSelectionJson(session) {
	const normalized = normalizeEdgeDynSelection(session?.edgeDynSelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted clamped run-level Edge Dynamic DOM options (Phase 09, #24914).
 *  Only an already-clamped object is stored (the session store clamps at
 *  admission via resolveEdgeDynRunOptions; NULL = engine defaults). */
function edgeDynRunOptionsJson(session) {
	const options = session?.edgeDynRunOptions;
	if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
	return JSON.stringify(options);
}

/** Persisted Backend & Database subcategory selection (UCB-08, #24467). */
function backendDbSelectionJson(session) {
	const normalized = normalizeBackendDbSelection(session?.backendDbSelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted Cross-Page UI Consistency subcategory selection (UIC-01, #24543). */
function uiConsistencySelectionJson(session) {
	const normalized = normalizeUiConsistencySelection(session?.uiConsistencySelection);
	return Array.isArray(normalized) ? JSON.stringify(normalized) : null;
}

/** Persisted explicit API expectations (UCB-10, #24469) — honest NULL when
 *  the run has none (derived baseline path applies). */
function apiExpectationsJson(session) {
	const raw = session?.apiExpectations;
	if (!Array.isArray(raw) || raw.length === 0) return null;
	// Entries are already shape-validated at admission; bounded for storage.
	return JSON.stringify(raw.slice(0, 20));
}

/**
 * Persisted Edge browser channel pin (P13-2, #24990). Honest NULL for
 * absent/legacy rows and every non-Edge engine; the channel NAME is stored
 * (stable/beta/dev/canary), validated app-side at admission.
 */
function browserChannelOf(session) {
	const channel = session?.browserChannel;
	if (typeof channel !== 'string') return null;
	return ['stable', 'beta', 'dev', 'canary'].includes(channel) ? channel : null;
}

/** Hydrated channel pin from the text column; undefined when NULL. */
function browserChannelFrom(row) {
	const channel = row?.browser_channel;
	return typeof channel === 'string' && ['stable', 'beta', 'dev', 'canary'].includes(channel) ? channel : undefined;
}

/**
 * Persisted cross-browser fan-out engines (UCB-05, #24464). Honest NULL for
 * absent/legacy rows; engine ids whitelisted against the local allowlist
 * (transport-layer duplicate of ENGINE_IDS, same convention as runEngine()).
 */
export function crossBrowserEnginesJson(session) {
	const raw = session?.crossBrowserEngines;
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const legal = raw.filter(id => typeof id === 'string' && ['chromium', 'firefox', 'webkit', 'edge'].includes(id));
	return legal.length ? JSON.stringify([...new Set(legal)].slice(0, 4)) : null;
}

/** Hydrated fan-out engines from a jsonb array column; undefined when NULL. */
export function crossBrowserEnginesOf(column) {
	if (!Array.isArray(column) || column.length === 0) return undefined;
	const legal = column.filter(id => typeof id === 'string' && ['chromium', 'firefox', 'webkit', 'edge'].includes(id));
	return legal.length ? [...new Set(legal)].slice(0, 4) : undefined;
}

/** Server-authoritative timing columns, hydrated into the run aggregate. */
const TIMING_COLUMNS = `started_at, completed_at, queued_at, setup_started_at, setup_ended_at,
	report_started_at, report_ended_at, cancelled_at, paused_at, paused_seconds, failure_reason`;

function optionalDate(target, key, value) {
	optional(target, key, value === null || value === undefined ? undefined : epoch(value));
	return target;
}

/** Attach timing fields (epoch ms) from a qa_runs row to a hydrated session. */
function hydrateTiming(target, row) {
	optionalDate(target, 'startedAt', row.started_at);
	optionalDate(target, 'completedAt', row.completed_at);
	optionalDate(target, 'queuedAt', row.queued_at);
	optionalDate(target, 'setupStartedAt', row.setup_started_at);
	optionalDate(target, 'setupEndedAt', row.setup_ended_at);
	optionalDate(target, 'reportStartedAt', row.report_started_at);
	optionalDate(target, 'reportEndedAt', row.report_ended_at);
	optionalDate(target, 'cancelledAt', row.cancelled_at);
	optionalDate(target, 'pausedAt', row.paused_at);
	optional(target, 'pausedSeconds', row.paused_seconds === null || row.paused_seconds === undefined
		? undefined
		: Number(row.paused_seconds));
	optional(target, 'failureReason', row.failure_reason ?? undefined);
	return target;
}

/**
 * Column expressions for phase durations (seconds, server-computed).
 * `queue` is only meaningful between enqueue and start; total duration needs
 * both endpoints, otherwise the run is still in flight.
 */
function timingSelect(alias = '') {
	const a = alias;
	// duration_seconds is active execution time: total span minus accumulated
	// paused intervals. A currently-paused run (paused_at set, no completion)
	// is measured up to the pause point.
	return `CASE
			WHEN ${a}completed_at IS NOT NULL AND ${a}started_at IS NOT NULL
				THEN GREATEST(0, EXTRACT(EPOCH FROM (${a}completed_at - ${a}started_at)) - COALESCE(${a}paused_seconds, 0))
			WHEN ${a}paused_at IS NOT NULL AND ${a}started_at IS NOT NULL
				THEN GREATEST(0, EXTRACT(EPOCH FROM (${a}paused_at - ${a}started_at)) - COALESCE(${a}paused_seconds, 0))
		END AS duration_seconds,
		COALESCE(${a}paused_seconds, 0) AS paused_seconds,
		CASE WHEN ${a}started_at IS NOT NULL AND ${a}queued_at IS NOT NULL
			THEN EXTRACT(EPOCH FROM (${a}started_at - ${a}queued_at)) END AS queue_duration_seconds,
		CASE WHEN ${a}setup_started_at IS NOT NULL AND ${a}setup_ended_at IS NOT NULL
			THEN EXTRACT(EPOCH FROM (${a}setup_ended_at - ${a}setup_started_at)) END AS setup_duration_seconds,
		CASE WHEN ${a}report_started_at IS NOT NULL AND ${a}report_ended_at IS NOT NULL
			THEN EXTRACT(EPOCH FROM (${a}report_ended_at - ${a}report_started_at)) END AS report_duration_seconds`;
}

function readTiming(row) {
	const read = value => (value === null || value === undefined ? undefined : Number(value));
	const pausedSeconds = row.paused_seconds === null || row.paused_seconds === undefined ? 0 : Number(row.paused_seconds);
	// Active duration excludes paused intervals; a currently-paused run is
	// frozen at its pause point.
	const rawEnd = row.completed_at
		?? row.paused_at
		?? null;
	const active = rawEnd && row.started_at
		? Math.max(0, (epoch(rawEnd) - epoch(row.started_at)) / 1000 - pausedSeconds)
		: undefined;
	return {
		durationSeconds: active,
		pausedSeconds,
		queueDurationSeconds: read(row.queue_duration_seconds),
		setupDurationSeconds: read(row.setup_duration_seconds),
		reportDurationSeconds: read(row.report_duration_seconds),
		// The rest of the elapsed time between setup end and report start is
		// the actual test execution phase.
		executionDurationSeconds: row.setup_ended_at && row.report_started_at
			? Math.max(0, (epoch(row.report_started_at) - epoch(row.setup_ended_at)) / 1000)
				: row.setup_ended_at && rawEnd
					? Math.max(0, (epoch(rawEnd) - epoch(row.setup_ended_at)) / 1000)
					: undefined
	};
}

function sqaProfiles(session) {
	if (runMode(session) !== 'sqa') return [];
	return [...new Set(session.sqa.scope.profiles.map(profile => profile.trim()))];
}

function asDate(value, fallback) {
	if (value === undefined || value === null) return new Date(fallback);
	const result = value instanceof Date ? new Date(value.getTime()) : new Date(value);
	if (Number.isNaN(result.getTime())) {
		throw new TypeError('Run timestamps must be valid dates or epoch values.');
	}
	return result;
}

function asNullableDate(value) {
	if (value === undefined || value === null) return null;
	const result = value instanceof Date ? new Date(value.getTime()) : new Date(value);
	if (Number.isNaN(result.getTime())) {
		throw new TypeError('Run timestamps must be valid dates or epoch values.');
	}
	return result;
}

function epoch(value) {
	if (value === undefined || value === null) return undefined;
	if (value instanceof Date) return value.getTime();
	if (typeof value === 'number') return value;
	const numeric = Number(value);
	if (Number.isFinite(numeric) && String(value).trim() !== '') return numeric;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

function optional(target, key, value) {
	if (value !== undefined && value !== null) target[key] = value;
	return target;
}

function json(value) {
	return value === undefined ? null : value;
}

function names(value) {
	if (!Array.isArray(value)) return [];
	return value
		.filter(name => typeof name === 'string' && name.trim() !== '')
		.map(name => name.trim());
}

function eventOptions(options, fallbackDate, tenant) {
	const type = options?.eventType;
	if (type !== undefined && (typeof type !== 'string' || type.trim() === '')) {
		throw new TypeError('eventType must be a non-empty string when supplied.');
	}
	const actorType = options?.actorType ?? 'system';
	if (!ACTOR_TYPES.has(actorType)) {
		throw new TypeError('actorType must be user, agent, or system.');
	}
	let actorUserId = null;
	if (actorType === 'user') {
		actorUserId = options?.actorUserId ?? tenant.actorUserId;
		if (typeof actorUserId !== 'string' || !UUID_PATTERN.test(actorUserId)) {
			throw new TypeError('User event attribution requires a trusted canonical actor UUID.');
		}
	} else if (options?.actorUserId !== undefined && options.actorUserId !== null) {
		// The schema intentionally forbids a user identity on agent/system events.
		throw new TypeError('Agent and system events cannot carry a user actor ID.');
	}
	return {
		type: type?.trim(),
		payload: json(options?.payload ?? {}),
		createdAt: asDate(options?.eventTs, fallbackDate),
		actorType,
		actorUserId
	};
}

async function setTenantContext(client, tenant) {
	await client.query(
		"SELECT set_config('qase.organization_id', $1, true), set_config('qase.project_id', $2, true), set_config('qase.actor_user_id', $3, true)",
		[tenant.organizationId, tenant.projectId, tenant.actorUserId]
	);
}

function groupByRun(rows) {
	const grouped = new Map();
	for (const row of rows ?? []) {
		let entries = grouped.get(row.run_id);
		if (!entries) {
			entries = [];
			grouped.set(row.run_id, entries);
		}
		entries.push(row);
	}
	return grouped;
}

function hydrateMessage(row) {
	return optional({
		id: row.id,
		ts: epoch(row.created_at),
		role: row.role,
		text: row.content ?? ''
	}, 'kind', row.kind);
}

function hydrateActivity(row) {
	const activity = { id: row.id, ts: epoch(row.created_at), status: row.status };
	optional(activity, 'type', row.type);
	optional(activity, 'toolName', row.tool_name);
	optional(activity, 'label', row.label);
	optional(activity, 'detail', row.detail);
	optional(activity, 'input', row.input);
	optional(activity, 'error', row.error);
	optional(activity, 'summary', row.summary);
	return activity;
}

function hydrateFinding(row) {
	const finding = {
		id: row.id,
		ts: epoch(row.created_at),
		title: row.title,
		severity: row.severity,
		category: row.category,
		steps: row.steps ?? [],
		expected: row.expected,
		actual: row.actual
	};
	optional(finding, 'url', row.page_url);
	optional(finding, 'evidence', row.evidence);
	// Lifecycle tracking columns (migration 015); rows written before it read
	// back as the default `open` state.
	finding.status = row.status ?? 'open';
	finding.statusTs = row.status_at !== null && row.status_at !== undefined && Number.isFinite(Number(row.status_at))
		? Number(row.status_at)
		: finding.ts;
	finding.statusNote = row.status_note ?? '';
	return finding;
}

function hydrateReport(row) {
	if (!row) return undefined;
	return {
		ts: epoch(row.published_at),
		verdict: row.verdict,
		summary: row.summary,
		covered: row.covered ?? [],
		notCovered: row.not_covered ?? [],
		recommendations: row.recommendations ?? [],
		targetUrl: row.target_url ?? undefined,
		findings: Number(row.finding_count ?? 0),
		bySeverity: row.severity_counts ?? {}
	};
}

function hydrateRun(row, children) {
	const session = {
		id: row.id,
		title: row.title,
		createdAt: epoch(row.created_at),
		updatedAt: epoch(row.updated_at),
		status: row.status,
		mode: ['sqa', 'founder', 'full'].includes(row.run_mode) ? row.run_mode : 'qa',
		targetUrl: row.target_url ?? undefined,
		engine: runEngine({ engine: row.engine }),
		device: runDevice({ device: row.device }),
		deviceLandscape: row.device_landscape === true,
		cohort: row.cohort === 'pilot' ? 'pilot' : undefined,
		/** P13-2 (#24990): Edge channel pin (NULL = env default / legacy). */
		browserChannel: browserChannelFrom(row),
		scopeSelection: normalizeQaScopeSelection(row.scope_selection) ?? undefined,
		domModuleSelection: normalizeDomModuleSelection(row.dom_module_selection) ?? undefined,
		networkRuntimeSelection: normalizeNetworkRuntimeSelection(row.network_runtime_selection) ?? undefined,
		edgeDynSelection: normalizeEdgeDynSelection(row.edge_dyn_selection) ?? undefined,
		backendDbSelection: normalizeBackendDbSelection(row.backend_db_selection) ?? undefined,
		uiConsistencySelection: normalizeUiConsistencySelection(row.ui_consistency_selection) ?? undefined,
		/** UCB-10 (#24469): persisted explicit API expectations (NULL = none). */
		apiExpectations: Array.isArray(row.api_expectations) ? row.api_expectations : undefined,
		/** UCB-05 (#24464): persisted fan-out engines (NULL = env default). */
		crossBrowserEngines: crossBrowserEnginesOf(row.cross_browser_engines),
		/** Phase 09 (#24914): persisted clamped run-level Edge Dynamic DOM
		 *  options (NULL = engine defaults). */
		edgeDynRunOptions: row.edge_dyn_run_options && typeof row.edge_dyn_run_options === 'object' && !Array.isArray(row.edge_dyn_run_options)
			? row.edge_dyn_run_options
			: undefined,
		messages: (children.messages.get(row.id) ?? []).map(hydrateMessage),
		activities: (children.activities.get(row.id) ?? []).map(hydrateActivity),
		findings: (children.findings.get(row.id) ?? []).map(hydrateFinding),
		todos: (children.planItems.get(row.id) ?? []).map(item => ({ text: item.text, status: item.status })),
		report: hydrateReport(children.reports.get(row.id)?.[0]),
		pendingQuestion: row.pending_question ?? undefined,
		contextUsage: row.context_usage ?? undefined,
		feedback: row.feedback ?? undefined,
		runStartedAt: epoch(row.started_at) || undefined,
		runCompletedAt: epoch(row.completed_at) || undefined,
		tokenUsage: row.token_usage ?? undefined,
		environmentId: row.environment_id ?? undefined,
		environmentSnapshot: row.environment_snapshot ?? undefined,
		executionLevel: row.execution_level_actual ?? undefined,
		executionProviderActual: row.execution_provider_actual ?? undefined,
		runtimeFacts: row.runtime_facts ?? undefined,
		testCaseId: row.test_case_id ?? undefined,
		matrixRunId: row.matrix_run_id ?? undefined,
		retriedFromRunId: row.retried_from_run_id ?? undefined,
		secretNames: names(row.secret_names),
		selectedTests: row.selected_tests?.length ? [...row.selected_tests] : undefined,
		securityAuthorization: row.security_authorization ?? undefined,
		ownerUserId: row.created_by_user_id ?? undefined
	};
	if (session.mode === 'sqa') {
		session.sqa = row.sqa_assessment ?? { scope: { profiles: names(row.sqa_profiles) } };
	}
	if (session.mode === 'founder') {
		session.founder = normalizeFounderState(row.founder_assessment);
	}
	if (session.mode === 'full') session.fullReview = normalizeFullReviewState(row.full_review);
	if (row.drytis_integration !== undefined && row.drytis_integration !== null) {
		session.drytisIntegration = row.drytis_integration;
	}
	hydrateTiming(session, row);
	hydrateHybrid(session, row.hybrid_qa);
	Object.assign(session, readTiming(row));
	return { session, version: Number(row.lock_version) };
}

async function hydrateRows(client, tenant, runRows) {
	if (!runRows?.length) return [];
	const ids = runRows.map(row => row.id);
	const childScope = [tenant.organizationId, tenant.projectId, ids];
	const messages = await client.query(
			`SELECT run_id, id, role, kind, content, actor_user_id, created_at
			 FROM qa_messages
			 WHERE organization_id = $1 AND project_id = $2 AND run_id = ANY($3::uuid[])
			 ORDER BY run_id, ordinal`, childScope);
	const activities = await client.query(
			`SELECT run_id, id, type, tool_name, label, detail, input, status, error, summary, created_at
			 FROM qa_activities
			 WHERE organization_id = $1 AND project_id = $2 AND run_id = ANY($3::uuid[])
			 ORDER BY run_id, ordinal`, childScope);
	const planItems = await client.query(
			`SELECT run_id, position, text, status
			 FROM qa_plan_items
			 WHERE organization_id = $1 AND project_id = $2 AND run_id = ANY($3::uuid[])
			 ORDER BY run_id, position`, childScope);
	const findings = await client.query(
			`SELECT run_id, id, title, severity, category, page_url, steps, expected, actual, evidence,
				status, status_note, status_at, created_at
			 FROM qa_findings
			 WHERE organization_id = $1 AND project_id = $2 AND run_id = ANY($3::uuid[])
			 ORDER BY run_id, ordinal`, childScope);
	const reports = await client.query(
			`SELECT run_id, verdict, summary, covered, not_covered, recommendations,
				target_url, finding_count, severity_counts, published_at
			 FROM qa_reports
			 WHERE organization_id = $1 AND project_id = $2 AND run_id = ANY($3::uuid[])
				AND is_current = true
			 ORDER BY run_id`, childScope);
	const children = {
		messages: groupByRun(messages.rows),
		activities: groupByRun(activities.rows),
		planItems: groupByRun(planItems.rows),
		findings: groupByRun(findings.rows),
		reports: groupByRun(reports.rows)
	};
	return runRows.map(row => hydrateRun(row, children));
}

function childGroupsForEvent(eventType) {
	// Unknown or eventless repository callers retain the legacy full-aggregate
	// behavior. Only established application events use the selective fast path.
	return EVENT_CHILD_GROUPS.get(eventType) ?? ALL_CHILD_GROUPS;
}

async function replaceChildren(client, tenant, session, fallbackDate, groups = ALL_CHILD_GROUPS) {
	const scope = [tenant.organizationId, tenant.projectId, session.id];
	const selected = new Set(groups);
	for (const group of selected) {
		const table = CHILD_TABLES[group];
		if (!table) throw new TypeError(`Unknown run child group: ${group}.`);
		await client.query(
			`DELETE FROM ${table} WHERE organization_id = $1 AND project_id = $2 AND run_id = $3`,
			scope
		);
	}

	for (const [ordinal, message] of (selected.has('messages') ? session.messages ?? [] : []).entries()) {
		await client.query(
			`INSERT INTO qa_messages (
				organization_id, project_id, run_id, id, ordinal, role, kind, content,
				actor_user_id, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)`,
			[
				...scope, message.id, ordinal, message.role, message.kind ?? null,
				String(message.text ?? ''), message.actorUserId ?? null,
				asDate(message.ts, fallbackDate)
			]
		);
	}

	for (const [ordinal, activity] of (selected.has('activities') ? session.activities ?? [] : []).entries()) {
		await client.query(
			`INSERT INTO qa_activities (
				organization_id, project_id, run_id, id, ordinal, type, tool_name, label,
				detail, input, status, error, summary, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
			[
				...scope, activity.id, ordinal, activity.type ?? null,
				activity.toolName ?? null,
				String(activity.label ?? activity.toolName ?? activity.type ?? 'Activity'),
				activity.detail ?? null,
				json(activity.input), activity.status ?? 'done', activity.error ?? null,
				activity.summary ?? null, asDate(activity.ts, fallbackDate)
			]
		);
	}

	for (const [position, item] of (selected.has('planItems') ? session.todos ?? [] : []).entries()) {
		const itemId = typeof item.id === 'string' && UUID_PATTERN.test(item.id) ? item.id : randomUUID();
		await client.query(
			`INSERT INTO qa_plan_items (
				organization_id, project_id, run_id, id, position, text, status
			) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
			[...scope, itemId, position, String(item.text ?? ''), item.status ?? 'pending']
		);
	}

	for (const [ordinal, finding] of (selected.has('findings') ? session.findings ?? [] : []).entries()) {
		// UCB-03 (#24462): traceability columns — additive, nullable; findings
		// built before the traceability block keep null (honest "not
		// recorded"), never guessed. Legacy finding shapes (no traceability
		// field) persist exactly as before.
		const traceability = finding.traceability ?? null;
		await client.query(
			`INSERT INTO qa_findings (
				organization_id, project_id, run_id, id, ordinal, title, severity,
				category, page_url, steps, expected, actual, evidence,
				status, status_note, status_at, created_at,
				test_case_ref, module, os, logs_ref, defect_ref, execution_status
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
			[
				...scope, finding.id, ordinal, String(finding.title ?? ''),
				finding.severity ?? 'medium', finding.category ?? 'general',
				finding.url ?? null, Array.isArray(finding.steps) ? finding.steps.map(String) : [],
				String(finding.expected ?? ''), String(finding.actual ?? ''),
				finding.evidence ?? null,
				finding.status ?? 'open',
				typeof finding.statusNote === 'string' && finding.statusNote.trim() ? finding.statusNote.trim().slice(0, 500) : null,
				Number.isFinite(finding.statusTs) ? finding.statusTs : null,
				asDate(finding.ts, fallbackDate),
				traceability?.testCaseId ?? null,
				traceability?.module ?? null,
				traceability?.os ?? null,
				traceability?.logsRef ?? null,
				traceability?.defectRef ?? null,
				traceability?.executionStatus ?? null
			]
		);
	}

	if (selected.has('reports') && session.report) {
		const report = session.report;
		await client.query(
			`INSERT INTO qa_reports (
				organization_id, project_id, run_id, id, version, is_current, verdict,
				summary, covered, not_covered, recommendations, target_url,
				finding_count, severity_counts, published_at
			) VALUES ($1,$2,$3,$4,1,true,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
			[
				...scope, session.id, report.verdict ?? 'pass_with_issues',
				String(report.summary ?? ''), Array.isArray(report.covered) ? report.covered.map(String) : [],
				Array.isArray(report.notCovered) ? report.notCovered.map(String) : [],
				Array.isArray(report.recommendations) ? report.recommendations.map(String) : [],
				report.targetUrl ?? session.targetUrl ?? null,
				Number(report.findings ?? session.findings?.length ?? 0), json(report.bySeverity ?? {}),
				asDate(report.ts, fallbackDate)
			]
		);
	}
}

async function appendEvent(client, tenant, runId, sequence, event, createdAt) {
	if (!event.type) return;
	await client.query(
		`INSERT INTO qa_run_events (
			organization_id, project_id, run_id, sequence, event_type, payload_version,
			payload, actor_type, actor_user_id, created_at
		) VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9)`,
		[
			tenant.organizationId, tenant.projectId, runId, sequence,
			event.type, event.payload, event.actorType, event.actorUserId, createdAt
		]
	);
}

	async function insertAggregate(client, tenant, session, event, nowValue) {
	const hybrid = hybridStorage(session);
	const updatedAt = asDate(session.updatedAt, nowValue);
	const createdAt = asDate(session.createdAt, updatedAt);
	const nextEventSequence = event.type ? 2 : 1;
	const result = await client.query(
		`INSERT INTO qa_runs (
			id, organization_id, project_id, created_by_user_id, title, target_url,
			status, status_detail, run_mode, sqa_profiles, sqa_assessment, founder_assessment,
			drytis_integration, pending_question, context_usage, token_usage, secret_names,
			message_count, finding_count, lock_version, next_event_sequence,
			engine, device, device_landscape, cohort, scope_selection, dom_module_selection, network_runtime_selection, edge_dyn_selection, cross_browser_engines, backend_db_selection, api_expectations, ui_consistency_selection, edge_dyn_run_options, browser_channel,
			created_at, updated_at, queued_at, paused_at, selected_tests, security_authorization,
			environment_id, environment_snapshot, test_case_id,
			execution_level_actual, execution_provider_actual, runtime_facts, matrix_run_id, retried_from_run_id${hybrid ? ', hybrid_qa' : ''}
			) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,0,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47${hybrid ? ',$48' : ''})
			RETURNING lock_version, updated_at`,
		[
			session.id, tenant.organizationId, tenant.projectId, session.ownerUserId ?? event.actorUserId ?? tenant.actorUserId,
			String(session.title ?? 'New test run'), session.targetUrl ?? null,
			session.status ?? 'idle', runMode(session), sqaProfiles(session),
			runMode(session) === 'sqa' ? json(session.sqa) : null,
			runMode(session) === 'founder' ? json(session.founder) : null,
			json(session.drytisIntegration), json(session.pendingQuestion), json(session.contextUsage),
			json(session.tokenUsage), names(session.secretNames),
			session.messages?.length ?? 0, session.findings?.length ?? 0,
			nextEventSequence,
			runEngine(session), runDevice(session), session.deviceLandscape === true,
			runCohort(session),
			scopeSelectionJson(session),
			domModuleSelectionJson(session),
			networkRuntimeSelectionJson(session),
			edgeDynSelectionJson(session),
			crossBrowserEnginesJson(session),
			backendDbSelectionJson(session),
			apiExpectationsJson(session),
			uiConsistencySelectionJson(session),
			// Phase 09 (#24914): clamped run-level Edge Dynamic DOM options
			// (jsonb object; NULL = engine defaults). Placed AFTER the fixed
			// non-hybrid column list so hybrid_qa stays the last, optional slot.
			edgeDynRunOptionsJson(session),
			// P13-2 (#24990): Edge channel pin (text; NULL = env default).
			browserChannelOf(session),
			createdAt, updatedAt,
			asNullableDate(session.queuedAt),
			asNullableDate(session.pausedAt),
			session.selectedTests?.length ? [...session.selectedTests] : null,
			session.securityAuthorization ? json(session.securityAuthorization) : null,
			session.environmentId ?? null,
			json(session.environmentSnapshot),
			session.testCaseId ?? null,
			session.executionLevel ?? session.executionLevelActual ?? null,
			session.executionProviderActual ?? null,
			json(session.runtimeFacts ?? null),
			session.matrixRunId ?? null,
			session.retriedFromRunId ?? null,
			...(hybrid ? [hybrid] : [])
		]
	);
	await replaceChildren(client, tenant, session, updatedAt);
	if (runMode(session) === 'full') await writeFullReview(client, tenant, session);
	await appendEvent(client, tenant, session.id, 1, event, event.createdAt);
	return {
		version: Number(result.rows[0].lock_version),
		updatedAt: epoch(result.rows[0].updated_at)
	};
}

/**
 * Phase 07.B helpers: one a11y finding row (persistA11yFinding) and the
 * cross-run comparison summary (summarizeA11yComparison). Comparison is
 * computed from the INSERT's dedup fingerprint query — a finding whose
 * dedupe fingerprint was already present in an EARLIER run's scan gets
 * comparison_status 'present', otherwise 'first seen'. Resolved/reappeared
 * are derived by the caller comparing scan lists across runs (listA11y
 * comparison, server/qa/accessibility/comparison.js) — never here.
 */
function persistA11yFinding(client, tenant, { runId, scanId, finding, report }) {
	const data = finding?.data ?? {};
	const element = finding?.elementMapping?.element ?? finding?.element ?? null;
	const accessibleName = element ? String(element.accessibleName ?? '').slice(0, 200) : null;
	return client.query(`INSERT INTO qa_accessibility_findings
		(id, organization_id, project_id, run_id, scan_id, finding_id, rule, classification, severity,
		 severity_reason, wcag, detection_sources, element_fingerprint, dedupe_fingerprint, selector,
		 html_tag, accessible_role, accessible_name, dom_attributes, evidence, remediation, artifact_id,
		 comparison_status)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21,$22,$23)
		ON CONFLICT (organization_id, project_id, run_id, scan_id, finding_id) DO NOTHING
		RETURNING (xmax = 0) AS inserted`,
		[
			randomUUID(), tenant.organizationId, tenant.projectId, runId, scanId,
			String(finding?.id ?? randomUUID()).slice(0, 200),
			String(finding?.rule ?? data.ruleId ?? 'unknown').slice(0, 200),
			String(finding?.classification ?? 'inconclusive'),
			String(finding?.severity ?? 'medium'),
			finding?.severityReason ? String(finding.severityReason).slice(0, 400) : null,
			JSON.stringify(finding?.wcag ?? []),
			JSON.stringify(data.sources ?? []),
			element?.domFingerprint ? String(element.domFingerprint).slice(0, 200) : null,
			String(finding?.fingerprint ?? data.a11yFingerprint ?? randomUUID()).slice(0, 200),
			element?.cssSelector ? String(element.cssSelector).slice(0, 1000) : (Array.isArray(data.selectors) ? data.selectors.join(',').slice(0, 1000) : null),
			element?.tag ? String(element.tag).slice(0, 200) : null,
			element?.role ? String(element.role).slice(0, 200) : null,
			accessibleName,
			JSON.stringify(element?.attributes ?? data.attributes ?? {}),
			JSON.stringify({
				actual: finding?.actual ?? null, expected: finding?.expected ?? null,
				evidence: finding?.evidence ?? null, title: finding?.title ?? null,
				url: finding?.url ?? report?.url ?? null,
				screenshotArtifactId: data.screenshotArtifactId ?? null
			}),
			finding?.fix ? String(finding.fix).slice(0, 2500) : null,
			data.artifactId ?? null,
			'first seen',
		]).then(result => ({
			findingId: finding?.id ?? null,
			inserted: (result.rows?.[0]?.inserted === true),
			dedupeFingerprint: String(finding?.fingerprint ?? data.a11yFingerprint ?? '').slice(0, 200),
		}));
}

function summarizeA11yComparison(persistedFindings) {
	return {
		total: persistedFindings.length,
		firstSeen: persistedFindings.filter(f => f.inserted).length,
		duplicates: persistedFindings.filter(f => !f.inserted).length,
	};
}

export function createPostgresRunRepository({
	pool,
	tenantContext,
	now = () => Date.now(),
	runRetentionDays
} = {}) {
	if (!pool || typeof pool.connect !== 'function' || typeof pool.end !== 'function') {
		throw new TypeError('A PostgreSQL pool with connect() and end() is required.');
	}
	if (typeof now !== 'function') {
		throw new TypeError('now must be a function.');
	}
	const tenant = trustedTenantContext(tenantContext);
	const retentionDays = boundedInteger(runRetentionDays, 30, 1, 3650, 'runRetentionDays');
	let closePromise;

	async function transaction(work) {
		const client = await pool.connect();
		let began = false;
		try {
			await client.query(BEGIN);
			began = true;
			await setTenantContext(client, tenant);
			const result = await work(client);
			await client.query(COMMIT);
			return result;
		} catch (error) {
			if (began) {
				try {
					await client.query(ROLLBACK);
				} catch {
					// Preserve the operation error; a poisoned connection is released below.
				}
			}
			throw error;
		} finally {
			client.release();
		}
	}

	async function bootstrapTenant() {
		return transaction(async client => {
			const timestamp = asDate(now(), Date.now());
			const organization = await client.query(
				`INSERT INTO organizations (id, slug, name, status, created_at, updated_at)
				 VALUES ($1,$2,$3,'active',$4,$4)
				 ON CONFLICT (id) DO UPDATE SET
					slug = EXCLUDED.slug, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at
				 WHERE organizations.status = 'active'
				 RETURNING status`,
				[tenant.organizationId, tenant.organizationSlug, tenant.organizationName, timestamp]
			);
			if (organization.rows?.[0]?.status !== 'active') throw new TenantInactiveError('organization');
			// The trusted actor policy permits bootstrap visibility. Establish
			// membership before updating an existing user: UPDATE RLS still
			// requires active membership and must not be bypassed.
			await client.query(
				`INSERT INTO users (
					id, email, normalized_email, display_name, status, created_at, updated_at
				) VALUES ($1,$2,$3,$4,'active',$5,$5)
				 ON CONFLICT (id) DO NOTHING`,
				[
					tenant.actorUserId, tenant.actorEmail,
					tenant.actorEmail.trim().toLowerCase(), tenant.actorName, timestamp
				]
			);
			const membership = await client.query(
				`INSERT INTO organization_memberships (
					organization_id, user_id, role, status, created_at, updated_at
				) VALUES ($1,$2,$3,'active',$4,$4)
				 ON CONFLICT (organization_id, user_id) DO UPDATE SET
					role = EXCLUDED.role, updated_at = EXCLUDED.updated_at
				 WHERE organization_memberships.status = 'active'
				 RETURNING status`,
				[tenant.organizationId, tenant.actorUserId, tenant.actorRole, timestamp]
			);
			if (membership.rows?.[0]?.status !== 'active') throw new TenantInactiveError('membership');
			const user = await client.query(
				`UPDATE users SET email=$2, normalized_email=$3, display_name=$4, updated_at=$5 WHERE id=$1 AND status='active' RETURNING status`,
				[tenant.actorUserId, tenant.actorEmail, tenant.actorEmail.trim().toLowerCase(), tenant.actorName, timestamp]
			);
			if (user.rows?.[0]?.status !== 'active') throw new TenantInactiveError('user');
			const project = await client.query(
				`INSERT INTO projects (id, organization_id, slug, name, status, created_at, updated_at)
				 VALUES ($1,$2,$3,$4,'active',$5,$5)
				 ON CONFLICT (id) DO UPDATE SET
					slug = EXCLUDED.slug, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at
				 WHERE projects.status = 'active'
				 RETURNING status`,
				[tenant.projectId, tenant.organizationId, tenant.projectSlug, tenant.projectName, timestamp]
			);
			if (project.rows?.[0]?.status !== 'active') throw new TenantInactiveError('project');
			return {
				ready: true,
				organizationId: tenant.organizationId,
				projectId: tenant.projectId,
				actorUserId: tenant.actorUserId
			};
		});
	}

	async function loadAll() {
		return transaction(async client => {
			const scope = [tenant.organizationId, tenant.projectId];
			const runs = await client.query(
				`SELECT id, created_by_user_id, title, target_url, status, run_mode, sqa_profiles, sqa_assessment, founder_assessment, full_review, drytis_integration,
				pending_question, context_usage, token_usage, secret_names, engine, device, device_landscape, cohort, selected_tests, security_authorization, scope_selection, dom_module_selection, network_runtime_selection, edge_dyn_selection, cross_browser_engines, edge_dyn_run_options, created_at, updated_at, lock_version, browser_channel,
				environment_id, environment_snapshot, test_case_id, execution_level_actual, execution_provider_actual, runtime_facts, matrix_run_id, retried_from_run_id, to_jsonb(qa_runs)->'hybrid_qa' AS hybrid_qa, ${TIMING_COLUMNS}
				 FROM qa_runs
				 WHERE organization_id = $1 AND project_id = $2 AND deleted_at IS NULL
				 ORDER BY updated_at DESC, id ASC`,
				scope
			);
			return hydrateRows(client, tenant, runs.rows);
		});
	}

	async function get(runId) {
		if (typeof runId !== 'string' || !UUID_PATTERN.test(runId)) {
			throw new TypeError('Run ID must be a canonical UUID.');
		}
		return transaction(async client => {
			const result = await client.query(
				`SELECT id, created_by_user_id, title, target_url, status, run_mode, sqa_profiles, sqa_assessment, founder_assessment, full_review, drytis_integration,
					pending_question, context_usage, token_usage, secret_names, engine, device, device_landscape, cohort, selected_tests, security_authorization, scope_selection, dom_module_selection, network_runtime_selection, edge_dyn_selection, cross_browser_engines, edge_dyn_run_options, created_at, updated_at, lock_version, browser_channel,
					environment_id, environment_snapshot, test_case_id, execution_level_actual, execution_provider_actual, runtime_facts, matrix_run_id, retried_from_run_id, to_jsonb(qa_runs)->'hybrid_qa' AS hybrid_qa, ${TIMING_COLUMNS}
				 FROM qa_runs
				 WHERE organization_id = $1 AND project_id = $2 AND id = $3
					AND deleted_at IS NULL
					AND ($4::uuid IS NULL OR created_by_user_id = $4)`,
				[tenant.organizationId, tenant.projectId, runId, currentRequestActor()?.actorUserId ?? null]
			);
			const hydrated = await hydrateRows(client, tenant, result.rows);
			return hydrated[0];
		});
	}

	async function list(options = {}) {
		const limit = boundedInteger(options.limit, 100, 1, 100, 'limit');
		return transaction(async client => {
			const result = await client.query(
				`SELECT id, title, status, run_mode, target_url, engine, device, device_landscape, cohort, scope_selection, browser_channel, created_at, updated_at,
					message_count, finding_count, token_usage, environment_id, environment_snapshot, test_case_id, execution_level_actual, execution_provider_actual, runtime_facts, matrix_run_id, retried_from_run_id, ${TIMING_COLUMNS}, ${timingSelect()},
					CASE WHEN run_mode = 'sqa' THEN sqa_assessment #>> '{assessment,verdict}' END AS sqa_verdict,
					to_jsonb(qa_runs)->'hybrid_qa'->>'executionMode' AS qa_execution_mode,
					(SELECT verdict FROM qa_reports
						WHERE organization_id = $1 AND project_id = $2 AND run_id = qa_runs.id AND is_current = true
						LIMIT 1) AS report_verdict,
					(COALESCE(to_jsonb(qa_runs)->'hybrid_qa'->>'executionMode', '') = 'hybrid' AND EXISTS
						(SELECT 1 FROM qa_reports WHERE organization_id = $1 AND project_id = $2 AND run_id = qa_runs.id AND is_current = true AND cardinality(not_covered) > 0)) AS coverage_incomplete,
					(SELECT COUNT(*)::int FROM qa_plan_items
						WHERE organization_id = $1 AND project_id = $2 AND run_id = id) AS todo_total,
					(SELECT COUNT(*)::int FROM qa_plan_items
						WHERE organization_id = $1 AND project_id = $2 AND run_id = id
					AND status = 'completed') AS todo_completed,
					(SELECT COUNT(*)::int FROM qa_findings
						WHERE organization_id = $1 AND project_id = $2 AND run_id = qa_runs.id
						AND severity = 'critical') AS critical_count
					FROM qa_runs
					WHERE organization_id = $1 AND project_id = $2 AND deleted_at IS NULL
					AND ($4::uuid IS NULL OR created_by_user_id = $4)
					ORDER BY updated_at DESC, id ASC
					LIMIT $3`,
				[tenant.organizationId, tenant.projectId, limit, currentRequestActor()?.actorUserId ?? null]
			);
			return (result.rows ?? []).map(row => ({
				id: row.id,
				title: row.title,
				status: row.status,
				mode: ['sqa', 'founder', 'full'].includes(row.run_mode) ? row.run_mode : 'qa',
				targetUrl: row.target_url ?? undefined,
				engine: runEngine({ engine: row.engine }),
				device: runDevice({ device: row.device }),
				deviceLandscape: row.device_landscape === true,
				/** P13-2 (#24990): Edge channel pin (NULL = env default / legacy;
				 *  key omitted entirely so legacy summaries stay shape-stable). */
				...(browserChannelFrom(row) ? { browserChannel: browserChannelFrom(row) } : {}),
				createdAt: epoch(row.created_at),
				updatedAt: epoch(row.updated_at),
				startedAt: row.started_at ? epoch(row.started_at) : undefined,
				completedAt: row.completed_at ? epoch(row.completed_at) : undefined,
				pausedAt: row.paused_at ? epoch(row.paused_at) : undefined,
				...readTiming(row),
				findingCount: Number(row.finding_count ?? 0),
				// UCB-11 (#24470): critical severity count (SQL subselect).
				criticalCount: Number(row.critical_count ?? 0),
				messageCount: Number(row.message_count ?? 0),
				...(row.report_verdict ? { reportVerdict: row.report_verdict } : {}),
				...(row.qa_execution_mode === 'hybrid' ? { qaExecutionMode: 'hybrid' } : {}),
				...(row.run_mode === 'sqa' && row.sqa_verdict ? { sqaVerdict: row.sqa_verdict } : {}),
				...(row.coverage_incomplete === true ? { coverageIncomplete: true } : {}),
				// Plan progress for the sidebar card — derived from the child table.
				todoTotal: Number(row.todo_total ?? 0),
				todoCompleted: Number(row.todo_completed ?? 0),
				tokenUsage: row.token_usage ?? undefined,
				executionLevel: row.execution_level_actual ?? undefined,
				executionProviderActual: row.execution_provider_actual ?? undefined,
				runtimeFacts: row.runtime_facts ?? undefined
			}));
		});
	}

	async function create(session, options = {}) {
		requireRun(session);
		return transaction(async client => {
			const timestamp = now();
			return insertAggregate(client, tenant, session, eventOptions(options, timestamp, tenant), timestamp);
		});
	}

	async function importBatch({ sourceHash, sourcePath, importerVersion, runs } = {}) {
		for (const [label, value] of Object.entries({ sourceHash, sourcePath, importerVersion })) {
			if (typeof value !== 'string' || value.trim() === '') {
				throw new TypeError(`${label} must be a non-empty string.`);
			}
		}
		if (!SHA256_PATTERN.test(sourceHash.trim())) {
			throw new TypeError('sourceHash must be a lowercase SHA-256 digest.');
		}
		if (!Array.isArray(runs)) {
			throw new TypeError('runs must be an array.');
		}
		const ids = new Set();
		for (const run of runs) {
			requireRun(run);
			if (ids.has(run.id)) {
				throw new TypeError(`Legacy import contains duplicate run ID ${run.id}.`);
			}
			ids.add(run.id);
		}

		return transaction(async client => {
			await client.query(
				'SELECT pg_advisory_xact_lock(hashtextextended($1, 0)) AS locked',
				[`${tenant.organizationId}:${tenant.projectId}:${sourceHash.trim()}`]
			);
			const marker = await client.query(
				`SELECT counts FROM qa_legacy_imports
				 WHERE source_kind = 'sessions_json' AND source_sha256 = $1
					AND organization_id = $2 AND project_id = $3`,
				[sourceHash.trim(), tenant.organizationId, tenant.projectId]
			);
			if (marker.rows?.length) {
				return { alreadyImported: true, imported: 0 };
			}

			if (runs.length > 0) {
				const collisions = await client.query(
					`SELECT id FROM qa_runs
					 WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])`,
					[tenant.organizationId, tenant.projectId, [...ids]]
				);
				if (collisions.rows?.length) {
					const error = new Error(`Legacy run ID already exists: ${collisions.rows[0].id}.`);
					error.code = 'QASE_LEGACY_RUN_COLLISION';
					throw error;
				}
			}

			const importedAt = asDate(now(), Date.now());
			for (const run of runs) {
				await insertAggregate(client, tenant, run, {
					type: 'legacy.run_imported',
					payload: { sourceHash: sourceHash.trim() },
					createdAt: asDate(run.updatedAt, importedAt),
					actorType: 'system',
					actorUserId: null
				}, importedAt);
			}

			await client.query(
				`INSERT INTO qa_legacy_imports (
					id, organization_id, project_id, imported_by_user_id,
					source_kind, source_sha256, source_label, counts, imported_at
				) VALUES ($1,$2,$3,$4,'sessions_json',$5,'legacy sessions import',$6,$7)`,
				[
					randomUUID(), tenant.organizationId, tenant.projectId, tenant.actorUserId,
					sourceHash.trim(), { runCount: runs.length, importerVersion: importerVersion.trim() }, importedAt
				]
			);
			return { alreadyImported: false, imported: runs.length };
		});
	}

	async function save(session, options = {}) {
		requireRun(session);
		const hybrid = hybridStorage(session);
		const expectedVersion = nonNegativeInteger(options.expectedVersion, 'expectedVersion');
		return transaction(async client => {
			const updatedAt = asDate(now(), Date.now());
			const event = eventOptions(options, updatedAt, tenant);
			const eventIncrement = event.type ? 1 : 0;
			const result = await client.query(
				`UPDATE qa_runs SET
					title = $4, target_url = $5, status = $6, run_mode = $7,
					sqa_profiles = $8, sqa_assessment = $9, founder_assessment = $10,
					drytis_integration = $11, pending_question = $12, context_usage = $13, token_usage = $14, secret_names = $15,
					message_count = $16, finding_count = $17, updated_at = $18,
					feedback = $19,
					lock_version = lock_version + 1,
					next_event_sequence = next_event_sequence + $20,
					started_at = COALESCE(started_at, $22), completed_at = COALESCE(completed_at, $23),
					queued_at = COALESCE(queued_at, $24),
					setup_started_at = COALESCE(setup_started_at, $25),
					setup_ended_at = COALESCE(setup_ended_at, $26),
					report_started_at = COALESCE(report_started_at, $27),
					report_ended_at = COALESCE(report_ended_at, $28),
					cancelled_at = COALESCE(cancelled_at, $29),
					paused_at = $31,
					paused_seconds = CASE
						WHEN $31::timestamptz IS NULL THEN COALESCE(paused_seconds, 0) + $32
						ELSE COALESCE(paused_seconds, 0)
					END,
					failure_reason = CASE WHEN $30::text IS NOT NULL THEN $30::text ELSE failure_reason END,
					engine = $33, device = $34, device_landscape = $35,
					cohort = $36,
					scope_selection = $38,
					dom_module_selection = $39,
					network_runtime_selection = $40,
					edge_dyn_selection = $41${hybrid ? ', hybrid_qa = $42' : ''},
					-- UIC-01 (#24543): the tail numbering is HYBRID-CONDITIONAL —
					-- the params array's hybrid slot (the one right after
					-- edge_dyn_selection) exists only when hybrid, so the
					-- non-hybrid tail must number one lower. Static tail
					-- numbers here would ship referenced placeholders the
					-- params array never supplies and shift every trailing
					-- value — the same bind-parity defect fixed in the INSERT
					-- above; DAE 24696 regression round.
					cross_browser_engines = ${hybrid ? '$43' : '$42'},
					backend_db_selection = ${hybrid ? '$44' : '$43'},
					api_expectations = ${hybrid ? '$45' : '$44'},
					ui_consistency_selection = ${hybrid ? '$46' : '$45'},
					-- Phase 09 (#24914): clamped run-level Edge Dynamic
					-- DOM options ride the same hybrid-conditional tail
					-- convention (after ui_consistency_selection, after the
					-- optional hybrid slot).
					edge_dyn_run_options = ${hybrid ? '$47' : '$46'}
					WHERE organization_id = $1 AND project_id = $2 AND id = $3
					AND lock_version = $37 AND deleted_at IS NULL
					AND ($21::uuid IS NULL OR created_by_user_id = $21)
					RETURNING lock_version, updated_at, next_event_sequence`,
				[
					tenant.organizationId, tenant.projectId, session.id,      // $1-$3
					String(session.title ?? 'New test run'), session.targetUrl ?? null, // $4 $5
					session.status ?? 'idle', runMode(session), sqaProfiles(session),  // $6-$8
					runMode(session) === 'sqa' ? json(session.sqa) : null,   // $9
					runMode(session) === 'founder' ? json(session.founder) : null, // $10
					json(session.drytisIntegration), json(session.pendingQuestion), json(session.contextUsage), // $11-$13
					json(session.tokenUsage), names(session.secretNames),    // $14 $15
					session.messages?.length ?? 0, session.findings?.length ?? 0, // $16 $17
					updatedAt,                                               // $18
					json(session.feedback),                                   // $19
					eventIncrement,                                          // $20
					currentRequestActor()?.actorUserId ?? null,              // $21
					// Write-once timing columns: existing values always win, so a
					// retried or replayed save can never reset the timer.
					asNullableDate(session.startedAt), asNullableDate(session.completedAt), // $22 $23
					asNullableDate(session.queuedAt),                        // $24
					asNullableDate(session.setupStartedAt),                  // $25
					asNullableDate(session.setupEndedAt),                    // $26
					asNullableDate(session.reportStartedAt),                 // $27
					asNullableDate(session.reportEndedAt),                   // $28
					asNullableDate(session.cancelledAt),                     // $29
					session.failureReason ?? null,                            // $30
					// Pause bookkeeping: $31 pausedAt (null = resume), $32 the
					// just-closed interval to accumulate on resume.
					asNullableDate(session.pausedAt),                        // $31
					session.resumedPauseSeconds ?? 0,                        // $32
					runEngine(session), runDevice(session), session.deviceLandscape === true, // $33-$35
					runCohort(session),                                       // $36
					expectedVersion,                                         // $37
					scopeSelectionJson(session),                             // $38
					domModuleSelectionJson(session),                         // $39 (previously insert-only; now kept in sync on save)
					networkRuntimeSelectionJson(session),                     // $40
					edgeDynSelectionJson(session),                           // $41 (Phase 09 #24366)
					...(hybrid ? [hybrid] : []),                             // $42, only after optional migration
					crossBrowserEnginesJson(session),                         // $43 (UCB-05 #24464)
					backendDbSelectionJson(session),                          // $44 (UCB-08 #24467)
					apiExpectationsJson(session),                             // $45 (UCB-10 #24469)
					uiConsistencySelectionJson(session),                      // $46 (UIC-01 #24543)
					// Phase 09 (#24914): clamped Edge Dynamic DOM run options
					// ($47 hybrid / $46 non-hybrid — tail follows the optional
					// hybrid_qa $42 slot convention).
					edgeDynRunOptionsJson(session)                            // $47 / $46 (Phase 09 #24914)
				]
			);
			if (!result.rows?.length) {
				throw new RunVersionConflictError(session.id, expectedVersion);
			}
			await replaceChildren(client, tenant, session, updatedAt, childGroupsForEvent(event.type));
			if (runMode(session) === 'full') await writeFullReview(client, tenant, session);
			const nextSequence = Number(result.rows[0].next_event_sequence);
			await appendEvent(client, tenant, session.id, nextSequence - eventIncrement, event, event.createdAt);
			return {
				version: Number(result.rows[0].lock_version),
				updatedAt: epoch(result.rows[0].updated_at)
			};
		});
	}

	async function deleteRun(id, options = {}) {
		if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
			throw new TypeError('Run ID must be a canonical UUID.');
		}
		const hasVersion = options.expectedVersion !== undefined;
		const expectedVersion = hasVersion
			? nonNegativeInteger(options.expectedVersion, 'expectedVersion')
			: undefined;
		return transaction(async client => {
			const parameters = [tenant.organizationId, tenant.projectId, id];
			const correlationId = options.correlationId;
			if (correlationId !== undefined && correlationId !== null
				&& (typeof correlationId !== 'string' || !UUID_PATTERN.test(correlationId))) {
				throw new TypeError('correlationId must be a canonical UUID when supplied.');
			}
			await client.query(
				'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
				[`${tenant.organizationId}:${tenant.projectId}:${id}:lifecycle`]
			);
			const existing = await client.query(
				`SELECT lock_version, next_event_sequence, deleted_at FROM qa_runs
					 WHERE organization_id = $1 AND project_id = $2 AND id = $3
					 AND ($4::uuid IS NULL OR created_by_user_id = $4)
					 FOR UPDATE`,
				[...parameters, currentRequestActor()?.actorUserId ?? null]
			);
			const row = existing.rows?.[0];
			if (!row) return false;
			if (row.deleted_at) return true;
			if (hasVersion && Number(row.lock_version) !== expectedVersion) {
				throw new RunVersionConflictError(id, expectedVersion);
			}
			const timestamp = databaseDate(await client.query('SELECT CURRENT_TIMESTAMP AS lifecycle_now'));
			const event = eventOptions({
				...options,
				eventType: options.eventType ?? 'run.deleted',
				payload: options.payload ?? { reasonCode: 'user_request' },
				eventTs: options.eventTs ?? timestamp
			}, timestamp, tenant);
			const counts = await client.query(
				`SELECT
					(SELECT COUNT(*)::int FROM qa_messages
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS messages,
					(SELECT COUNT(*)::int FROM qa_activities
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS activities,
					(SELECT COUNT(*)::int FROM qa_plan_items
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS plan_items,
					(SELECT COUNT(*)::int FROM qa_findings
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS findings,
					(SELECT COUNT(*)::int FROM qa_reports
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS reports,
					(SELECT COUNT(*)::int FROM qa_run_events
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS run_events,
					(SELECT COUNT(*)::int FROM qa_execution_jobs
					 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3) AS execution_jobs`,
				parameters
			);
			const countRow = counts.rows?.[0] ?? {};
			const resourceCounts = {
				messages: count(countRow.messages),
				activities: count(countRow.activities),
				planItems: count(countRow.plan_items),
				findings: count(countRow.findings),
				reports: count(countRow.reports),
				runEvents: count(countRow.run_events),
				executionJobs: count(countRow.execution_jobs)
			};

			const jobs = await client.query(
				`UPDATE qa_execution_jobs SET
					status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'cancel_requested' END,
					finished_at = CASE WHEN status = 'queued' THEN $4 ELSE finished_at END,
					updated_at = $4
				 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
					AND status IN ('queued', 'leased')`,
				[...parameters, timestamp]
			);
			const result = await client.query(
				`UPDATE qa_runs SET
					deleted_at = $4, deleted_by_user_id = $5,
					status = CASE WHEN status IN ('running', 'awaiting_input') THEN 'interrupted' ELSE status END,
					status_detail = 'Deleted by user request.', pending_question = NULL,
					secret_names = ARRAY[]::text[], updated_at = $4,
					lock_version = lock_version + 1, next_event_sequence = next_event_sequence + 1
				 WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND deleted_at IS NULL
				 RETURNING next_event_sequence`,
				[...parameters, timestamp, event.actorType === 'user' ? event.actorUserId : null]
			);
			if (!result.rows?.length) return false;
			const lifecycleRequestId = randomUUID();
			const lifecycleLeaseToken = randomUUID();
			const cleanupRequestReference = `cleanup/${lifecycleRequestId}`;
			const lifecycleActorType = event.actorType === 'agent' ? 'worker' : event.actorType;
			const purgeAfter = new Date(timestamp.getTime() + retentionDays * DAY_MS);
			const manifestSha256 = deletionManifest(tenant, id, resourceCounts);
			await client.query(
				`INSERT INTO qase_lifecycle_requests (
					id, organization_id, project_id, subject_type, subject_id, action,
					idempotency_key, requested_by_actor_type, requested_by_user_id,
					reason_code, policy_version, purge_after, correlation_id, created_at, updated_at
				) VALUES ($1,$2,$3,'run',$4,'soft_delete',$5,$6,$7,'user_request',$8,$9,$10,$11,$11)`,
				[
					lifecycleRequestId, tenant.organizationId, tenant.projectId, id,
					`run:${id}:soft-delete`, lifecycleActorType,
					event.actorType === 'user' ? event.actorUserId : null,
					LIFECYCLE_POLICY_VERSION, purgeAfter, correlationId ?? null, timestamp
				]
			);
			await client.query(
				`INSERT INTO qase_run_cleanup (
					organization_id, project_id, run_id, status, attempts, requested_at,
					correlation_id, request_reference_id, policy_version
				) VALUES ($1,$2,$3,'pending',0,$4,$5,$6,$7)`,
				[
					tenant.organizationId, tenant.projectId, id, timestamp,
					correlationId ?? null, cleanupRequestReference, LIFECYCLE_POLICY_VERSION
				]
			);
			await client.query(
				`UPDATE qase_lifecycle_requests SET status = 'approved', updated_at = $4
				 WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'requested'`,
				[tenant.organizationId, tenant.projectId, lifecycleRequestId, timestamp]
			);
			await client.query(
				`UPDATE qase_lifecycle_requests SET status = 'processing', attempts = attempts + 1,
					lease_owner = 'qase-api-soft-delete', lease_token = $5,
					lease_expires_at = $6, started_at = $4, updated_at = $4
				 WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'approved'`,
				[
					tenant.organizationId, tenant.projectId, lifecycleRequestId, timestamp,
					lifecycleLeaseToken, new Date(timestamp.getTime() + 300_000)
				]
			);
			await appendEvent(
				client,
				tenant,
				id,
				Number(result.rows[0].next_event_sequence) - 1,
				event,
				timestamp
			);
			await client.query(
				`INSERT INTO qase_lifecycle_events (
					organization_id, project_id, request_id, subject_type, subject_id,
					action, event_type, from_status, to_status, actor_type, actor_user_id,
					reason_code, resource_counts, manifest_sha256, correlation_id,
					policy_version, created_at
				) VALUES ($1,$2,$3,'run',$4,'soft_delete','run.soft_deleted','processing','completed',$5,$6,
					'user_request',$7,$8,$9,$10,$11)`,
				[
					tenant.organizationId, tenant.projectId, lifecycleRequestId, id,
					lifecycleActorType, event.actorType === 'user' ? event.actorUserId : null,
					{
						...resourceCounts,
						executionJobsFenced: Number(jobs.rowCount ?? jobs.rows?.length ?? 0)
					},
					manifestSha256, correlationId ?? null, LIFECYCLE_POLICY_VERSION, timestamp
				]
			);
			const completed = await client.query(
				`UPDATE qase_lifecycle_requests SET status = 'completed', finished_at = $4,
					lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = $4
				 WHERE organization_id = $1 AND project_id = $2 AND id = $3
					AND status = 'processing' AND lease_token = $5`,
				[
					tenant.organizationId, tenant.projectId, lifecycleRequestId, timestamp,
					lifecycleLeaseToken
				]
			);
			if (completed.rowCount !== 1) {
				throw new Error('Soft-delete lifecycle request could not be completed.');
			}
			return true;
		});
	}

	async function recordCleanup(id, options = {}) {
		if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
			throw new TypeError('Run ID must be a canonical UUID.');
		}
		const status = String(options.status ?? '').trim();
		if (!['completed', 'failed'].includes(status)) {
			throw new TypeError('Cleanup status must be completed or failed.');
		}
		const actorType = String(options.actorType ?? 'system').trim();
		if (!['system', 'worker'].includes(actorType)) {
			throw new TypeError('Cleanup actorType must be system or worker.');
		}
		const errorCode = status === 'failed'
			? lifecycleCode(options.errorCode, 'errorCode')
			: null;
		if (status === 'completed' && options.errorCode !== undefined && options.errorCode !== null) {
			throw new TypeError('Completed cleanup cannot include errorCode.');
		}
		const reasonCode = lifecycleCode(
			options.reasonCode ?? (status === 'completed' ? 'cleanup_completed' : errorCode),
			'reasonCode'
		);
		const referenceId = lifecycleReference(options.referenceId);
		if (status === 'completed' && !referenceId) {
			throw new TypeError('Completed cleanup requires an attestation referenceId.');
		}
		return transaction(async client => {
			const parameters = [tenant.organizationId, tenant.projectId, id];
			await client.query(
				'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
				[`${tenant.organizationId}:${tenant.projectId}:${id}:lifecycle`]
			);
			const selected = await client.query(
				`SELECT status, attempts, completed_at, correlation_id,
					request_reference_id, attestation_reference_id, policy_version
				 FROM qase_run_cleanup
				 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				 FOR UPDATE`,
				parameters
			);
			const current = selected.rows?.[0];
			if (!current) {
				return { recorded: false, reason: 'not_found', runId: id };
			}
			if (current.status === 'completed') {
				if (referenceId && referenceId !== current.attestation_reference_id) {
					const error = new Error('Run cleanup is already bound to a different attestation reference.');
					error.code = 'QASE_CLEANUP_ATTESTATION_CONFLICT';
					throw error;
				}
				return {
					recorded: false,
					reason: 'already_completed',
					runId: id,
					status: 'completed',
					attempts: Number(current.attempts),
					completedAt: epoch(current.completed_at)
				};
			}
			const timestamp = databaseDate(await client.query('SELECT CURRENT_TIMESTAMP AS lifecycle_now'));
			const attestationReference = status === 'completed' ? referenceId : null;
			const updated = await client.query(
				`UPDATE qase_run_cleanup SET
					status = $4, attempts = attempts + 1, last_attempt_at = $5::timestamptz,
					completed_at = CASE WHEN $4 = 'completed' THEN $5::timestamptz ELSE NULL END,
					last_error_code = $6,
					attestation_reference_id = CASE WHEN $4 = 'completed' THEN $7 ELSE NULL END
				 WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
					AND status <> 'completed'
				 RETURNING status, attempts, completed_at, correlation_id,
					attestation_reference_id, policy_version`,
				[...parameters, status, timestamp, errorCode, attestationReference]
			);
			const row = updated.rows?.[0];
			if (!row) throw new Error('Run cleanup attestation changed concurrently.');
			await client.query(
				`INSERT INTO qase_lifecycle_events (
					organization_id, project_id, subject_type, subject_id, action, event_type,
					from_status, to_status, actor_type, reason_code, reference_id,
					resource_counts, correlation_id, policy_version, created_at
				) VALUES ($1,$2,'run',$3,'cleanup',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
				[
					tenant.organizationId, tenant.projectId, id,
					`run.cleanup_${status}`, current.status === 'pending' ? null : current.status,
					status, actorType, reasonCode,
					referenceId ?? row.attestation_reference_id ?? current.request_reference_id,
					{ attempt: Number(row.attempts) }, row.correlation_id ?? null,
					row.policy_version, timestamp
				]
			);
			return {
				recorded: true,
				runId: id,
				status,
				attempts: Number(row.attempts),
				completedAt: epoch(row.completed_at)
			};
		});
	}

	async function check() {
		return transaction(async client => {
			await client.query(
				`SELECT 1 FROM qa_runs
				 WHERE organization_id = $1 AND project_id = $2
				 LIMIT 1`,
				[tenant.organizationId, tenant.projectId]
			);
			return {
				ready: true,
				organizationId: tenant.organizationId,
				projectId: tenant.projectId
			};
		});
	}

	/**
	 * Duration aggregates for the Performance panel: min/max/avg/median over
	 * completed runs, plus optional per-target filtering for comparison.
	 */
	async function durationAnalytics({ targetUrl, limit = 100 } = {}) {
		const boundedLimit = boundedInteger(limit, 100, 1, 100, 'limit');
		return transaction(async client => {
			const parameters = [tenant.organizationId, tenant.projectId, boundedLimit];
			let targetFilter = '';
			if (targetUrl !== undefined && targetUrl !== null && targetUrl !== '') {
				targetFilter = ' AND target_url = $3';
				parameters.push(String(targetUrl));
			}
			const result = await client.query(
				`WITH completed AS (
					SELECT target_url, started_at, completed_at,
						GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) - COALESCE(paused_seconds, 0)) AS duration_seconds,
						message_count, finding_count
					FROM qa_runs
					WHERE organization_id = $1 AND project_id = $2 AND deleted_at IS NULL
						AND status IN ('done', 'error', 'interrupted')
						AND started_at IS NOT NULL AND completed_at IS NOT NULL
						${targetFilter}
					ORDER BY completed_at DESC
					LIMIT $3
				)
				SELECT
					COUNT(*)::int AS run_count,
					MIN(duration_seconds) AS min_duration_seconds,
					MAX(duration_seconds) AS max_duration_seconds,
					AVG(duration_seconds) AS avg_duration_seconds,
					PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_seconds) AS median_duration_seconds,
					AVG(CASE WHEN message_count + finding_count > 0
						THEN duration_seconds / (message_count + finding_count) END) AS avg_seconds_per_item
					FROM completed`,
				parameters
			);
			const row = result.rows?.[0] ?? {};
			const perTarget = await client.query(
				`SELECT target_url, COUNT(*)::int AS run_count,
					AVG(GREATEST(0, EXTRACT(EPOCH FROM (completed_at - started_at)) - COALESCE(paused_seconds, 0))) AS avg_duration_seconds
				 FROM qa_runs
				 WHERE organization_id = $1 AND project_id = $2 AND deleted_at IS NULL
					AND started_at IS NOT NULL AND completed_at IS NOT NULL
				 GROUP BY target_url ORDER BY MAX(completed_at) DESC LIMIT 20`,
				[tenant.organizationId, tenant.projectId]
			);
			const read = value => (value === null || value === undefined ? undefined : Number(value));
			return {
				runCount: read(row.run_count) ?? 0,
				minDurationSeconds: read(row.min_duration_seconds),
				maxDurationSeconds: read(row.max_duration_seconds),
				avgDurationSeconds: read(row.avg_duration_seconds),
				medianDurationSeconds: read(row.median_duration_seconds),
				avgSecondsPerItem: read(row.avg_seconds_per_item),
				byTarget: (perTarget.rows ?? []).map(entry => ({
					targetUrl: entry.target_url ?? undefined,
					runCount: Number(entry.run_count ?? 0),
					avgDurationSeconds: read(entry.avg_duration_seconds)
				}))
			};
		});
	}

	/**
	 * Chronological durations for one target, for run-over-run trend
	 * comparison ("is testing this site getting faster or slower?").
	 */
	async function targetDurationHistory(targetUrl, { limit = 20 } = {}) {
		if (typeof targetUrl !== 'string' || targetUrl.trim() === '') {
			throw new TypeError('targetUrl must be a non-empty string.');
		}
		const boundedLimit = boundedInteger(limit, 20, 1, 100, 'limit');
		return transaction(async client => {
			const result = await client.query(
				`SELECT id, status, started_at, completed_at, ${timingSelect()}
				 FROM qa_runs
				 WHERE organization_id = $1 AND project_id = $2 AND deleted_at IS NULL
					AND target_url = $3 AND started_at IS NOT NULL AND completed_at IS NOT NULL
				 ORDER BY started_at ASC LIMIT $4`,
				[tenant.organizationId, tenant.projectId, targetUrl.trim(), boundedLimit]
			);
			return (result.rows ?? []).map(row => ({
				id: row.id,
				status: row.status,
				startedAt: epoch(row.started_at),
				completedAt: epoch(row.completed_at),
				...readTiming(row)
			}));
		});
	}

	function close() {
		closePromise ??= Promise.resolve().then(() => pool.end());
		return closePromise;
	}

	async function getFounderProjectState() {
		return transaction(async client => {
			const result = await client.query(
				`SELECT state FROM founder_project_state
				 WHERE organization_id = $1 AND project_id = $2`,
				[tenant.organizationId, tenant.projectId]
			);
			return result.rows?.[0]?.state ?? undefined;
		});
	}

	async function saveFounderProjectState(state) {
		return transaction(async client => {
			await client.query(
				`INSERT INTO founder_project_state (organization_id, project_id, state, updated_at)
				 VALUES ($1, $2, $3::jsonb, $4)
				 ON CONFLICT (organization_id, project_id) DO UPDATE SET
					state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
				[tenant.organizationId, tenant.projectId, JSON.stringify(state), asDate(now(), Date.now())]
			);
			return true;
		});
	}
	async function updateFounderProjectState(work) {
		return transaction(async client => {
			// Also protects the first insert, when there is no row to lock yet.
			await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`founder:${tenant.organizationId}:${tenant.projectId}`]);
			const current = await client.query('SELECT state FROM founder_project_state WHERE organization_id = $1 AND project_id = $2 FOR UPDATE', [tenant.organizationId, tenant.projectId]);
			const state = await work(current.rows?.[0]?.state);
			await client.query(`INSERT INTO founder_project_state (organization_id, project_id, state, updated_at)
				VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT (organization_id, project_id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
				[tenant.organizationId, tenant.projectId, JSON.stringify(state), asDate(now(), Date.now())]);
			return state;
		});
	}

	/**
	 * DOM Inspection Engine persistence (migration 046): batched element rows
	 * scoped to organization/project/run, insert-only per inspection id.
	 */
	async function persistDomInspection({ runId, payload }) {
		const elements = Array.isArray(payload?.elements) ? payload.elements : [];
		if (!elements.length) return { inspectionId: payload?.inspectionId, inserted: 0, skipped: true, reason: 'no element records' };
		const inserted = await transaction(async client => {
			let count = 0;
			const BATCH = 500;
			for (let start = 0; start < elements.length; start += BATCH) {
				const batch = elements.slice(start, start + BATCH);
				const params = [tenant.organizationId, tenant.projectId, runId, payload.inspectionId, payload.pageUrl ?? '', 'main', payload.status?.inspectionStatus ?? 'completed', payload.inspectionVersion ?? '1.0.0'];
				const values = [];
				let placeholder = 9;
				for (const element of batch) {
					values.push(`(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++}::jsonb,
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++}::jsonb,$${placeholder++},$${placeholder++}::jsonb,$${placeholder++}::jsonb)`);
					params.push(element.elementId, element.parentElementId ?? null, element.tagName, element.elementType,
						JSON.stringify(element.attributes ?? {}), element.text ?? '', element.cssSelector ?? '', element.xpathSelector ?? '',
						element.fingerprint ?? null, element.fingerprintConfidence ?? null,
						JSON.stringify(element.rect ?? {}), element.visibilityState ?? 'visible',
						JSON.stringify(element.interactionState ?? {}), JSON.stringify(element.selectorReliability ?? {}),
					JSON.stringify(element.selectorStatuses ?? {}));
				}
				const result = await client.query(`INSERT INTO qa_dom_inspections
					(id, organization_id, project_id, run_id, inspection_id, page_url, frame_id, inspection_status, inspection_version,
					element_id, parent_element_id, tag_name, element_type, attributes, element_text, css_selector, xpath_selector,
					fingerprint, fingerprint_confidence, rect, visibility_state, interaction_state, selector_reliability, selector_statuses)
					VALUES ${values.join(',')}
					ON CONFLICT (organization_id, project_id, run_id, inspection_id, element_id) DO NOTHING`,
					params);
				count += result.rowCount ?? 0;
			}
			return count;
		});
		return { inspectionId: payload.inspectionId, inserted };
	}

	async function listDomInspections({ runId, limit = 100 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT inspection_id, page_url, frame_id, inspection_status, inspection_version,
				COUNT(*)::int AS element_count, MIN(created_at) AS first_seen, MAX(created_at) AS last_seen
				FROM qa_dom_inspections
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				GROUP BY inspection_id, page_url, frame_id, inspection_status, inspection_version
				ORDER BY MAX(created_at) DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 100, 1, 1000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				inspectionId: row.inspection_id, pageUrl: row.page_url, frameId: row.frame_id,
				inspectionStatus: row.inspection_status, inspectionVersion: row.inspection_version,
				elementCount: Number(row.element_count ?? 0), firstSeen: epoch(row.first_seen), lastSeen: epoch(row.last_seen),
			}));
		});
	}

	/**
	 * Unified DOM Interaction Testing (#25073 Phase 1, migration 086): one
	 * row per interaction run + one row per step, scoped to tenant/project/
	 * run, additive only, dedup via the unique constraints (idempotent by
	 * interactionRunId). Steps are batched like persistDomInspection.
	 */
	async function persistInteractionRun({ runId, payload }) {
		if (!payload?.interactionRunId) return { interactionRunId: null, inserted: 0, skipped: true, reason: 'no interactionRunId' };
		const steps = Array.isArray(payload.steps) ? payload.steps : [];
		const summary = payload.summary ?? {};
		const insertedRuns = await transaction(async client => {
			const result = await client.query(`INSERT INTO qa_interaction_runs
				(id, organization_id, project_id, run_id, interaction_run_id, execution_id, engine, target_url, mode,
				 interaction_status, steps_total, steps_passed, steps_failed, steps_error, steps_refused, steps_skipped,
				 summary, restrictions, notes, payload)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19::jsonb,$20::jsonb)
				ON CONFLICT (organization_id, project_id, run_id, interaction_run_id) DO NOTHING`,
				[
					randomUUID(), tenant.organizationId, tenant.projectId, runId,
					payload.interactionRunId, payload.executionId ?? null, String(payload.engine ?? 'chromium'),
					String(payload.pageUrl ?? '').slice(0, 8192), String(payload.mode ?? 'qa'),
					String(payload.status ?? 'completed'), Number(summary.stepsTotal ?? summary.stepsExecuted ?? 0),
					Number(summary.passed ?? 0), Number(summary.failed ?? 0), Number(summary.error ?? 0),
					Number(summary.refused ?? 0), Number(summary.skipped ?? 0),
					JSON.stringify(summary ?? {}), JSON.stringify(payload.restrictions ?? []),
					JSON.stringify(payload.notes ?? []), JSON.stringify({ runId: payload.runId ?? runId, startedAt: payload.startedAt ?? null, finishedAt: payload.finishedAt ?? null })
				]);
			return result.rowCount ?? 0;
		});
		let insertedSteps = 0;
		if (steps.length) {
			insertedSteps = await transaction(async client => {
				let count = 0;
				const BATCH = 500;
				for (let start = 0; start < steps.length; start += BATCH) {
					const batch = steps.slice(start, start + BATCH);
					const params = [tenant.organizationId, tenant.projectId, runId, payload.interactionRunId];
					const values = [];
					let placeholder = 5;
					for (const step of batch) {
						values.push(`(gen_random_uuid(),$1,$2,$3,$4,
							$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++}::jsonb,$${placeholder++},
							$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++}::jsonb,$${placeholder++}::jsonb,
							$${placeholder++},$${placeholder++})`);
						params.push(
							String(step.stepId ?? ''), Number(step.stepIndex ?? 0), String(step.verb ?? 'unknown'),
							JSON.stringify(step.locator ?? null), String(step.frame ?? 'main'),
							String(step.status ?? 'Pending'), step.input !== undefined && step.input !== null ? String(step.input).slice(0, 2000) : null,
							step.expected !== undefined && step.expected !== null ? String(step.expected).slice(0, 2000) : null,
							JSON.stringify(step.timings ?? null),
							JSON.stringify({ evidence: step.evidence ?? null, evidenceReferences: step.evidenceReferences ?? null, authorizedDestructive: step.authorizedDestructive === true, domDiff: step.domDiff ?? null }),
							step.failureClassification ?? null, step.reason !== undefined && step.reason !== null ? String(step.reason).slice(0, 2000) : null
						);
					}
					const result = await client.query(`INSERT INTO qa_interaction_steps
						(id, organization_id, project_id, run_id, interaction_run_id,
						 step_id, step_index, verb, locator, frame, step_status, input_value, expected, timings, evidence,
						 failure_classification, reason)
						VALUES ${values.join(',')}
						ON CONFLICT (organization_id, project_id, run_id, interaction_run_id, step_id) DO NOTHING`,
						params);
					count += result.rowCount ?? 0;
				}
				return count;
			});
		}
		return { interactionRunId: payload.interactionRunId, insertedRuns, insertedSteps };
	}

	async function listInteractionRuns({ runId, limit = 100 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT interaction_run_id, execution_id, engine, target_url, mode,
				interaction_status, steps_total, steps_passed, steps_failed, steps_error, steps_refused, steps_skipped,
				summary, created_at
				FROM qa_interaction_runs
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY created_at DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 100, 1, 1000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				interactionRunId: row.interaction_run_id, executionId: row.execution_id, engine: row.engine,
				targetUrl: row.target_url, mode: row.mode, status: row.interaction_status,
				summary: row.summary ?? {}, createdAt: epoch(row.created_at)
			}));
		});
	}

	/**
	 * DOM Snapshot & Change Detection Engine (migration 047): snapshot
	 * persistence — one row per snapshot (dedup via UNIQUE), scoped to
	 * tenant/project/run. Additive only.
	 */
	async function persistDomSnapshot({ runId, payload }) {
		if (!payload?.snapshotId) return { snapshotId: null, inserted: 0, skipped: true, reason: 'no snapshotId' };
		const compressedBundle = typeof payload.compressed === 'object' && payload.compressed !== null ? payload.compressed : null;
		const stored = compressedBundle ?? { payload, compressed: false };
		return transaction(async client => {
			const result = await client.query(`INSERT INTO qa_dom_snapshots
				(id, organization_id, project_id, run_id, snapshot_id, sequence_number, page_url, test_step,
				 snapshot_status, snapshot_version, content_hash, byte_size, compressed, payload, reason, captured_at)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)
				ON CONFLICT (organization_id, project_id, run_id, snapshot_id) DO NOTHING`,
				[
					randomUUID(), tenant.organizationId, tenant.projectId, runId,
					payload.snapshotId, payload.sequenceNumber ?? 0, payload.pageUrl ?? '',
					payload.testStep ?? null, payload.snapshotStatus ?? 'completed',
					payload.snapshotVersion ?? '1.0.0', payload.contentHash ?? null,
					stored.byteSize ?? 0, Boolean(stored.compressed),
					JSON.stringify(stored.payload ?? {}),
					payload.reason ?? null, payload.timestamp ?? new Date().toISOString(),
				]);
			return { snapshotId: payload.snapshotId, inserted: result.rowCount ?? 0 };
		});
	}

	async function listDomSnapshots({ runId, limit = 100 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT snapshot_id, sequence_number, page_url, test_step,
				snapshot_status, snapshot_version, byte_size, compressed, reason, captured_at
				FROM qa_dom_snapshots
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY sequence_number DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 100, 1, 1000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				snapshotId: row.snapshot_id, sequenceNumber: row.sequence_number, pageUrl: row.page_url,
				testStep: row.test_step, snapshotStatus: row.snapshot_status, snapshotVersion: row.snapshot_version,
				byteSize: row.byte_size, compressed: row.compressed, reason: row.reason,
				capturedAt: epoch(row.captured_at),
			}));
		});
	}

	/**
	 * Phase 05.5: full snapshot payloads (compressed or raw) for one run,
	 * optionally narrowed to a single snapshotId. The REST detail route uses
	 * this; the caller decompresses via decompressSnapshot().
	 */
	async function listDomSnapshotPayloads({ runId, snapshotId = null, limit = 20 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT snapshot_id, sequence_number, snapshot_status,
				payload, compressed, captured_at
				FROM qa_dom_snapshots
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				${snapshotId ? 'AND snapshot_id = $4' : ''}
				ORDER BY sequence_number DESC
				LIMIT ${snapshotId ? 1 : '$' + (snapshotId ? 4 : 5)}`,
				snapshotId
					? [tenant.organizationId, tenant.projectId, runId, snapshotId]
					: [tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 20, 1, 100, 'limit')]);
			return (result.rows ?? []).map(row => ({
				snapshotId: row.snapshot_id, sequenceNumber: row.sequence_number, snapshotStatus: row.snapshot_status,
				payload: row.payload, compressed: row.compressed, encoding: row.compressed ? 'gzip+base64' : null,
				capturedAt: epoch(row.captured_at),
			}));
		});
	}

	/**
	 * Phase 05.5: cross-run retention pruning per project — keeps the newest
	 * `keepRecent` snapshots per run (audit history preserved) and drops the
	 * rest. Returns the number of rows removed. Runs through the normal
	 * migration-reviewed table; CASCADE-safe: diffs reference snapshots by
	 * text id, not FK, so pruning snapshots leaves diffs intact as audit
	 * history.
	 */
	async function pruneDomSnapshots({ keepPerRun = 50, maxAgeDays = 90 } = {}) {
		const keep = boundedInteger(keepPerRun, 50, 1, 1000, 'keepPerRun');
		const days = boundedInteger(maxAgeDays, 90, 1, 3650, 'maxAgeDays');
		return transaction(async client => {
			const result = await client.query(`DELETE FROM qa_dom_snapshots
				WHERE (organization_id, project_id, run_id, sequence_number) IN (
					SELECT s.organization_id, s.project_id, s.run_id, s.sequence_number
					FROM qa_dom_snapshots s
					JOIN (
						SELECT organization_id, project_id, run_id,
							COUNT(*) AS total,
							MAX(sequence_number) AS max_seq
						FROM qa_dom_snapshots
						GROUP BY organization_id, project_id, run_id
						HAVING COUNT(*) > $1
					) run_totals ON s.organization_id = run_totals.organization_id
						AND s.project_id = run_totals.project_id
						AND s.run_id = run_totals.run_id
					WHERE s.sequence_number <= run_totals.max_seq - $1
						AND s.captured_at < now() - ($2 || ' days')::interval
				)`,
				[keep, days]);
			return { pruned: result.rowCount ?? 0, keepPerRun: keep, maxAgeDays: days };
		});
	}

	/** Diff report rows (migration 047). */
	async function persistDomDiff({ runId, payload }) {
		if (!payload?.currentSnapshotId && !payload?.previousSnapshotId) return { inserted: 0, skipped: true, reason: 'no snapshot pair' };
		return transaction(async client => {
			const result = await client.query(`INSERT INTO qa_dom_snapshot_diffs
				(id, organization_id, project_id, run_id, previous_snapshot_id, current_snapshot_id,
				 page_url, test_step, comparison_status, diff_report_version, change_counts, classification_counts, report)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb)
				ON CONFLICT (organization_id, project_id, run_id, previous_snapshot_id, current_snapshot_id) DO NOTHING`,
				[
					randomUUID(), tenant.organizationId, tenant.projectId, runId,
					payload.previousSnapshotId, payload.currentSnapshotId, payload.pageUrl ?? '',
					payload.testStep ?? null, payload.comparisonStatus ?? 'completed',
					payload.diffReportVersion ?? '1.0.0',
					JSON.stringify(payload.changeCounts ?? {}),
					JSON.stringify(payload.classificationCounts ?? {}),
					JSON.stringify(payload.changes ?? payload.report ?? payload),
				]);
			return { inserted: result.rowCount ?? 0 };
		});
	}

	async function listDomDiffs({ runId, limit = 100 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT previous_snapshot_id, current_snapshot_id, page_url, test_step,
				comparison_status, diff_report_version, change_counts, classification_counts, created_at
				FROM qa_dom_snapshot_diffs
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY created_at DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 100, 1, 1000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				previousSnapshotId: row.previous_snapshot_id, currentSnapshotId: row.current_snapshot_id,
				pageUrl: row.page_url, testStep: row.test_step, comparisonStatus: row.comparison_status,
				diffReportVersion: row.diff_report_version,
				changeCounts: row.change_counts, classificationCounts: row.classification_counts,
				createdAt: epoch(row.created_at),
			}));
		});
	}

	/**
	 * Phase 05.5: full diff reports for one run, optionally narrowed to one
	 * pair (previous/current ids) — the REST detail route's data source.
	 */
	async function listDomDiffReports({ runId, previousSnapshotId = null, currentSnapshotId = null, limit = 20 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT previous_snapshot_id, current_snapshot_id, page_url, test_step,
				comparison_status, diff_report_version, change_counts, classification_counts, report, created_at
				FROM qa_dom_snapshot_diffs
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				${previousSnapshotId && currentSnapshotId ? 'AND previous_snapshot_id = $4 AND current_snapshot_id = $5' : ''}
				ORDER BY created_at DESC
				LIMIT $${previousSnapshotId && currentSnapshotId ? 6 : 4}`,
				previousSnapshotId && currentSnapshotId
					? [tenant.organizationId, tenant.projectId, runId, previousSnapshotId, currentSnapshotId, boundedInteger(limit, 1, 1, 1, 'limit')]
					: [tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 20, 1, 100, 'limit')]);
			return (result.rows ?? []).map(row => ({
				previousSnapshotId: row.previous_snapshot_id, currentSnapshotId: row.current_snapshot_id,
				pageUrl: row.page_url, testStep: row.test_step, comparisonStatus: row.comparison_status,
				diffReportVersion: row.diff_report_version,
				changeCounts: row.change_counts, classificationCounts: row.classification_counts,
				report: row.report, createdAt: epoch(row.created_at),
			}));
		});
	}

	/**
	 * Dynamic DOM, SPA and Animation Testing Engine (migration 048): batched
	 * event history rows scoped to organization/project/run, insert-only per
	 * event id. Additive only.
	 */
	async function persistDynamicEvents({ runId, payload }) {
		const events = Array.isArray(payload?.events) ? payload.events : [];
		if (!events.length) return { inserted: 0, skipped: true, reason: 'no event records' };
		return transaction(async client => {
			let count = 0;
			const BATCH = 500;
			for (let start = 0; start < events.length; start += BATCH) {
				const batch = events.slice(start, start + BATCH);
				const values = [];
				const params = [tenant.organizationId, tenant.projectId, runId];
				let placeholder = 4;
				for (const event of batch) {
					// Phase 09 D (#22753): 37 named columns + id (gen_random_uuid())
					// = 38 value expressions; 3 tenant + 34 event = 37 bound params.
					// finding_lifecycle (default 'detected') and evidence_stages
					// (jsonb, default []) come after verification_status.
					// Phase 09 Edge (#24365): brand identity rides inside details
					// (jsonb) — no new column; the SQL shape stays 38 expressions.
					const brandDetails = (event.browserName || event.browserBrand || event.brandFallback)
						? {
							...(event.details && typeof event.details === 'object' ? event.details : {}),
							browserName: event.browserName ?? null,
							browserBrand: event.browserBrand ?? null,
							brandFallback: Boolean(event.brandFallback),
						}
						: event.details;
					values.push(`(gen_random_uuid(),$1,$2,$3,
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
						$${placeholder++}::jsonb,$${placeholder++}::jsonb,$${placeholder++}::jsonb,$${placeholder++}::jsonb,
						$${placeholder++}::jsonb,
						$${placeholder++},$${placeholder++})`);
					params.push(event.eventId, event.sequence ?? 0, event.pageUrl ?? '',
						event.testStep ?? null, event.dynamicClass, event.severity ?? null,
						event.priority ?? null, event.source, event.eventStatus ?? 'completed',
						event.dynamicVersion ?? '1.0.0', event.snapshotRef ?? null, event.evidenceRef ?? null,
						event.animationId ?? null, event.animationType ?? null, event.animationState ?? null,
						event.elementFingerprint ?? null, event.observedAt ?? new Date().toISOString(),
						event.executionId ?? null, event.testRunId ?? null,
						event.browserEngine ?? null, event.browserVersion ?? null,
						event.contextKind ?? null, event.contextId ?? null, event.frameId ?? null,
						event.shadowHostFingerprint ?? null, event.triggerRef ?? null,
						event.verificationStatus ?? 'unverified',
						event.noiseRulesApplied == null ? [] : event.noiseRulesApplied,
						JSON.stringify(brandDetails == null ? {} : brandDetails),
						JSON.stringify(event.prevState ?? null), JSON.stringify(event.currState ?? null),
						// Phase 09 D: lifecycle + evidence stages (jsonb array).
						JSON.stringify(event.evidenceStages == null ? [] : event.evidenceStages),
						String(event.findingLifecycle ?? 'detected'),
						String(event.reason ?? '').slice(0, 2000));
				}
				const result = await client.query(`INSERT INTO qa_dynamic_events
					(id, organization_id, project_id, run_id, event_id, sequence_number, page_url, test_step,
					 dynamic_class, severity, priority, source, event_status, dynamic_version, snapshot_ref, evidence_ref,
					 animation_id, animation_type, animation_state, element_fingerprint, observed_at,
					 execution_id, test_run_id, browser_engine, browser_version, context_kind, context_id, frame_id,
					 shadow_host_fingerprint, trigger_ref, verification_status, noise_rules_applied, details, prev_state,
					 curr_state, evidence_stages, finding_lifecycle, reason)
					VALUES ${values.join(',').replace(/,?\),\(/g, '),(')}
					ON CONFLICT (organization_id, project_id, run_id, event_id) DO NOTHING`,
					params);
				count += result.rowCount ?? 0;
			}
			return { inserted: count };
		});
	}

	async function listDynamicEvents({ runId, limit = 200 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT event_id, sequence_number, page_url, test_step, dynamic_class,
				severity, priority, source, event_status, animation_id, animation_state, element_fingerprint,
				noise_rules_applied, details, reason, observed_at, evidence_stages, finding_lifecycle
				FROM qa_dynamic_events
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY sequence_number ASC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 200, 1, 2000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				eventId: row.event_id, sequence: row.sequence_number, pageUrl: row.page_url, testStep: row.test_step,
				dynamicClass: row.dynamic_class, severity: row.severity, priority: row.priority, source: row.source,
				eventStatus: row.event_status, animationId: row.animation_id, animationState: row.animation_state,
				elementFingerprint: row.element_fingerprint, noiseRulesApplied: row.noise_rules_applied ?? [],
				details: row.details ?? {}, reason: row.reason, observedAt: epoch(row.observed_at),
				// Phase 09 D: taxonomy + lifecycle fields.
				evidenceStages: row.evidence_stages ?? [], findingLifecycle: row.finding_lifecycle ?? 'detected',
			}));
		});
	}

	/**
	 * Runtime Diagnostics store (migration 049, DOM Intelligence Engine
	 * Phase 9): batched diagnostic rows scoped to organization/project/run,
	 * insert-only per diagnostic id. Additive only. Values are masked at
	 * collection time; nothing sensitive reaches this layer.
	 */
	/**
	 * Normalizes a runtime-diagnostic record to the persisted shape. Accepts
	 * BOTH the engine's per-record commit payload shape ({ kind, class, url,
	 * status, resourceType, stepId, text }) and the flat persisted shape
	 * ({ diagnosticClass, pageUrl, httpStatus, testStep }) so the dormant
	 * Postgres wiring cannot hit a field-shape mismatch when enabled
	 * (reviewer WARN 1, #22033).
	 */
	function normalizeRuntimeDiagnostic(record) {
		if (!record || typeof record !== 'object') return {};
		return {
			diagnosticId: record.diagnosticId ?? null,
			kind: record.kind ?? 'unknown',
			diagnosticClass: record.diagnosticClass ?? record.class ?? null,
			severity: record.severity ?? 'info',
			informational: record.informational !== false,
			pageUrl: record.pageUrl ?? record.url ?? null,
			httpStatus: record.httpStatus ?? record.status ?? null,
			diagnosticStatus: record.diagnosticStatus ?? 'completed',
			resourceType: record.resourceType ?? null,
			testStep: record.testStep ?? record.stepId ?? null,
			text: record.text ?? null,
			runtimeVersion: record.runtimeVersion ?? '1.0.0',
			details: record.details ?? {},
			observedAt: record.observedAt ?? new Date().toISOString(),
		};
	}

	async function persistRuntimeDiagnostics({ runId, payload }) {
		const diagnostics = Array.isArray(payload?.diagnostics) ? payload.diagnostics : [];
		if (!diagnostics.length) return { inserted: 0, skipped: true, reason: 'no diagnostic records' };
		return transaction(async client => {
			let count = 0;
			const BATCH = 500;
			for (let start = 0; start < diagnostics.length; start += BATCH) {
				const batch = diagnostics.slice(start, start + BATCH).map(normalizeRuntimeDiagnostic);
				const values = [];
				const params = [tenant.organizationId, tenant.projectId, runId];
				let placeholder = 4;
			for (const record of batch) {
				values.push(`($1,$2,$3,
					$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
					$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},$${placeholder++},
					$${placeholder++},$${placeholder++}::jsonb,$${placeholder++})`);
				params.push(record.diagnosticId, record.kind, record.diagnosticClass,
					record.severity, record.informational, record.pageUrl,
					record.httpStatus, record.diagnosticStatus, record.resourceType, record.testStep,
					String(record.text ?? '').slice(0, 4000) || null, record.runtimeVersion,
					JSON.stringify(record.details),
					record.observedAt);
			}
			const result = await client.query(`INSERT INTO qa_runtime_diagnostics
				(id, organization_id, project_id, run_id, diagnostic_id, diagnostic_kind, diagnostic_class,
				 severity, informational, page_url, http_status, diagnostic_status, resource_type, test_step, text_content,
				 runtime_version, details, observed_at)
					VALUES ${values.join(',').replace(/,?\),\(/g, '),(')}
					ON CONFLICT (organization_id, project_id, run_id, diagnostic_id) DO NOTHING`,
					params);
				count += result.rowCount ?? 0;
			}
			return { inserted: count };
		});
	}

	async function listRuntimeDiagnostics({ runId, limit = 200 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT diagnostic_id, diagnostic_kind, diagnostic_class,
				severity, informational, page_url, http_status, diagnostic_status, resource_type, test_step, text_content, details, observed_at
				FROM qa_runtime_diagnostics
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY observed_at ASC NULLS LAST
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 200, 1, 2000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				diagnosticId: row.diagnostic_id, kind: row.diagnostic_kind, diagnosticClass: row.diagnostic_class,
				severity: row.severity, informational: row.informational, pageUrl: row.page_url,
				httpStatus: row.http_status, diagnosticStatus: row.diagnostic_status, resourceType: row.resource_type, testStep: row.test_step,
				text: row.text_content, details: row.details ?? {}, observedAt: epoch(row.observed_at),
			}));
		});
	}

	/**
	 * Accessibility Analysis Engine (Phase 07.B, migration 053): scan +
	 * finding persistence with cross-run comparison. One row per scan
	 (dedup via UNIQUE scan_id), findings carry their dedupe fingerprint so
	 * repeated observations across scans of the same defect resolve to
	 * present/resolved/reappeared instead of duplicates. Honest on-scan
	 * contract: postgres mode only (QASE_RUN_STORE=postgres); local mode
	 * keeps the JSON artifact path — never faked comparison data.
	 */
	async function persistAccessibilityScan({ runId, payload }) {
		if (!payload?.scanId) return { scanId: null, inserted: 0, skipped: true, reason: 'no scanId' };
		const status = String(payload.scanStatus ?? payload.status ?? 'skipped');
		const persisted = typeof payload.report === 'object' && payload.report !== null ? payload.report : null;
		return transaction(async client => {
			const result = await client.query(`INSERT INTO qa_accessibility_scans
				(id, organization_id, project_id, run_id, scan_id, page_url, test_step, scan_status,
				 axe_version, rule_tags, browser_engine, counts, comparison, reasons, duration_ms, scanned_at)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16)
				ON CONFLICT (organization_id, project_id, run_id, scan_id) DO NOTHING`,
				[
					randomUUID(), tenant.organizationId, tenant.projectId, runId,
					payload.scanId, String(payload.url ?? '').slice(0, 8192),
					payload.stepId ?? null, status,
					payload.axeVersion ?? null,
					JSON.stringify(payload.ruleTags ?? []),
					payload.browserEngine ?? null,
					JSON.stringify(payload.counts ?? {}),
					JSON.stringify(payload.comparison ?? {}),
					JSON.stringify(payload.reasons ?? []),
					boundedInteger(payload.durationMs ?? 0, 0, 0, 2_147_483_647, 'durationMs'),
					payload.timestamp ?? new Date().toISOString(),
				]);
			const inserted = result.rowCount ?? 0;
			if (inserted === 0) return { scanId: payload.scanId, inserted: 0, findings: 0 };
			const persistedFindings = [];
			for (const finding of (payload.findings ?? [])) {
				const stored = await persistA11yFinding(client, tenant, { runId, scanId: payload.scanId, finding, report: persisted });
				persistedFindings.push(stored);
			}
			const counts = summarizeA11yComparison(persistedFindings);
			if (counts.total > 0) {
				await client.query(`UPDATE qa_accessibility_scans SET comparison = $1::jsonb
					WHERE organization_id = $2 AND project_id = $3 AND run_id = $4 AND scan_id = $5`,
					[JSON.stringify({ ...payload.comparison, ...counts }), tenant.organizationId, tenant.projectId, runId, payload.scanId]);
			}
			return { scanId: payload.scanId, inserted, findings: persistedFindings.length, comparison: counts };
		});
	}

	/**
	 * Phase 13.4 (migration 059): DOM execution analytics — one bounded
	 * counts row per run × module. Written after the run's report is built
	 * (persistDomAnalyticsSummary in engine.js publishes it through the
	 * repository seam). Only bounded counts — never payloads — so the
	 * dashboard aggregates stay cheap. ON CONFLICT DO UPDATE keeps the row
	 * current (idempotent republish, e.g. resume after interruption);
	 * previous runs are never touched.
	 */
	async function persistDomAnalyticsSummary({ runId, modules = [] }) {
		if (!Array.isArray(modules) || modules.length === 0) return { runId, persisted: 0 };
		return transaction(async client => {
			let persisted = 0;
			for (const entry of modules) {
				if (!entry || typeof entry !== 'object' || typeof entry.moduleId !== 'string' || entry.moduleId === '') continue;
				const checks = entry.checks ?? {};
				const result = await client.query(`INSERT INTO qa_dom_analytics
					(id, organization_id, project_id, run_id, module_id, dom_status, module_outcome,
					 checks_total, checks_passed, checks_failed, checks_skipped, checks_blocked,
					 findings_count, evidence_count, errors_count, duration_ms, created_at, updated_at)
					VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
					ON CONFLICT (organization_id, project_id, run_id, module_id) DO UPDATE SET
						dom_status = EXCLUDED.dom_status,
						module_outcome = EXCLUDED.module_outcome,
						checks_total = EXCLUDED.checks_total,
						checks_passed = EXCLUDED.checks_passed,
						checks_failed = EXCLUDED.checks_failed,
						checks_skipped = EXCLUDED.checks_skipped,
						checks_blocked = EXCLUDED.checks_blocked,
						findings_count = EXCLUDED.findings_count,
						evidence_count = EXCLUDED.evidence_count,
						errors_count = EXCLUDED.errors_count,
						duration_ms = EXCLUDED.duration_ms,
						updated_at = CURRENT_TIMESTAMP`,
					[
						randomUUID(), tenant.organizationId, tenant.projectId, runId,
						entry.moduleId.slice(0, 64),
						String(entry.status ?? 'not run'),
						entry.outcome === null || entry.outcome === undefined ? null : String(entry.outcome).slice(0, 64),
						boundedCount(checks.total), boundedCount(checks.passed), boundedCount(checks.failed),
						boundedCount(checks.skipped), boundedCount(checks.blocked),
						boundedInteger(entry.findings ?? 0, 0, 0, 2_147_483_647, 'findings'),
						boundedInteger(entry.evidence ?? 0, 0, 0, 2_147_483_647, 'evidence'),
						boundedInteger(entry.errors ?? 0, 0, 0, 2_147_483_647, 'errors'),
						boundedInteger(entry.durationMs ?? 0, 0, 0, 2_147_483_647, 'durationMs')
					]);
				persisted += result.rowCount ?? 0;
			}
			return { runId, persisted };
		});
	}

	/** Bounded nullable integer guard for check counts (null = not measured). */
	function boundedCount(value) {
		if (value === null || value === undefined) return null;
		const numeric = Number(value);
		if (!Number.isFinite(numeric) || numeric < 0) return null;
		return Math.min(Math.floor(numeric), 2_147_483_647);
	}

	/** Per-run module summary rows (dashboard drill-in). */
	async function domAnalyticsSummary({ runId, limit = 100 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT module_id, dom_status, module_outcome,
				checks_total, checks_passed, checks_failed, checks_skipped, checks_blocked,
				findings_count, evidence_count, errors_count, duration_ms, updated_at
				FROM qa_dom_analytics
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY module_id
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 100, 1, 1000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				moduleId: row.module_id, domStatus: row.dom_status, moduleOutcome: row.module_outcome,
				checks: {
					total: row.checks_total === null ? null : Number(row.checks_total),
					passed: row.checks_passed === null ? null : Number(row.checks_passed),
					failed: row.checks_failed === null ? null : Number(row.checks_failed),
					skipped: row.checks_skipped === null ? null : Number(row.checks_skipped),
					blocked: row.checks_blocked === null ? null : Number(row.checks_blocked)
				},
				findings: Number(row.findings_count ?? 0), evidence: Number(row.evidence_count ?? 0),
				errors: Number(row.errors_count ?? 0), durationMs: Number(row.duration_ms ?? 0),
				updatedAt: epoch(row.updated_at)
			}));
		});
	}

	/**
	 * Cross-run aggregate from stored rows ONLY (no recomputation from
	 * artifacts): module × status counts, finding totals, honest per-module
	 * completion rates over runs that recorded the module at all. Optional
	 * run status / module / date-window filters.
	 */
	async function domAnalyticsAggregate({ moduleId, since, until, limit = 200 } = {}) {
		return transaction(async client => {
			const parameters = [tenant.organizationId, tenant.projectId];
			let filter = '';
			if (typeof moduleId === 'string' && moduleId !== '') {
				parameters.push(moduleId);
				filter += ` AND a.module_id = $${parameters.length}`;
			}
			if (Number.isFinite(Number(since))) {
				parameters.push(new Date(Number(since)).toISOString());
				filter += ` AND a.updated_at >= $${parameters.length}`;
			}
			if (Number.isFinite(Number(until))) {
				parameters.push(new Date(Number(until)).toISOString());
				filter += ` AND a.updated_at <= $${parameters.length}`;
			}
			parameters.push(boundedInteger(limit, 200, 1, 2000, 'limit'));
			const result = await client.query(`
				SELECT a.module_id, a.dom_status, a.module_outcome,
					COUNT(*)::int AS run_count,
					SUM(a.checks_total)::int AS checks_total,
					SUM(a.checks_passed)::int AS checks_passed,
					SUM(a.checks_failed)::int AS checks_failed,
					SUM(a.checks_skipped)::int AS checks_skipped,
					SUM(a.checks_blocked)::int AS checks_blocked,
					SUM(a.findings_count)::int AS findings,
					SUM(a.evidence_count)::int AS evidence,
					SUM(a.errors_count)::int AS errors,
					AVG(a.duration_ms) AS avg_duration_ms
				FROM qa_dom_analytics a
				WHERE a.organization_id = $1 AND a.project_id = $2${filter}
				GROUP BY a.module_id, a.dom_status, a.module_outcome
				ORDER BY a.module_id, a.dom_status
				LIMIT $${parameters.length}`,
				parameters);
			const rows = (result.rows ?? []).map(row => ({
				moduleId: row.module_id, domStatus: row.dom_status, moduleOutcome: row.module_outcome,
				runCount: Number(row.run_count ?? 0),
				checks: {
					total: row.checks_total === null ? null : Number(row.checks_total),
					passed: row.checks_passed === null ? null : Number(row.checks_passed),
					failed: row.checks_failed === null ? null : Number(row.checks_failed),
					skipped: row.checks_skipped === null ? null : Number(row.checks_skipped),
					blocked: row.checks_blocked === null ? null : Number(row.checks_blocked)
				},
				findings: Number(row.findings ?? 0), evidence: Number(row.evidence ?? 0),
				errors: Number(row.errors ?? 0),
				avgDurationMs: row.avg_duration_ms === null ? null : Math.round(Number(row.avg_duration_ms))
			}));
			return { rows, available: true };
		});
	}

	async function listAccessibilityScans({ runId, limit = 50 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT scan_id, page_url, test_step, scan_status, axe_version,
				rule_tags, browser_engine, counts, comparison, reasons, duration_ms, scanned_at
				FROM qa_accessibility_scans
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY scanned_at DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 50, 1, 500, 'limit')]);
			return (result.rows ?? []).map(row => ({
				scanId: row.scan_id, pageUrl: row.page_url, testStep: row.test_step, scanStatus: row.scan_status,
				axeVersion: row.axe_version, ruleTags: row.rule_tags ?? [], browserEngine: row.browser_engine,
				counts: row.counts ?? {}, comparison: row.comparison ?? {}, reasons: row.reasons ?? [],
				durationMs: row.duration_ms, scannedAt: epoch(row.scanned_at),
			}));
		});
	}

	async function listAccessibilityFindings({ runId, limit = 200 } = {}) {
		return transaction(async client => {
			const result = await client.query(`SELECT scan_id, finding_id, rule, classification, severity,
				severity_reason, wcag, detection_sources, element_fingerprint, dedupe_fingerprint, selector,
				html_tag, accessible_role, accessible_name, dom_attributes, evidence, remediation, artifact_id,
				comparison_status, created_at
				FROM qa_accessibility_findings
				WHERE organization_id = $1 AND project_id = $2 AND run_id = $3
				ORDER BY created_at DESC
				LIMIT $4`,
				[tenant.organizationId, tenant.projectId, runId, boundedInteger(limit, 200, 1, 2000, 'limit')]);
			return (result.rows ?? []).map(row => ({
				scanId: row.scan_id, findingId: row.finding_id, rule: row.rule, classification: row.classification,
				severity: row.severity, severityReason: row.severity_reason, wcag: row.wcag ?? [],
				detectionSources: row.detection_sources ?? [], elementFingerprint: row.element_fingerprint,
				dedupeFingerprint: row.dedupe_fingerprint, selector: row.selector, htmlTag: row.html_tag,
				accessibleRole: row.accessible_role, accessibleName: row.accessible_name,
				domAttributes: row.dom_attributes ?? {}, evidence: row.evidence ?? {}, remediation: row.remediation,
				artifactId: row.artifact_id, comparisonStatus: row.comparison_status, createdAt: epoch(row.created_at),
			}));
		});
	}

	return {
		bootstrapTenant,
		loadAll,
		get,
		list,
		create,
		importBatch,
		save,
		delete: deleteRun,
		recordCleanup,
		durationAnalytics,
		targetDurationHistory,
		check,
		close,
		getFounderProjectState,
		saveFounderProjectState,
		updateFounderProjectState,
		persistDomInspection,
		persistInteractionRun,
		listInteractionRuns,
		listDomInspections,
		persistDomSnapshot,
		listDomSnapshots,
		listDomSnapshotPayloads,
		pruneDomSnapshots,
		persistDomDiff,
		listDomDiffs,
		listDomDiffReports,
		persistDynamicEvents,
		listDynamicEvents,
		persistRuntimeDiagnostics,
		listRuntimeDiagnostics,
		persistAccessibilityScan,
		listAccessibilityScans,
		listAccessibilityFindings,
		persistDomAnalyticsSummary,
		domAnalyticsSummary,
		domAnalyticsAggregate,
		get pool() {
			return pool;
		}
	};

}

