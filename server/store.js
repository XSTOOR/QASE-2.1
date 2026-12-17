import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeFounderState } from './founder/state.js';
import { normalizeFullReviewState } from './fullReview/state.js';
import { invalidTransition, recordLifecyclePhase } from './runLifecycle.js';
import { DEFAULT_DEVICE_ID, isDeviceId } from './deviceProfiles.js';
import { isEngineId, ENGINE_IDS } from './browserEngines.js';
import { DEFAULT_ACTOR_USER_ID } from './tenancy.js';
import { clearSecrets, secretNames } from './secrets.js';
import { normalizeQaScopeSelection, normalizeDomModuleSelection, DOM_INTELLIGENCE_MODULE_IDS, normalizeNetworkRuntimeSelection, normalizeEdgeDynSelection, normalizeBackendDbSelection, normalizeUiConsistencySelection } from '../public/qaScopeCatalog.js';
import { normalizeBrowserChannelSelection } from './qa/browserChannelSelection.js';
import { normalizeApiExpectationsInput } from './qa/apiExpectations.js';

/** UCB-10 (#24469): normalize apiExpectations for session storage —
 *  undefined when omitted/empty (derived baseline path), the validated
 *  array otherwise. Throws the normalizer's error on junk. */
function sessionApiExpectationsOf(raw) {
	if (raw === undefined || raw === null) return undefined;
	const normalized = normalizeApiExpectationsInput(raw);
	if (!normalized.valid) throw new TypeError(normalized.error);
	return normalized.omitted ? undefined : normalized.expectations;
}
import { resolveEdgeDynRunOptions } from './edgeDyn/runner.js';
import { resolveNetworkRuntimeRunOptions } from './networkRuntime/scope.js';

/**
 * In-memory session store with a JSON mirror on disk.
 *
 * A session owns everything the dashboard renders: the transcript, the activity
 * feed, findings, the test plan and the final report. Live state that cannot be
 * serialised — the agent runtime, the browser bridge, the abort controller — is
 * kept on a parallel `runtime` record that never reaches disk.
 */

// Resolved lazily from the working directory at call time: tests (and embedded
// deployments) chdir into an isolated scratch directory AFTER this module was
// first imported, and the frozen-at-import constant made them read/write the
// ambient workspace's .qase state instead of their own.
function statePaths() {
	const stateDir = path.join(process.cwd(), '.qase');
	return { stateDir, stateFile: path.join(stateDir, 'sessions.json') };
}

/** Project-level Founder Mode state (Phase 3): one file per instance,
 *  matching the trusted single-tenant project context of local mode.
 *  Resolved lazily alongside statePaths() for the same chdir reasons. */
function founderProjectStatePaths() {
	const { stateDir } = statePaths();
	return { stateDir, founderProjectStateFile: path.join(stateDir, 'founder-project-state.json') };
}

/** Live, non-serialisable per-session handles, keyed by session id. */
const live = new Map();

const sessions = new Map();
export const bus = new EventEmitter();
bus.setMaxListeners(0);
// EventEmitters route strictly by event name; the run bus uses session ids.
// Hook emit so a global subscriber (the keepalive) can observe every session.
const globalListeners = new Set();
const originalEmit = bus.emit.bind(bus);
bus.emit = (sessionId, event) => {
	for (const listener of globalListeners) {
		try { listener(sessionId, event); } catch { /* observer errors must not break the bus */ }
	}
	return originalEmit(sessionId, event);
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_DRYTIS_INTEGRATION_BYTES = 1_000_000;

/** Lifecycle of a tracked bug (finding). Every finding starts `open`. */
export const FINDING_STATUSES = ['open', 'in_progress', 'fixed', 'wont_fix'];
export const FINDING_STATUS_DEFAULT = 'open';
export const FINDING_NOTE_MAX = 500;

export function isFindingStatus(value) {
	return FINDING_STATUSES.includes(value);
}

/** Severity display order used by the bug table (most severe first). */
export const FINDING_SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

/**
 * Returns a copy of the finding with the tracking fields defaulted: every
 * legacy finding (filed before statuses existed) reads back as `open` with a
 * status timestamp equal to its filing time. Never mutates the input.
 */
export function normalizeFindingStatus(finding) {
	if (!finding || typeof finding !== 'object') return finding;
	const status = isFindingStatus(finding.status) ? finding.status : FINDING_STATUS_DEFAULT;
	const note = typeof finding.statusNote === 'string' ? finding.statusNote.slice(0, FINDING_NOTE_MAX) : '';
	return {
		...finding,
		status,
		statusTs: Number.isFinite(finding.statusTs) ? finding.statusTs : (finding.ts ?? Date.now()),
		statusNote: note
	};
}

let saveTimer;

/*
 * Serialized sessions, reused between saves. A history of thousands of runs
 * (matrix runs create one per device and test case) made every save
 * re-serialize everything: ~100 MB of JSON, synchronously, several times a
 * second while a run was active. A session is re-serialized only when it
 * changed (every change goes through emit(), which marks it dirty), or is
 * live. As a safety net against a change that skipped emit(), everything is
 * re-serialized at least every SERIALIZE_REFRESH_MS while no run is active.
 */
const serialized = new Map();
const dirty = new Set();
const SERIALIZE_REFRESH_MS = 120_000;
let fullSerializeAt = 0;

function serializeSessions() {
	const full = live.size === 0 && Date.now() - fullSerializeAt > SERIALIZE_REFRESH_MS;
	if (full) fullSerializeAt = Date.now();
	const parts = [];
	for (const [id, session] of sessions) {
		const cached = serialized.get(id);
		if (!full && cached && cached.session === session && !dirty.has(id) && !live.has(id)) { parts.push(cached.json); continue; }
		const json = JSON.stringify(session);
		serialized.set(id, { session, json });
		parts.push(json);
	}
	for (const id of serialized.keys()) if (!sessions.has(id)) serialized.delete(id);
	dirty.clear();
	return `[${parts.join(',')}]`;
}
const windowsRenameDelays = [10, 25, 50];

/**
 * Phase XB4 (#23156): the engine a finding was observed on. XB1 stamps the
 * engine dimension directly (finding.engine); findings whose evidence came
 * through the bug-detection correlator carry the union in data.engines and
 * the primary in data.engine. Legacy rows have neither → null (no engine
 * claim, never a fabricated default).
 */
export function engineOf(finding) {
	const direct = finding?.engine;
	if (typeof direct === 'string' && ENGINE_IDS.includes(direct)) return direct;
	const data = finding?.data;
	if (typeof data?.engine === 'string' && ENGINE_IDS.includes(data.engine)) return data.engine;
	return null;
}

/** The full engine set a finding was observed on (correlated unions). */
export function enginesOf(finding) {
	const all = [...(finding?.engines ?? []), ...(finding?.data?.engines ?? [])];
	return [...new Set(all.filter(id => typeof id === 'string' && ENGINE_IDS.includes(id)))];
}

function replaceSessionFile(temporary, target) {
	for (let attempt = 0; ; attempt++) {
		try { fs.renameSync(temporary, target); return; }
		catch (error) {
			if (process.platform !== 'win32' || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code) || attempt >= windowsRenameDelays.length) throw error;
			// External readers and antivirus can briefly deny Windows rename.
			// Keep the same atomic replacement and retain the old file on failure.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, windowsRenameDelays[attempt]);
		}
	}
}

