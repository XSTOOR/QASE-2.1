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

export const DEFAULT_BRIDGE_POLICY = Object.freeze({
	captureTriggers: Object.freeze(['initial', 'after-navigation', 'after-action', 'checkpoint']),
	toolTriggers: Object.freeze(['click', 'type', 'select', 'navigate', 'press']),
	observationInterval: 1, // surface unexpected changes after every diff
	maxObservations: 200,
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
		observations: [],
		observationKeys: new Set(), // within-run dedup
		lastPage: null,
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
		return monitor.captureAfterAction({
			action: TOOL_ACTIONS[step.name] ?? step.name,
			testStep: step.testStep ?? `after ${TOOL_ACTIONS[step.name] ?? step.name} ${state.actions}`,
			reason: `after action: ${step.name}`,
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
			observations: state.observations.length,
		});
	}

	/** Run teardown: dispose monitor + CDP sessions (idempotent). */
	async function dispose() {
		try { await cdp.dispose(); } catch { /* already gone */ }
		monitor.dispose();
	}

	return Object.freeze({
		captureInitial,
		captureAfterNavigation,
		captureAfterStep,
		captureCheckpoint,
		surfaceObservations,
		stats,
		dispose,
		monitor,
	});
}
