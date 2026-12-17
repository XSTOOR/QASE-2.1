/**
 * Safari DOM snapshot configuration (Phase 05 · ticket #23804).
 *
 * Parses the QASE_SAFARI_SNAPSHOT_* environment keys following the exact
 * conventions of server/safari/connectionConfig.js (which itself mirrors
 * server/qa/connectionConfig.js): unset → fallback, invalid → fallback +
 * reported invalid name, over/under limits → clamped with a note. Every
 * numeric key has a minimum and a maximum — nothing here can produce an
 * unlimited capture or an unbounded comparison.
 *
 * The trigger list follows the Chrome-side snapshotTriggerPolicy shape
 * (dom/snapshotTriggerPolicy.js reads QASE_QA_SNAPSHOT_TRIGGERS as a
 * comma list): unknown trigger names are reported as invalid and ignored;
 * the resolved set is a lowercase Set.
 */

export const SAFARI_SNAPSHOT_CONFIG_VERSION = '1.0.0';

/** Canonical trigger vocabulary (Phase 05 prompt §2.2 capture points). */
export const SAFARI_SNAPSHOT_TRIGGERS = Object.freeze([
	'initial',
	'after-action',
	'before-action',
	'form-submit',
	'navigation',
	'readiness',
	'dynamic-wait',
	'mutation-batch',
	'scheduled',
	'checkpoint',
	'end-of-run',
]);

/** Default trigger set (conservative, matching Chrome's DEFAULT_SNAPSHOT_POLICY spirit). 'navigation' is the user-facing alias; resolved as 'after-navigation'. */
export const DEFAULT_SAFARI_SNAPSHOT_TRIGGERS = Object.freeze(['initial', 'after-navigation', 'readiness', 'checkpoint', 'end-of-run']);

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 */
export const SAFARI_SNAPSHOT_ENV_KEYS = Object.freeze([
	{ key: 'QASE_SAFARI_SNAPSHOT_MAX_ELEMENTS', default: 20000, min: 100, max: 200000,
		description: 'Maximum elements captured per snapshot; exceeding the limit truncates and marks the snapshot partially completed.' },
	{ key: 'QASE_SAFARI_SNAPSHOT_MAX_DEPTH', default: 60, min: 5, max: 200,
		description: 'Maximum DOM traversal depth per snapshot (bounded walk).' },
	{ key: 'QASE_SAFARI_SNAPSHOT_TRIGGERS', default: null,
		description: `Comma-separated trigger list from: ${SAFARI_SNAPSHOT_TRIGGERS.join(', ')}.` },
	{ key: 'QASE_SAFARI_SNAPSHOT_MIN_INTERVAL_MS', default: 1000, min: 0, max: 60000,
		description: 'Dedup window: identical-content snapshots within this interval are not duplicated (checkpoints are always captured).' },
	{ key: 'QASE_SAFARI_SNAPSHOT_RETENTION_PER_RUN', default: 50, min: 2, max: 500,
		description: 'Maximum snapshots retained per run; older ones are FIFO-evicted with their dependent diffs.' },
	{ key: 'QASE_SAFARI_SNAPSHOT_COMPARE_TIMEOUT_MS', default: 2000, min: 100, max: 30000,
		description: 'Bounded comparison time per snapshot pair (ms).' },
	{ key: 'QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MS', default: 500, min: 50, max: 5000,
		description: 'Mutation batching window (ms) — related mutations are grouped into one change batch.' },
	{ key: 'QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MAX', default: 200, min: 10, max: 2000,
		description: 'Maximum mutation records coalesced per batch; excess opens a new batch (never dropped).' },
	{ key: 'QASE_SAFARI_SNAPSHOT_LAYOUT_THRESHOLD_PX', default: 8, min: 0, max: 500,
		description: 'Layout change detection threshold in px; movements/size changes below the threshold are not reported.' },
	{ key: 'QASE_SAFARI_SNAPSHOT_ENABLED', default: false,
		description: "Master gate ('true' to arm the Safari snapshot engine; default off — Safari adapter default-off convention)." },
]);