function persistNow({ strict = false } = {}) {
	let tmp;
	const { stateDir, stateFile } = statePaths();
	try {
		fs.mkdirSync(stateDir, { recursive: true });
		// Atomic-write pattern: write to a temp file then rename, so a crash
		// mid-write can never leave a truncated sessions.json behind. Include a
		// nonce because a killed/corrupted process can leave its old PID path as
		// a directory; PID reuse must never disable all future persistence.
		tmp = `${stateFile}.tmp-${process.pid}-${randomUUID()}`;
		fs.writeFileSync(tmp, serializeSessions(), { mode: 0o600 });
		replaceSessionFile(tmp, stateFile);
	} catch (error) {
		if (tmp) {
			try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
		}
		// A dashboard that cannot write its history is still a usable dashboard,
		// but surface it loudly so the operator notices data loss risk.
		console.error(`[qase-store] failed to persist sessions: ${error?.code ?? error?.message ?? 'unknown'}${error?.syscall ? ` (${error.syscall})` : ''}`);
		if (strict) throw error;
	}
}

function persistSoon() {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(persistNow, 250);
	saveTimer.unref?.();
}

export { persistSoon };

/** Flushes pending local history before the process exits. */
export function flushSessions(options) {
	// Explicit flushes include direct edits that did not emit a change event.
	serialized.clear();
	flushPending(options);
}

function flushPending(options) {
	clearTimeout(saveTimer);
	saveTimer = undefined;
	persistNow(options);
}

export function loadSessions() {
	const { stateFile } = statePaths();
	// Founder project-level state loads lazily via the founderProjectState
	// accessors below; sessions first.
	try {
		const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
		for (const session of Array.isArray(raw) ? raw : []) {
			session.mode = ['sqa', 'founder', 'full'].includes(session.mode) ? session.mode : 'qa';
			if (session.mode === 'full') {
				// A Full review owns no engine state: only its children list and combined report.
				delete session.sqa;
				delete session.founder;
				session.fullReview = normalizeFullReviewState(session.fullReview);
			} else if (session.mode === 'qa') {
				delete session.sqa;
				delete session.founder;
			} else if (session.mode === 'sqa') {
				delete session.founder;
				session.sqa ??= { scope: { profiles: ['compliance'] } };
			} else {
				delete session.sqa;
				session.founder = normalizeFounderState(session.founder);
			}
				session.device = isDeviceId(session.device) ? session.device : DEFAULT_DEVICE_ID;
				session.deviceLandscape = session.deviceLandscape === true;
				session.ownerUserId = typeof session.ownerUserId === 'string' ? session.ownerUserId : DEFAULT_ACTOR_USER_ID;
			// A running browser/model turn cannot survive a restart and is resumed
			// from its snapshot. A run waiting for a human answer is already at a
			// durable boundary: preserve that status and question so the dashboard
			// does not turn a legitimate approval wait into an interruption.
			const wasRunning = session.status === 'running';
			const wasWaiting = session.status === 'awaiting_input';
			if (wasRunning || wasWaiting) {
				session.interruptedFromRun = wasRunning;
				if (wasRunning) {
					session.status = 'interrupted';
					session.pendingQuestion = undefined;
				}
				// A tool executing when the process died can never return; leave it
				// marked "running" and it vetoes report publication forever.
				for (const activity of Array.isArray(session.activities) ? session.activities : []) {
					if (activity && activity.status === 'running') {
						activity.status = 'failed';
						activity.error = 'Interrupted by a server restart before this tool returned.';
					}
				}
			}
			// Rehydrate names only for resumable/waiting work. A crash between final
			// status persistence and vault cleanup is reconciled here on next boot.
			if (['done', 'error', 'idle'].includes(session.status)) {
				clearSecrets(session.id);
				session.secretNames = [];
			} else {
				session.secretNames = secretNames(session.id);
			}
			if (typeof session.autoResumeCount !== 'number' || session.autoResumeCount < 0) {
				session.autoResumeCount = 0;
			}
			// Earlier versions stored reasoning as a message; it is live-only now.
			session.messages = (session.messages ?? []).filter(message => message.role !== 'thinking');
			// Findings filed before lifecycle tracking existed read back as open.
			if (Array.isArray(session.findings)) {
				session.findings = session.findings.map(normalizeFindingStatus);
			}
			sessions.set(session.id, session);
		}
	} catch {
		// No history yet.
	}
}

