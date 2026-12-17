/**
 * Dynamic event history persistence (Phase 8.6).
 *
 * Local store via runStore.commit('dynamic-event', {checkpoint: true}) and
 * postgres via runRepository.persistDynamicEvents (migration 048). Both
 * paths are insert-only, tenant-scoped and deduped by event_id.
 */
import { dynamicEventId, DYNAMIC_VERSION } from './status.js';

const MAX_EVENTS = 2000;
const BATCH = 500;

/**
 * Builds structured history records from classification output.
 * Each record: { eventId, sequence, pageUrl, testStep, dynamicClass,
 * severity, priority, source, eventStatus, version, snapshotRef,
 * evidenceRef, animationId, animationType, animationState,
 * elementFingerprint, noiseRulesApplied, details, reason, observedAt }.
 *
 * Phase 09 Edge (#24365): browserName / browserBrand / brandFallback on
 * every record (jsonb details-safe, null when no branded binary ran).
 *
 * Phase 09 B (#22715): context-complete fields — executionId / testRunId /
 * browser context from the run context (the engine passes connection
 * identity), the DOM context (contextKind + contextId + frameId + shadow
 * host fingerprint) the event happened in, the previous→current state pair,
 * the triggering interaction ref, the snapshot ref (now populated from the
 * dynamic engine's snapshot link when present) and a per-event verification
 * status. All optional; absent inputs stay null (honest, never fabricated).
 *
 * Phase 09 D (#22753): finding_lifecycle (the 8-status verification
 * lifecycle from classification.findingLifecycle, default 'detected' for
 * legacy classifications that predate the vocabulary) and evidence_stages
 * (the honest stage list from the evidence collector — only stages where a
 * capture actually ran, empty array when none).
 */
export function toHistoryRecords({ runId, projectId, pageUrl, classifications = [], classificationsStatus = 'completed', noiseRulesApplied = [], sequenceStart = 0, runContext = null, evidenceStages = null } = {}) {
	const records = [];
	const seen = new Set();
	for (const classification of Array.isArray(classifications) ? classifications : []) {
		if (!classification?.dynamicClass) continue;
		const eventId = dynamicEventId(runId, sequenceStart + records.length);
		if (seen.has(eventId)) continue;
		seen.add(eventId);
		const details = classification.details ?? {};
		const context = details.context ?? {};
		records.push({
			runId,
			projectId,
			pageUrl: String(pageUrl ?? '').slice(0, 8192),
			testStep: details.testStepId ?? null,
			// Phase 09 B: execution identity from the run context (never invented).
			executionId: runContext?.executionId ?? null,
			testRunId: runContext?.testRunId ?? null,
			browserEngine: runContext?.browserEngine ?? null,
			browserVersion: runContext?.browserVersion ?? null,
			// Phase 09 Edge (#24365): brand-honest identity — null when no
			// branded binary ran (plain engine run), never invented.
			browserName: runContext?.browserName ?? null,
			browserBrand: runContext?.browserBrand ?? null,
			brandFallback: runContext?.brandFallback ?? false,
			eventId,
			sequence: sequenceStart + records.length,
			dynamicClass: classification.dynamicClass,
			severity: classification.severity ?? null,
			priority: classification.priority ?? null,
			source: classification.source,
			eventStatus: classificationsStatus,
			dynamicVersion: DYNAMIC_VERSION,
			snapshotRef: details.snapshotRef ?? details.snapshotRefId ?? null,
			evidenceRef: details.evidenceRef ?? classification.details?.artifactId ?? null,
			animationId: details.animationId ?? null,
			animationType: details.animationType ?? null,
			animationState: details.animationState ?? null,
			elementFingerprint: details.elementFingerprint ?? null,
			// Phase 09 B: the DOM context the event happened in.
			contextKind: context.contextKind ?? (context.frameId && context.frameId !== 'main' ? 'frame' : 'page'),
			contextId: context.contextId ?? null,
			frameId: context.frameId ?? null,
			shadowHostFingerprint: context.shadowHostFingerprint ?? details.shadowHostFingerprint ?? null,
			// Phase 09 B: state transition pair (prev/curr) when known.
			prevState: sanitizeStatePair(details.prevState ?? null),
			currState: sanitizeStatePair(details.currState ?? details.state ?? null),
			// Phase 09 B: the interaction that triggered this event, when the
			// dynamic cycle was run under a functional interaction.
			triggerRef: details.triggerRef ?? null,
			// Phase 09 B: per-event verification status — honest vocabulary,
			// 'unverified' until a consumer verifies the event against a state
			// read or snapshot diff.
			verificationStatus: details.verificationStatus ?? 'unverified',
			// Phase 09 D: the 8-status finding lifecycle. Legacy
			// classifications without one map to 'detected' (persisted honest
			// default) — never fabricated into a resolved state.
			findingLifecycle: classification.findingLifecycle ?? 'detected',
			// Phase 09 D: stages where evidence actually captured for this
			// event's defect key. Empty array when no evidence ran (honest),
			// never a fabricated list.
			evidenceStages: Array.isArray(evidenceStages?.(classification))
				? evidenceStages(classification).map(s => String(s).slice(0, 40)).slice(0, 8)
				: (Array.isArray(classification.details?.evidenceStages)
					? classification.details.evidenceStages.map(s => String(s).slice(0, 40)).slice(0, 8)
					: []),
			noiseRulesApplied: Array.isArray(noiseRulesApplied)
				? noiseRulesApplied.map(r => String(r).slice(0, 120)).slice(0, 40)
				: [],
			details: sanitizeDetails(classification.details ?? {}),
			reason: String(classification.reason ?? '').slice(0, 2000),
			observedAt: new Date().toISOString(),
		});
	}
	const truncated = Math.max(0, (Array.isArray(classifications) ? classifications.length : 0) - records.length);
	return { records: records.slice(0, MAX_EVENTS), truncated: truncated + Math.max(0, records.length - MAX_EVENTS) };
}

