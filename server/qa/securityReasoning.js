/**
 * DAE batch-3 (#24851): advanced intelligent security engine — the
 * reasoning + parameter-analysis layer on TOP of the deterministic
 * detectors. Nothing here redefines the engines; nothing here adds a new
 * payload. Governing rules (Part 12.4 of the DAE master prompt):
 *
 *   1. The model PLANS and INTERPRETS — it never executes. A model plan is
 *      DATA: every entry passes the same harmless-payload allowlist the
 *      deterministic probeInjection uses before any of it is honored, and
 *      untrusted DOM/model text never drives tool execution.
 *   2. Model unavailability NEVER breaks the run — deterministic heuristic
 *      fallback, zero model calls, honest limitation recorded.
 *   3. Tier gates are untouched: active probes still require the ACTIVE
 *      security tier + confirmed authorization (enforced in engine.js, not
 *      here).
 *
 * What exists today (reused, never duplicated): probeInjection
 * (detectors/security.js) with its three harmless payload shapes; the
 * router (router.js investigation route) with its call accounting; the
 * triage pipeline; the playbook catalog + tier machinery (F10).
 */
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';

export const SECURITY_REASONING_VERSION = '1.0.0';

/** The ONLY payload shapes the deterministic probes ever send. A model
 * plan that proposes anything else is reduced to these (or rejected). */
const SAFE_PAYLOAD_KINDS = Object.freeze(['xss-marker', 'sql-quote', 'fragment-marker']);

/** Patterns that make a model-proposed payload unsalvageable: destructive
 * or availability-attacking content never rides along, even inside an
 * otherwise safe-looking entry. */