export function createSession(title = 'New test run', options = {}) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Run creation options must be an object.');
	}
	if (options.qaExecutionMode !== undefined && !['legacy', 'hybrid'].includes(options.qaExecutionMode)) throw new TypeError('Unknown QA execution mode.');
	const id = options.id ?? randomUUID();
	if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
		throw new TypeError('Run ID must be a canonical UUID.');
	}
	if (sessions.has(id)) {
		const error = new Error(`Run ${id} already exists.`);
		error.code = 'QASE_RUN_ID_CONFLICT';
		throw error;
	}
	if (options.mode !== undefined && options.mode !== 'qa') {
		throw new TypeError('The run creation adapter currently accepts only QA mode initialization.');
	}
	if (options.device !== undefined && !isDeviceId(options.device)) {
		throw new TypeError('Run creation received an unknown device profile.');
	}
	if (options.deviceLandscape !== undefined && typeof options.deviceLandscape !== 'boolean') {
		throw new TypeError('Run creation received an invalid landscape flag.');
	}
	if (options.engine !== undefined && !isEngineId(options.engine)) {
		throw new TypeError('Run creation received an unknown browser engine.');
	}
	if (options.environmentId !== undefined && typeof options.environmentId !== 'string') {
		throw new TypeError('Run creation received an invalid environment id.');
	}
	// P13-2 (#24990): Edge channel pin — validated through the shared
	// normalizer (junk and non-Edge channel pins are refused at admission,
	// before a session exists; absent = env default applies).
	if (options.browserChannel !== undefined && options.browserChannel !== null && options.browserChannel !== '') {
		normalizeBrowserChannelSelection(options.browserChannel, { engine: options.engine });
	}
	if (options.environmentSnapshot !== undefined
		&& (!options.environmentSnapshot || typeof options.environmentSnapshot !== 'object' || Array.isArray(options.environmentSnapshot))) {
		throw new TypeError('Run creation received an invalid environment snapshot.');
	}
	// #14633 (NI02 Phase 1): matrix-run linkage — set when this session was
	// spawned by the matrix orchestrator so the run can be traced back.
	if (options.matrixRunId !== undefined && typeof options.matrixRunId !== 'string') {
		throw new TypeError('Run creation received an invalid matrix run id.');
	}
	// Admin control plane (Phase 5): retry linkage — set when this session is
	// an administrator-initiated replay of a previous run. Traceability only.
	if (options.retriedFromRunId !== undefined && typeof options.retriedFromRunId !== 'string') {
		throw new TypeError('Run creation received an invalid retry origin run id.');
	}
	if (options.testCaseId !== undefined && typeof options.testCaseId !== 'string') {
		throw new TypeError('Run creation received an invalid test case id.');
	}
	if (options.testCaseSnapshot !== undefined
		&& (!options.testCaseSnapshot || typeof options.testCaseSnapshot !== 'object' || Array.isArray(options.testCaseSnapshot))) {
		throw new TypeError('Run creation received an invalid test case snapshot.');
	}
	if (options.engine !== undefined && !isEngineId(options.engine)) {
		throw new TypeError('Run creation received an unknown browser engine.');
	}
	if (options.drytisIntegration !== undefined) {
		if (!options.drytisIntegration || typeof options.drytisIntegration !== 'object'
			|| Array.isArray(options.drytisIntegration)
			|| Buffer.byteLength(JSON.stringify(options.drytisIntegration), 'utf8') >= MAX_DRYTIS_INTEGRATION_BYTES) {
			throw new TypeError('Drytis integration state must be a bounded JSON object.');
		}
	}
	if (options.findings !== undefined && !Array.isArray(options.findings)) {
		throw new TypeError('Initial run findings must be an array.');
	}
	// Standard-QA test selection: validated at the API boundary
	// (appQaSelection.js). undefined = full coverage (legacy behavior).
	if (options.selectedTests !== undefined) {
		if (!Array.isArray(options.selectedTests)
			|| options.selectedTests.length === 0
			|| options.selectedTests.some(id => typeof id !== 'string')) {
			throw new TypeError('Run test selection must be a non-empty array of test ids.');
		}
	}
	// Security testing authorization: required whenever the selection includes
	// a security-category check (enforced at the API boundary).
	if (options.securityAuthorization !== undefined) {
		const auth = options.securityAuthorization;
		if (typeof auth !== 'object' || Array.isArray(auth)
			|| typeof auth.confirmed !== 'boolean'
			|| (auth.notes !== undefined && typeof auth.notes !== 'string')) {
			throw new TypeError('Security authorization must be { confirmed: boolean, notes?: string }.');
		}
	}
	// DAE F10 (#24687): security tier grants resolved from the persistent
	// grant store at admission — shape-checked here (booleans per known
	// tier; anything else is refused, never silently dropped).
	if (options.securityTierGrants !== undefined && options.securityTierGrants !== null) {
		const grants = options.securityTierGrants;
		if (typeof grants !== 'object' || Array.isArray(grants)) {
			throw new TypeError('Security tier grants must be an object of tier → boolean.');
		}
		for (const [tier, granted] of Object.entries(grants)) {
			if (!['passive', 'active', 'restricted'].includes(tier) || typeof granted !== 'boolean') {
				throw new TypeError(`Invalid security tier grant for '${tier}'.`);
			}
		}
	}
	// Coverage scope selection (Supported Coverage panel): normalized via the
	// shared qaScopeCatalog; undefined = full coverage (legacy behavior).
	if (options.scopeSelection !== undefined) {
		const normalized = normalizeQaScopeSelection(options.scopeSelection);
		if (normalized === undefined) {
			throw new TypeError('Run creation received an invalid scope selection.');
		}
	}
	// DOM Intelligence per-module selection (PROMPT A §11, #22953):
	// whitelisted against the registry module ids; undefined = no narrowing.
	if (options.domModuleSelection !== undefined) {
		if (!Array.isArray(options.domModuleSelection)
			|| options.domModuleSelection.length === 0
			|| options.domModuleSelection.some(id => typeof id !== 'string' || !DOM_INTELLIGENCE_MODULE_IDS.includes(id))) {
			throw new TypeError('Run creation received an invalid DOM module selection.');
		}
	}
	// PHASE 10N (#24353): Network & Runtime subcategory selection —
	// whitelisted against the 20 spec subcategory ids; undefined = full
	// scan when the parent scope was selected, or absent (legacy runs).
	if (options.networkRuntimeSelection !== undefined
		&& options.networkRuntimeSelection !== null
		&& normalizeNetworkRuntimeSelection(options.networkRuntimeSelection) === undefined
		&& (Array.isArray(options.networkRuntimeSelection) && options.networkRuntimeSelection.length > 0)) {
		throw new TypeError('Run creation received an invalid network runtime selection.');
	}
	// UCB-08 (#24467): Backend & Database Validation subcategory selection —
	// whitelisted against the 4 subcategory ids; undefined = full scan when
	// the parent scope was selected, or absent (legacy runs).
	if (options.backendDbSelection !== undefined
		&& options.backendDbSelection !== null
		&& normalizeBackendDbSelection(options.backendDbSelection) === undefined
		&& (Array.isArray(options.backendDbSelection) && options.backendDbSelection.length > 0)) {
		throw new TypeError('Run creation received an invalid backend database selection.');
	}
	// UIC-01 (#24543): Cross-Page UI Consistency subcategory selection —
	// whitelisted against the 20 subcategory ids; undefined = full scan when
	// the parent scope was selected, or absent (legacy runs).
	if (options.uiConsistencySelection !== undefined
		&& options.uiConsistencySelection !== null
		&& normalizeUiConsistencySelection(options.uiConsistencySelection) === undefined
		&& (Array.isArray(options.uiConsistencySelection) && options.uiConsistencySelection.length > 0)) {
		throw new TypeError('Run creation received an invalid cross-page UI consistency selection.');
	}
	// PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory selection —
	// whitelisted against the 20 Phase 09 subcategory ids; undefined = full
	// scan when the parent scope was selected, or absent (legacy runs).
	if (options.edgeDynSelection !== undefined
		&& options.edgeDynSelection !== null
		&& normalizeEdgeDynSelection(options.edgeDynSelection) === undefined
		&& (Array.isArray(options.edgeDynSelection) && options.edgeDynSelection.length > 0)) {
		throw new TypeError('Run creation received an invalid Edge Dynamic DOM selection.');
	}
	// PHASE 09 (#24367): Edge Dynamic DOM run-level options — clamped at the
	// session boundary so a malformed or out-of-range request can NEVER
	// reach the engine unclamped (the runner clamps again; this is defense
	// in depth). Unknown option keys are dropped, never invented.
	if (options.edgeDynRunOptions !== undefined && options.edgeDynRunOptions !== null) {
		const raw = options.edgeDynRunOptions;
		if (typeof raw !== 'object' || Array.isArray(raw)) {
			throw new TypeError('Run creation received a non-object Edge Dynamic DOM options payload.');
		}
	}
	// UCB-05 (#24464): per-run cross-browser fan-out engines — whitelisted
	// against the engine ids, deduped, capped; undefined = env default.
	if (options.crossBrowserEngines !== undefined && options.crossBrowserEngines !== null) {
		if (!Array.isArray(options.crossBrowserEngines)
			|| options.crossBrowserEngines.some(id => typeof id !== 'string' || !isEngineId(id))) {
			throw new TypeError('Run creation received an invalid cross-browser engine selection.');
		}
	}
	// #24513: Network & Runtime run-level options — strict type guard +
	// clamp at the session boundary (postgresServices.js already resolves
	// via the same resolver; the local store mirrors it). Non-object
	// payloads are refused honestly; unknown keys dropped, values clamped
	// to the engine's own bounds by resolveNetworkRuntimeRunOptions.
	if (options.networkRuntimeRunOptions !== undefined && options.networkRuntimeRunOptions !== null) {
		const raw = options.networkRuntimeRunOptions;
		if (typeof raw !== 'object' || Array.isArray(raw)) {
			throw new TypeError('Run creation received a non-object Network & Runtime options payload.');
		}
	}
	// UCB-10 (#24469): explicit per-run API expectations — strict shape
	// validation (junk is refused, never dropped); undefined = none (the
	// network-runtime engine's derived baseline path applies unchanged).
	if (options.apiExpectations !== undefined && options.apiExpectations !== null) {
		const normalized = normalizeApiExpectationsInput(options.apiExpectations);
		if (!normalized.valid) {
			throw new TypeError(`Run creation received invalid API expectations: ${normalized.error}`);
		}
	}
	const timestamp = Date.now();
	const session = {
		id,
		title,
		createdAt: timestamp,
		updatedAt: timestamp,
		status: 'idle',
		mode: 'qa',
		targetUrl: options.targetUrl,
		device: isDeviceId(options.device) ? options.device : DEFAULT_DEVICE_ID,
		deviceLandscape: options.deviceLandscape === true,
		engine: isEngineId(options.engine) ? options.engine : 'chromium',
		/** Analytics cohort ('pilot' for invite-admitted users) — read by the
		 *  run_started/run_finished status hook, which has no request context. */
		cohort: options.cohort === 'pilot' ? 'pilot' : undefined,
		/** Apple compatibility environment this run executes in (frozen snapshot). */
		environmentId: options.environmentId,
		environmentSnapshot: options.environmentSnapshot ? structuredClone(options.environmentSnapshot) : undefined,
		/** #14633 (NI02 Phase 1): matrix run that spawned this session, if any. */
		matrixRunId: options.matrixRunId,
		/** Admin retry origin (Phase 5): the run this session replays, if any. */
		retriedFromRunId: options.retriedFromRunId,
		/** P13-2 (#24990): Edge release channel this run is pinned to
		 *  (stable/beta/dev/canary); undefined = env default applies. */
		browserChannel: normalizeBrowserChannelSelection(options.browserChannel, { engine: options.engine }),
		/** Test case this run executes (Phase 4; frozen snapshot). */
		testCaseId: options.testCaseId,
		testCaseSnapshot: options.testCaseSnapshot ? structuredClone(options.testCaseSnapshot) : undefined,
		/** Coverage values selected in the New QA Run dialog (whitelisted). */
		scopeSelection: normalizeQaScopeSelection(options.scopeSelection) ?? undefined,
		/** DOM Intelligence modules selected in the New QA Run dialog (#22953). */
		domModuleSelection: normalizeDomModuleSelection(options.domModuleSelection),
		/** PHASE 10N (#24353): Network & Runtime subcategories selected in the
		 *  New QA Run dialog (undefined = full scan when scope is selected). */
		networkRuntimeSelection: normalizeNetworkRuntimeSelection(options.networkRuntimeSelection),
		/** PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategories
		 *  selected in the New QA Run dialog (undefined = full scan when the
		 *  edge-dynamic scope is selected). */
		edgeDynSelection: normalizeEdgeDynSelection(options.edgeDynSelection),
		/** UCB-08 (#24467): Backend & Database Validation subcategories
		 *  selected in the New QA Run dialog (undefined = full scan when the
		 *  backend-db scope is selected). */
		backendDbSelection: normalizeBackendDbSelection(options.backendDbSelection),
		/** UIC-01 (#24543): Cross-Page UI Consistency subcategories
		 *  selected in the New QA Run dialog (undefined = full scan when the
		 *  cross-page-consistency scope is selected). */
		uiConsistencySelection: normalizeUiConsistencySelection(options.uiConsistencySelection),
		/** UCB-10 (#24469): explicit per-run API expectations (undefined =
		 *  none — the network-runtime engine applies its derived baseline
		 *  validation instead). Validated strict; stored as given. */
		apiExpectations: sessionApiExpectationsOf(options.apiExpectations),
		/** PHASE 09 (#24367): Edge Dynamic DOM run-level options
		 *  (monitoringDurationMs, animationTimeoutMs, renderThresholdMs,
		 *  viewportWidth/Height) — clamped by the runner to the dynamic
		 *  engine's own bounds; stored raw-but-whitelisted here. */
		edgeDynRunOptions: options.edgeDynRunOptions
			? resolveEdgeDynRunOptions(options.edgeDynRunOptions).clamped
			: undefined,
		/** #24513: Network & Runtime run-level options (monitoringDurationMs,
		 *  slowResponseMs, …) — clamped to the engine's bounds at the session
		 *  boundary; empty object stores nothing (env defaults apply). */
		networkRuntimeRunOptions: options.networkRuntimeRunOptions
			? (resolveNetworkRuntimeRunOptions(options.networkRuntimeRunOptions) ?? undefined)
			: undefined,
		/** UCB-05 (#24464): additional fan-out engines for this run
		 *  (normalized array; undefined = the env default applies). */
		crossBrowserEngines: options.crossBrowserEngines
			? [...new Set(options.crossBrowserEngines.filter(id => isEngineId(id)))].slice(0, 4)
			: undefined,
		messages: [],
		activities: [],
		findings: (options.findings ?? []).map(normalizeFindingStatus),
		todos: [],
		report: undefined,
		pendingQuestion: undefined,
		/** Selected standard QA test ids; undefined = full coverage. */
		selectedTests: options.selectedTests ? [...options.selectedTests] : undefined,
		qaExecutionMode: options.qaExecutionMode === 'hybrid' ? 'hybrid' : undefined,
		/** Security testing authorization for runs with security checks. */
		securityAuthorization: options.securityAuthorization
			? structuredClone(options.securityAuthorization)
			: undefined,
		/** DAE F10 (#24687): resolved security tier grants (passive/active/
		 *  restricted booleans) — the engine's active-tier gate reads this. */
		securityTierGrants: options.securityTierGrants
			? structuredClone(options.securityTierGrants)
			: undefined,
		contextUsage: undefined,
		/** Token usage recorded after each run: provider-reported or estimated. */
		tokenUsage: undefined,
		/** Phase 20: honest execution level actually used (SIMULATED/VIRTUAL_DEVICE/REAL_DEVICE), observed runtime facts. */
		executionLevel: options.executionLevel,
		executionProviderActual: options.executionProviderActual,
		runtimeFacts: options.runtimeFacts ? structuredClone(options.runtimeFacts) : undefined,
		/** Names of secrets held for this session — never the values. */
		secretNames: []
	};
	session.ownerUserId = options.ownerUserId ?? DEFAULT_ACTOR_USER_ID;
	if (options.drytisIntegration !== undefined) {
		session.drytisIntegration = structuredClone(options.drytisIntegration);
	}
	sessions.set(session.id, session);
	persistSoon();
	return session;
}

