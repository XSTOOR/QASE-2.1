/**
 * DAE Part 14 dynamic layer (#24852): model-recommended tool discovery
 * behind the tool registry.
 *
 * #24686 bound REAL resolvers to the catalog, but `selectAndExecute` had
 * zero production callers — this module is the dynamic half: near the end
 * of a run, the reasoning model reviews what was covered and proposes
 * follow-up tool checks from the registry's catalog. Every recommendation
 * is dispatched ONLY through registry.selectAndExecute, so the REGISTRY
 * still performs permission / scope / operation / schema / limit
 * validation — untrusted model output is never executed directly and
 * never parameterizes a tool the catalog does not sanction.
 *
 * Honesty contract (matching the engine's patterns):
 *   - env-gated QASE_QA_TOOL_DISCOVERY === 'true' (default OFF);
 *   - the pass is best-effort: a model error never fails the run;
 *   - accounting adds up: requested == dispatched + rejected,
 *     dispatched == ok + failed;
 *   - rejections are recorded with the registry's code + reason and are
 *     NEVER retried (a rejected tool stays rejected for this pass);
 *   - the model sees only descriptive catalog data (toolId, name,
 *     operations, description) — no executable material, no resolver
 *     references.
 */
export const TOOL_DISCOVERY_VERSION = '1.0.0';

/** Default/rounded recommendation cap per pass — bounded, env-tunable. */
export function parseMaxRecommendations(env) {
	const raw = Number(env?.QASE_QA_TOOL_DISCOVERY_MAX);
	if (!Number.isFinite(raw)) return 6;
	return Math.min(12, Math.max(1, Math.floor(raw)));
}

function discoveryEnabled(env) {
	return env?.QASE_QA_TOOL_DISCOVERY === 'true';
}

/** Parse the model's reply into validated-shape recommendations. Tolerant: garbage → []. */
function parseRecommendations(reply) {
	const toolCall = Array.isArray(reply?.message?.tool_calls) ? reply.message.tool_calls[0] : null;
	if (!toolCall || toolCall?.function?.name !== 'propose_tools') return { items: [], parseFailed: !toolCall ? false : true };
	let parsed;
	try { parsed = JSON.parse(String(toolCall.function.arguments ?? '')); } catch { return { items: [], parseFailed: true }; }
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { items: [], parseFailed: true };
	const list = parsed.toolRecommendations;
	if (!Array.isArray(list)) return { items: [], parseFailed: true };
	const items = [];
	for (const entry of list) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		if (typeof entry.toolId !== 'string' || !entry.toolId) continue;
		const item = { toolId: entry.toolId, operation: entry.operation, input: entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input) ? entry.input : {} };
		if (typeof entry.reason === 'string' && entry.reason) item.reason = entry.reason.slice(0, 300);
		items.push(item);
	}
	return { items, parseFailed: false };
}

/** Stable identity for dedupe within a pass. */
function recommendationKey(item) {
	return `${item.toolId}|${String(item.operation)}|${JSON.stringify(item.input)}`;
}

/**
 * Run one discovery pass.
 *
 * @param {object} args
 * @param {object} args.registry        tool registry (selectAndExecute, catalog)
 * @param {object} args.models          per-run model layer (models.chat)
 * @param {object} args.env             run env (QASE_QA_TOOL_DISCOVERY)
 * @param {string} [args.targetUrl]     run target URL (site-tool scope)
 * @param {object} [args.page]          live Playwright page (page-tool scope)
 * @param {Array<string>} args.permissions permission grant for this pass
 * @param {object} [args.session]       run session (ZAP/DB resolvers read it)
 * @param {AbortSignal} [args.signal]   run cancellation signal
 * @param {number} [args.maxRecommendations] overrides the env cap
 * @returns {Promise<object>} honest accounting block
 */
