import { PublicInputError } from '../publicErrors.js';
import { sanitizeErrorDetail } from '../errorSanitizer.js';
import { preflightQaRuntime } from '../reviewRuntime.js';
import { createQaState } from './engine.js';
import { reportReply, retryChildId, retrySpec } from './reportChat.js';

const deliveryId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export async function completedQaMessage({session, text, requestId, scenarioId, pending, ...services}) {
	if (requestId !== undefined && (typeof requestId !== 'string' || !deliveryId.test(requestId))) {
		throw new PublicInputError('The chat request ID must be a UUID.', 400);
	}
	const active = pending.get(session.id);
	if (active) {
		if (requestId && active.requestId === requestId && active.text === text && active.scenarioId === scenarioId) return active.result;
		throw new PublicInputError('A follow-up is being processed for this run.', 409);
	}
	const result = processMessage(session, text, scenarioId, requestId, services);
	pending.set(session.id, {requestId, text, scenarioId, result});
	try { return await result; } finally { pending.delete(session.id); }
}

async function processMessage(parent, text, scenarioId, requestId, {runs, agent, resolveEnvironment, admit, startTurn, ownerUserId}) {
	const childId = requestId && retryChildId(parent.id, requestId);
	if (childId) {
		const existing = await runs.get(childId);
		if (existing) {
			const followUp = existing.hybrid?.followUp;
			if (followUp?.parentId !== parent.id || (scenarioId && scenarioId !== followUp.scenario.id)) {
				throw new PublicInputError('This delivery is already associated with another operation.', 409);
			}
			return {ok:true, followUpId:existing.id};
		}
		// A deleted child must not be silently recreated by replaying its POST.
		if (parent.messages.some(m => m.qaLinkedRunId === childId)) throw new PublicInputError('The saved retry is no longer available.', 410);
	}
	const reply = reportReply(parent, text, scenarioId);
	if (reply.retry && !requestId) throw new PublicInputError('A fresh retry needs a request ID. Refresh the chat and use Run again.', 400);
	await runs.addMessage(parent, {role:'user', text});
	const answer = (message, extra) => runs.addMessage(parent, {role:'agent', kind:'qa-step', text:message, qaScenarioId:reply.scenarioId, ...extra});
	if (reply.openPrevious) {
		const prior = parent.messages.findLast(m => m.qaScenarioId === reply.scenarioId && m.qaLinkedRunId && ['agent','assistant'].includes(m.role));
		if (prior && await runs.get(prior.qaLinkedRunId)) {
			await answer('Latest saved retry for this check', {qaLinkedRunId:prior.qaLinkedRunId});
			return {ok:true, followUpId:prior.qaLinkedRunId, openPrevious:true};
		}
		await answer('There is no saved retry available for this check.');
		return {ok:true};
	}
	if (!reply.retry) {
		await answer(reply.text);
		return {ok:true};
	}
	const spec = retrySpec(parent, reply.scenarioId);
	if (!spec) {
		await answer('This check requires a separately authorized or newly configured run. Open the QA launcher to choose its scope.');
		return {ok:true};
	}
	const current = await resolveEnvironment(parent.environmentId);
	const environment = parent.environmentSnapshot ?? current;
	const engine = await preflightQaRuntime({environment, engine:parent.engine});
	await admit();
	const child = await runs.create('Retry · ' + spec.scenario.title, {
		id:childId, mode:'qa', targetUrl:spec.start, device:parent.device, deviceLandscape:parent.deviceLandscape, engine,
		environmentId:parent.environmentId, environmentSnapshot:environment, ownerUserId:ownerUserId ?? parent.ownerUserId,
		qaExecutionMode:'hybrid', scopeSelection:spec.scopes, selectedTests:spec.selectedTests
	});
	try {
		child.targetUrl = spec.start;
		child.hybrid = createQaState({accessMode:spec.accessMode, launchProfile:parent.hybrid.launchProfile});
		child.hybrid.followUp = {parentId:parent.id, scenario:spec.scenario, viewports:parent.hybrid.plan.launch?.viewports ?? parent.hybrid.plan.viewports};
		await runs.commit(child, 'session', {});
		await runs.addMessage(child, {role:'agent', kind:'qa-step', qaLinkedRunId:parent.id, text:'Retrying one saved check: ' + spec.scenario.title});
		await answer('Retry for ' + spec.scenario.title, {qaLinkedRunId:child.id});
		await agent.ensureRuntime(child);
		startTurn(child, {task:'Retry the selected read-only check.'});
	} catch (error) {
		await runs.setStatus(child, 'error', sanitizeErrorDetail(error));
		throw error;
	}
	return {ok:true, followUpId:child.id};
}
