/**
 * Snapshot orchestration, storage, history, and cleanup (Phase 4.4).
 *
 * runDomSnapshotMonitor captures at the configured checkpoints (initial,
 * after navigation/action, explicit), dedups identical state by content
 * hash, enforces size/count/retention policy, persists via the existing
 * runStore (local) or repository (postgres) conventions, and never throws
 * into the run loop. Only snapshot-engine files are new — no existing
 * QA/SQA/Founder workflow is modified.
 *
 * Activity records follow the qa_activities shape (type 'tool', label,
 * status running/done/failed) — the convention the run stores expect.
 */
import { captureSnapshot, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_CSS_PROPS } from './snapshot.js';
import { compareSnapshots, DEFAULT_COMPARE_THRESHOLDS } from './compare.js';
import { classifyChanges } from './changeClassify.js';
import { buildDiffReport } from './diffReport.js';
import { createNoiseRules } from './noiseRules.js';
import { createOperationalLogger } from '../operationalLogger.js';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const logger = createOperationalLogger({ component: 'dom-snapshot' });

export const DEFAULT_SNAPSHOT_POLICY = Object.freeze({
	maxSnapshotsPerRun: 50,
	maxBytesPerSnapshot: 2 * 1024 * 1024,
	compressAboveBytes: 64 * 1024,
	maxComparisonMs: 30_000,
	retentionWithRun: true,
	captureTriggers: Object.freeze(['initial', 'after-navigation', 'after-action', 'checkpoint']),
});

const COMPRESS = Symbol('compress');

/**
 * Creates the run-scoped snapshot monitor.
 *
 * @param {object} opts
 *   - session: run session (id, projectId, runId)
 *   - runStore: local store with .commit(session, type, payload)
 *   - bridge / cdp / page: the run's existing browser + CDP manager
 *   - repository: optional postgres repository (persistDomSnapshot…)
 *   - policy: partial overrides of DEFAULT_SNAPSHOT_POLICY
 *   - noiseRules / thresholds / cssProps: forwarded to compare/capture
 *   - redact: optional second-gate redactor (defaults to none — capture
 *     already redacts)
 */
