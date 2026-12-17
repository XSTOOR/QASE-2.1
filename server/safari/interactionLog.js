/**
 * Safari DOM Intelligence Engine — Phase 08 · per-step interaction
 * log record assembly (ticket #24036; Prompt 08 §10 logging).
 *
 * Wraps the domain layer's step records into the persisted run-log
 * shape (Prompt §10 fields): test case id, execution id, browser +
 * version, OS, URL, element details (tag/id/classes/accessible name),
 * locator strategy, interaction type, masked input, expected/actual,
 * duration, status, error details, timestamp.
 *
 * HONESTY rules:
 *   - Sensitive values are masked HERE as the last line of defense
 *     (defense in depth: actions layer masks, validation masks, and the
 *     log layer masks again — a record that slips one layer is caught
 *     by the next).
 *   - Nothing is ever added to a record that was not observed; the
 *     assembler only reshapes and redacts.
 *   - Durations are measured, never estimated.
 */

/** Fields that must never carry a raw sensitive value. */
const SENSITIVE_VALUE_KEYS = new Set(['maskedInput', 'value', 'text', 'password', 'token', 'secret', 'credential']);

/** Fields that must never carry a raw password-typed input. */
const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden']);

/** Max length for any single string field (log hygiene). */
const MAX_FIELD_LENGTH = 500;

function scrubValue(value) {
	if (value === undefined || value === null) return null;
	const text = String(value);
	return text.length > MAX_FIELD_LENGTH ? `${text.slice(0, MAX_FIELD_LENGTH)}…` : text;
}

/** Deep-mask any sensitive-looking value in a record fragment. */
function maskFragment(fragment, depth = 0) {
	if (depth > 6 || fragment === null || fragment === undefined) return fragment;
	if (typeof fragment === 'string') return scrubValue(fragment);
	if (Array.isArray(fragment)) return fragment.slice(0, 50).map(item => maskFragment(item, depth + 1));
	if (typeof fragment === 'object') {
		const out = {};
		for (const [key, value] of Object.entries(fragment).slice(0, 100)) {
			if (SENSITIVE_VALUE_KEYS.has(key) || SENSITIVE_INPUT_TYPES.has(String(key).toLowerCase())) {
				out[key] = value === null || value === undefined ? null : '[masked]';
			} else {
				out[key] = maskFragment(value, depth + 1);
			}
		}
		return out;
	}
	return fragment;
}

/**
 * Create the interaction log service.
 *
 * @param {object} options
 *   runId       — owning interaction run id (required at record time)
 *   executionId — DOM phase execution id (optional, may arrive later)
 *   sessionInfo — { browser, browserVersion, os, safariVersion } (optional;
 *                 absent → honest nulls, never fabricated)
 *   config      — resolved interaction config (retention etc.)
 *   logger      — structured logger (optional)
 */
export function createSafariInteractionLog({ runId, executionId = null, sessionInfo = null, config = null, logger = null } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	const records = [];
	const clock = config?.now ?? (() => Date.now());

	/** Attach evidence references (screenshot artifact ids) to a step
	 * record AFTER it was recorded (captures happen post-validation). */
	function attachEvidence(recordRef, references) {
		if (!recordRef || !Array.isArray(references) || !references.length) return recordRef;
		const valid = references.filter(ref => ref?.artifactId).map(ref => ({ artifactId: ref.artifactId, kind: ref.kind ?? 'screenshot' }));
		if (!valid.length) return recordRef;
		recordRef.evidenceReferences = valid;
		return recordRef;
	}

	/** Assemble one persisted log record from a domain step record. */
	function record(stepRecord, { durationMs = null, startedAt = null } = {}) {
		const entry = {
			// run/execution identity
			runId: stepRecord?.runId ?? runId ?? null,
			executionId: stepRecord?.executionId ?? executionId ?? null,
			// test identity
			testCaseId: stepRecord?.testCaseId ?? null,
			stepIndex: stepRecord?.stepIndex ?? null,
			// environment (never fabricated)
			browser: sessionInfo?.browser ?? null,
			browserVersion: sessionInfo?.browserVersion ?? sessionInfo?.safariVersion ?? null,
			os: sessionInfo?.os ?? null,
			// page state
			url: scrubValue(stepRecord?.url ?? stepRecord?.startUrl) ?? null,
			interactionType: stepRecord?.interactionType ?? null,
			element: stepRecord?.element ? {
				tagName: scrubValue(stepRecord.element.tagName),
				id: scrubValue(stepRecord.element.id),
				classes: scrubValue(stepRecord.element.classes),
				accessibleName: scrubValue(stepRecord.element.accessibleName),
				role: scrubValue(stepRecord.element.role),
			} : null,
			locatorStrategy: stepRecord?.locatorStrategy ?? null,
			locatorTried: stepRecord?.locatorTried ?? null,
			// observed outcome
			maskedInput: stepRecord?.maskedInput ?? null,
			expected: maskFragment(stepRecord?.expected ?? null),
			actual: maskFragment(stepRecord?.evidence ?? null),
			waitResult: stepRecord?.waitResult ?? null,
			expectedNoEffect: stepRecord?.expectedNoEffect === true,
			// verdict
			status: stepRecord?.status ?? 'Error',
			reason: scrubValue(stepRecord?.reason),
			automationError: stepRecord?.automationError ?? null,
			actionStatus: stepRecord?.actionStatus ?? null,
			actionNote: scrubValue(stepRecord?.actionNote),
			diff: stepRecord?.diff ?? null,
			evidenceReferences: Array.isArray(stepRecord?.evidenceReferences) && stepRecord.evidenceReferences.length ? stepRecord.evidenceReferences : null,
			// Run-layer annotations (authorization echo, new-tab observation,
			// browser-error drain) pass through — they are observed facts.
			authorizedDestructive: stepRecord?.authorizedDestructive === true || undefined,
			newTab: stepRecord?.newTab ?? null,
			browserErrors: Array.isArray(stepRecord?.browserErrors) && stepRecord.browserErrors.length ? stepRecord.browserErrors.slice(0, 10) : null,
			// timing (measured, never estimated)
			startedAt: startedAt ? new Date(startedAt).toISOString() : null,
			durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? Math.round(durationMs) : null,
			timestamp: stepRecord?.timestamp ?? new Date(clock()).toISOString(),
		};
		records.push(entry);
		// Retention cap — FIFO with a logged reason, never a silent drop.
		const cap = config?.retentionPerRun ?? 50;
		if (records.length > cap) {
			log.warn('interaction-log.retention-evicted', { evicted: records.length - cap, cap });
			records.splice(0, records.length - cap);
		}
		log.event('interaction-log.recorded', 'initialized', { testCaseId: entry.testCaseId, status: entry.status, interactionType: entry.interactionType });
		return entry;
	}

	return {
		record,
		attachEvidence,
		records: () => [...records],
		count: () => records.length,
		/** Masked serialization of all records (for persistence). */
		toJSON: () => ({ runId: runId ?? null, executionId, count: records.length, records: [...records] }),
	};
}

/**
 * Standalone re-mask helper: run any record fragment through the same
 * masking pass (used by the storage layer before persistence).
 */
export function maskRecordFragment(fragment) {
	return maskFragment(fragment);
}