/**
 * Resolve the Safari snapshot configuration from an env object.
 * Invalid values are reported by key name (mirrors SAF-CON-021 honesty
 * convention): callers surface `invalid` entries; nothing is silently ignored.
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, enabled: boolean, maxElements: number, maxDepth: number,
 *   triggers: Set<string>, minIntervalMs: number, retentionPerRun: number,
 *   compareTimeoutMs: number, mutationBatchMs: number, mutationBatchMax: number,
 *   layoutThresholdPx: number, invalid: string[], clamped: string[]}}
 */
export function resolveSafariSnapshotConfig(env = process.env) {
	const invalid = [];
	const clamped = [];

	function int(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n)) {
			invalid.push(`${name} "${raw}" is not an integer; default ${fallback} used`);
			return fallback;
		}
		if (n < min) {
			invalid.push(`${name} ${n} is below the minimum ${min}; clamped to ${min}`);
			clamped.push(name);
			return min;
		}
		if (n > max) {
			invalid.push(`${name} ${n} exceeds the maximum ${max}; clamped to ${max}`);
			clamped.push(name);
			return max;
		}
		return n;
	}

	function triggers() {
		const raw = env?.QASE_SAFARI_SNAPSHOT_TRIGGERS;
		if (raw === undefined || raw === null || String(raw).trim() === '') {
			return new Set(DEFAULT_SAFARI_SNAPSHOT_TRIGGERS);
		}
		const requested = String(raw).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
		const set = new Set();
		for (const name of requested) {
			if (SAFARI_SNAPSHOT_TRIGGERS.includes(name)) {
				set.add(name === 'navigation' ? 'after-navigation' : name);
			} else {
				invalid.push(`QASE_SAFARI_SNAPSHOT_TRIGGERS value "${name}" is not a known trigger; ignored (known: ${SAFARI_SNAPSHOT_TRIGGERS.join(', ')})`);
			}
		}
		if (set.size === 0) {
			return new Set(DEFAULT_SAFARI_SNAPSHOT_TRIGGERS);
		}
		return set;
	}

	const enabledRaw = env?.QASE_SAFARI_SNAPSHOT_ENABLED;
	let enabled = false;
	if (enabledRaw !== undefined && enabledRaw !== null && String(enabledRaw).trim() !== '') {
		const normalized = String(enabledRaw).trim().toLowerCase();
		if (normalized === 'true') {
			enabled = true;
		} else if (normalized === 'false') {
			enabled = false;
		} else {
			invalid.push(`QASE_SAFARI_SNAPSHOT_ENABLED "${enabledRaw}" is not "true" or "false"; default false (off) used`);
		}
	}

	return {
		version: SAFARI_SNAPSHOT_CONFIG_VERSION,
		enabled,
		maxElements: int('QASE_SAFARI_SNAPSHOT_MAX_ELEMENTS', 20000, 100, 200000),
		maxDepth: int('QASE_SAFARI_SNAPSHOT_MAX_DEPTH', 60, 5, 200),
		triggers: triggers(),
		minIntervalMs: int('QASE_SAFARI_SNAPSHOT_MIN_INTERVAL_MS', 1000, 0, 60000),
		retentionPerRun: int('QASE_SAFARI_SNAPSHOT_RETENTION_PER_RUN', 50, 2, 500),
		compareTimeoutMs: int('QASE_SAFARI_SNAPSHOT_COMPARE_TIMEOUT_MS', 2000, 100, 30000),
		mutationBatchMs: int('QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MS', 500, 50, 5000),
		mutationBatchMax: int('QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MAX', 200, 10, 2000),
		layoutThresholdPx: int('QASE_SAFARI_SNAPSHOT_LAYOUT_THRESHOLD_PX', 8, 0, 500),
		invalid,
		clamped,
	};
}
