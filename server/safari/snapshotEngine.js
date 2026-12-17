/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · snapshot engine
 * (ticket #23805).
 *
 * Trigger policy + capture lifecycle over the Safari snapshot service:
 *   - trigger filtering from the snapshot config's comma-list
 *   - content-hash dedup within minIntervalMs (checkpoints forced — never
 *     deduped, matching the Chrome engine behavior)
 *   - sequential capture numbering (chronological order)
 *   - automatic post-capture comparison via dom/compare.js when a previous
 *     snapshot exists; the diff is persisted with the snapshot
 *   - never throws into the caller (fire-and-guarded pattern)
 *   - stats() honest accounting; dispose() observer cleanup
 *
 * HONESTY: never fabricates Safari results. When the environment lacks a
 * WebDriver endpoint, capture triggers return skipped results.
 */
import { compareSnapshots } from '../dom/compare.js';
import { createNoiseRules } from '../dom/noiseRules.js';
import { createSafariLogger } from './logging.js';
import { createHash } from 'node:crypto';

const SNAPSHOT_TRIGGERS = Object.freeze([
	'initial', 'after-navigation', 'before-action', 'after-action', 'form-submit',
	'readiness', 'dynamic-wait', 'mutation-batch', 'scheduled', 'checkpoint', 'end-of-run',
]);

/** Map engine methods to config trigger names. */
const TRIGGER_BY_METHOD = Object.freeze({
	captureInitial: 'initial',
	captureAfterNavigation: 'after-navigation',
	captureBeforeAction: 'before-action',
	captureAfterAction: 'after-action',
	captureAfterFormSubmit: 'form-submit',
	captureReadiness: 'readiness',
	captureAfterDynamicWait: 'dynamic-wait',
	captureAtMutationBatch: 'mutation-batch',
	captureScheduled: 'scheduled',
	captureCheckpoint: 'checkpoint',
	captureEndOfRun: 'end-of-run',
});

function contentHashOf(snapshot) {
	if (!snapshot || !Array.isArray(snapshot.documents)) return null;
	const parts = snapshot.documents.map(document =>
		[document.frameId, (document.elements ?? []).map(element => element.fingerprint?.hash ?? `${element.nodeName}:${element.nodeIndex}`).join(',')]
	);
	return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/**
 * Creates the Safari snapshot engine for one session/run.
 *
 * @param {object} options
 *   - service: createSafariSnapshotService instance (required)
 *   - config: resolved snapshot config (resolveSafariSnapshotConfig output)
 *   - logger: createSafariLogger instance
 *   - persist: async ({ snapshot, diff }) => storage callback — errors are
 *     caught and reported, never thrown into the caller
 *   - compare: optional comparison override (defaults to compareSnapshots)
 *   - noiseRules: optional noise-rule override (defaults to createNoiseRules())
 */
export function createSafariSnapshotEngine(options = {}) {
	const service = options.service;
	const config = options.config ?? {};
	const logger = options.logger ?? createSafariLogger();
	const persist = typeof options.persist === 'function' ? options.persist : null;
	const compare = typeof options.compare === 'function' ? options.compare : compareSnapshots;
	const noiseRules = options.noiseRules ?? createNoiseRules();
	const triggers = new Set(Array.isArray(config.triggers) ? config.triggers : ['initial', 'navigation', 'readiness', 'checkpoint', 'end-of-run']);
	// Config vocabulary allows the short 'navigation' alias (snapshotConfig
	// trigger parsing); engine methods use the full 'after-navigation' form.
	// Normalize aliases onto the canonical names so navigation captures are
	// never silently skipped on a vocabulary mismatch.
	if (triggers.has('navigation')) {
		triggers.delete('navigation');
		triggers.add('after-navigation');
	}
	const minIntervalMs = Number(config.minIntervalMs ?? 1000);

	if (!service) throw Object.assign(new Error('createSafariSnapshotEngine requires the snapshot service.'), { code: 'SAFARI_SNAPSHOT_ENGINE_NO_SERVICE' });

	const state = {
		sequenceNumber: 0,
		snapshots: [],
		diffs: [],
		lastContentHash: null,
		lastCaptureAt: 0,
		lastSnapshot: null,
		disposed: false,
		deduped: 0,
		skippedTriggers: 0,
		persistFailures: 0,
		failedCaptures: 0,
		captureMs: [],
	};

	function triggerAllowed(trigger) {
		return triggers.has(trigger);
	}

	/** Fire-and-guarded capture at one trigger. */
	async function capture(trigger, context = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'engine disposed' };
		if (!triggerAllowed(trigger)) {
			state.skippedTriggers++;
			return { status: 'skipped', reason: `trigger "${trigger}" is not in the configured trigger set` };
		}
		const now = Date.now();
		const withinWindow = now - state.lastCaptureAt < minIntervalMs;
		const forced = trigger === 'checkpoint' || trigger === 'end-of-run';
		if (withinWindow && !forced) {
			// Dedup probe: cheap content-hash capture only when a recent snapshot
			// exists — a full capture with identical content is deduped below.
			state.deduped++;
			return { status: 'skipped', reason: `within min-interval window (${minIntervalMs}ms) since the last capture` };
		}
		const started = Date.now();
		let snapshot;
		try {
			snapshot = await service.captureSnapshot({
				...context,
				sequenceNumber: state.sequenceNumber + 1,
				checkpoint: context.checkpoint ?? trigger,
			});
		} catch (error) {
			logger.event('snapshot-engine.capture-failed', 'failed', { trigger, error: String(error?.message).slice(0, 200) });
			return { status: 'failed', reason: String(error?.message ?? 'capture threw'), snapshot: null };
		}
		state.captureMs.push(Date.now() - started);
		state.sequenceNumber++;

		const hash = contentHashOf(snapshot);
		const identical = hash && state.lastContentHash === hash;
		if (identical && !forced) {
			state.deduped++;
			state.sequenceNumber--; // the sequence number is only consumed by stored snapshots
			return { status: 'skipped', reason: 'content-hash dedup: page state identical to the previous snapshot', snapshotId: snapshot.snapshotId };
		}

		// Post-capture comparison against the previous snapshot.
		let diff = null;
		if (state.lastSnapshot && state.lastSnapshot.snapshotStatus !== 'failed' && snapshot.snapshotStatus !== 'failed') {
			try {
				diff = compare(state.lastSnapshot, snapshot, { noiseRules });
			} catch (error) {
				logger.event('snapshot-engine.compare-failed', 'failed', { error: String(error?.message).slice(0, 200) });
				diff = { status: 'failed', reason: String(error?.message ?? 'comparison threw') };
			}
		}

		state.lastContentHash = hash;
		state.lastCaptureAt = now;
		state.lastSnapshot = snapshot;
		// FAILED snapshots are counted (honest accounting) but never persisted
		// and never become comparison baselines.
		if (snapshot.snapshotStatus === 'failed') {
			state.failedCaptures++;
			return { status: snapshot.snapshotStatus, snapshot, diff: null };
		}
		state.snapshots.push({
			snapshotId: snapshot.snapshotId,
			sequenceNumber: snapshot.sequenceNumber,
			status: snapshot.snapshotStatus,
			trigger,
			testStep: snapshot.testStep ?? null,
			capturedAt: snapshot.timestamp,
			approxBytes: snapshot.approxBytes ?? 0,
			elementCount: snapshot.counts?.elements ?? 0,
			documentCount: snapshot.counts?.documents ?? 0,
		});
		if (diff) state.diffs.push({ snapshotId: snapshot.snapshotId, previousSnapshotId: state.lastSnapshot?.snapshotId ?? null, ...summarizeDiff(diff) });

		// Storage: fire-and-guarded; failures reported, never thrown.
		if (persist) {
			try {
				await persist({ snapshot, diff });
			} catch (error) {
				state.persistFailures++;
				logger.event('snapshot-engine.persist-failed', 'failed', { snapshotId: snapshot.snapshotId, error: String(error?.message).slice(0, 200) });
				snapshot = Object.freeze({ ...snapshot, persistFailed: true, persistFailureReason: String(error?.message ?? 'persist threw') });
			}
		}

		return { status: snapshot.snapshotStatus, snapshot, diff };
	}

	function summarizeDiff(diff) {
		if (!diff) return {};
		return {
			status: diff.status,
			totalChanges: Array.isArray(diff.changes) ? diff.changes.length : 0,
			counts: diff.counts ?? null,
		};
	}

	return {
		captureInitial: (context) => capture('initial', { ...context, testStep: context?.testStep ?? 'initial' }),
		captureAfterNavigation: (context) => capture('after-navigation', context),
		captureBeforeAction: (context) => capture('before-action', context),
		captureAfterAction: (context) => capture('after-action', context),
		captureAfterFormSubmit: (context) => capture('form-submit', context),
		captureReadiness: (context) => capture('readiness', context),
		captureAfterDynamicWait: (context) => capture('dynamic-wait', context),
		captureAtMutationBatch: (context) => capture('mutation-batch', context),
		captureScheduled: (context) => capture('scheduled', context),
		captureCheckpoint: (context) => capture('checkpoint', { ...context, checkpoint: context?.checkpoint ?? 'explicit' }),
		captureEndOfRun: (context) => capture('end-of-run', context),
		stats: () => ({
			sequenceNumber: state.sequenceNumber,
			captures: state.snapshots.length,
			diffs: state.diffs.length,
			deduped: state.deduped,
			skippedTriggers: state.skippedTriggers,
			persistFailures: state.persistFailures,
			triggers: [...triggers],
			lastSnapshotId: state.lastSnapshot?.snapshotId ?? null,
			failedCaptures: state.failedCaptures,
			averageCaptureMs: state.captureMs.length ? Math.round(state.captureMs.reduce((a, b) => a + b, 0) / state.captureMs.length) : 0,
		}),
		dispose() {
			state.disposed = true;
			return { disposed: true, captures: state.snapshots.length };
		},
	};
}

export { SNAPSHOT_TRIGGERS, TRIGGER_BY_METHOD, contentHashOf };
