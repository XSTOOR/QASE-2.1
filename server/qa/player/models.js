import { redact } from '../../secrets.js';
import { createQaModels, qaModelSettings } from '../models.js';

const PLAYER_REASONER_MODEL = 'z-ai/glm-5.2';

export function playerModelSettings(env = process.env) {
	const settings = qaModelSettings({ ...env, QASE_REASONER_MODEL: env.QASE_REASONER_MODEL || PLAYER_REASONER_MODEL });
	const reviewer = env.QASE_PLAYER_VISION_MODEL?.trim();
	if (settings.reasoner.enabled && settings.reasoner.vision && reviewer && reviewer !== settings.reasoner.model && reviewer !== settings.jev.model) {
		settings.visionModel = reviewer;
	}
	return settings;
}

function containsImageInput(value) {
	if (typeof value === 'string') return /\bdata:image\/[a-z\d.+-]+[;,]/i.test(value);
	if (!value || typeof value !== 'object') return false;
	return ArrayBuffer.isView(value) || Object.hasOwn(value, 'image_url') || value.type === 'input_image'
		|| Object.values(value).some(containsImageInput);
}

// This boundary is shared by all player tools, including the legacy explorer.
// Tool code cannot enable the reasoner. Only the player can open final review.
export function createPlayerModels({ sessionId, phase, trace, navigationRemaining = () => 0, ownerJourney = false, ...options }) {
	let finalReview = false;
	let jevUnavailable = false;
	let reasonerUnavailable = false;
	let findingReviewExhausted = false;
	function onCall(call) {
		const started = performance.now();
		const entry = { ...call, stage: phase() };
		trace.push(entry);
		return result => Object.assign(entry, {
			...result, durationMs: Math.round(performance.now() - started)
		});
	}
	const { settings = playerModelSettings() } = options;
	const budget = settings.reasoner;
	const actionBudget = Math.max(0, settings.jev.maxCalls - (settings.jev.triageReserve ?? 0));
	const journeyReserve = ownerJourney ? Math.min(30, Math.max(1, Math.floor(actionBudget / 4))) : 0;
	// The transports have separate failure circuits and usage records, but
	// share one review budget. Leave a call for the final text report.
	const remaining = other => ({
		...budget,
		get maxTokens() { return budget.maxTokens - (other()?.inputTokens ?? 0) - (other()?.outputTokens ?? 0); }
	});
	let vision;
	const textReview = remaining(() => vision?.state.reasoner);
	if (textReview.model === PLAYER_REASONER_MODEL) {
		// Structured review should spend its completion tokens on the verdict and report.
		textReview.disableThinking = true;
		textReview.reasoningEffort = 'none';
	}
	const transport = createQaModels({
		...options, onCall,
		settings: { ...settings, reasoner: textReview },
		reservedCalls: () => (vision?.state.reasoner.calls ?? 0) + Number(phase() === 'triage')
	});
	if (settings.visionModel && settings.visionModel !== budget.model && settings.visionModel !== settings.jev.model && budget.enabled && budget.vision) {
		const reasoner = remaining(() => transport.state.reasoner);
		reasoner.model = settings.visionModel;
		// Keep the response window for the short structured image transcription.
		reasoner.disableThinking = reasoner.model === 'z-ai/glm-4.6v';
		vision = createQaModels({
			settings: { ...settings, reasoner }, fetchImpl: options.fetchImpl, onUsage: options.onUsage,
			onCall: call => onCall({ ...call, role: 'vision' }),
			reservedCalls: () => transport.state.reasoner.calls + 1
		});
		transport.state.vision = vision.state.reasoner;
	}
	const reasonerAvailable = purpose => finalReview && !reasonerUnavailable
		&& (!findingReviewExhausted || purpose === 'report') && transport.reasonerAvailable();
	const screenshotReviewReason = transport.reasonerModel === PLAYER_REASONER_MODEL
		? 'GLM-5.2 accepts text only.'
		: 'Image input has not been verified for the configured reasoning model.';
	function forPhase(review) {
		const jevAvailable = purpose => {
			if (jevUnavailable || finalReview !== review) return false;
			if (review) return transport.jevAvailable();
			if (!transport.jevActionsAvailable()) return false;
			const pages = phase() === 'pages';
			const reserved = (pages || phase() === 'signin' || phase() === 'open' ? journeyReserve : 0)
				+ (pages && purpose === 'tool selection' ? navigationRemaining() : 0);
			return transport.state.jev.calls < actionBudget - reserved;
		};
		async function decide(context, questions, opts) {
			if (!jevAvailable(opts?.purpose) || containsImageInput(context) || containsImageInput(questions)) return undefined;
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
			reasonerAvailable: purpose => review && reasonerAvailable(purpose),
			jevAvailable,
			jevActionsAvailable: () => !review && jevAvailable(),
			// Neither text transport receives images, even during final review.
			visionAvailable: () => false,
			screenshotReviewReason,
			async chat(messages, opts) {
				if (!review || !reasonerAvailable(opts?.purpose) || containsImageInput(messages)) return undefined;
				let responseLimited = false;
				const answer = await transport.chat(redact(sessionId, messages), {
					...opts, singleAttempt: true, requireComplete: true,
					onResponseLimit: () => { responseLimited = true; }
				});
				if (responseLimited && opts?.purpose !== 'report') findingReviewExhausted = true;
				else if (!answer) reasonerUnavailable = true;
				return answer;
			},
			decide
		};
	}
	// Kept outside the objects passed to JEV, tools, and text triage.
	return {
		execution: forPhase(false),
		beginFinalReview() { finalReview = true; return forPhase(true); },
		vision: vision && {
			available: () => finalReview && vision.reasonerAvailable(),
			async read(bytes, instruction, purpose, signal) {
				if (!finalReview || !vision.reasonerAvailable()) return;
				const images = Array.isArray(bytes) ? bytes : [bytes];
				return vision.json([{ role: 'user', content: [
					{ type: 'text', text: instruction },
					...images.map(image => ({ type: 'image_url', image_url: { url: 'data:image/' + (image[0] === 0x89 ? 'png' : 'jpeg') + ';base64,' + image.toString('base64') } }))
				] }], { signal, purpose, temperature: 0, maxTokens: 2304, singleAttempt: true, requireComplete: true });
			}
		}
	};
}
