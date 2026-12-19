/**
 * Which tools run on a page. The engine asks JEV once per page, with one yes/no
 * question per optional tool; JEV answers all of them in a single request
 * (~300 ms). A tool whose prerequisite is missing (no form → no form tool) is
 * never asked about. When JEV is unavailable the prerequisite alone decides, so
 * a model outage never stops testing.
 */
import { describeFeatures } from './observe.js';

/** Below this probability a tool is skipped. Low on purpose: skipping a useful check costs more than running one. */
export const RUN_THRESHOLD = 0.3;

export function candidateTools(tools, obs, ctx) {
	const always = [];
	const optional = [];
	for (const tool of tools) {
		if (tool.always) always.push(tool);
		else if (tool.applies?.(obs, ctx)) optional.push(tool);
	}
	return { always, optional };
}

export function decisionState(obs, { site, goal, plan }) {
	return {
		site,
		page: obs.url,
		title: obs.title,
		headings: obs.headings.slice(0, 6),
		contains: describeFeatures(obs.features),
		...(goal ? { owner_focus: String(goal).slice(0, 600) } : {}),
		...(plan?.focus?.length ? { plan_focus: plan.focus.slice(0, 6) } : {})
	};
}

/**
 * Returns { run: Tool[], skipped: [{tool, probability}], by: 'jev'|'rules' }.
 * `models.decide(state, questions)` is the JEV call.
 */
export async function chooseTools(tools, obs, ctx, { models, site, goal, plan, signal, onDecision = () => {} } = {}) {
	const { always, optional } = candidateTools(tools, obs, ctx);
	if (!optional.length || !models?.jevAvailable?.()) return { run: [...always, ...optional], skipped: [], by: 'rules' };
	const questions = Object.fromEntries(optional.map(tool => [tool.id, { type: 'noul', instructions: `${tool.question} Probability that running "${tool.label}" on this page finds something useful or is needed for coverage.` }]));
	const started = Date.now();
	const answers = await models.decide(decisionState(obs, { site, goal, plan }), questions, { signal, purpose: 'tool selection' }).catch(() => undefined);
	if (!answers) return { run: [...always, ...optional], skipped: [], by: 'rules' };
	const run = [...always];
	const skipped = [];
	for (const tool of optional) {
		const probability = answers[tool.id]?.noul;
		if (!Number.isFinite(probability) || probability >= RUN_THRESHOLD) run.push(tool);
		else skipped.push({ tool, probability });
	}
	onDecision({ page: obs.url, ms: Date.now() - started, asked: optional.length, skipped: skipped.map(item => item.tool.id) });
	return { run, skipped, by: 'jev' };
}