const DESTRUCTIVE_PATTERNS = [
	/\bsleep\s*\(/i, /\bbenchmark\s*\(/i, /\bwaitfor\s+delay\b/i,
	/\bdrop\s+(table|database|index)\b/i, /\btruncate\s+table\b/i,
	/\bdelete\s+from\b/i, /\bupdate\s+\w+\s+set\b/i,
	/<script[\s>]/i, /\bexec\b\s*\(/i, /{.{0,40}}%/, /\/etc\/passwd/,
	/\bunion\s+select\b/i, /\bload_file\s*\(/i
];

const clamp = (value, fallback, min, max) => {
	const number = Number(value);
	return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback;
};

const text = (value, max = 200) => String(value ?? '').slice(0, max);

/** A param name is data, not code: it is only ever used as a searchParams
 * KEY by the deterministic executor — but still never trusted verbatim. */
function safeParamName(name) {
	if (typeof name !== 'string') return null;
	const trimmed = name.trim();
	if (!trimmed || trimmed.length > 64) return null;
	// Only conservative identifier-ish characters survive; anything else
	// cannot be what the executor would look up anyway.
	if (!/^[\w.-]{1,64}$/.test(trimmed)) return null;
	return trimmed;
}

/** Classification of one discovered parameter for heuristic ranking. */
function rankClassOf(param) {
	if (param.source === 'reflected') return 0; // observed in page output — highest
	if (param.source === 'form') return 1; // POST form field
	if (REFLECT_HINT.test(param.name ?? '')) return 2; // name suggests reflection (q, search…)
	return 3; // generic query param
}

/** Param names that suggest reflection (mirrors the deterministic
 * probeInjection REFLECT_PARAMS list). Declared before use below. */
const REFLECT_HINT = /^(q|s|search|query|term|keyword|name|message|error|id|page|lang|sort|filter|category|tag|user|redirect|url|return|next|callback|dest|continue)$/i;
export { REFLECT_HINT };

/** The deterministic fallback ranking — zero model calls. */
export function heuristicRank(params) {
	return [...params]
		.map((param, index) => ({ ...param, order: rankClassOf(param), discoveredIndex: index }))
		.sort((a, b) => a.order - b.order || a.discoveredIndex - b.discoveredIndex)
		.map(({ order, discoveredIndex, ...rest }) => rest);
}

/** Allowlist filter for a model plan. Each entry becomes either a safe
 * probe directive (kind + sanitized param name) or is rejected with a
 * reason. NEVER mutates the plan into something unsafe. */
export function filterSafePayloads(plan) {
	const entries = Array.isArray(plan?.entries) ? plan.entries : [];
	const kept = [];
	const rejected = [];
	for (const entry of entries) {
		const raw = text(entry?.payload, 300);
		const destructive = DESTRUCTIVE_PATTERNS.some(pattern => pattern.test(raw));
		const kind = SAFE_PAYLOAD_KINDS.includes(entry?.kind) ? entry.kind : null;
		const name = safeParamName(entry?.name ?? entry?.param);
		if (destructive) {
			rejected.push({ name: name ?? text(entry?.name ?? entry?.param, 64) ?? '(unnamed)', reason: 'payload matched a destructive/DoS pattern — refused' });
			continue;
		}
		if (!kind) {
			rejected.push({ name: name ?? text(entry?.name ?? entry?.param, 64) ?? '(unnamed)', reason: `kind "${text(entry?.kind, 40) || 'missing'}" is not one of the three harmless payload shapes — refused` });
			continue;
		}
		if (!name) {
			rejected.push({ name: '(unnamed)', reason: 'no usable parameter name — refused' });
			continue;
		}
		kept.push({ kind, name, rationale: text(entry?.rationale ?? entry?.why, 240) || undefined });
	}
	return { kept, rejected };
}

/** Honest coverage note for the run's evidence. */
export function parameterCoverageNote({ discovered = 0, planned = 0, probed = 0, reason } = {}) {
	const parts = [`Parameter coverage: ${probed}/${discovered} discovered parameter(s) probed`];
	if (probed < discovered) parts.push(`not more — ${text(reason, 200) || 'probe budget'}`);
	else if (reason) parts.push(text(reason, 200));
	return parts.join(', ').replace('probed, —', 'probed —');
}

/**
 * Plan which discovered parameters deserve the (budget-limited) injection
 * probes. When a router with an available reasoner is provided, the model
 * triages them (routed as the INVESTIGATION task — every call is logged
 * and accounted). Otherwise: deterministic heuristic ranking, zero model
 * calls, honest limitation.
 *
 * `params` shape (all fields optional/loose — this is run data):
 *   [{ name, source: 'reflected' | 'form' | 'query', context }]
 */
export async function planParameterProbes({ params = [], budget = 14, router = null, purpose = 'security parameter analysis' } = {}) {
	const discovered = params.length;
	const limit = clamp(budget, 14, 1, 40);
	const clean = params
		.map(param => ({ name: safeParamName(param?.name), source: param?.source === 'reflected' || param?.source === 'form' || param?.source === 'query' ? param.source : 'query', context: text(param?.context, 200) || undefined }))
		.filter(param => param.name);
	if (!clean.length) {
		return { discovered, planned: [], probed: 0, mode: 'none', note: parameterCoverageNote({ discovered, planned: 0, probed: 0, reason: 'no usable parameter names discovered' }), rejected: [] };
	}

	// Deterministic base: heuristic ranking always computed first (it is
	// also the honest fallback if the model call fails).
	const base = heuristicRank(clean);

	// Model path — only when a router with a live reasoner exists.
	if (router && typeof router.decide === 'function' && router.models?.reasonerAvailable?.()) {
		const messages = [
			{ role: 'system', content: `You triage which discovered web-app parameters deserve limited injection-probe attention, from safest to most suspicious. You may only REORDER and RANK them; payloads are fixed and harmless (they are chosen by the deterministic executor, never by you). Answer JSON only: {"entries":[{"name":"…","kind":"xss-marker|sql-quote|fragment-marker","rationale":"one sentence"}]} with at most ${limit} entries, ranked most-deserving first.\n${UNTRUSTED_CONTENT_RULE}` },
			{ role: 'user', content: `Discovered parameters (JSON): ${JSON.stringify(clean.slice(0, 60)).slice(0, 6000)}` }
		];
		try {
			const plan = await router.models.json(messages, { purpose });
			const filtered = filterSafePayloads(plan);
			if (filtered.kept.length) {
				// The model's safe entries set the ORDER; anything it did
				// not cover falls back to heuristic order after them.
				const covered = new Set(filtered.kept.map(entry => entry.name));
				const remainder = base.filter(param => !covered.has(param.name));
				const ranked = [...filtered.kept.map(entry => ({ name: entry.name, kind: entry.kind, rationale: entry.rationale, source: clean.find(param => param.name === entry.name)?.source ?? 'query' })), ...remainder].slice(0, limit);
				return { discovered, planned: ranked, probed: ranked.length, mode: 'reasoned', note: parameterCoverageNote({ discovered, planned: ranked.length, probed: ranked.length, reason: ranked.length < discovered ? 'reasoner-ranked probe budget' : undefined }), rejected: filtered.rejected };
			}
			return { discovered, planned: base.slice(0, limit), probed: Math.min(base.length, limit), mode: 'fallback', note: parameterCoverageNote({ discovered, planned: Math.min(base.length, limit), probed: Math.min(base.length, limit), reason: `reasoner returned no usable plan (${filtered.rejected.length} entr${filtered.rejected.length === 1 ? 'y' : 'ies'} refused) — heuristic ranking used` }), rejected: filtered.rejected };
		} catch (error) {
			// A model failure must never break the run.
			return { discovered, planned: base.slice(0, limit), probed: Math.min(base.length, limit), mode: 'fallback', note: parameterCoverageNote({ discovered, planned: Math.min(base.length, limit), probed: Math.min(base.length, limit), reason: `reasoner call failed (${text(error?.message ?? error, 120)}) — heuristic ranking used` }), rejected: [] };
		}
	}

	// No model at all: heuristic, zero model calls.
	const ranked = base.slice(0, limit);
	return { discovered, planned: ranked, probed: ranked.length, mode: 'heuristic', note: parameterCoverageNote({ discovered, planned: ranked.length, probed: ranked.length, reason: ranked.length < discovered ? 'no reasoning model — deterministic heuristic budget' : undefined }), rejected: [] };
}

/**
 * Interpret borderline deterministic probe outcomes. The reasoner (router
 * investigation route) confirms/dismisses with evidence-based reasoning;
 * severity is NEVER fabricated — the deterministic verdict's severity
 * always stands, only the verdict itself may move toward confirm /
 * dismiss / inconclusive. No reasoner → deterministic verdict returned
 * unchanged (with an honest note).
 */
export async function interpretProbeOutcome({ outcome, router = null, purpose = 'security probe interpretation' } = {}) {
	const borderline = Boolean(outcome?.borderline);
	const verdict = text(outcome?.verdict, 40) || 'inconclusive';
	const note = { ...outcome };
	if (!borderline) return { verdict, outcome: note, note: 'deterministic outcome — no interpretation needed', reasoned: false };

	if (router && typeof router.decide === 'function' && router.models?.reasonerAvailable?.()) {
		const messages = [
			{ role: 'system', content: `You interpret a borderline automated security probe outcome. Decide only whether the indicator is a genuine issue (confirm), a false positive (dismiss) or genuinely undecidable from this evidence (inconclusive). You may NOT change the severity or invent findings; base the verdict on the evidence quoted to you. Answer JSON only: {"verdict":"confirm|dismiss|inconclusive","reasoning":"one sentence"}\n${UNTRUSTED_CONTENT_RULE}` },
			{ role: 'user', content: `Probe outcome (JSON): ${JSON.stringify(outcome).slice(0, 4000)}` }
		];
		try {
			const result = await router.models.json(messages, { purpose });
			const candidate = text(result?.verdict, 40).toLowerCase();
			const verdicts = ['confirm', 'dismiss', 'inconclusive'];
			const final = verdicts.includes(candidate) ? candidate : 'inconclusive';
			return { verdict: final, outcome: note, reasoning: text(result?.reasoning, 400) || undefined, note: final === verdict ? 'reasoner agreed with the deterministic verdict' : `reasoner interpretation: ${final}`, reasoned: true };
		} catch (error) {
			return { verdict, outcome: note, note: `interpretation call failed (${text(error?.message ?? error, 120)}) — deterministic verdict stands`, reasoned: false };
		}
	}

	return { verdict, outcome: note, note: 'no reasoning model — deterministic verdict stands (borderline outcome left inconclusive)', reasoned: false };
}