export function getSession(id, ownerUserId) {
	const session = sessions.get(id);
	return !ownerUserId || session?.ownerUserId === ownerUserId ? session : undefined;
}

export function listSessions({ limit = 100, ownerUserId, unbounded = false } = {}) {
	// Unbounded mode for coverage aggregation (listAll) — every full record,
	// no cap and no owner filter; the capped list() stays request-scoped.
	if (unbounded) {
		return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	}
	const bounded = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 100;
	return [...sessions.values()]
		.filter(session => !ownerUserId || session.ownerUserId === ownerUserId)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, bounded)
		.map(session => ({
			id: session.id,
			title: session.title,
			status: session.status,
			mode: ['sqa', 'founder', 'full'].includes(session.mode) ? session.mode : 'qa',
			targetUrl: session.targetUrl,
			device: isDeviceId(session.device) ? session.device : DEFAULT_DEVICE_ID,
			deviceLandscape: session.deviceLandscape === true,
			engine: isEngineId(session.engine) ? session.engine : 'chromium',
			// P13-2 (#24990): Edge channel pin (omitted for legacy/other runs).
			...(typeof session.browserChannel === 'string' && session.browserChannel ? { browserChannel: session.browserChannel } : {}),
			// Test-case join key (Phase 11 bulk flows): last-run aggregation
			// and per-environment records map runs to cases without full loads.
			testCaseId: session.testCaseId ?? undefined,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
			// Needed by boot-time recovery (runResume), which runs without a
			// request actor and must see runs owned by any user.
			ownerUserId: session.ownerUserId,
			startedAt: session.startedAt,
			completedAt: session.completedAt,
			pausedAt: session.pausedAt,
			pausedSeconds: session.pausedSeconds ?? 0,
			durationSeconds: activeDurationSeconds(session),
			findingCount: session.findings.length,
			// UCB-11 (#24470): critical severity count so the analytics
			// card stops showing a fabricated 0 (the field was read but
			// never populated).
			criticalCount: session.findings.filter(finding => finding?.severity === 'critical').length,
			...(session.qaExecutionMode === 'hybrid' ? { qaExecutionMode: 'hybrid' } : {}),
			messageCount: session.messages.length,
			...(session.report?.verdict ? { reportVerdict: session.report.verdict } : {}),
			...(session.mode === 'sqa' && session.sqa?.assessment?.verdict ? { sqaVerdict: session.sqa.assessment.verdict } : {}),
			...(session.mode === 'full' && session.fullReview ? { fullReview: { overall: session.fullReview.report?.overall, children: (session.fullReview.children ?? []).map(({ mode, sessionId, status, phase }) => ({ mode, sessionId, status, phase })) } } : {}),
			...(typeof session.parentRunId === 'string' ? { parentRunId: session.parentRunId } : {}),
			...(session.qaExecutionMode === 'hybrid' && session.report?.notCovered?.length ? { coverageIncomplete: true } : {}),
			// Plan progress for the sidebar card — derived, never stored.
			todoTotal: Array.isArray(session.todos) ? session.todos.length : 0,
			todoCompleted: Array.isArray(session.todos)
				? session.todos.filter(todo => todo?.status === 'completed').length
				: 0,
			tokenUsage: session.tokenUsage,
			executionLevel: session.executionLevel,
			executionProviderActual: session.executionProviderActual,
			// Environment join keys (Phase 23): let the UI map runs to devices
			// without loading each full session.
			environmentId: session.environmentId ?? session.environmentSnapshot?.envId ?? undefined,
			environmentSnapshot: session.environmentSnapshot
				? { envId: session.environmentSnapshot.envId, device: session.environmentSnapshot.device }
				: undefined
		}));
}

