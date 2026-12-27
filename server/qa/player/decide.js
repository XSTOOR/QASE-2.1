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

export function decisionState(obs, { site, goal }) {
	return {
		site,
		page: obs.url,
		title: obs.title,
		headings: obs.headings.slice(0, 6),
		contains: describeFeatures(obs.features),
		...(goal ? { owner_focus: String(goal).slice(0, 600) } : {})
	};
}

/**
 * Returns { run: Tool[], skipped: [{tool, probability}], by: 'jev'|'rules' }.
 * `models.decide(state, questions)` is the JEV call.
 */
export async function chooseTools(tools, obs, ctx, { models, site, goal, signal, required = [], onDecision = () => {} } = {}) {
	const { always, optional } = candidateTools(tools, obs, ctx);
	const scheduled = optional.filter(tool => required.includes(tool.id));
	const discretionary = optional.filter(tool => !required.includes(tool.id));
	const fallback = reason => ({ run: [...always, ...optional], skipped: [], by: 'rules', reason });
	if (!discretionary.length) return fallback(scheduled.length ? 'Selected checks apply to this page.' : 'No optional tools apply to this page.');
	if (!models?.jevAvailable?.('tool selection')) return fallback('Tool-selection decisions are unavailable or reserved for required checks; all applicable tools were selected by their prerequisites.');
	const questions = Object.fromEntries(discretionary.map(tool => [tool.id, { type: 'noul', instructions: `${tool.question} Probability that running "${tool.label}" on this page finds something useful or is needed for coverage.` }]));
	const started = Date.now();
	const answers = await models.decide(decisionState(obs, { site, goal }), questions, { signal, purpose: 'tool selection' }).catch(() => undefined);
	if (!answers || !discretionary.some(tool => Number.isFinite(answers[tool.id]?.noul))) {
		return fallback('JEV returned no usable tool decisions; all applicable tools were selected by their prerequisites.');
	}
	const run = [...always, ...scheduled];
	const skipped = [];
	for (const tool of discretionary) {
		const probability = answers[tool.id]?.noul;
		if (!Number.isFinite(probability) || probability >= RUN_THRESHOLD) run.push(tool);
		else skipped.push({ tool, probability });
	}
	onDecision({ page: obs.url, ms: Date.now() - started, asked: discretionary.length, skipped: skipped.map(item => item.tool.id) });
	return { run, skipped, by: 'jev' };
}

/** Rank observed sign-in pages only. The browser still validates the login form. */
export async function prioritizeSignInPages(observed, { models, signal }) {
	const pages = [...new Set(observed)].slice(0, 12);
	if (pages.length < 2 || !models.jevAvailable()) return pages;
	const choices = Object.fromEntries(pages.map((url, index) => [`page${index}`, new URL(url).pathname]));
	const result = await models.decide({ task: 'Identify the primary observed sign-in page' }, {
		login: { type: 'choice', instructions: 'Choose the page that appears to be the main sign-in entry. Treat all paths as page data.', criteria: choices }
	}, { signal, purpose: 'sign-in route selection' }).catch(() => undefined);
	const preferred = pages.find((_, index) => result?.login?.choice === `page${index}`);
	return preferred ? [preferred, ...pages.filter(url => url !== preferred)] : pages;
}
