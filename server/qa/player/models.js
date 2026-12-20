import { redact } from '../../secrets.js';
import { createQaModels } from '../models.js';

// This boundary is shared by all player tools, including the legacy explorer.
// Tool code cannot enable the reasoner. Only the player can open final review.
export function createPlayerModels({ sessionId, phase, trace, ...options }) {
	let finalReview = false;
	let jevUnavailable = false;
	let reasonerUnavailable = false;
	const transport = createQaModels({
		...options,
		onCall(call) {
			const started = performance.now();
			const entry = { ...call, stage: phase() };
			trace.push(entry);
			return result => Object.assign(entry, {
				...result, durationMs: Math.round(performance.now() - started)
			});
		}
	});
	const reasonerAvailable = () => finalReview && !reasonerUnavailable && transport.reasonerAvailable();
	function forPhase(review) {
		const jevAvailable = () => !jevUnavailable && finalReview === review &&
			(review ? transport.jevAvailable() : transport.jevActionsAvailable());
		async function decide(context, questions, opts) {
			if (!jevAvailable()) return undefined;
			const answers = await transport.decide(redact(sessionId, context), redact(sessionId, questions), {
				...opts, singleAttempt: true, reserveForTriage: !review
			});
			if (!answers || !Object.keys(answers).length) {
				jevUnavailable = true;
				transport.state.jev.lastError ??= 'No usable decisions returned';
			}
			return answers;
		}
		return {
			...transport,
			driver: 'jev',
			reasonerAvailable: () => review && reasonerAvailable(),
			jevAvailable,
			jevActionsAvailable: () => !review && jevAvailable(),
			// The TypeSafe Decisions wire protocol exposes text decisions only.
			visionAvailable: () => false,
			async chat(messages, opts) {
				if (!review || !reasonerAvailable()) return undefined;
				const answer = await transport.chat(redact(sessionId, messages), { ...opts, singleAttempt: true, requireComplete: true });
				if (!answer) reasonerUnavailable = true;
				return answer;
			},
			decide
		};
	}
	return { execution: forPhase(false), beginFinalReview() { finalReview = true; return forPhase(true); } };
}