/** State pairs are state summaries only — visibility/enabled/text — never values. */
function sanitizeStatePair(state) {
	if (!state || typeof state !== 'object') return null;
	const out = {};
	for (const key of ['visible', 'enabled', 'text', 'rect', 'connected']) {
		if (state[key] !== undefined) {
			out[key] = typeof state[key] === 'string' ? state[key].slice(0, 200) : state[key];
		}
	}
	return Object.keys(out).length ? out : null;
}

/** Storage-boundary redaction: sensitive-looking keys never persist. */
const SENSITIVE_KEY = /password|token|secret|credential|cookie|authorization|apikey|api[-_]key|session/i;
const REDACTED = '••••••••';

export function sanitizeDetails(details) {
	if (!details || typeof details !== 'object') return {};
	const out = {};
	for (const [key, value] of Object.entries(details)) {
		if (SENSITIVE_KEY.test(key)) { out[key] = REDACTED; continue; }
		out[key] = sanitizeValue(value);
	}
	return out;
}

function sanitizeValue(value, depth = 0) {
	if (depth > 3) return '[truncated]';
	if (value === null || value === undefined) return value;
	if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
	if (typeof value === 'number' || typeof value === 'boolean') return value;
	if (Array.isArray(value)) return value.slice(0, 50).map(v => sanitizeValue(v, depth + 1));
	if (typeof value === 'object') return sanitizeDetails(value);
	return String(value).slice(0, 200);
}

/**
 * Persists records: local store first (checkpointed), postgres repository
 * when provided. Never throws into the run loop.
 */
export async function persistDynamicEvents({ session, runStore, repository = null, pageUrl, classifications, classificationsStatus, noiseRulesApplied, runContext = null, evidenceStages = null } = {}) {
	const runId = session?.runId ?? session?.id ?? null;
	if (!runId) return { status: 'skipped', reason: 'no run identity', inserted: 0, truncated: 0 };
	const { records, truncated } = toHistoryRecords({
		runId,
		projectId: session?.projectId ?? null,
		pageUrl,
		classifications,
		classificationsStatus,
		noiseRulesApplied,
		runContext,
		evidenceStages,
	});
	let committed = false;
	if (runStore?.commit && records.length) {
		try {
			await runStore.commit(session, 'dynamic-event', { checkpoint: true, events: records, truncated });
			committed = true;
		} catch { /* local persistence is best effort */ }
	}
	let inserted = 0;
	let pgStatus = 'skipped';
	if (repository?.persistDynamicEvents && records.length) {
		try {
			const result = await repository.persistDynamicEvents({ runId, payload: { pageUrl, events: records, status: classificationsStatus } });
			inserted = result?.inserted ?? 0;
			pgStatus = 'completed';
		} catch (error) {
			pgStatus = 'failed';
			// Honest: the failure is recorded, never swallowed silently.
			try { await runStore?.commit(session, 'dynamic-event', { checkpoint: true, persistenceError: String(error?.message ?? error).slice(0, 300) }); } catch { /* best effort */ }
		}
	}
	return { status: records.length ? (pgStatus === 'failed' ? 'partially completed' : 'completed') : 'skipped', local: committed, inserted, count: records.length, truncated, pgStatus };
}

/**
 * Local-store readback helper for tests: the runStore commit history for
 * 'dynamic-event' entries.
 */
export function readCommittedEvents(commits = []) {
	const events = [];
	for (const entry of Array.isArray(commits) ? commits : []) {
		if (entry?.type !== 'dynamic-event') continue;
		if (Array.isArray(entry.payload?.events)) events.push(...entry.payload.events);
	}
	return events;
}
