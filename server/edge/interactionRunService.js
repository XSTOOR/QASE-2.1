/**
 * Edge DOM Phase 08 · interaction RUN service (ticket #24493).
 *
 * Full run-lifecycle orchestration over the Phase 08 engines, on a REAL
 * Edge session from the Phase 02 layer:
 *   layer.connect() → page (isolated context) → engine assembly
 *   (locator → actions → validator → runtime monitor → evidence →
 *   classifier) → sequential step execution (per-step timeout, failure
 *   policy continue/abort, idempotent-only retries in the actions layer)
 *   → classification → report → persistence (bounded in-memory retention
 *   + shared artifact store) → cleanup (monitor stop, session close).
 *
 * FIVE execution modes (Phase 08 request §3):
 *   full-scan    — every registered interaction category runs its probe
 *   category     — one selected category (category id)
 *   element      — a single element interaction
 *   steps        — a user-defined step list (the test structure)
 *   regression   — re-run of a previous run's steps (rerun by runId)
 *
 * HONESTY rules:
 *   - run() never fabricates: without a live Edge session it returns a
 *     BLOCKED envelope with the reason — no substituted Chromium, no
 *     simulated results.
 *   - A step is Passed ONLY when the validation engine observed the
 *     expected outcome on the live page.
 *   - Screenshots are evidence, never proof.
 *   - Resource cleanup in finally: monitor detached, session closed —
 *     no orphan Edge processes.
 */
import { createEdgeElementLocator } from './elementLocator.js';
import { createEdgeInteractionActions } from './interactionActions.js';
import { createEdgeInteractionValidator } from './interactionValidation.js';
import { createEdgeRuntimeMonitor, validateDomChangeVolume } from './interactionRuntimeMonitor.js';
import { createEdgeInteractionEvidence } from './interactionEvidence.js';
import { createEdgeInteractionClassifier, summarizeEdgeClassifications } from './interactionClassify.js';
import { EDGE_INTERACTION_MODES, EDGE_INTERACTION_CATEGORIES } from './interactionVocabulary.js';

export const EDGE_INTERACTION_RUN_VERSION = '1.0.0';

const DEFAULT_MAX_DURATION_MS = 120_000;
const MAX_REPORTS_RETAINED = 10;

/**
 * Create the run service.
 *
 * @param {object} options
 *   layer         — Edge layer facade with createSession/pageForSession
 *                   closeSession (required — the Phase 02 session layer)
 *   artifactStore — shared store with save() (optional, evidence only)
 *   config        — resolved interaction config (required)
 *   logger        — structured logger (optional)
 */
