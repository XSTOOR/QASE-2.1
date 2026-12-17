/**
 * Snapshot monitor bridge into QA/SQA/Founder run modes (Phase 4.5).
 *
 * Non-invasive wiring: the bridge attaches to EXISTING seams only —
 * the run-start capture piggybacks on the first openPage, per-action
 * captures ride the explorer's onStep hook, and navigation captures
 * follow browser.goto. It never replaces a seam, never creates
 * findings, never changes any test outcome. Config-gated, default
 * OFF: with the option unset nothing below runs at all.
 *
 * Unexpected changes surface as OBSERVATIONS (evidence-bundle style
 * records via runStore.commit) — not findings, not failures. A
 * change already covered by an existing finding is referenced, not
 * duplicated.
 */
import { createCdpManager } from './cdp.js';
import { runDomSnapshotMonitor } from './snapshotEngine.js';
import { settleDom } from './settle.js';
import { installSpaWatch, readSpaWatch } from '../dynamic/spa.js';

/**
 * Phase 05.1 additions to the trigger catalogue:
 *   - 'before-action'    capture BEFORE an acting interaction executes
 *   - 'form-submit'      capture after form submission
 *   - 'readiness'        capture after the page's configured readiness/settle condition
 *   - 'dynamic-wait'     capture after a configurable wait for dynamic content
 *   - 'spa-route'        capture after an SPA route change (same-document)
 *   - 'end-of-run'       final capture at monitor teardown
 * The DEFAULT trigger set is unchanged (4 triggers) so runs without
 * explicit policy overrides keep byte-identical behavior.
 */
export const PHASE05_TRIGGERS = Object.freeze([
	'before-action',
	'form-submit',
	'readiness',
	'dynamic-wait',
	'spa-route',
	'end-of-run',
]);

export const DEFAULT_BRIDGE_POLICY = Object.freeze({
	captureTriggers: Object.freeze(['initial', 'after-navigation', 'after-action', 'checkpoint']),
	toolTriggers: Object.freeze(['click', 'type', 'select', 'navigate', 'press']),
	observationInterval: 1, // surface unexpected changes after every diff
	maxObservations: 200,
	// Phase 05.1: quiet window for readiness/dynamic-wait settles (settleDom).
	dynamicWaitQuietMs: 300,
});

/** Explorer tool name → snapshot action label. */
const TOOL_ACTIONS = Object.freeze({
	click: 'click',
	type: 'type',
	select: 'select',
	navigate: 'navigation',
	press: 'key press',
});

function isSameOrigin(current, target) {
	try { return new URL(current).origin === new URL(target).origin; } catch { return false; }
}

/**
 * Creates the monitor + bridge for one run. Returns null when
 * snapshots are not enabled — callers treat null as "no bridge",
 * and nothing else changes.
 *
 * @param {object} opts
 *   - enabled: the config gate (default false — must be opted in)
 *   - session, runStore, browser (the run's bridge)
 *   - repository: optional postgres repository
 *   - policy: partial overrides
 *   - env: for option parsing only
 */
