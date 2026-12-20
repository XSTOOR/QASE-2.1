import { redact } from '../../secrets.js';
import { createQaModels, qaModelSettings } from '../models.js';

const PLAYER_REASONER_MODEL = 'z-ai/glm-5.2';

export function playerModelSettings(env = process.env) {
	return qaModelSettings({ ...env, QASE_REASONER_MODEL: env.QASE_REASONER_MODEL || PLAYER_REASONER_MODEL });
}

function containsImageInput(value) {
	if (typeof value === 'string') return /\bdata:image\/[a-z\d.+-]+[;,]/i.test(value);
	if (!value || typeof value !== 'object') return false;
	return ArrayBuffer.isView(value) || Object.hasOwn(value, 'image_url') || value.type === 'input_image'
		|| Object.values(value).some(containsImageInput);
}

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
	const screenshotReviewReason = transport.reasonerModel === PLAYER_REASONER_MODEL
		? 'GLM-5.2 accepts text only.'
		: 'Image input has not been verified for the configured reasoning model.';
	function forPhase(review) {
		const jevAvailable = () => !jevUnavailable && finalReview === review &&
			(review ? transport.jevAvailable() : transport.jevActionsAvailable());
		async function decide(context, questions, opts) {
			if (!jevAvailable() || containsImageInput(context) || containsImageInput(questions)) return undefined;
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
			// Neither player transport is qualified for screenshot review.
			visionAvailable: () => false,
			screenshotReviewReason,
			async chat(messages, opts) {
				if (!review || !reasonerAvailable() || containsImageInput(messages)) return undefined;
				const answer = await transport.chat(redact(sessionId, messages), { ...opts, singleAttempt: true, requireComplete: true });
				if (!answer) reasonerUnavailable = true;
				return answer;
			},
			decide
		};
	}
	return { execution: forPhase(false), beginFinalReview() { finalReview = true; return forPhase(true); } };
}