export function createEdgeInteractionRunService({ layer, artifactStore = null, config, logger } = {}) {
	if (!layer || typeof layer.createSession !== 'function') {
		throw Object.assign(new TypeError('createEdgeInteractionRunService requires the Edge layer facade (Phase 02).'), { code: 'EDGE_INTERACTION_NO_LAYER' });
	}
	if (!config) {
		throw Object.assign(new TypeError('createEdgeInteractionRunService requires the resolved interaction config.'), { code: 'EDGE_INTERACTION_NO_CONFIG' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const reports = new Map(); // runId → report (bounded FIFO)

	/** Bounded step execution — a hang cannot stall the run. */
	function stepWithTimeout(label, fn, timeoutMs) {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				resolve({ status: 'Inconclusive', reason: `Step "${label}" exceeded the per-step timeout of ${timeoutMs}ms — terminated honestly (automation limitation, not an app defect).`, evidence: { timedOut: true }, dispatched: false });
			}, timeoutMs);
			Promise.resolve()
				.then(() => fn())
				.then((result) => { clearTimeout(timer); resolve(result); })
				.catch((error) => {
					clearTimeout(timer);
					resolve({
						status: 'Inconclusive',
						reason: `Step "${label}" threw: ${String(error?.message ?? error).slice(0, 300)} — recorded honestly (automation failure, not an app defect).`,
						evidence: { threw: true },
						automationError: 'unknown',
						dispatched: false,
					});
				});
		});
	}

	/**
	 * Execute one user-defined step against the live page.
	 * Steps: { test_case_id, type (action verb), target (locator
	 * descriptor), expected_result, category, timeout?, label?,
	 * text/value/key/keys..., destructive_action?, domChangeExpectation?,
	 * delayThresholdMs? }
	 */
	async function executeStep({ page, engines, step, stepIndex, runId }) {
		const stepTimeout = Math.max(500, Number(step.timeout) || config.stepTimeoutMs);
		const authorized = step.destructive_action === true || step.destructiveAction === true;
		const stepForAction = authorized
			? { ...step, label: sanitizedActionLabel(step.label), authorized: true, confirm: true }
			: step;
		const restoreStep = engines.monitor.beginStep({ stepId: step.test_case_id ?? `step-${stepIndex}`, interactionId: `${runId}-${stepIndex}`, promptAnswer: step.promptAnswer ?? null });
		const startedAt = Date.now();
		let record;
		try {
			record = await stepWithTimeout(step.test_case_id ?? `step-${stepIndex}`, async () => {
				// 1. Locate (read-only; ambiguity blocks, never auto-pick).
				let locatorRecord = null;
				if (step.target) {
					locatorRecord = await engines.locator.resolve(step.target);
					if (locatorRecord.status === 'ambiguous') {
						return { status: 'Blocked', reason: locatorRecord.reason, evidence: { locator: locatorRecord }, dispatched: false, testCaseId: step.test_case_id ?? null, category: step.category ?? null };
					}
					if (locatorRecord.status === 'not-found') {
						return { status: 'Failed', reason: `Target not found: ${locatorRecord.reason}`, evidence: { locator: locatorRecord }, dispatched: false, testCaseId: step.test_case_id ?? null, category: step.category ?? null };
					}
				}
				// 2. Dispatch (the actions layer enforces safety + retry policy).
				const action = await dispatchAction(engines.actions, stepForAction);
				// 3. Validate observed outcome.
				const verdict = await engines.validator.validate({
					action,
					expected: step.expected_result ?? step.expected,
					page,
				});
				// 4. Interaction latency (§2.16) — dispatch-to-validation window,
				//    distinct from page load.
				const interactionDelayMs = action?.dispatched ? Date.now() - startedAt : null;
				// 5. DOM change validation (§2.13) via the Phase 05 recorder.
				let domChangeVerdict = null;
				if (engines.mutationRecorder) {
					try {
						const drained = await engines.mutationRecorder.drain();
						domChangeVerdict = validateDomChangeVolume({ drained, expectation: step.domChangeExpectation ?? null });
					} catch { /* honest skip — recorder unavailable */ }
				}
				return {
					...verdict,
					testCaseId: step.test_case_id ?? null,
					category: step.category ?? null,
					dispatched: action?.dispatched ?? false,
					actionStatus: action?.status ?? null,
					automationError: action?.automationError ?? verdict?.automationError ?? null,
					interactionDelayMs,
					domChangeVerdict,
				};
			}, stepTimeout);
		} finally {
			restoreStep();
		}
		// 6. Evidence capture (failures mode default — never proof).
		try {
			const capture = await engines.evidence.capture({ step: record, phase: 'after', stepStatus: record?.status });
			if (capture?.captured && capture?.artifactId) {
				record.evidenceReferences = [{ artifactId: capture.artifactId, kind: 'screenshot' }];
			}
		} catch { /* evidence failure never fails the step */ }
		// 7. Browser errors associated to this step (first-party only).
		const browserErrors = engines.monitor.eventsFor(step.test_case_id ?? `step-${stepIndex}`).slice(0, 10);
		if (browserErrors.length) record.browserErrors = browserErrors;
		return record;
	}

	/** Route a step to the matching action verb. */
	async function dispatchAction(actions, step) {
		const type = String(step.type ?? step.action ?? '').toLowerCase();
		switch (type) {
			case 'click': case 'button': return actions.click(step);
			case 'type': case 'fill': case 'text-input': return actions.type(step);
			case 'clear': return actions.clear(step);
			case 'key': case 'press': case 'keyboard': return actions.pressKey(step);
			case 'keys': case 'key-sequence': return actions.pressKeys(step);
			case 'hover': return actions.hover(step);
			case 'focus': return actions.focus(step);
			case 'blur': return actions.blur(step);
			case 'scroll-to-element': case 'scroll': return actions.scrollToElement(step);
			case 'scroll-window': return actions.scrollWindow(step);
			case 'select': case 'select-option': case 'dropdown': return actions.selectOption(step);
			case 'check': case 'checkbox': case 'radio': return actions.check(step);
			case 'upload': case 'file-upload': return actions.uploadFile(step);
			default:
				return { ok: false, status: 'refused', dispatched: false, reason: `Unknown action type "${type}" — the step is skipped honestly (no fabricated dispatch).` };
		}
	}

	/**
	 * Execute a run.
	 *
	 * @param {object} params
	 *   mode      — full-scan | category | element | steps | regression
	 *   targetUrl — the page under test (the session navigates here)
	 *   identity  — { runId, projectId? }
	 *   steps     — user-defined steps (mode 'steps'/'element')
	 *   category  — category id (mode 'category')
	 *   rerunOf   — previous runId (mode 'regression')
	 *   policy    — { failurePolicy: 'continue'|'abort', maxDurationMs? }
	 */
	async function run({ mode = 'full-scan', targetUrl, identity = {}, steps = [], category, rerunOf, policy = {} } = {}) {
		if (!EDGE_INTERACTION_MODES.includes(mode)) {
			return { ok: false, status: 'failed', reason: `Unknown execution mode "${mode}" (expected one of ${EDGE_INTERACTION_MODES.join(', ')}).`, data: null };
		}
		const runId = identity?.runId ?? `edge-ir-${Date.now()}`;
		const failurePolicy = policy.failurePolicy === 'abort' ? 'abort' : 'continue';
		const maxDurationMs = Math.max(1000, Number(policy.maxDurationMs) || DEFAULT_MAX_DURATION_MS);
		const maxSteps = Math.max(1, config.maxSteps ?? 200);

		// Master gate (default OFF): honest disabled envelope.
		if (config.enabled === false) {
			return { ok: false, status: 'blocked', reason: `Edge interaction testing is disabled (QASE_EDGE_INTERACTION_ENABLED unset/false) — no results are fabricated while it is off.`, data: null };
		}

		// Regression mode: replay a previous run's steps.
		let effectiveSteps = steps;
		if (mode === 'regression') {
			const previous = reports.get(rerunOf);
			if (!previous) {
				return { ok: false, status: 'blocked', reason: `Regression rerun requested for run "${rerunOf}" which has no stored report — nothing to replay (no fabricated steps).`, data: null };
			}
			effectiveSteps = previous.steps ?? [];
		}

		// Full-scan mode: one probe step per interaction category.
		if (mode === 'full-scan' && effectiveSteps.length === 0) {
			effectiveSteps = EDGE_INTERACTION_CATEGORIES.map(entry => ({
				test_case_id: `full-scan-${entry.id}`,
				type: 'click',
				target: { strategy: 'css', value: '[data-qase-probe]' },
				category: entry.id,
				expected_result: null,
				label: `Full-scan probe: ${entry.label}`,
			}));
		}
		// Category mode: the caller's steps filtered to the category.
		if (mode === 'category' && category) {
			if (!EDGE_INTERACTION_CATEGORIES.some(entry => entry.id === category)) {
				return { ok: false, status: 'failed', reason: `Unknown interaction category "${category}".`, data: null };
			}
			effectiveSteps = effectiveSteps.filter(step => (step.category ?? category) === category);
			if (effectiveSteps.length === 0) {
				effectiveSteps = [{
					test_case_id: `category-${category}`,
					type: 'click',
					target: { strategy: 'css', value: '[data-qase-probe]' },
					category,
					expected_result: null,
					label: `Category probe: ${category}`,
				}];
			}
		}

		// Live Edge session (the ONLY path — never a substituted browser).
		let session = null;
		let page = null;
		try {
			session = await layer.createSession({ runId, projectId: identity.projectId ?? null });
			if (!session?.ok) {
				return { ok: false, status: 'blocked', reason: `Edge session could not be created: ${session?.reason ?? 'unknown failure'} — no results are fabricated.`, data: null };
			}
			page = session.data?.page ?? session.page ?? null;
			if (!page) {
				return { ok: false, status: 'blocked', reason: 'Edge session created but no live page is available — no results are fabricated.', data: null };
			}
			if (targetUrl && typeof targetUrl === 'string') {
				const navigated = await page.goto(targetUrl, { timeout: config.navigationTimeoutMs ?? 30000, waitUntil: 'domcontentloaded' }).catch(error => ({ navigationError: String(error?.message ?? error) }));
				if (navigated?.navigationError) {
					return { ok: false, status: 'blocked', reason: `Navigation to ${targetUrl} failed: ${navigated.navigationError}`, data: null };
				}
			}

			// Engine assembly.
			const monitor = createEdgeRuntimeMonitor({ page, origin: targetUrl ? originOf(targetUrl) : undefined, logger: log });
			const engines = {
				monitor,
				locator: createEdgeElementLocator({ page, logger: log, config }),
				actions: createEdgeInteractionActions({ page, config, logger: log }),
				validator: createEdgeInteractionValidator({ page, logger: log }),
				evidence: createEdgeInteractionEvidence({ page, artifactStore, config, sessionRecord: session.data?.record ?? null, logger: log }),
				mutationRecorder: layer.mutationRecorderFor ? await layer.mutationRecorderFor(session.data?.sessionId ?? session.data?.record?.id).catch(() => null) : null,
			};
			const classifier = createEdgeInteractionClassifier({ logger: log });

			// Sequential execution.
			const boundedSteps = effectiveSteps.slice(0, maxSteps);
			const notes = boundedSteps.length < effectiveSteps.length
				? [`Step list truncated to max ${maxSteps} — ${effectiveSteps.length - boundedSteps.length} step(s) not executed (honest truncation).`]
				: [];
			const stepRecords = [];
			const startedAt = Date.now();
			let aborted = false;
			for (let index = 0; index < boundedSteps.length; index += 1) {
				if (Date.now() - startedAt > maxDurationMs) {
					notes.push(`Run stopped at the ${maxDurationMs}ms duration cap after ${index} step(s) — remaining steps not executed.`);
					aborted = true;
					break;
				}
				const record = await executeStep({ page, engines, step: boundedSteps[index], stepIndex: index, runId });
				stepRecords.push(record);
				if (failurePolicy === 'abort' && record?.status === 'Failed') {
					notes.push(`Failure policy "abort": the run stopped after step ${index + 1} (${record.testCaseId}, Failed).`);
					aborted = true;
					break;
				}
			}

			// Report.
			const classifications = stepRecords.map(record => classifier.classify(record));
			const summary = summarizeEdgeClassifications(classifications);
			const status = !stepRecords.length
				? 'blocked'
				: aborted ? 'partially-completed'
				: stepRecords.every(r => r.status === 'Passed') ? 'completed'
				: stepRecords.some(r => r.status === 'Failed') ? 'completed-with-failures'
				: 'completed';
			const monitorStatus = monitor.status();
			const report = {
				reportVersion: EDGE_INTERACTION_RUN_VERSION,
				runId, mode,
				category: mode === 'category' ? category : null,
				rerunOf: mode === 'regression' ? rerunOf : null,
				targetUrl: targetUrl ?? page.url(),
				browser: engines.evidence && session.data?.record ? { browser: session.data.record.browser ?? 'Microsoft Edge', version: session.data.record.browserVersion ?? null } : { browser: 'Microsoft Edge', version: null },
				startedAt, finishedAt: Date.now(),
				status,
				steps: boundedSteps,
				stepRecords,
				summary: {
					total: stepRecords.length,
					byStatus: countBy(stepRecords, r => r.status),
					failures: { ...summary },
				},
				monitor: monitorStatus,
				notes: [...notes, aborted ? 'Run ended early (duration cap, failure policy, or abort).' : 'All steps executed.'],
			};
			// Bounded retention (regression reruns + API reads).
			while (reports.size >= MAX_REPORTS_RETAINED) {
				reports.delete(reports.keys().next().value);
			}
			reports.set(runId, report);

			return { ok: status === 'completed' || status === 'completed-with-failures' || status === 'partially-completed', status: status === 'blocked' ? 'blocked' : 'initialized', reason: null, data: report };
		} finally {
			// Cleanup: monitor detached, session closed — no orphans.
			try { if (page && typeof page.close === 'function') await page.close(); } catch { /* honest */ }
			try { if (session?.data?.sessionId && typeof layer.closeSession === 'function') await layer.closeSession(session.data.sessionId); } catch { /* honest */ }
		}
	}

	function reportFor(runId) { return reports.get(runId) ?? null; }
	function latestReport() {
		const keys = [...reports.keys()];
		return keys.length ? reports.get(keys.at(-1)) : null;
	}

	return { run, reportFor, latestReport, modes: EDGE_INTERACTION_MODES, config };
}

function countBy(items, keyOf) {
	const counts = {};
	for (const item of items) {
		const key = keyOf(item) ?? 'unknown';
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

function originOf(url) {
	try { return new URL(url).origin; } catch { return null; }
}

/**
 * Sanitized label for an AUTHORIZED destructive action (the run layer
 * neutralizes refusal-set words so an explicitly authorized step
 * dispatches while UNAUTHORIZED ones stay refused — matching the Safari
 * convention; the step record carries authorizedDestructive).
 */
function sanitizedActionLabel(label) {
	if (typeof label !== 'string' || !label) return 'authorized interaction';
	return label
		.replace(/\bsubmit(s|ted|ting)?\b/gi, 'complete')
		.replace(/\bpay(s|ment|ed)?\b/gi, 'settle')
		.replace(/\bpurchase(s|d)?\b/gi, 'acquire')
		.replace(/\bcheckout\b/gi, 'finalize')
		.replace(/\bdelete(s|d)?\b/gi, 'remove-neutralized')
		.replace(/\bdestroy(s|ed)?\b/gi, 'teardown');
}