/**
 * All sessions, unscoped and capped only by memory — full records. Used by
 * coverage aggregation (Phase 7), which needs every case×environment pair's
 * latest run; request-scoped list() caps at 100 and filters by owner.
 */
export function allSessions() {
	return [...sessions.values()];
}

export function deleteSession(id, ownerUserId) {
	const session = sessions.get(id);
	if (!session || (ownerUserId && session.ownerUserId !== ownerUserId)) return false;
	const record = live.get(id);
	if (record) record.userStopRequested = true;
	record?.controller?.abort();
	record?.dispose?.();
	live.delete(id);
	const existed = sessions.delete(id);
	persistSoon();
	return existed;
}

/**
 * Updates one finding's tracking lifecycle in place. Validates the status
 * enum and note length, stamps statusTs at the transition, and persists via
 * the caller's commit (so the change also broadcasts on the run bus).
 * An empty note string clears an existing note.
 */
export function setFindingStatus(session, findingId, { status, note } = {}) {
	const finding = (session.findings ?? []).find(candidate => candidate.id === findingId);
	if (!finding) {
		const error = new Error(`Finding ${findingId} does not exist on run ${session.id}.`);
		error.code = 'QASE_FINDING_NOT_FOUND';
		throw error;
	}
	if (!isFindingStatus(status)) {
		const error = new TypeError(`Finding status must be one of: ${FINDING_STATUSES.join(', ')}.`);
		error.code = 'QASE_FINDING_STATUS_INVALID';
		throw error;
	}
	let trimmedNote;
	if (note !== undefined && note !== null) {
		if (typeof note !== 'string') {
			const error = new TypeError('Finding status note must be a string.');
			error.code = 'QASE_FINDING_STATUS_INVALID';
			throw error;
		}
		trimmedNote = note.trim();
		if (trimmedNote.length > FINDING_NOTE_MAX) {
			const error = new RangeError(`Finding status note must be at most ${FINDING_NOTE_MAX} characters.`);
			error.code = 'QASE_FINDING_STATUS_INVALID';
			throw error;
		}
	} else {
		trimmedNote = finding.statusNote ?? '';
	}
	finding.status = status;
	finding.statusTs = Date.now();
	finding.statusNote = trimmedNote;
	return finding;
}

