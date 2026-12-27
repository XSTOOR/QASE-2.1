/**
 * Model access for the QA engine.
 *
 * Two optional models assist the deterministic engine:
 *   - the reasoner (an OpenAI-compatible chat model, Opus by default) explores
 *     user flows, reviews screenshots and writes fix prompts;
 *   - JEV (TypeSafe Decisions) verifies candidate defects and grades severity.
 *
 * Neither model is required. Every call is bounded by a timeout, a retry
 * budget and a per-run token/call budget. A failure is recorded and the
 * engine keeps going with what it has, so a model outage can never stop a run.
 */
import { prepareJevRequest, JEV_ENDPOINT, JEV_MODEL } from '../jevClient.js';
import { getConfig } from '../config.js';

export const DEFAULT_REASONER_MODEL = 'drytis/claude-opus-4.7';
export const DEFAULT_REASONER_BASE_URL = 'https://llm.drytis.ai/v1';

const positive = (value, fallback, max) => {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? Math.min(max, Math.floor(number)) : fallback;
};

function safeConfig() {
	try { return getConfig() ?? {}; } catch { return {}; }
}

/** Resolves model settings from the environment and saved configuration. */
export function qaModelSettings(env = process.env, config = safeConfig()) {
	const sharedKey = String(config.apiKey || env.QASE_API_KEY || '').trim();
	const reasonerKey = String(env.QASE_REASONER_API_KEY || sharedKey).trim();
	const jevKey = String(env.JEV_API_KEY || sharedKey).trim();
	return {
		reasoner: {
			enabled: env.QASE_QA_REASONER !== 'false' && Boolean(reasonerKey),
			model: env.QASE_REASONER_MODEL || DEFAULT_REASONER_MODEL,
			baseUrl: String(env.QASE_REASONER_BASE_URL || DEFAULT_REASONER_BASE_URL).replace(/\/+$/, ''),
			apiKey: reasonerKey,
			timeoutMs: positive(env.QASE_REASONER_TIMEOUT_MS, 120000, 300000),
			maxCalls: positive(env.QASE_QA_REASONER_CALLS, 300, 1000),
			maxTokens: positive(env.QASE_QA_REASONER_TOKENS, 3000000, 12000000),
			vision: env.QASE_REASONER_VISION !== 'false'
		},
		jev: {
			enabled: env.QASE_QA_JEV !== 'false' && Boolean(jevKey),
			model: JEV_MODEL,
			baseUrl: env.QASE_JEV_BASE_URL || JEV_ENDPOINT,
			apiKey: jevKey,
			timeoutMs: positive(env.QASE_JEV_TIMEOUT_MS, 45000, 120000),
			// JEV drives every exploration action, so the budget covers actions plus triage.
			maxCalls: positive(env.QASE_QA_JEV_CALLS, 600, 3000),
			// Calls kept back for verifying findings: actions never spend these.
			triageReserve: positive(env.QASE_QA_JEV_TRIAGE_RESERVE, 30, 200)
		},
		// Exploration driver: JEV chooses actions and the reasoner is the brain (default),
		// or the reasoner does everything ('reasoner').
		driver: env.QASE_QA_DRIVER === 'reasoner' ? 'reasoner' : 'jev',
		// A candidate issue becomes a finding when its verified probability reaches the
		// threshold; JEV verdicts in [band, threshold) get the brain's second opinion.
		threshold: unit(env.QASE_QA_JEV_THRESHOLD, 0.7),
		band: unit(env.QASE_QA_JEV_BAND, 0.5)
	};
}

function unit(value, fallback) {
	const number = Number(value);
	return value !== undefined && value !== '' && Number.isFinite(number) && number > 0 && number < 1 ? number : fallback;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
	signal?.throwIfAborted();
	const abort = () => { clearTimeout(timer); reject(signal.reason); };
	const timer = setTimeout(() => {
		signal?.removeEventListener('abort', abort);
		resolve();
	}, ms);
	signal?.addEventListener('abort', abort, { once: true });
});

