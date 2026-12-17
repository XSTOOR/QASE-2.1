/**
 * Unified DOM Interaction Testing — run service (#25073 Phase 1).
 *
 * Assembly line mirroring the Safari engine's interactionRunService.js, but
 * engine-generic: the caller provides an action router (Playwright actor
 * router or the Safari WebDriver seam) plus optional evidence capture,
 * diff, and storage seams. The service owns:
 *   - master gate (honest disabled envelope, never a fabricated run)
 *   - step normalization (steps.js canonical model)
 *   - bounded execution: maxSteps truncation, per-step timeout, duration
 *     cap, failure policy continue/abort
 *   - duplicate-submission guard (run layer)
 *   - idempotent-only retries
 *   - report building + dual-store persistence + evidence artifact
 *
 * HONESTY: unit tests run this against labeled fakes. Live dispatch during
 * QA/SQA/Founder runs is Phase 2 (orchestration wiring) — this service is
 * exercised standalone / by tests in Phase 1.
 */
'use strict';

import { resolveInteractionConfig } from './config.js';
import { normalizeStep, createStepRecord } from './steps.js';
import { isIdempotent } from './actions.js';
import { createInteractionStorage } from './storage.js';

const DEFAULT_MAX_DURATION_MS = 120_000;

function statusFromEvidence(evidence) {
	if (evidence?.status === 'Refused') return 'Refused';
	if (evidence?.refused) return 'Refused';
	if (evidence?.blocked) return 'Blocked';
	if (evidence?.dispatched !== true) {
		// Dispatched but no observable outcome, or not dispatched at all:
		// 'Error' is an automation failure — never an app defect.
		if (evidence?.error) return 'Error';
		return 'Error';
	}
	return 'Passed';
}

/**
 * @param {object} options
 * @param {object} options.actionRouter  unified dispatch({step}) → evidence.
 * @param {object} [options.storage]     createInteractionStorage instance.
 * @param {object} [options.artifactStore] artifactStore with save() (evidence seam).
 * @param {object} [options.evidenceCapture] async ({step, status, pageProxy}) => {artifactId}|null
 * @param {object} [options.diffProvider] async ({step, before, after}) => diff summary|null
 * @param {object} [options.pageProxy]   live page facade for diff/evidence (nullable).
 * @param {object} [options.logger]
 * @param {object} [options.config]      pre-resolved interaction config.
 * @param {string} [options.engine]      engine label for the report ('chromium' etc.).
 */
