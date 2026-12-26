import { PLAYER_PILOT_CASES } from '../../../public/qaPlayerPilotCases.js';
import { createQaModels } from '../models.js';
import { OPTIONAL_CASE_LIMIT } from './caseSelection.js';

const MAX_MS = 5000;
const MAX_OUTPUT = 256;
const reasons = {
	boundary: 'Checks boundary values',
	recovery: 'Checks recovery after an empty result',
	persistence: 'Checks whether state survives navigation',
	coverage: 'Adds a distinct check within the requested scope'
};

function validate(text, candidates) {
	if (text.length > 4096) return;
	let proposal;
	try { proposal = JSON.parse(text); } catch { return; }
	if (proposal?.version !== 1 || Object.keys(proposal).length !== 2 || !Array.isArray(proposal.ranked)
		|| !proposal.ranked.length || proposal.ranked.length > candidates.size) return;
	const remaining = new Map(candidates);
	const ranked = [];
	for (const item of proposal.ranked) {
		const candidate = remaining.get(item?.candidateId);
		if (!candidate || Object.keys(item).length !== 2 || typeof item.reason !== 'string'
			|| !Object.hasOwn(reasons, item.reason)) return;
		remaining.delete(item.candidateId);
		ranked.push({ ...candidate, reason: reasons[item.reason] });
	}
	return { ranked, order: [...ranked, ...remaining.values()].map(item => item.pilotId) };
}

// Only the reviewed definitions supply text. The browser, test record and launch
// message can contain user data, so none of their free text goes to this role.
function prompt(selection) {
	const checks = new Set(selection.requiredChecks);
	const definitions = PLAYER_PILOT_CASES.filter(def => def.checks.every(check => checks.has(check)));
	const scopedChecks = selection.requiredChecks.filter(check => ['navigation', 'forms', 'search', 'responsive'].includes(check));
	const cases = selection.candidates.map(({ pilotId }, index) => {
		const def = definitions.find(item => item.id === pilotId);
		return { candidateId: 'c' + (index + 1), feature: def.feature, title: def.title, expected: def.expected };
	});
	return [
		{ role: 'system', content: 'Rank optional QA cases for distinct coverage. Prefer boundary checks over routine recovery when both apply. Return only JSON {"version":1,"ranked":[{"candidateId":"c1","reason":"boundary"}]}. Use each supplied ID once. Choose reason from boundary, recovery, persistence, coverage. No actions or extra fields.' },
		{ role: 'user', content: JSON.stringify({ checks: scopedChecks, cases }) }
	];
}

// The caller checkpoints the claim before starting the request. A resumed run
// with a claim never sends it again, even if the first response was lost.
export async function planOptionalCases({ mode = 'shadow', selection, previous, settings, deadline, signal, stopped, checkpoint, fetchImpl, onUsage }) {
	if (previous) return previous.status === 'pending' ? { ...previous, status: 'interrupted' } : previous;
	const { candidates } = selection;
	const reasoner = settings.reasoner;
	const result = {
		version: 1, mode, status: 'not_applicable', model: reasoner.model,
		candidateCount: candidates.length, rules: candidates.map(item => ({ ...item })),
		calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0
	};
	if (selection.status !== 'selected' || !candidates.length || candidates.length > OPTIONAL_CASE_LIMIT) return result;
	if (!reasoner.enabled) return { ...result, status: 'unavailable' };
	if (stopped()) return { ...result, status: 'cancelled' };
	if (reasoner.maxCalls < 2 || reasoner.maxTokens < 2048 || deadline() <= Date.now()) {
		return { ...result, status: 'insufficient_budget' };
	}
	if (!await checkpoint({ ...result, status: 'pending' }).catch(() => false)) return { ...result, status: 'checkpoint_failed' };
	if (stopped()) return { ...result, status: 'cancelled' };
	const limit = Math.min(MAX_MS, reasoner.timeoutMs, deadline() - Date.now());
	if (limit <= 0) return { ...result, status: 'insufficient_budget' };
	const started = performance.now();
	const timeout = new AbortController();
	const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
	const models = createQaModels({
		settings: { ...settings, reasoner: { ...reasoner, vision: false, disableThinking: true, reasoningEffort: 'none', maxCalls: 1, timeoutMs: limit },
			jev: { ...settings.jev, enabled: false } },
		fetchImpl, onUsage,
		onCall: () => {
			result.calls++;
			return ({ inputTokens, outputTokens, failure }) => {
				result.inputTokens = inputTokens ?? 0;
				result.outputTokens = outputTokens ?? 0;
				if (failure === 'Response limit reached' || /^HTTP \d{3}$/.test(failure)) result.failure = failure;
			};
		}
	});
	const ids = new Map(candidates.map((item, index) => ['c' + (index + 1), item]));
	const interrupted = () => stopped() ? 'cancelled' : 'timeout';
	let abort;
	// A stalled transport may have no active handles of its own.
	const timer = setTimeout(() => timeout.abort(new DOMException('The planner request reached its deadline.', 'TimeoutError')), limit);
	try {
		const cancelled = new Promise(resolve => {
			abort = () => resolve(undefined);
			requestSignal.addEventListener('abort', abort, { once: true });
		});
		const response = await Promise.race([cancelled, models.chat(prompt(selection), {
			purpose: mode + ' planning', temperature: 0, maxTokens: MAX_OUTPUT,
			singleAttempt: true, requireComplete: true, signal: requestSignal
		})]);
		if (stopped() || requestSignal.aborted || performance.now() - started >= limit) result.status = interrupted();
		else if (!response) result.status = result.failure === 'Response limit reached' ? 'truncated' : 'unavailable';
		else {
			const proposal = !response.toolCalls.length && validate(response.text, ids);
			result.status = proposal ? 'ranked' : 'invalid';
			if (proposal) Object.assign(result, proposal);
		}
	} catch {
		result.status = requestSignal.aborted ? interrupted() : 'unavailable';
	} finally {
		clearTimeout(timer);
		requestSignal.removeEventListener('abort', abort);
		result.durationMs = Math.round(performance.now() - started);
	}
	return { ...result };
}