/**
 * Cross-run bug backlog for the standalone Bugs view. Aggregates every QA
 * finding across the owner's runs (SQA/Founder findings are assessments, not
 * tracked bugs), filtered by status/severity/run/free-text search, ordered
 * severity-major then newest first.
 */
export function aggregateFindings({ ownerUserId, status, severity, runId, search, limit, source, dedupe, engine, category, url } = {}) {
	return aggregateSessionFindings(sessions.values(), { ownerUserId, status, severity, runId, search, limit, source, dedupe, engine, category, url });
}

/**
 * Store-agnostic bug backlog aggregation: takes any iterable of run sessions
 * and returns the filtered, severity-ordered finding rows. Shared by the local
 * JSON store and the PostgreSQL in-memory aggregate view.
 */
/** Where a backlog row came from: QA bugs, compliance gaps or Founder do-now items. */
export const FINDING_SOURCES = Object.freeze(['qa', 'sqa', 'founder']);

export function aggregateSessionFindings(sessionIterable, { ownerUserId, status, severity, runId, search, limit, source, dedupe = true, engine, category, url } = {}) {
	if (source !== undefined && !FINDING_SOURCES.includes(source)) {
		const error = new TypeError('Invalid finding source filter.');
		error.code = 'QASE_FINDING_SOURCE_INVALID';
		throw error;
	}
	if (status !== undefined && !isFindingStatus(status)) {
		const error = new TypeError('Invalid finding status filter.');
		error.code = 'QASE_FINDING_STATUS_INVALID';
		throw error;
	}
	if (severity !== undefined && !FINDING_SEVERITY_ORDER.includes(severity)) {
		const error = new TypeError('Invalid finding severity filter.');
		error.code = 'QASE_FINDING_SEVERITY_INVALID';
		throw error;
	}
	const bounded = Number.isSafeInteger(limit) ? Math.min(500, Math.max(1, limit)) : 200;
	const needle = typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : undefined;
	// Phase XB4 (#23156): browser/URL/category filters on the aggregate.
	// Engine accepts the real registry ids only; url/category are substring
	// matches on the finding's own fields (page URL / category).
	const engineFilter = engine !== undefined && String(engine).trim() !== '' ? String(engine).trim().toLowerCase() : undefined;
	if (engineFilter !== undefined && !ENGINE_IDS.includes(engineFilter)) {
		const error = new TypeError('Invalid finding engine filter.');
		error.code = 'QASE_FINDING_ENGINE_INVALID';
		error.name = 'QASE_FINDING_ENGINE_INVALID';
		error.code = 'QASE_FINDING_ENGINE_INVALID';
		throw error;
	}
	const urlNeedle = typeof url === 'string' && url.trim() ? url.trim().toLowerCase() : undefined;
	const categoryFilter = typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : undefined;
	const rows = [];
	for (const session of sessionIterable) {
		if (ownerUserId && session.ownerUserId !== ownerUserId) continue;
		if (!FINDING_SOURCES.includes(session.mode)) continue;
		if (source !== undefined && session.mode !== source) continue;
		for (const finding of (session.findings ?? []).map(normalizeFindingStatus)) {
			if (status !== undefined && finding.status !== status) continue;
			if (severity !== undefined && finding.severity !== severity) continue;
			if (runId !== undefined && session.id !== runId) continue;
			if (engineFilter !== undefined && engineOf(finding) !== engineFilter && !enginesOf(finding).includes(engineFilter)) continue;
			if (categoryFilter !== undefined && String(finding.category ?? '').toLowerCase() !== categoryFilter) continue;
			if (urlNeedle && !String(finding.url ?? '').toLowerCase().includes(urlNeedle)) continue;
			if (needle) {
				const haystack = `${finding.title ?? ''}\n${finding.category ?? ''}\n${finding.url ?? ''}`.toLowerCase();
				if (!haystack.includes(needle)) continue;
			}			rows.push({
				id: finding.id,
				runId: session.id,
				source: session.mode,
				runTitle: session.title,
				runStatus: session.status,
				targetUrl: session.targetUrl,
				title: finding.title,
				severity: finding.severity,
				category: finding.category,
				url: finding.url,
				expected: finding.expected,
				actual: finding.actual,
				steps: Array.isArray(finding.steps) ? finding.steps : [],
				evidence: finding.evidence,
				ts: finding.ts,
				status: finding.status,
				statusTs: finding.statusTs,
				statusNote: finding.statusNote,
				// Phase 11 B (#21821): duplicate lineage + occurrence count. A
				// confirmed duplicate is counted once under its original; the
				// occurrence history stays queryable on the original row. The
				// selector/detector keys let prior rows match structurally
				// (cross-run dedupe), not just by text similarity.
				fingerprint: finding.fingerprint,
				selector: finding.selector,
				detector: finding.detector,
				viewport: finding.viewport,
				// Phase XB4 (#23156): engine dimension on the aggregate row —
				// the single observed engine plus the correlated union.
				engine: engineOf(finding) ?? undefined,
				engines: enginesOf(finding).length ? enginesOf(finding) : undefined,
				browserVersion: finding.browserVersion ?? finding.data?.browserVersion ?? undefined,
				verification: finding.verification,
				detection: finding.detection,
				dedupe: finding.dedupe,
				occurrences: Array.isArray(finding.occurrences) ? finding.occurrences.length : undefined,
				// Phase 11 C (#21822): the finding's bug reference (set by review
				// confirm/link) and its review state (unreviewed/confirmed/rejected)
				// so aggregate surfaces and the review queue can show them without
				// a per-run hydrate. Best-effort: absent review map → undefined.
				linkedBugNumber: finding.linkedBugNumber
					?? session.findingReviews?.[finding.id]?.linkedBugNumber ?? undefined,
				review: session.findingReviews?.[finding.id]
					? {
						state: session.findingReviews[finding.id].state,
						assigneeUserId: session.findingReviews[finding.id].assigneeUserId ?? null,
						reviewedAt: session.findingReviews[finding.id].reviewedAt ?? null,
						duplicateOf: session.findingReviews[finding.id].duplicateOf ?? null
					}
					: undefined
			});
		}
	}
	// Phase 11 B (#21821): aggregate-level dedupe. Confirmed duplicates of a
	// finding that still appears in the aggregate collapse into their original
	// row; the original gains the occurrence count. best-effort, never throws.
	if (dedupe !== false) {
		const byId = new Map(rows.map(row => [row.id, row]));
		const drop = new Set();
		for (const row of rows) {
			const linked = row.dedupe?.status === 'confirmed_duplicate' ? row.dedupe.originalId : undefined;
			const original = linked ? byId.get(linked) : undefined;
			if (!original || original === row || drop.has(original.id)) continue;
			original.occurrences = Math.max(Number(original.occurrences ?? 1), 1) + 1;
			original.runIds = [...new Set([...(original.runIds ?? [original.runId]), row.runId])];
			drop.add(row.id);
		}
		if (drop.size) {
			const kept = rows.filter(row => !drop.has(row.id));
			kept.sort((a, b) => FINDING_SEVERITY_ORDER.indexOf(a.severity) - FINDING_SEVERITY_ORDER.indexOf(b.severity) || (b.ts ?? 0) - (a.ts ?? 0));
			return kept.slice(0, bounded);
		}
	}
	rows.sort((a, b) => {
		const bySeverity = FINDING_SEVERITY_ORDER.indexOf(a.severity) - FINDING_SEVERITY_ORDER.indexOf(b.severity);
		if (bySeverity !== 0) return bySeverity;
		return (b.ts ?? 0) - (a.ts ?? 0);
	});
	return rows.slice(0, bounded);
}