export function createInteractionRunService(options = {}) {
	const actionRouter = options.actionRouter;
	const storage = options.storage ?? null;
	const artifactStore = options.artifactStore ?? null;
	const evidenceCapture = options.evidenceCapture ?? null;
	const diffProvider = options.diffProvider ?? null;
	const pageProxy = options.pageProxy ?? null;
	const logger = options.logger ?? null;
	const engine = String(options.engine ?? 'chromium');
	const defaultConfig = resolveInteractionConfig(process.env);
	const config = options.config ? { ...defaultConfig, ...options.config } : defaultConfig;

	if (!actionRouter || typeof actionRouter.dispatch !== 'function') {
		throw Object.assign(new TypeError('createInteractionRunService requires an actionRouter with dispatch().'), { code: 'INTERACTION_RUN_NO_ROUTER' });
	}

	const log = (...args) => { if (logger?.log) logger.log(`[interaction-run:${engine}]`, ...args); };

	function stepSeedTimeoutMs() { return Math.min(5000, Math.max(500, config.stepTimeoutMs)); }

	/** Bounded execution of ONE step — a hang cannot stall the run. */
	function stepWithTimeout(label, fn, timeoutMs) {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				resolve({
					status: 'Error',
					reason: `Step "${label}" exceeded the per-step timeout of ${timeoutMs}ms — the step is terminated honestly (automation limitation, not an app defect).`,
					evidence: { timedOut: true }
				});
			}, timeoutMs);
			Promise.resolve()
				.then(() => fn())
				.then((result) => { clearTimeout(timer); resolve(result); })
				.catch((error) => {
					clearTimeout(timer);
					resolve({
						status: 'Error',
						reason: `Step "${label}" threw: ${String(error?.message ?? error).slice(0, 300)} — recorded honestly (automation failure, not an app defect).`,
						evidence: { threw: true }
					});
				});
		});
	}

	function isSubmitStep(step) {
		return step?.submitClass === true || (typeof step?.type === 'string' && (step.type === 'submit-form' || step.type === 'form-submit'));
	}

	/**
	 * Execute one step with retries (idempotent-only), duplicate-submission
	 * guard, evidence capture, and diff.
	 */
	async function executeStep(step, { submittedCount, startedAt }) {
		const stepStarted = Date.now();
		const stepTimeout = Math.max(500, Number(step.timeout) || config.stepTimeoutMs);
		const label = step.stepId ?? `step-${step.stepIndex}`;

		// Run-layer duplicate-submission guard (Safari semantics).
		if (isSubmitStep(step) && submittedCount.value >= 1) {
			return {
				...step,
				status: 'Skipped',
				reason: `Duplicate-submission prevention: one submit-class dispatch already happened in this run — the second dispatch is refused to avoid double-submitting real data.`
			};
		}

		let evidence = null;
		let attempts = 0;
		const maxAttempts = 1 + (isIdempotent(step.verb, step.label) ? Math.max(0, config.retries) : 0);
		let timeoutReason = null;
		while (attempts < maxAttempts) {
			attempts += 1;
			evidence = await stepWithTimeout(label, () => actionRouter.dispatch(step), stepTimeout);
			// stepWithTimeout resolves a hang/throw into {status:'Error', reason,
			// evidence:{timedOut|threw}} — surface the reason on the record.
			if (evidence?.reason && evidence?.status === 'Error') {
				timeoutReason = evidence.reason;
				evidence = { ...evidence, error: evidence.reason, dispatched: false, verb: step.verb };
			}
			const failure = evidence?.error || evidence?.refused || evidence?.blocked;
			if (!failure) break;
			// Refusal / block is final — never retried.
			if (evidence?.refused || evidence?.blocked || evidence?.status === 'Refused') break;
			// A thrown/time-out error on a NON-idempotent step is final.
			if (attempts >= maxAttempts) break;
			log('retrying step', label, 'attempt', attempts + 1, '(idempotent only)');
			await new Promise(r => setTimeout(r, Math.max(0, config.pollIntervalMs)));
		}

		const status = evidence?.status ?? statusFromEvidence(evidence);
		let record = {
			...step,
			status,
			timings: { startedAt: stepStarted, durationMs: Date.now() - stepStarted },
			evidence: evidence ? {
				dispatched: evidence.dispatched === true,
				verb: evidence.verb ?? step.verb,
				error: evidence.error ?? null,
				refused: evidence.refused ?? null,
				blocked: evidence.blocked ?? null
			} : null
		};
		if (timeoutReason) record.reason = timeoutReason;
		if (step.destructiveAction === true) record.authorizedDestructive = true;

		if (isSubmitStep(record) && (status === 'Passed' || status === 'Error')) {
			submittedCount.value += 1;
		}

		// Diff (before/after DOM) — best effort, never fails the step.
		if (diffProvider && pageProxy) {
			try {
				const diff = await diffProvider({ step, evidence, pageProxy });
				if (diff) record.domDiff = diff;
			} catch { /* diff failure never fails the step */ }
		}

		// Evidence capture (screenshots per SCREENSHOT_MODE).
		if (evidenceCapture && config.screenshotMode !== 'off') {
			const want = config.screenshotMode === 'always' || ['Failed', 'Error', 'Refused', 'Blocked'].includes(status);
			if (want) {
				try {
					const capture = await evidenceCapture({ step: record, status });
					if (capture?.artifactId) {
						record.evidenceReferences = [{ artifactId: capture.artifactId, kind: 'screenshot' }];
					}
				} catch { /* evidence failure never fails the step */ }
			}
		}
		return record;
	}

	/**
	 * Execute a full interaction run.
	 * @param {object} params { targetUrl, identity{runId}, steps[], session,
	 *   controller, policy{failurePolicy, maxDurationMs, force} }
	 */
	async function run({ targetUrl, identity, steps = [], session = null, controller = null, policy = {} } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Interaction run requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Interaction run requires identity.runId for persistence.', data: null };
		}

		const interactionRunId = `interaction-${engine}-${identity.runId}-${Date.now()}`;
		const executionId = identity.executionId ?? `interaction-${Date.now()}`;
		const failurePolicy = policy.failurePolicy === 'abort' ? 'abort' : (config.failurePolicy === 'abort' ? 'abort' : 'continue');
		const maxDurationMs = Math.max(1000, Number(policy.maxDurationMs) || config.maxDurationMs || DEFAULT_MAX_DURATION_MS);
		const maxSteps = Math.max(1, config.maxSteps ?? 200);

		// Master gate — honest disabled state, never a fabricated run.
		if (config.enabled === false && policy.force !== true) {
			return {
				ok: false,
				status: 'environment_not_available',
				reason: 'Interaction testing is disabled (QASE_INTERACTION_ENABLED=false). Enable the gate to execute interaction runs — no results are fabricated while it is off.',
				data: null
			};
		}

		const startedAt = Date.now();
		const notes = [];
		const normalized = steps.map((s, i) => normalizeStep(s, { stepIndex: i, runId: identity.runId }));
		const bounded = normalized.slice(0, maxSteps);
		if (bounded.length < normalized.length) {
			notes.push(`Step list truncated to the configured max (${maxSteps}) — ${normalized.length - bounded.length} step(s) not executed (honest truncation, recorded).`);
		}

		const submittedCount = { value: 0 };
		let aborted = false;
		const keysSent = new Set();
		let lastStepAt = 0;
		let keyBudgetNote = null;
		let intervalNote = null;
		const executed = [];
		for (let index = 0; index < bounded.length; index += 1) {
			if (controller?.aborted) { aborted = true; break; }
			if (Date.now() - startedAt > maxDurationMs) {
				notes.push(`Run stopped at the ${maxDurationMs}ms duration cap after ${index} step(s) — remaining steps not executed (honest cap, recorded).`);
				aborted = true;
				break;
			}
			// KEY_BUDGET: keyboard/keyboard-chord verbs consume the distinct-key
			// budget; a verb whose key exceeds the budget is skipped honestly.
			const step = bounded[index];
			if (step.verb === 'keyboard' || step.verb === 'keyboard-chord') {
				const key = String(step.input ?? 'unknown');
				if (!keysSent.has(key)) {
					if (keysSent.size >= config.keyBudget) {
						if (!keyBudgetNote) {
							keyBudgetNote = `Key budget (${config.keyBudget}) exhausted at step ${index + 1} — further distinct-key keyboard steps skipped honestly.`;
							notes.push(keyBudgetNote);
						}
						executed.push({
							...step,
							status: 'Skipped',
							reason: `Key budget (${config.keyBudget}) exhausted — this distinct key ("${key.slice(0, 40)}") is not dispatched.`
						});
						continue;
					}
					keysSent.add(key);
				}
			}
			// MIN_INTERVAL_MS: pacing between consecutive interactions.
			if (config.minIntervalMs > 0 && lastStepAt > 0) {
				const waitMs = config.minIntervalMs - (Date.now() - lastStepAt);
				if (waitMs > 0) {
					await new Promise(r => setTimeout(r, waitMs));
				}
			}
			const record = await executeStep(step, { submittedCount, startedAt });
			lastStepAt = Date.now();
			executed.push(record);
			if (failurePolicy === 'abort' && (record.status === 'Failed' || record.status === 'Error')) {
				notes.push(`Failure policy "abort": the run stopped after step ${index + 1} (status ${record.status}). Remaining steps not executed.`);
				aborted = true;
				break;
			}
		}

		const counts = { passed: 0, failed: 0, error: 0, refused: 0, skipped: 0, blocked: 0 };
		for (const record of executed) {
			if (counts[record.status?.toLowerCase()] !== undefined) counts[record.status?.toLowerCase()] += 1;
		}
		const report = {
			interactionRunId,
			executionId,
			runId: identity.runId,
			engine,
			pageUrl: targetUrl,
			startedAt,
			finishedAt: Date.now(),
			status: aborted && executed.length === 0 ? 'aborted'
				: counts.error + counts.failed > 0 ? 'partially completed'
				: 'completed',
			summary: {
				stepsExecuted: executed.length,
				stepsTotal: bounded.length,
				...counts
			},
			restrictions: [
				'Destructive verbs require explicit authorization (destructive_action: true); unauthorized dispatches are refused before execution.',
				'Navigation to origins outside the target is refused by default (QASE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION).',
				'New tabs (target=_blank) are observed, never switched into.',
				'Excess steps beyond MAX_STEPS are truncated honestly, never silently dropped.'
			],
			notes: [...notes, aborted ? 'Run ended early (controller abort, duration cap, or failure policy abort).' : 'All steps executed.'],
			steps: executed
		};

		let persistence = null;
		if (storage) {
			try {
				persistence = await storage.save({ session: session ?? { id: identity.runId }, report });
			} catch (error) {
				persistence = { status: 'failed', reason: String(error?.message ?? error) };
			}
		}

		let evidence = null;
		if (artifactStore && typeof artifactStore.save === 'function') {
			try {
				evidence = artifactStore.save(
					session ?? { id: identity.runId },
					{
						type: 'interaction-run',
						label: `interaction-run-${executionId}`,
						bytes: Buffer.from(JSON.stringify({ interactionRunId, executionId, targetUrl, engine, summary: report.summary, notes: report.notes }), 'utf8'),
						contentType: 'application/json',
						identity: { engine }
					}
				);
			} catch (error) {
				log('evidence artifact save failed', String(error?.message ?? error).slice(0, 200));
			}
		}

	return {
		ok: report.status === 'completed' || report.status === 'partially completed',
		status: report.status,
		reason: null,
		data: { ...report, persistence, evidence: evidence ? { artifactId: evidence.artifactId ?? null } : null }
	};
	}

	/**
	 * #25103 Phase 2 — per-engine fan-out. Reuses the cross-browser fan-out
	 * semantics: the engine list comes from resolveCrossBrowserEngines
	 * (QASE_CROSS_BROWSER_ENGINES, bounded 1..4 by MAX_ENGINES), sequential
	 * execution, per-engine isolation, honest unavailability records.
	 * A fan-out cycle re-runs the SAME step list on each engine's action
	 * router; a router unavailable on the host is reported as an honest
	 * environment_not_available row, never simulated.
	 */
	async function fanOut({ targetUrl, identity, steps = [], session = null, controller = null, policy = {} } = {}) {
		const { resolveCrossBrowserEngines } = await import('../qa/crossBrowserFanout.js');
		const engines = resolveCrossBrowserEngines(process.env);
		const perEngine = [];
		for (const engineId of engines) {
			if (controller?.aborted) break;
			const router = options.engineRouters?.[engineId] ?? null;
			if (!router) {
				// Honest unavailability — never fabricated, never a run error.
				perEngine.push({
					engine: engineId,
					status: 'environment_not_available',
					reason: `No action router registered for engine "${engineId}" on this host. Recorded honestly; nothing simulated.`
				});
				continue;
			}
			try {
				// Per-engine service bound to THAT engine's router (the primary
				// service's own router is never reused for a different engine).
				const engineService = createInteractionRunService({
					...options,
					actionRouter: router,
					engine: engineId,
					engineRouters: options.engineRouters
				});
				const outcome = await engineService.run({ targetUrl, identity: { ...identity, executionId: `${identity?.executionId ?? 'interaction'}-${engineId}` }, steps, session, controller, policy });
				perEngine.push({
					engine: engineId,
					status: outcome.status,
					summary: outcome.data?.summary ?? null,
					interactionRunId: outcome.data?.interactionRunId ?? null
				});
			} catch (error) {
				perEngine.push({
					engine: engineId,
					status: 'failed',
					reason: String(error?.message ?? error).slice(0, 300)
				});
			}
		}
		return { ok: perEngine.some(e => e.status === 'completed' || e.status === 'partially completed'), engines: perEngine };
	}

	return { run, fanOut, config };
}

export { createStepRecord };
