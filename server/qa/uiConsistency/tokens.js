/**
 * UIC-04 (#24546) — Design-token analysis.
 *
 * Harvests CSS custom properties (design tokens) from a live page, clusters
 * them into token families (colors / fonts / spacing / radius / shadows /
 * z-index / durations), and analyzes component style values for deviations
 * from the token vocabulary (a value that should come from the token set but
 * is hardcoded differently).
 *
 * Token consistency engine:
 *   - harvestTokens(page) — real computed values + custom properties from
 *     :root and other rule owners (bounded, read-only, __qase conventions).
 *   - clusterTokens(tokenMap) — token families with aggregated values.
 *   - analyzeTokenUsage(componentStyles, tokenMap, {tolerances}) — per-property
 *     deviation detection: value matches a token (OK), close-but-not-equal to
 *     a token (deviation), or off-vocabulary entirely (hardcoded drift).
 *   - tokenBaseline comparison: two pages' token maps diff with actual values.
 */
import { withTimeout } from '../../layout/internal.js';

/** Token families and the custom-property name prefixes they cluster under. */
export const TOKEN_FAMILIES = Object.freeze({
	colors: ['--color', '--bg', '--background', '--fg', '--foreground', '--text', '--border', '--primary', '--secondary', '--accent', '--muted', '--success', '--warning', '--danger', '--error', '--info', '--surface', '--brand'],
	fonts: ['--font', '--type', '--text-size', '--line-height', '--letter-spacing'],
	spacing: ['--space', '--gap', '--padding', '--margin', '--inset'],
	radius: ['--radius', '--rounded', '--corner'],
	shadows: ['--shadow', '--elevation'],
	zIndex: ['--z', '--layer'],
	durations: ['--duration', '--transition', '--animation', '--motion']
});

export const TOKEN_FAMILY_IDS = Object.freeze(Object.keys(TOKEN_FAMILIES));

/** Properties of a component whose values are checked against token families. */
export const TOKEN_CHECKED_PROPERTIES = Object.freeze({
	colors: ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'border-left-color', 'border-right-color', 'outline-color'],
	fonts: ['font-size', 'font-family', 'font-weight', 'line-height'],
	spacing: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'gap'],
	radius: ['border-radius'],
	shadows: ['box-shadow', 'text-shadow']
});

/** In-page token harvester: custom properties + computed values from :root. */
export const TOKEN_HARVEST_SCRIPT = String.raw`
(() => {
  const LIMIT = 2000;
  const collected = new Map();
  try {
    // Walk stylesheets for custom-property declarations (token definitions).
    for (const sheet of Array.from(document.styleSheets)) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; } // cross-origin
      if (!rules) continue;
      const walk = ruleList => {
        for (const rule of Array.from(ruleList)) {
          if (collected.size >= LIMIT) return;
          if (rule.style) {
            for (let i = 0; i < rule.style.length; i++) {
              const name = rule.style[i];
              if (name && name.startsWith('--')) {
                let value = '';
                try { value = rule.style.getPropertyValue(name); } catch {}
                if (value) collected.set(name, { name, value: value.trim(), owner: rule.selectorText || '(inline)' });
              }
            }
          }
          if (rule.cssRules && rule.cssRules.length) walk(rule.cssRules);
        }
      };
      walk(rules);
    }
  } catch {}
  // Computed :root values (resolved, not declared) — the truth at runtime.
  const computedRoot = {};
  try {
    const cs = getComputedStyle(document.documentElement);
    for (const [name] of collected) {
      try { computedRoot[name] = cs.getPropertyValue(name).trim(); } catch {}
    }
  } catch {}
  return { ok: true, tokens: Array.from(collected.values()), computedRoot, tokenCount: collected.size, url: location.href };
})()
`;

/**
 * Harvest design tokens from a live page (real browser).
 * @returns {Promise<{ok:true,tokens:Array<{name,value,owner}>,computedRoot:object,tokenCount:number,url:string}|{ok:false,error:string}>}
 */