/** Live handles (runtime, bridge, abort controller) for a session. */
export function liveFor(id) {
	let record = live.get(id);
	if (!record) {
		record = {};
		live.set(id, record);
	}
	return record;
}

/** Read live handles without creating state for an already-deleted run. */
export function peekLive(id) {
	return live.get(id);
}

/** Remove one live handle record after its controller/runtime are disposed. */
export function dropLive(id) {
	return live.delete(id);
}

/** Snapshot only live runtime records; never hydrate or create durable runs. */
export function liveEntries() {
	return [...live.entries()].map(([id, record]) => ({ id, record }));
}

/** Events that exist only for the live view and are not worth a disk write. */
const EPHEMERAL = new Set(['frame', 'cursor', 'reasoning', 'message_delta', 'turn']);

/**
 * Applies a mutation and broadcasts it. Every state change in the app funnels
 * through here, so the SSE stream and the stored session can never disagree.
 */
export function emit(session, type, payload = {}, { durable = false } = {}) {
	if (!EPHEMERAL.has(type)) {
		session.updatedAt = Date.now();
		dirty.add(session.id);
		if (durable) flushPending({ strict: true }); else persistSoon();
	}
	bus.emit(session.id, { type, sessionId: session.id, ts: Date.now(), ...payload });
}

/** Subscribe to run-bus events from every session (used by the keepalive). */
export function watchRunBus(listener) {
	globalListeners.add(listener);
	return () => globalListeners.delete(listener);
}

export function addMessage(session, message) {
	const entry = { id: randomUUID(), ts: Date.now(), ...message };
	session.messages.push(entry);
	emit(session, 'message', { message: entry });
	return entry;
}

export function addActivity(session, activity) {
	const entry = { id: activity.id ?? randomUUID(), ts: Date.now(), status: 'done', ...activity };
	session.activities.push(entry);
	// The feed is a live view, not an audit log; old entries fall off the back.
	if (session.activities.length > 500) {
		session.activities.splice(0, session.activities.length - 500);
	}
	emit(session, 'activity', { activity: entry });
	return entry;
}

export function updateActivity(session, id, patch) {
	const entry = session.activities.find(candidate => candidate.id === id);
	if (!entry) {
		return undefined;
	}
	Object.assign(entry, patch);
	emit(session, 'activity', { activity: entry });
	return entry;
}

export function setStatus(session, status, detail, { durable = false } = {}) {
	// #17932: server-authoritative lifecycle. Invalid transitions (notably
	// any move out of a terminal state except an explicit resume) are
	// rejected and logged instead of silently overwriting the run's history.
	const invalid = invalidTransition(session.status, status);
	if (invalid) {
		console.warn(JSON.stringify({
			event: 'run_status_transition_rejected', runId: session.id,
			from: session.status, to: status,
			reason: invalid, ts: new Date().toISOString()
		}));
		return;
	}
	applyStatusTiming(session, status);
	session.status = status;
	session.statusDetail = detail || undefined;
	recordLifecyclePhase(session, status, detail);
	// Compatibility aliases: keep the Phase-4 UI timer / analytics fields in
	// lockstep with the server-authoritative timing fields above.
	if (session.startedAt !== undefined && typeof session.runStartedAt !== 'number') {
		session.runStartedAt = session.startedAt;
	}
	if (session.completedAt !== undefined && typeof session.runCompletedAt !== 'number') {
		session.runCompletedAt = session.completedAt;
	}
	emit(session, 'status', { status, detail, timing: timingForEvent(session) }, { durable });
}

