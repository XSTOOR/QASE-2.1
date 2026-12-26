import { pilotCaseFor, runPilotCase } from './pilotCases.js';

// A proposal can only permute the current shortlist. A resumed run can have
// a different observation, view or revision even with the same case numbers.
export function assistedOrder(selection, planning) {
	const rules = selection.candidates;
	const fallback = { source: 'rules', queue: rules };
	if (planning?.mode !== 'assisted' || planning.status !== 'ranked' ||
		!Array.isArray(planning.order) || !Array.isArray(planning.rules) ||
		planning.order.length !== rules.length || planning.rules.length !== rules.length) return fallback;
	const byId = new Map(rules.map(item => [item.pilotId, item]));
	for (const saved of planning.rules) {
		const current = byId.get(saved?.pilotId);
		if (!current || Object.keys(current).some(key => current[key] !== saved[key])) return fallback;
	}
	const queue = planning.order.map(id => byId.get(id));
	if (queue.includes(undefined) || new Set(queue).size !== rules.length) return fallback;
	return { source: 'ai', queue };
}

// Called after the required journeys, suites and site checks. Only observed
// pages in the primary view may be reopened, in isolated read-only contexts.
export async function runAssistedCases({ session, runStore, observations, browser, view, deadline, stopped, signal, save, checkpoint }) {
	const state = session.hybrid;
	const selection = state.caseSelection;
	if (selection?.status !== 'selected' || !selection.candidates.length || state.planning?.mode !== 'assisted') return;
	const { source, queue } = assistedOrder(selection, state.planning);
	const results = state.optionalCases ??= [];
	state.planning.execution = { source, order: queue.map(item => item.pilotId), started: results.filter(item => item.view).map(item => item.pilotId) };
	const execution = state.planning.execution;
	const cutoff = Math.min(deadline(), Date.now() + 30_000);
	for (const binding of queue) {
		const prior = results.find(item => item.pilotId === binding.pilotId);
		if (prior) {
			if (['running', 'pending'].includes(prior.state)) {
				prior.state = 'inconclusive';
				prior.reason = 'The optional case was interrupted before it finished.';
			}
			continue;
		}
		const { caseNumber, pilotId, pageId, viewKey } = binding;
		const result = { id: 'case:' + caseNumber, caseNumber, pilotId, pageId, viewKey, optional: true,
			title: pilotId, steps: [], state: 'not_executed' };
		results.push(result);
		if (stopped() || Date.now() >= cutoff) {
			result.reason = 'The optional execution budget ended or the run was stopped.';
			continue;
		}
		const page = observations.find(item => item.pageId === pageId && item.viewKey === viewKey && item.public &&
			!item.blocked && item.status >= 200 && item.status < 300 && item.features.includes(binding.feature));
		const target = page?.url;
		if (!target || view.key !== viewKey || !browser.inScope(target) || new URL(target).search || new URL(target).hash ||
			new URL(target).origin !== new URL(session.targetUrl).origin || caseNumber === selection.requiredCase) {
			result.state = 'blocked';
			result.reason = 'The approved page or view is no longer available in scope.';
			continue;
		}
		const record = await runStore.testCases?.()?.get(caseNumber).catch(() => undefined);
		const pilot = record && pilotCaseFor(record);
		if (!pilot?.definition || pilot.result.caseNumber !== caseNumber || pilot.result.pilotId !== pilotId || pilot.result.recordRevision !== binding.recordRevision ||
			pilot.definition.revision !== binding.revision || pilot.definition.feature !== binding.feature) {
			result.state = 'blocked';
			result.reason = 'The approved case revision changed or is no longer available.';
			continue;
		}
		Object.assign(result, pilot.result);
		if (!await checkpoint()) {
			result.state = 'not_executed';
			result.reason = 'The optional case could not be checkpointed.';
			continue;
		}
		try {
			await runPilotCase({ pilot: { definition: pilot.definition, result }, runStore, session, launchPlan: state.launchPlan,
				browser, view, target, deadline: cutoff, stopped, signal, save, onStep: checkpoint });
			if (result.view) execution.started.push(pilotId);
		} catch {
			result.state = 'inconclusive';
			result.reason = 'The optional case could not finish.';
		}
		await checkpoint();
	}
}