export async function harvestTokens(page, { timeoutMs = 10000 } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const result = await withTimeout(page.evaluate(TOKEN_HARVEST_SCRIPT), timeoutMs, 'token harvest timed out');
		if (!result || typeof result !== 'object') return { ok: false, error: 'token harvest returned no data' };
		return result;
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/** Cluster harvested token names into families (uncategorized tokens kept). */
export function clusterTokens(harvest) {
	const families = {};
	const uncategorized = [];
	for (const token of (harvest?.tokens ?? [])) {
		const name = String(token.name || '').toLowerCase();
		let matched = null;
		for (const [family, prefixes] of Object.entries(TOKEN_FAMILIES)) {
			if (prefixes.some(prefix => name.startsWith(prefix))) { matched = family; break; }
		}
		const entry = {
			name: token.name,
			declaredValue: token.value,
			computedValue: harvest?.computedRoot?.[token.name] ?? token.value,
			owner: token.owner
		};
		if (matched) {
			if (!families[matched]) families[matched] = [];
			families[matched].push(entry);
		} else {
			uncategorized.push(entry);
		}
	}
	return { families, uncategorized, total: (harvest?.tokenCount ?? 0) };
}

/** Resolve a var(--token) reference in a value string. */
function resolveVarReference(value, computedRoot) {
	const match = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const fallback = match[2] ?? null;
	const resolved = computedRoot?.[match[1]];
	if (resolved && resolved.trim()) return { token: match[1], value: resolved.trim(), viaFallback: false };
	if (fallback) return { token: match[1], value: fallback.trim(), viaFallback: true };
	return { token: match[1], value: null, viaFallback: false };
}

/** Extract numeric/color value of a token for proximity checks. */
function tokenScalar(value) {
	const color = /^#([0-9a-f]{3,8})$|^rgba?\(/i.exec(String(value ?? '').trim());
	if (color) {
		const parsed = parseColorValue(String(value));
		if (parsed) return parsed;
	}
	const numeric = /^(-?[\d.]+)(px|em|rem|%|s|ms)?/.exec(String(value ?? '').trim());
	if (numeric) return Number(numeric[1]);
	return null;
}

function parseColorValue(value) {
	const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(value);
	if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
	const hex = /^#([0-9a-f]{3,6})$/i.exec(value);
	if (hex) {
		const full = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
		return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
	}
	return null;
}

/**
 * Analyze one component's style block against the page's token vocabulary.
 *
 * Verdicts per property:
 *   - 'token'      — the value IS a token reference (var(--x)) or exactly
 *                    equals a computed token value.
 *   - 'near-token' — value is within NEAR_TOLERANCE of a token value (a
 *                    hardcoded near-miss: drift from the design system).
 *   - 'hardcoded'  — value is off-token entirely AND token values exist for
 *                    that family (candidate for tokenization, reported at
 *                    'low' informational level by default).
 *   - 'no-tokens'  — no tokens in the family: nothing to compare against.
 *
 * @returns {{usage: Array<{property, family, value, verdict, nearestToken, nearestDelta}>,
 *   summary: {token, nearToken, hardcoded, noTokens}}}
 */
export function analyzeTokenUsage(componentStyle, harvest, { nearTolerance = 2 } = {}) {
	const computedRoot = harvest?.computedRoot ?? {};
	const tokensByFamily = clusterTokens(harvest).families;
	const usage = [];
	const summary = { token: 0, nearToken: 0, hardcoded: 0, noTokens: 0 };

	for (const [family, properties] of Object.entries(TOKEN_CHECKED_PROPERTIES)) {
		const familyTokens = (tokensByFamily[family] ?? []).map(entry => ({ name: entry.name, value: entry.computedValue || entry.declaredValue })).filter(entry => entry.value);
		for (const property of properties) {
			const rawValue = componentStyle?.[property];
			if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') continue;
			const value = String(rawValue).trim();

			// Direct var() reference → token usage by definition.
			const varRef = resolveVarReference(value, computedRoot);
			if (varRef) {
				usage.push({ property, family, value, verdict: 'token', nearestToken: varRef.token, nearestDelta: null });
				summary.token++;
				continue;
			}

			if (familyTokens.length === 0) {
				usage.push({ property, family, value, verdict: 'no-tokens', nearestToken: null, nearestDelta: null });
				summary.noTokens++;
				continue;
			}

			// Exact computed match (format-insensitive for colors).
			const exact = familyTokens.find(token => token.value.toLowerCase() === value.toLowerCase());
			if (exact) {
				usage.push({ property, family, value, verdict: 'token', nearestToken: exact.name, nearestDelta: 0 });
				summary.token++;
				continue;
			}
			const valueColor = parseColorValue(value);
			const exactColor = valueColor ? familyTokens.find(token => {
				const tokenColor = parseColorValue(token.value);
				return tokenColor && tokenColor[0] === valueColor[0] && tokenColor[1] === valueColor[1] && tokenColor[2] === valueColor[2];
			}) : null;
			if (exactColor) {
				usage.push({ property, family, value, verdict: 'token', nearestToken: exactColor.name, nearestDelta: 0 });
				summary.token++;
				continue;
			}

			// Near-token drift: numeric/color distance.
			const scalar = tokenScalar(value);
			let nearest = null;
			let nearestDelta = Infinity;
			for (const token of familyTokens) {
				const tokenScalarValue = tokenScalar(token.value);
				if (tokenScalarValue === null || scalar === null) continue;
				const delta = Array.isArray(scalar) && Array.isArray(tokenScalarValue)
					? Math.max(Math.abs(scalar[0] - tokenScalarValue[0]), Math.abs(scalar[1] - tokenScalarValue[1]), Math.abs(scalar[2] - tokenScalarValue[2]))
					: Array.isArray(scalar) || Array.isArray(tokenScalarValue) ? Infinity : Math.abs(scalar - tokenScalarValue);
				if (delta < nearestDelta) { nearest = token; nearestDelta = delta; }
			}
			if (nearest && nearestDelta <= nearTolerance) {
				usage.push({ property, family, value, verdict: 'near-token', nearestToken: nearest.name, nearestDelta });
				summary.nearToken++;
			} else {
				usage.push({ property, family, value, verdict: 'hardcoded', nearestToken: nearest?.name ?? null, nearestDelta: nearestDelta === Infinity ? null : nearestDelta });
				summary.hardcoded++;
			}
		}
	}
	return { usage, summary };
}

/**
 * Compare token baselines across pages: which tokens differ in computed value.
 * Coverage-aware: a candidate/baseline harvest that FAILED (`ok:false` — page
 * never successfully inspected) can never yield consistent:true, and a
 * degenerate/absent harvest emits an honest note (never silent).
 * @returns {{consistent, differences: Array<{name, baselinePage, candidatePage, expected, actual}>, tokensCompared: number, notes: string[]}}
 */
export function compareTokenBaselines(baselineHarvest, candidateHarvest) {
	const notes = [];
	const baselineUsable = baselineHarvest && baselineHarvest.ok !== false;
	const candidateUsable = candidateHarvest && candidateHarvest.ok !== false;
	if (!baselineUsable) notes.push('baseline token harvest missing or failed — nothing inspected, consistency not claimed');
	if (!candidateUsable) notes.push('candidate token harvest missing or failed — page never inspected, consistency not claimed');
	if (!baselineUsable || !candidateUsable) {
		return { consistent: false, differences: [], tokensCompared: 0, notes };
	}
	const baselineRoot = baselineHarvest.computedRoot ?? {};
	const candidateRoot = candidateHarvest.computedRoot ?? {};
	const baselineNames = new Set(Object.keys(baselineRoot));
	const candidateNames = new Set(Object.keys(candidateRoot));
	const differences = [];
	let compared = 0;
	for (const name of baselineNames) {
		if (!candidateRoot.hasOwnProperty(name)) {
			notes.push(`token ${name} missing on candidate page (honest gap)`);
			continue;
		}
		compared++;
		if (String(baselineRoot[name]).trim().toLowerCase() !== String(candidateRoot[name]).trim().toLowerCase()) {
			differences.push({
				name, baselinePage: baselineHarvest?.url ?? '', candidatePage: candidateHarvest?.url ?? '',
				expected: baselineRoot[name], actual: candidateRoot[name]
			});
		}
	}
	const onlyCandidate = [...candidateNames].filter(name => !baselineNames.has(name));
	if (onlyCandidate.length) notes.push(`${onlyCandidate.length} token(s) exist only on the candidate page: ${onlyCandidate.slice(0, 5).join(', ')}`);
	return {
		consistent: differences.length === 0,
		differences,
		tokensCompared: compared,
		notes
	};
}