/**
 * Server-authoritative run timing (Test Execution Timer).
 *
 * Timestamps are set here — once, at the moment of each transition — so every
 * persistence backend (Postgres repository or this JSON mirror) stores the same
 * authoritative values. `startedAt` and `completedAt` are write-once: repeat
 * transitions never reset or extend them.
 */
export function applyStatusTiming(session, status) {
	const now = Date.now();
	switch (status) {
		case 'queued':
			if (session.queuedAt === undefined) session.queuedAt = now;
			break;
		case 'running':
			// Environment setup starts the moment the run flips to running.
			if (session.startedAt === undefined) {
				session.startedAt = now;
				session.setupStartedAt = now;
			}
			// Resume from a user stop: close the pause interval and accumulate
			// it, so paused time is excluded from active execution time.
			if (session.pausedAt !== undefined) {
				session.pausedSeconds = (session.pausedSeconds ?? 0)
					+ Math.max(0, (now - session.pausedAt) / 1000);
				session.pausedAt = undefined;
			}
			break;
		case 'done':
			// Close any open pause interval before completing.
			if (session.pausedAt !== undefined) {
				session.pausedSeconds = (session.pausedSeconds ?? 0)
					+ Math.max(0, (now - session.pausedAt) / 1000);
				session.pausedAt = undefined;
			}
			if (session.completedAt === undefined) session.completedAt = now;
			if (session.reportStartedAt !== undefined && session.reportEndedAt === undefined) {
				session.reportEndedAt = now;
			}
			session.failureReason = undefined;
			break;
		case 'error':
			if (session.pausedAt !== undefined) {
				session.pausedSeconds = (session.pausedSeconds ?? 0)
					+ Math.max(0, (now - session.pausedAt) / 1000);
				session.pausedAt = undefined;
			}
			if (session.completedAt === undefined) session.completedAt = now;
			break;
		case 'interrupted':
			// Stuck / interrupted / server pause = PAUSED, not terminal: the
			// elapsed clock freezes at the interruption point and the run can
			// be recovered and resumed from exactly that value. Only an error
			// or an explicit cancel closes the timer.
			if (session.startedAt !== undefined && session.completedAt === undefined) {
				if (session.pausedAt === undefined) session.pausedAt = now;
			}
			break;
		case 'idle':
			// User stop = PAUSED, not cancelled. The elapsed clock freezes at
			// the pause point and resumes exactly when the run continues.
			// Cancellation is reserved for a future explicit permanent-cancel
			// action; the Stop button never cancels the timer.
			if (session.startedAt !== undefined && session.completedAt === undefined) {
				if (session.pausedAt === undefined) session.pausedAt = now;
			}
			break;
		default:
			break;
	}
}

/** Mark report-generation boundaries; called by the agent workflow. */
export function markReportPhase(session, phase) {
	const now = Date.now();
	if (phase === 'start') {
		if (session.reportStartedAt === undefined) session.reportStartedAt = now;
	} else if (phase === 'end' && session.reportStartedAt !== undefined) {
		if (session.reportEndedAt === undefined) session.reportEndedAt = now;
	}
}

/** Mark the boundary between environment setup and actual test execution. */
export function markExecutionStarted(session) {
	if (session.setupEndedAt === undefined && session.setupStartedAt !== undefined) {
		session.setupEndedAt = Date.now();
	}
}

/**
 * Timing payload attached to status events; `serverNow` lets clients correct
 * local clock skew so elapsed time is computed from server timestamps only.
 */
export function timingForEvent(session) {
	return {
		serverNow: Date.now(),
		startedAt: session.startedAt,
		completedAt: session.completedAt,
		queuedAt: session.queuedAt,
		setupStartedAt: session.setupStartedAt,
		setupEndedAt: session.setupEndedAt,
		reportStartedAt: session.reportStartedAt,
		reportEndedAt: session.reportEndedAt,
		cancelledAt: session.cancelledAt,
		pausedAt: session.pausedAt,
		pausedSeconds: session.pausedSeconds ?? 0,
		failureReason: session.failureReason
	};
}

/**
 * Active execution seconds, excluding paused intervals. For a running run
 * this is live; for a paused run it is frozen at the pause point.
 */
export function activeDurationSeconds(session, now = Date.now()) {
	if (session?.startedAt === undefined) return undefined;
	const pausedSeconds = session.pausedSeconds ?? 0;
	if (session.pausedAt !== undefined) {
		// Currently paused: elapsed is frozen at the pause point.
		return Math.max(0, Math.floor((session.pausedAt - session.startedAt) / 1000 - pausedSeconds));
	}
	const end = session.completedAt ?? now;
	return Math.max(0, Math.floor((end - session.startedAt) / 1000 - pausedSeconds));
}

/**
 * Project-level Founder Mode state (Phase 3), local-mode mirror of the
 * Postgres founder_project_state table: one record for the trusted
 * single-tenant project context of this instance.
 */
export function loadFounderProjectState() {
	return readFounderProjectState(founderProjectStatePaths().founderProjectStateFile);
}

function readFounderProjectState(file) {
	try {
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Invalid saved Founder state.');
		return raw;
	} catch (error) {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	}
}

export function writeFounderProjectState(state) {
	return replaceFounderProjectState(founderProjectStatePaths().founderProjectStateFile, state);
}

function replaceFounderProjectState(file, state) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.unlinkSync(temporary); } catch { /* The committed state remains intact. */ }
		throw error;
	}
	return state;
}

const founderStateWrites = new Map();
export function updateFounderProjectState(work) {
	const file = founderProjectStatePaths().founderProjectStateFile;
	const next = (founderStateWrites.get(file) ?? Promise.resolve()).then(async () => {
		const state = await work(readFounderProjectState(file));
		return replaceFounderProjectState(file, state);
	});
	const tail = next.catch(() => {}); founderStateWrites.set(file, tail);
	void tail.finally(() => { if (founderStateWrites.get(file) === tail) founderStateWrites.delete(file); });
	return next;
}