function retryable(error) {
	const status = error?.httpStatus;
	return !status || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/** Extracts the first JSON value from model text (fenced or bare). */
export function parseModelJson(text) {
	if (typeof text !== 'string') return undefined;
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	for (const candidate of [fenced?.[1], text]) {
		if (!candidate) continue;
		const trimmed = candidate.trim();
		try { return JSON.parse(trimmed); } catch { /* try the outermost bracketed value */ }
		const start = trimmed.search(/[[{]/);
		if (start < 0) continue;
		const end = trimmed.lastIndexOf(trimmed[start] === '[' ? ']' : '}');
		if (end > start) {
			try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* not JSON */ }
		}
	}
	return undefined;
}

/**
 * Creates the per-run model layer. `state` is persisted run state; usage
 * survives restarts so budgets stay honest across a resume.
 */
export function createQaModels({ settings = qaModelSettings(), state = {}, fetchImpl = fetch, onUsage, onCall, log = () => {}, onOutage = () => {}, now = Date.now, reservedCalls = () => 0 } = {}) {
	state.reasoner ??= { model: settings.reasoner.model, calls: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
	state.jev ??= { model: settings.jev.model, calls: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
	state.reasoner.enabled = settings.reasoner.enabled;
	state.jev.enabled = settings.jev.enabled;
	// Consecutive failures open a circuit so a dead gateway costs seconds, not minutes.
	// The circuit is not permanent: after a cool-down (1 min, doubling to 8 min) one
	// call probes again, so a short gateway outage does not remove AI from the rest
	// of the run. onOutage reports when a model goes down and when it is back.
	const circuit = { reasoner: 0, jev: 0 };
	const outage = { reasoner: undefined, jev: undefined };
	const COOL_DOWN_MS = settings.outageCoolDownMs ?? 60_000;
	const closed = role => {
		if (circuit[role] < 3) return true;
		const down = outage[role];
		return Boolean(down) && now() - down.probeAt >= down.coolDown;
	};
	const opened = (role, error) => {
		if (circuit[role] < 3) return;
		const down = outage[role];
		if (!down) {
			outage[role] = { since: now(), probeAt: now(), coolDown: COOL_DOWN_MS, error: state[role].lastError, httpStatus: error?.httpStatus };
			state[role].outages = (state[role].outages ?? 0) + 1;
			onOutage({ role, down: true, error: state[role].lastError, httpStatus: error?.httpStatus, retryInMs: COOL_DOWN_MS });
		} else {
			down.probeAt = now();
			down.coolDown = Math.min(down.coolDown * 2, 8 * COOL_DOWN_MS);
		}
	};
	const recovered = role => {
		circuit[role] = 0;
		const down = outage[role];
		if (!down) return;
		outage[role] = undefined;
		onOutage({ role, down: false, downForMs: now() - down.since });
	};

	const reasonerAvailable = () => settings.reasoner.enabled && closed('reasoner') &&
		state.reasoner.calls < settings.reasoner.maxCalls - reservedCalls() &&
		state.reasoner.inputTokens + state.reasoner.outputTokens < settings.reasoner.maxTokens;
	const jevAvailable = () => settings.jev.enabled && closed('jev') && state.jev.calls < settings.jev.maxCalls;
	// Exploration actions stop before the triage reserve, so findings can always be verified.
	// A reserve larger than the whole call budget disables JEV actions before any call is
	// made: say so explicitly instead of letting the run report a misleading "budget reached".
	const jevActionsDisabled = () => settings.jev.maxCalls - (settings.jev.triageReserve ?? 0) <= 0;
	const jevActionsAvailable = () => jevAvailable() && state.jev.calls < settings.jev.maxCalls - (settings.jev.triageReserve ?? 0);

	async function reasonerRequest(body, signal) {
		const response = await fetchImpl(`${settings.reasoner.baseUrl}/chat/completions`, {
			method: 'POST',
			signal: AbortSignal.any([AbortSignal.timeout(settings.reasoner.timeoutMs), ...(signal ? [signal] : [])]),
			headers: { Authorization: `Bearer ${settings.reasoner.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
			body: JSON.stringify({ model: settings.reasoner.model, ...body })
		});
		if (!response.ok) {
			await response.body?.cancel?.();
			throw Object.assign(new Error(`Reasoner HTTP ${response.status}`), { httpStatus: response.status });
		}
		return response.json();
	}

	/**
	 * JEV transport. Unlike the strict SQA client, a missing usage receipt never
	 * discards valid answers: usage is recorded when present and each answer is
	 * validated individually, so one malformed answer drops only itself.
	 */
	async function jevRequest(context, questions, signal, recordUsage) {
		// The models' knowledge ends before today: without the date they call current dates "in the future".
		const body = prepareJevRequest(context && typeof context === 'object' && !Array.isArray(context) ? { today: todayIso(now()), ...context } : context, questions, { model: settings.jev.model });
		const response = await fetchImpl(settings.jev.baseUrl, {
			method: 'POST', redirect: 'error',
			signal: AbortSignal.any([AbortSignal.timeout(settings.jev.timeoutMs), ...(signal ? [signal] : [])]),
			headers: { Authorization: `Bearer ${settings.jev.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
			body
		});
		if (!response.ok) {
			await response.body?.cancel?.();
			throw Object.assign(new Error(`JEV HTTP ${response.status}`), { httpStatus: response.status });
		}
		const raw = await response.json();
		const inputTokens = Number(raw?.usage?.input_tokens) || 0;
		const outputTokens = Number(raw?.usage?.output_tokens) || 0;
		state.jev.inputTokens += inputTokens;
		state.jev.outputTokens += outputTokens;
		recordUsage({ inputTokens, outputTokens, usageReported: Boolean(raw?.usage) });
		onUsage?.({ model: settings.jev.model, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: !raw?.usage });
		const answers = {};
		for (const [id, question] of Object.entries(questions)) {
			const answer = raw?.answers?.[id];
			if (!answer || typeof answer !== 'object') continue;
			if (question.type === 'noul' && Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1) answers[id] = answer;
			else if (question.type === 'score' && Number.isFinite(answer.score)) answers[id] = answer;
			else if (question.type === 'choice' && Object.hasOwn(question.criteria, answer.choice)) answers[id] = answer;
		}
		return answers;
	}

	function recordFailure(role, error, purpose, attempt) {
		state[role].failures++;
		state[role].lastError = String(error?.message || error).slice(0, 300);
		// An explicit payment refusal needs no second or third failure to
		// confirm it. Back off only this role, retaining normal recovery.
		circuit[role] = error?.httpStatus === 402 ? 3 : circuit[role] + 1;
		opened(role, error);
		log(`${role === 'jev' ? 'JEV' : 'Reasoner'} ${purpose} attempt ${attempt + 1} failed: ${state[role].lastError}`);
	}

	return {
		state,
		reasonerModel: settings.reasoner.model,
		jevModel: settings.jev.model,
		reasonerAvailable,
		jevAvailable,
		jevActionsAvailable,
		jevActionsDisabled,
		/** A configuration-level reason JEV actions cannot run, for honest reports. */
		jevActionsReason: () => !settings.jev.enabled ? 'no JEV key configured'
			: jevActionsDisabled() ? `QASE_QA_JEV_TRIAGE_RESERVE (${settings.jev.triageReserve}) covers the whole JEV call budget (QASE_QA_JEV_CALLS=${settings.jev.maxCalls}); no calls remain for actions. Raise QASE_QA_JEV_CALLS or lower the reserve.`
			: state.jev.lastError ?? 'JEV action budget reached',
		driver: settings.driver ?? 'jev',
		/** True while a model is down but will be retried (not out of budget, not unconfigured). */
		temporarilyDown: role => Boolean(outage[role]),
		threshold: settings.threshold ?? 0.7,
		band: settings.band ?? 0.5,
		// Vision is used only after the run's self-check proved the model reads images (visionOk).
		visionAvailable: () => reasonerAvailable() && settings.reasoner.vision && state.reasoner.visionOk !== false,

		/** One chat completion: { message, text, toolCalls } or undefined. */
		async chat(messages, { tools, maxTokens = 4096, temperature = 0.2, signal, purpose = 'chat', singleAttempt = false, requireComplete = false, callLimit = Infinity, onResponseLimit } = {}) {
			messages = withToday(messages, now());
			// callLimit is the hard stage budget: a transient retry cannot spend
			// the next stage's calls (b23a070 contract, dropped by the merge).
			for (let attempt = 0; attempt < 3 && reasonerAvailable() && state.reasoner.calls < callLimit; attempt++) {
				signal?.throwIfAborted();
				state.reasoner.calls++;
				const finish = onCall?.({ role: 'reasoner', model: settings.reasoner.model, purpose, attempt: attempt + 1 });
				let metrics, failure;
				try {
					const body = await reasonerRequest({
						messages, max_tokens: maxTokens, temperature,
						...(settings.reasoner.disableThinking ? { thinking: { type: 'disabled' } } : {}),
						...(settings.reasoner.reasoningEffort ? { reasoning_effort: settings.reasoner.reasoningEffort } : {}),
						...(tools?.length ? { tools, tool_choice: 'auto' } : {})
					}, signal);
					const usage = body?.usage ?? {};
					const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
					const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
					state.reasoner.inputTokens += inputTokens;
					state.reasoner.outputTokens += outputTokens;
					metrics = { inputTokens, outputTokens, usageReported: Boolean(body?.usage) };
					onUsage?.({ model: settings.reasoner.model, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: !usage.prompt_tokens && !usage.input_tokens });
					recovered('reasoner');
					const choice = body?.choices?.[0];
					// Charge even an incomplete reply, but never extract a verdict
					// from an interrupted completion or a provider refusal.
					if (requireComplete && (choice?.message?.refusal || (choice?.finish_reason != null && choice.finish_reason !== 'stop'))) {
						if (choice?.finish_reason === 'length') {
							failure = 'Response limit reached';
							if (!choice.message?.refusal) onResponseLimit?.();
						}
						return undefined;
					}
					const message = choice?.message ?? {};
					const text = typeof message.content === 'string' ? message.content
						: Array.isArray(message.content) ? message.content.map(part => part?.text ?? '').join('') : '';
					return { message, text, toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [] };
				} catch (error) {
					failure = signal?.aborted ? 'aborted' : error?.httpStatus ? `HTTP ${error.httpStatus}` : error?.name ?? 'Error';
					if (signal?.aborted) throw signal.reason;
					recordFailure('reasoner', error, purpose, attempt);
					if (singleAttempt || !retryable(error) || state.reasoner.calls >= callLimit || !reasonerAvailable() || attempt === 2) return undefined;
				} finally {
					finish?.({ ...metrics, failure });
				}
				await sleep(1500 * 2 ** attempt, signal);
			}
			return undefined;
		},

		/** Chat expecting JSON; returns the parsed value or undefined. */
		async json(messages, options = {}) {
			const result = await this.chat(messages, options);
			return result ? parseModelJson(result.text) : undefined;
		},

		/** JEV decisions; returns an answers object or undefined. */
		async decide(context, questions, { signal, purpose, singleAttempt = false, reserveForTriage = purpose === 'action' } = {}) {
			const available = reserveForTriage ? jevActionsAvailable : jevAvailable;
			for (let attempt = 0; attempt < 2 && available(); attempt++) {
				signal?.throwIfAborted();
				state.jev.calls++;
				const finish = onCall?.({ role: 'jev', model: settings.jev.model, purpose: purpose ?? 'decision', attempt: attempt + 1 });
				let metrics, failure;
				try {
					const answers = await jevRequest(context, questions, signal, receipt => { metrics = receipt; });
					recovered('jev');
					return answers;
				} catch (error) {
					failure = signal?.aborted ? 'aborted' : error?.httpStatus ? `HTTP ${error.httpStatus}` : error?.name ?? 'Error';
					if (signal?.aborted) throw signal.reason;
					recordFailure('jev', error, purpose ?? 'decision', attempt);
					if (singleAttempt || !retryable(error) || !available() || attempt === 1) return undefined;
				} finally {
					finish?.({ ...metrics, failure });
				}
				await sleep(2000, signal);
			}
			return undefined;
		}
	};
}


/** Today as YYYY-MM-DD (UTC). */
export function todayIso(at = Date.now()) {
	return new Date(at).toISOString().slice(0, 10);
}

/**
 * Tells the model today's date, first thing in the system message. Its training
 * ends before today, so without this it reads current dates (a policy "Last
 * updated" this year) as "in the future" and reports them as defects.
 */
export function withToday(messages, at = Date.now()) {
	if (!Array.isArray(messages)) return messages;
	const line = `Today's date is ${todayIso(at)} (${new Date(at).toUTCString().slice(0, 16)}). Judge every date on the page against today, not against your training data: a date on or before today is not in the future.`;
	if (messages.some(message => typeof message?.content === 'string' && message.content.startsWith("Today's date is "))) return messages;
	// Calls without instructions (the vision self-check) judge no page content: leave them as they are.
	const index = messages.findIndex(message => message?.role === 'system');
	if (index < 0) return messages;
	const system = messages[index];
	const content = typeof system.content === 'string' ? `${line}\n\n${system.content}` : Array.isArray(system.content) ? [{ type: 'text', text: line }, ...system.content] : line;
	return messages.map((message, i) => i === index ? { ...message, content } : message);
}