export function attachSnapshotMonitor({
	enabled = false,
	session,
	runStore,
	browser,
	repository = null,
	policy = {},
	env = process.env,
	// Phase 05.1: injectable settle for tests (defaults to settleDom).
	settle = settleDom,
}) {
	if (!enabled) return null;
	if (!session) throw Object.assign(new Error('The snapshot bridge needs the run session.'), { code: 'DOM_SNAPSHOT_BRIDGE_NO_SESSION' });
	if (!browser) throw Object.assign(new Error('The snapshot bridge needs the run browser bridge.'), { code: 'DOM_SNAPSHOT_BRIDGE_NO_BROWSER' });

	const cdp = createCdpManager({ bridge: browser });
	const effectivePolicy = { ...DEFAULT_BRIDGE_POLICY, ...policy };
	const monitor = runDomSnapshotMonitor({
		session,
		runStore,
		repository,
		bridge: browser,
		cdp,
		getPage: () => state.lastPage,
		policy: { captureTriggers: effectivePolicy.captureTriggers },
	});
	const state = {
		started: false,
		navigations: 0,
		actions: 0,
		beforeActions: 0,
		formSubmissions: 0,
		spaRoutes: 0,
		dynamicWaits: 0,
		observations: [],
		observationKeys: new Set(), // within-run dedup
		lastPage: null,
		disposed: false,
	};

	const activePage = () => state.lastPage;

	/** Run-start: capture the baseline on the first page the run opens. */
	async function captureInitial({ page, testStep } = {}) {
		state.lastPage = page ?? state.lastPage;
		if (!activePage()) return { status: 'skipped', reason: 'no page open yet' };
		state.started = true;
		return monitor.captureInitial({ testStep: testStep ?? 'initial load' });
	}

	/** Navigation seam: called after the run navigates. */
	async function captureAfterNavigation({ page, url, testStep } = {}) {
		state.lastPage = page ?? state.lastPage;
		state.navigations++;
		if (!activePage()) return { status: 'skipped', reason: 'no page open' };
		return monitor.captureAfterAction({
			action: 'navigation',
			testStep: testStep ?? `after navigation ${state.navigations}`,
			reason: `navigation to ${String(url ?? activePage().url?.() ?? 'unknown').slice(0, 200)}`,
		});
	}

	/**
	 * Action seam: the explorer's onStep shape ({name, args, url}).
	 * Non-acting tools (scroll/look/back) are filtered out.
	 * Phase 05.1: when the spa-route trigger is enabled, the Phase 8 SPA
	 * watch (same-document route changes) is drained after acting steps;
	 * detected SPA route changes fire captureAfterSpaRoute.
	 */
	async function captureAfterStep(step) {
		if (!step || !effectivePolicy.toolTriggers.includes(step.name)) return { status: 'skipped', reason: `tool ${step?.name} not a capture trigger` };
		state.actions++;
		const page = activePage();
		if (!page) return { status: 'skipped', reason: 'no page open' };
		if (step.name === 'navigate') {
			return monitor.captureAfterAction({
				action: 'navigation',
				testStep: `after navigation ${state.navigations + 1}`,
				reason: `navigated to ${String(step.args?.url ?? '').slice(0, 200)}`,
			});
		}
		const result = monitor.captureAfterAction({
			action: TOOL_ACTIONS[step.name] ?? step.name,
			testStep: step.testStep ?? `after ${TOOL_ACTIONS[step.name] ?? step.name} ${state.actions}`,
			reason: `after action: ${step.name}`,
		});
		if (effectivePolicy.captureTriggers.includes('spa-route')) {
			// Fire-and-forget: SPA drain must never block the step contract.
			void drainSpaWatch().catch(() => {});
		}
		return result;
	}

	/**
	 * Phase 05.1 — install (idempotent, self-contained, __qase-prefixed) and
	 * drain the Phase 8 SPA watch on the active page. Each same-document
	 * route change fires the spa-route checkpoint once.
	 */
	async function drainSpaWatch() {
		const page = activePage();
		if (!page || page.isClosed?.()) return { status: 'skipped', reason: 'no page open' };
		try {
			await installSpaWatch(page);
			const read = await readSpaWatch(page);
			if (!read || !Array.isArray(read.entries) || !read.entries.length) return { status: 'completed', navigations: 0 };
			let captured = 0;
			for (const entry of read.entries) {
				const kind = entry.signal === 'popstate' || entry.signal === 'pushState' ? 'spa-navigation' : entry.signal === 'replaceState' ? 'url-update' : 'hashchange';
				if (kind !== 'spa-navigation') continue; // full navigation and URL-only updates are handled by other triggers
				await captureAfterSpaRoute({ page, from: entry.from, to: entry.to });
				captured++;
			}
			return { status: 'completed', navigations: captured };
		} catch (error) {
			return { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) };
		}
	}

	/**
	 * Phase 05.1 — BEFORE the step executes. The explorer's onStep only
	 * fires AFTER dispatch, so before-action capture needs the engine to
	 * call this seam (engine.js wires it where the step is selected).
	 * Filters to the same acting tool list as captureAfterStep.
	 */
	async function captureBeforeStep(step) {
		if (state.disposed) return { status: 'skipped', reason: 'bridge disposed' };
		if (!step || !effectivePolicy.toolTriggers.includes(step.name)) return { status: 'skipped', reason: `tool ${step?.name} not a capture trigger` };
		if (!effectivePolicy.captureTriggers.includes('before-action')) return { status: 'skipped', reason: 'trigger before-action not in captureTriggers' };
		state.lastPage = step.page ?? state.lastPage;
		state.beforeActions++;
		const page = activePage();
		if (!page) return { status: 'skipped', reason: 'no page open' };
		const action = TOOL_ACTIONS[step.name] ?? step.name;
		return monitor.captureBeforeAction({
			action,
			testStep: step.testStep ?? `before ${action} ${state.beforeActions}`,
			reason: `before action: ${step.name}`,
		});
	}

	/**
	 * Phase 05.1 — after a form submission (from the functional action
	 * layer or the explorer's submit step). Not tied to a tool name:
	 * callers pass the form's target URL when known.
	 */
	async function captureAfterFormSubmit({ page, formUrl, testStep } = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'bridge disposed' };
		if (!effectivePolicy.captureTriggers.includes('form-submit')) return { status: 'skipped', reason: 'trigger form-submit not in captureTriggers' };
		state.lastPage = page ?? state.lastPage;
		state.formSubmissions++;
		if (!activePage()) return { status: 'skipped', reason: 'no page open' };
		return monitor.captureAfterAction({
			action: 'form-submit',
			testStep: testStep ?? `after form submission ${state.formSubmissions}`,
			reason: `form submission${formUrl ? ` (target ${String(formUrl).slice(0, 200)})` : ''}`,
			trigger: 'form-submit',
		});
	}

	/**
	 * Phase 05.1 — after an SPA route change (same-document navigation,
	 * no full load). Distinguished from captureAfterNavigation so diffs
	 * stay within one document identity.
	 */
	async function captureAfterSpaRoute({ page, from, to, testStep } = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'bridge disposed' };
		if (!effectivePolicy.captureTriggers.includes('spa-route')) return { status: 'skipped', reason: 'trigger spa-route not in captureTriggers' };
		state.lastPage = page ?? state.lastPage;
		state.spaRoutes++;
		if (!activePage()) return { status: 'skipped', reason: 'no page open' };
		return monitor.captureAfterAction({
			action: 'spa-route',
			testStep: testStep ?? `after SPA route change ${state.spaRoutes}`,
			reason: `SPA route change ${String(from ?? '').slice(0, 100)} → ${String(to ?? activePage().url?.()).slice(0, 100)}`,
			trigger: 'spa-route',
		});
	}

	/**
	 * Phase 05.1 — readiness checkpoint: settle the DOM, read
	 * document.readyState, then capture. Reuses settleDom (bounded
	 * MutationObserver quiet window, never a fixed sleep).
	 */
	async function captureReadiness({ page, testStep } = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'bridge disposed' };
		if (!effectivePolicy.captureTriggers.includes('readiness')) return { status: 'skipped', reason: 'trigger readiness not in captureTriggers' };
		state.lastPage = page ?? state.lastPage;
		const target = activePage();
		if (!target) return { status: 'skipped', reason: 'no page open' };
		const settled = await settle(target, { quietMs: effectivePolicy.dynamicWaitQuietMs }).catch(() => null);
		let readinessState = null;
		try { readinessState = (await target.evaluate(() => ({ readyState: document.readyState })))?.readyState ?? null; } catch { /* honest null */ }
		return monitor.captureAtCheckpoint({
			trigger: 'readiness',
			testStep: testStep ?? 'page ready',
			reason: `readiness: document ${readinessState ?? 'unknown'}, settled ${Boolean(settled?.settled)}`,
			readinessState,
		});
	}

	/**
	 * Phase 05.1 — dynamic-content wait checkpoint: settle then capture.
	 * Same bounded settle; the wait is the quiet window, not a sleep.
	 */
	async function captureAfterDynamicWait({ page, testStep } = {}) {
		if (state.disposed) return { status: 'skipped', reason: 'bridge disposed' };
		if (!effectivePolicy.captureTriggers.includes('dynamic-wait')) return { status: 'skipped', reason: 'trigger dynamic-wait not in captureTriggers' };
		state.lastPage = page ?? state.lastPage;
		const target = activePage();
		if (!target) return { status: 'skipped', reason: 'no page open' };
		state.dynamicWaits++;
		const settled = await settle(target, { quietMs: effectivePolicy.dynamicWaitQuietMs }).catch(() => null);
		return monitor.captureAfterAction({
			action: 'dynamic-wait',
			testStep: testStep ?? `after dynamic content wait ${state.dynamicWaits}`,
			reason: `dynamic wait: settled ${Boolean(settled?.settled)}, ${settled?.mutations ?? '?'} mutations, waited ${settled?.waitedMs ?? '?'}ms`,
			trigger: 'dynamic-wait',
		});
	}

	/**
	 * Unexpected-change observation surfacing. Records the diff's
	 * unexpected/uncertain entries as observation records — NEVER
	 * findings, NEVER failures. Deduped within the run by change
	 * identity; if the caller provides existingFindingKeys (sha256 of
	 * candidate titles per findings.js), a matching observation
	 * references the finding instead of duplicating it.
	 */
	async function surfaceObservations({ capture, scenarioId, existingFindingKeys = [] } = {}) {
		const diff = capture?.comparison?.diffReport;
		if (!diff || !Array.isArray(diff.changes)) return { added: 0 };
		const keys = new Set(existingFindingKeys);
		let added = 0;
		for (const change of diff.changes) {
			if (!['unexpected', 'uncertain'].includes(change.classification?.category)) continue;
			const key = [change.changeType, change.elementFingerprintHash ?? change.fingerprintHash ?? change.elementId ?? '', change.documentURL ?? ''].join('|');
			if (state.observationKeys.has(key)) continue;
			if (state.observations.length >= effectivePolicy.maxObservations) break;
			const referencedFinding = keys.has(key) || [...keys].some(fk => fk && fk.includes(key)) ? key : null;
			const observation = {
				observationId: `obs.${session.id}.${state.observations.length + 1}`,
				runId: session.runId ?? session.id,
				projectId: session.projectId,
				scenarioId: scenarioId ?? null,
				changeType: change.changeType,
				category: change.classification?.category ?? 'uncertain',
				elementFingerprintHash: change.elementFingerprintHash ?? change.fingerprintHash ?? null,
				documentURL: change.documentURL ?? capture?.pageUrl ?? null,
				summary: String(change.summary ?? change.description ?? `${change.changeType} change`).slice(0, 300),
				referencedFinding: referencedFinding ? { key: referencedFinding, note: 'Matches an existing finding; not duplicated.' } : null,
				testStep: capture?.testStep ?? null,
				timestamp: new Date().toISOString(),
			};
			state.observations.push(observation);
			state.observationKeys.add(key);
			added++;
			try {
				await runStore.commit(session, 'dom-snapshot-observation', { observation, checkpoint: false });
			} catch { /* observations are best effort */ }
		}
		return { added };
	}

	/** Explicit checkpoint (scenario boundaries). */
	async function captureCheckpoint({ page, scenarioId, testStep } = {}) {
		state.lastPage = page ?? state.lastPage;
		if (!activePage()) return { status: 'skipped', reason: 'no page open' };
		const capture = await monitor.captureCheckpoint({ testStep: testStep ?? `checkpoint ${scenarioId ?? ''}`.trim(), reason: 'explicit checkpoint' });
		const surfaced = await surfaceObservations({ capture, scenarioId });
		return { ...capture, observations: surfaced };
	}

	function stats() {
		return Object.freeze({
			enabled: true,
			monitor: monitor.stats(),
			started: state.started,
			navigations: state.navigations,
			actions: state.actions,
			beforeActions: state.beforeActions,
			formSubmissions: state.formSubmissions,
			spaRoutes: state.spaRoutes,
			dynamicWaits: state.dynamicWaits,
			observations: state.observations.length,
		});
	}

	/**
	 * Run teardown (Phase 05.1): when the end-of-run trigger is enabled,
	 * capture the final page state BEFORE disposing the monitor + CDP.
	 * Failures are swallowed (the run is already ending); the capture's
	 * own failed-record path records them. Idempotent.
	 */
	async function dispose() {
		if (state.disposed) return;
		// Phase 05.1: end-of-run capture fires BEFORE state.disposed is set so
		// the monitor's capture() still runs (it checks its own disposed flag,
		// not this one — but the seam methods also check this flag).
		if (effectivePolicy.captureTriggers.includes('end-of-run') && activePage() && !activePage().isClosed?.()) {
			try {
				await monitor.captureEndOfRun({ testStep: 'end of run', reason: 'final state at end of test execution' });
			} catch { /* the run is ending; never let teardown throw */ }
		}
		state.disposed = true;
		try { await cdp.dispose(); } catch { /* already gone */ }
		monitor.dispose();
	}

	return Object.freeze({
		captureInitial,
		captureAfterNavigation,
		captureAfterStep,
		captureBeforeStep,
		captureAfterFormSubmit,
		captureAfterSpaRoute,
		captureReadiness,
		captureAfterDynamicWait,
		captureCheckpoint,
		surfaceObservations,
		stats,
		dispose,
		monitor,
	});
}