export function runDomSnapshotMonitor({
	session,
	runStore,
	bridge,
	cdp,
	page,
	getPage,
	repository = null,
	policy = {},
	noiseRules,
	thresholds,
	cssProps,
	redact,
} = {}) {
	if (!session) throw Object.assign(new Error('The snapshot monitor needs the run session.'), { code: 'DOM_SNAPSHOT_NO_SESSION' });

	const effectivePolicy = { ...DEFAULT_SNAPSHOT_POLICY, ...policy };
	const noise = noiseRules ?? createNoiseRules();
	const state = {
		sequenceNumber: 0,
		lastContentHash: null,
		snapshots: [], // { snapshotId, sequenceNumber, status, byteSize, compressed, testStep, capturedAt }
		history: [],
		evicted: [],
		disposed: false,
		captureMs: [],
		comparisonMs: [],
		// Phase 05.4: the incremental-comparison cache chained across this
		// run's comparisons (validated on each use; falls back to full).
		comparisonCache: null,
		comparisonModes: [],
	};

	/** Captures the initial baseline at run start. */
	async function captureInitial({ testStep = 'initial load' } = {}) {
		return capture({ testStep, reason: 'initial baseline', force: true });
	}

	/** Explicit checkpoint (Req 11: dedup may NOT skip these). */
	async function captureCheckpoint({ testStep, reason = 'explicit checkpoint' } = {}) {
		return capture({ testStep, reason, force: true });
	}

	/**
	 * After a navigation / action event (deduped by content hash).
	 * Phase 05.1: an explicit trigger overrides the 'after-action'
	 * inference so form-submit / spa-route / dynamic-wait checkpoints
	 * gate on their OWN trigger names.
	 */
	async function captureAfterAction({ action, testStep, reason, trigger = null } = {}) {
		return capture({ testStep: testStep ?? `after ${action ?? 'action'}`, reason: reason ?? `after action: ${action ?? 'unknown'}`, action, force: false, trigger });
	}

	/**
	 * Phase 05.1 — BEFORE an acting interaction executes. Paired with
	 * captureAfterAction for before/after comparisons. Errors never
	 * escape into the run loop (same capture() guard).
	 */
	async function captureBeforeAction({ action, testStep, reason } = {}) {
		return capture({ testStep: testStep ?? `before ${action ?? 'action'}`, reason: reason ?? `before action: ${action ?? 'unknown'}`, action, force: false, trigger: 'before-action' });
	}

	/**
	 * Phase 05.1 — named checkpoint with a reason; still forced (explicit
	 * QA checkpoints must never be deduped away). Same contract as
	 * captureCheckpoint but with an explicit trigger name. Optional
	 * readinessState is stamped onto the snapshot record.
	 */
	async function captureAtCheckpoint({ trigger = 'checkpoint', testStep, reason, readinessState = null } = {}) {
		return capture({ testStep, reason: reason ?? `explicit checkpoint ${trigger}`, force: true, trigger, readinessState });
	}

	/**
	 * Phase 05.1 — end-of-run final capture. Runs during teardown before
	 * the monitor is disposed; failures are returned, never thrown.
	 */
	async function captureEndOfRun({ testStep = 'end of run', reason = 'final state at end of test execution' } = {}) {
		return capture({ testStep, reason, force: true, trigger: 'end-of-run' });
	}

	async function capture({ testStep, reason, action, force, trigger, readinessState } = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'monitor disposed' };
		// Phase 05.1: explicit trigger wins; the legacy inference stays for
		// the original call shapes so existing behavior is unchanged.
		const effectiveTrigger = trigger ?? (action ? 'after-action' : (reason?.includes('initial') ? 'initial' : 'checkpoint'));
		if (!effectivePolicy.captureTriggers.includes(effectiveTrigger) && !effectivePolicy.captureTriggers.includes('after-navigation')) {
			if (!force) return { status: 'skipped', reason: `trigger ${effectiveTrigger} not in captureTriggers` };
		}
		const startedAt = Date.now();
		state.sequenceNumber++;
		const activePage = (typeof getPage === 'function') ? (getPage() ?? page) : page;
		let snapshot;
		try {
			snapshot = await captureSnapshot({
				bridge,
				page: activePage,
				cdp,
				cssProps: cssProps ?? DEFAULT_CSS_PROPS,
				limits: { ...DEFAULT_SNAPSHOT_LIMITS, maxBytes: effectivePolicy.maxBytesPerSnapshot },
				context: {
					projectId: session.projectId,
					runId: session.runId ?? session.id,
					pageUrl: safeUrl(activePage),
					sequenceNumber: state.sequenceNumber,
					testStep,
					checkpoint: effectiveTrigger,
					readinessState: readinessState ?? null,
				},
			});
		} catch (error) {
			// A thrown CDP/bridge error must never escape into the run loop.
			logger.warn('snapshot-capture-threw', { reason: String(error?.message ?? error).slice(0, 160) });
			return {
				status: 'failed',
				snapshotId: `failed.${state.sequenceNumber}`,
				sequenceNumber: state.sequenceNumber,
				snapshotStatus: 'failed',
				reason: String(error?.message ?? error).slice(0, 300),
				testStep,
			};
		}
		state.captureMs.push(Date.now() - startedAt);

		// Dedup: identical content hash → skip storage (checkpoint forces it).
		const contentHash = contentHashOf(snapshot);
		if (!force && contentHash && contentHash === state.lastContentHash) {
			state.sequenceNumber--; // the capture never became a stored snapshot
			return {
				status: 'deduped',
				snapshotId: snapshot.snapshotId,
				reason: 'DOM content identical to the previous snapshot; no new snapshot stored.',
				contentHash,
			};
		}
		state.lastContentHash = contentHash;

		// Storage failure must never throw into the run loop.
		let persistOutcome;
		try {
			persistOutcome = await persist(snapshot, { reason });
		} catch (error) {
			logger.warn('snapshot-persistence-failed', { reason: String(error?.message ?? error).slice(0, 160) });
			persistOutcome = { mode: 'failed', reason: String(error?.message ?? error).slice(0, 300) };
		}

		recordStored(snapshot, contentHash, persistOutcome);

		// Comparison against the previous stored snapshot.
		const comparisonResult = await compareWithPrevious(snapshot, { action, testStep, reason, checkpoint: snapshot.checkpoint ?? null });
		return { ...snapshot, persist: persistOutcome, comparison: comparisonResult };
	}

	async function compareWithPrevious(current, { action, testStep, reason, checkpoint = null }) {
		const previous = state.history[state.history.length - 2]?.snapshot; // previous stored
		if (!previous) return { status: 'skipped', reason: 'no previous snapshot to compare' };
		if (previous.snapshotStatus !== 'completed' && previous.snapshotStatus !== 'partially completed') {
			return { status: 'skipped', reason: `previous snapshot status ${previous.snapshotStatus}` };
		}
		const startedAt = Date.now();
		let comparison;
		const timeout = effectivePolicy.maxComparisonMs;
		if (timeout === 0) {
			// A zero comparison budget is an immediate honest timeout, not a pass.
			state.comparisonMs.push(0);
			return { status: 'partially completed', reason: `comparison timeout after 0ms (policy maxComparisonMs: 0)`, counts: null };
		}
		try {
			comparison = await withTimeout(compareSnapshots(previous, current, { noiseRules: noise, thresholds, cache: state.comparisonCache }), timeout);
		} catch (error) {
			const timedOut = String(error?.message ?? '').includes('comparison timeout');
			return { status: timedOut ? 'partially completed' : 'failed', reason: String(error?.message ?? error).slice(0, 300) };
		}
		const elapsed = Date.now() - startedAt;
		state.comparisonMs.push(elapsed);
		// Phase 05.4: chain the fresh cache + record the honest mode.
		if (comparison?.cache?.isValid) state.comparisonCache = comparison.cache;
		state.comparisonModes.push(comparison?.comparisonMode ?? 'full');

		const classification = classifyChanges(comparison.changes ?? [], { action, testStep, expected: null, actual: null });
		// Phase 05.2: skipped-context metadata from the snapshots rides into
		// the report (honest partial-inspection reporting).
		const skippedContextCount = Number(current.skippedContextCount ?? 0) + Number(previous.skippedContextCount ?? 0);
		const report = buildDiffReport({ ...comparison, classification, skippedContextCount }, {
			projectId: session.projectId,
			runId: session.runId ?? session.id,
			pageUrl: current.pageUrl,
			testStep,
			// Phase 05.3: checkpoint on the report ties each diff to the run
			// timeline (initial/readiness/before-action/after-action/...).
			checkpoint,
		});
		// The cross-document guard refused to compare unrelated documents:
		// surface its skip honestly, never as a zero-change "completed".
		if (comparison.status === 'skipped') {
			return { status: 'skipped', reason: comparison.reason ?? 'comparison skipped', counts: comparison.counts };
		}
		// Skip storing diff reports for zero-change comparisons.
		if (comparison.status === 'completed' && (comparison.counts?.total ?? 0) === 0) {
			return { status: 'completed', zeroDiff: true, counts: comparison.counts, comparisonMode: comparison.comparisonMode ?? 'full', cachedSkipped: comparison.cachedSkipped ?? 0 };
		}
		try {
			await persistDiff(report, { reason });
		} catch (error) {
			logger.warn('diff-persistence-failed', { reason: String(error?.message ?? error).slice(0, 160) });
			return { status: 'failed', reason: `diff persistence failed: ${String(error?.message ?? error).slice(0, 200)}` };
		}
		return { status: 'completed', counts: comparison.counts, classificationCounts: report.classificationCounts, diffReport: report, comparisonMode: comparison.comparisonMode ?? 'full', cachedSkipped: comparison.cachedSkipped ?? 0 };
	}

	/** FIFO eviction with recorded evictions; keeps evidence references. */
	function enforceRetention() {
		while (state.history.length > effectivePolicy.maxSnapshotsPerRun) {
			const evicted = state.history.shift();
			if (evicted) {
				state.evicted.push({ snapshotId: evicted.snapshotId, sequenceNumber: evicted.sequenceNumber, reason: 'FIFO: exceeded maxSnapshotsPerRun' });
			}
		}
		if (state.evicted.length > 200) state.evicted.splice(0, state.evicted.length - 200);
	}

	function recordStored(snapshot, contentHash, persistOutcome) {
		const serialized = serializeSnapshot(snapshot);
		const byteSize = serialized.length;
		const compressed = byteSize > effectivePolicy.compressAboveBytes;
		state.history.push({ snapshot, snapshotId: snapshot.snapshotId, sequenceNumber: snapshot.sequenceNumber, status: snapshot.snapshotStatus, byteSize, compressed, contentHash, testStep: snapshot.testStep, capturedAt: snapshot.timestamp, persist: persistOutcome });
		session.domSnapshots = state.history.map(entry => ({ snapshotId: entry.snapshotId, sequenceNumber: entry.sequenceNumber, status: entry.status, testStep: entry.testStep, byteSize: entry.byteSize, compressed: entry.compressed, capturedAt: entry.capturedAt }));
		enforceRetention();
	}

	async function persist(snapshot, { reason }) {
		const payload = { ...snapshot, reason: snapshot.reason ?? reason };
		if (repository?.persistDomSnapshot) {
			return repository.persistDomSnapshot({ runId: session.runId ?? session.id, payload: compress(payload) });
		}
		if (runStore?.commit) {
			const committed = await runStore.commit(session, 'dom-snapshot', { checkpoint: true, snapshot: payload });
			return { mode: 'local', committed: Boolean(committed) };
		}
		return { mode: 'skipped', reason: 'no runStore and no repository configured' };
	}

	async function persistDiff(report, { reason }) {
		if (repository?.persistDomDiff) {
			return repository.persistDomDiff({ runId: session.runId ?? session.id, payload: report });
		}
		if (runStore?.commit) {
			await runStore.commit(session, 'dom-snapshot-diff', { report });
			return { mode: 'local' };
		}
		return { mode: 'skipped', reason: 'no store configured' };
	}

	function activity(entry) {
		// qa_activities shape: type 'tool', label, status running/done/failed.
		if (typeof runStore?.activity === 'function') {
			return runStore.activity(session, { type: 'tool', label: `DOM snapshot ${entry.label}`, status: entry.status, detail: entry.detail ?? null });
		}
		return null;
	}

	function stats() {
		return Object.freeze({
			captured: state.history.length,
			evicted: state.evicted.length,
			dedupedContentHash: state.lastContentHash,
			captureMsAvg: average(state.captureMs),
			comparisonMsAvg: average(state.comparisonMs),
			comparisonModes: [...state.comparisonModes],
			incrementalComparisons: state.comparisonModes.filter(mode => mode === 'incremental').length,
			policy: Object.freeze({ ...effectivePolicy }),
			disposed: state.disposed,
		});
	}

	function dispose() {
		if (state.disposed) return;
		state.disposed = true;
		// The monitor owns no browser listeners and no CDP sessions of its
		// own — the run lifecycle disposes the cdp manager. Nothing to leak.
	}

	return Object.freeze({
		captureInitial,
		captureCheckpoint,
		captureAfterAction,
		captureBeforeAction,
		captureAtCheckpoint,
		captureEndOfRun,
		capture,
		stats,
		dispose,
		COMPRESSED: COMPRESS,
		_history: state.history,
		_evicted: state.evicted,
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function compress(payload) {
	const serialized = JSON.stringify(payload);
	if (serialized.length <= DEFAULT_SNAPSHOT_POLICY.compressAboveBytes) return { payload, compressed: false, byteSize: serialized.length };
	const gz = gzipSync(serialized, { level: 1 });
	return { payload: gz.toString('base64'), compressed: true, byteSize: gz.length, encoding: 'gzip+base64' };
}

export function decompressSnapshot({ payload, compressed, encoding } = {}) {
	if (!compressed) return payload;
	if (encoding !== 'gzip+base64') throw new Error(`Unknown snapshot encoding ${encoding}`);
	return JSON.parse(gunzipSync(Buffer.from(payload, 'base64')).toString('utf8'));
}

function serializeSnapshot(snapshot) {
	try { return JSON.stringify(snapshot); } catch { return ''; }
}

function contentHashOf(snapshot) {
	// Content hash — identity-free (snapshotId/sequence excluded) so two
	// captures of identical DOM compare equal for dedup.
	if (!snapshot || !snapshot.documents) return null;
	const parts = (snapshot.documents ?? []).map(doc =>
		`${doc.frameId ?? ''}|${doc.documentURL ?? ''}|${(doc.elements ?? []).map(element =>
			`${element.nodeName ?? ''}:${JSON.stringify(element.attributes ?? {})}:${element.textValue ?? ''}:${element.parentIndex ?? ''}:${JSON.stringify(element.bounds ?? null)}:${JSON.stringify(element.styles ?? {})}`).join(',')}`);
	return createHash('sha256').update(parts.join('§')).digest('hex').slice(0, 32);
}

function safeUrl(page) {
	try { return page?.url?.() ?? 'about:blank'; } catch { return 'about:blank'; }
}

function average(values) {
	if (!values.length) return null;
	return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function withTimeout(promise, ms) {
	const effective = (typeof ms === 'number' && ms >= 0) ? ms : Infinity;
	if (!Number.isFinite(effective)) return Promise.resolve(promise);
	let timer = null;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`comparison timeout after ${effective}ms`)), effective);
	});
	return Promise.race([Promise.resolve(promise), timeout]).then(
		result => { clearTimeout(timer); return result; },
		error => { clearTimeout(timer); throw error; }
	);
}