export async function runToolDiscoveryPass({
	registry, models, env = process.env, targetUrl = null, page = null,
	permissions = [], session = null, signal = null, logger = console,
	maxRecommendations = undefined
} = {}) {
	const disabled = {
		version: TOOL_DISCOVERY_VERSION, enabled: false, modelAvailable: false,
		requested: 0, dispatched: 0, ok: 0, failed: 0, rejected: [], notes: []
	};
	if (!discoveryEnabled(env)) return disabled;
	if (!registry || typeof registry.selectAndExecute !== 'function') {
		return { ...disabled, enabled: true, notes: ['tool registry unavailable — discovery pass skipped (honest)'] };
	}
	if (!models || typeof models.chat !== 'function') {
		return { ...disabled, enabled: true, notes: ['model layer unavailable — discovery pass skipped (honest)'] };
	}

	const outcome = {
		version: TOOL_DISCOVERY_VERSION, enabled: true, modelAvailable: false,
		requested: 0, dispatched: 0, ok: 0, failed: 0, rejected: [], results: [], notes: []
	};
	const cap = Math.max(
		1,
		Math.min(maxRecommendations ?? parseMaxRecommendations(env), 12)
	);

	// --- One model call: describe the catalog (descriptive only) + run summary.
	const catalog = registry.catalog?.() ?? { tools: [] };
	const catalogProjection = (catalog.tools ?? []).map(tool => ({
		toolId: tool.toolId, name: tool.name, operations: tool.operations,
		description: tool.description, scope: tool.scope
	}));
	let reply;
	try {
		reply = await models.chat([
			{ role: 'system', content: 'You are QASE\'s tool-discovery advisor. Review the run summary and the tool catalog and recommend up to the cap of follow-up tool checks worth running now. Reply ONLY via the propose_tools function.' },
			{ role: 'user', content: JSON.stringify({
				targetUrl: targetUrl ?? null,
				tools: catalogProjection,
				maxRecommendations: cap,
				runSummary: {
					testedAreas: 'run summary provided by the caller',
					covered: 'see run report',
					alreadyRun: 'engine-detected checks already executed this run'
				}
			}) }
		], { purpose: 'tool-discovery', maxTokens: 700, temperature: 0, signal });
	} catch (error) {
		logger.warn?.('[tool-discovery] model call failed (honest skip):', error?.message);
		outcome.notes.push(`reasoning model unavailable for tool discovery: ${String(error?.message ?? error).slice(0, 200)}`);
		return outcome;
	}
	outcome.modelAvailable = true;

	const { items, parseFailed } = parseRecommendations(reply);
	if (parseFailed) outcome.notes.push('model reply was not a parseable propose_tools payload — zero recommendations (honest).');
	if (!items.length) return outcome;

	// --- Dedupe + cap, then dispatch each through the registry.
	const seen = new Set();
	const queue = [];
	let dropped = 0;
	for (const item of items) {
		const key = recommendationKey(item);
		if (seen.has(key)) continue;
		seen.add(key);
		if (queue.length >= cap) { dropped += 1; continue; }
		queue.push(item);
	}
	if (dropped > 0) outcome.notes.push(`recommendation cap (${cap}) reached — ${dropped} extra proposal(s) dropped, never executed.`);
	outcome.requested = queue.length;

	for (const item of queue) {
		const result = await registry.selectAndExecute(item, {
			permissions,
			context: { page, targetUrl, session, signal },
			onValidation: null
		});
		if (result?.ok === true) {
			outcome.dispatched += 1;
			outcome.ok += 1;
			outcome.results.push({ toolId: item.toolId, operation: item.operation, status: 'ok' });
		} else if (result?.code === 'EXECUTION_FAILED') {
			outcome.dispatched += 1;
			outcome.failed += 1;
			outcome.results.push({ toolId: item.toolId, operation: item.operation, status: 'failed', reason: String(result?.message ?? 'execution failed').slice(0, 300) });
		} else {
			outcome.rejected.push({
				toolId: item.toolId,
				code: result?.code ?? 'UNKNOWN',
				reason: String(result?.message ?? result?.errors?.[0]?.message ?? 'rejected by registry validation').slice(0, 300)
			});
		}
	}
	return outcome;
}

export default runToolDiscoveryPass;
