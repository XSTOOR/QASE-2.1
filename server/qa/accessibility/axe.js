/**
 * axe-core integration (Phase 6, Requirement 11).
 *
 * Injects the LOCALLY INSTALLED axe-core bundle (never a CDN) into the active
 * page via page.addScriptTag, runs axe.run with configurable tags, and
 * normalizes violations + incomplete rules into the shared a11y finding shape.
 * Failures (injection, timeout, execution) are honest: the check reports
 * 'partially-completed' (or 'failed') with a recorded reason — never a silent
 * skip and never fabricated results.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { a11yFinding } from './finding.js';
import { sanitizeA11yHtml } from './htmlSanitize.js';

const require = createRequire(import.meta.url);

/** Local axe-core browser bundle (resolve through node_modules, no CDN). */
export const AXE_SCRIPT_PATH = path.join(path.dirname(require.resolve('axe-core/package.json')), 'axe.min.js');

const DEFAULT_TAGS = 'wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa';

/**
 * Tag-set validation against the axe-core 4.14.1 registry (Requirement 11).
 * A typo'd QASE_A11Y_AXE_TAGS value would otherwise silently run ZERO rules
 * while the scan still reports 'completed'. Every requested tag must be a
 * known registry tag. The list below is the tag inventory of the pinned
 * 4.14.1 bundle (grep of axe.min.js — see axe.test.js ground truth):
 *   - level tags: wcag2a / wcag2aa / wcag2aaa / wcag21a / wcag21aa /
 *     wcag22aa, plus wcag2a-obsolete
 *   - per-SC tags: wcag111 … wcag1412, wcag412 (validated by shape)
 *   - rule families: cat.* (14), best-practice, section508 (+ 22.x subtags),
 *     ACT, TTv5 (+ TTn.x subtags), RGAA-x.x.x (+RGAAv4), experimental,
 *     deprecated, review-item
 */
const KNOWN_AXE_TAGS = new Set([
	// level / deprecated-level tags
	'wcag2a', 'wcag2aa', 'wcag2aaa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2a-obsolete',
	// rule families
	'best-practice', 'section508', 'ACT', 'TTv5', 'experimental', 'deprecated', 'review-item', 'RGAAv4',
	'cat.aria', 'cat.color', 'cat.forms', 'cat.keyboard', 'cat.language', 'cat.name-role-value',
	'cat.parsing', 'cat.semantics', 'cat.sensory-and-visual-cues', 'cat.structure', 'cat.tables',
	'cat.text-alternatives', 'cat.time-and-media',
	// section508 subtags
	'section508.22.a', 'section508.22.f', 'section508.22.g', 'section508.22.i', 'section508.22.j',
	'section508.22.n', 'section508.22.o',
	// Table-Tool (TT) subtags
	'TT2.a', 'TT2.b', 'TT4.a', 'TT5.c', 'TT6.a', 'TT7.a', 'TT7.b', 'TT8.a', 'TT9.a', 'TT11.a',
	'TT11.b', 'TT12.a', 'TT12.d', 'TT13.a', 'TT13.c', 'TT14.b', 'TT17.a',
	// WCAG per-SC tags: the COMPLETE enumerated set from the 4.14.1 bundle
	// (enumeration, not shape-guessing — a shape regex would accept
	// nonexistent SCs like wcag4130). A newer axe may add SC tags; unknown
	// SC tags then fail validation honestly — worst case: the user sees
	// 'unknown tags' and pins the exact known set.
	'wcag111', 'wcag121', 'wcag122', 'wcag131', 'wcag134', 'wcag135', 'wcag141', 'wcag1412',
	'wcag142', 'wcag143', 'wcag144', 'wcag146', 'wcag211', 'wcag213', 'wcag221', 'wcag222',
	'wcag224', 'wcag241', 'wcag242', 'wcag244', 'wcag249', 'wcag253', 'wcag258', 'wcag311',
	'wcag312', 'wcag325', 'wcag332', 'wcag411', 'wcag412'
]);
/** RGAA per-criterion tags (RGAA-1.1.1 …). */
const RGAA_TAG = /^RGAA-\d+\.\d+\.\d+$/;
const DEFAULT_TAG_LIST = DEFAULT_TAGS.split(',').map(t => t.trim()).filter(Boolean);

/** Tags come from QASE_A11Y_AXE_TAGS; default covers WCAG 2.0/2.1/2.2 A+AA. */
export function resolveAxeTags(envValue = process.env.QASE_A11Y_AXE_TAGS) {
	const v = String(envValue ?? '').trim();
	return v || DEFAULT_TAGS;
}

/**
 * Validate a tag list against the KNOWN axe registry tags. Returns
 * { valid, unknown: [...] } — unknown entries are a misconfiguration that
 * would silently run zero rules (axe ignores unknown tags), so the engine
 * must surface it instead of reporting a hollow 'completed'.
 */
export function validateAxeTags(tagString) {
	const requested = String(tagString ?? '').split(',').map(t => t.trim()).filter(Boolean);
	if (requested.length === 0) return { valid: false, unknown: [], reason: 'empty tag set' };
	// The DEFAULT set is known-good by construction (verified against the
	// 4.14.1 registry; see axe.test.js ground truth).
	if (requested.join(',') === DEFAULT_TAGS) return { valid: true, unknown: [] };
	const unknown = requested.filter(t =>
		!KNOWN_AXE_TAGS.has(t) && !RGAA_TAG.test(t));
	return unknown.length ? { valid: false, unknown } : { valid: true, unknown: [] };
}

const AXE_RUN_TIMEOUT_MS = 20000;

/** Distinguishing marker for timeout rejections (never message-matched). */
class AxeTimeoutError extends Error {
	constructor(timeoutMs) {
		super(`axe.run exceeded ${timeoutMs}ms timeout`);
		this.name = 'AxeTimeoutError';
		this.timedOut = true;
	}
}

/**
 * Run an axe-core scan against the active page.
 * @param {import('playwright').Page} page
 * @param {object} opts { pageUrl, stepId, tags, timeoutMs }
 * @returns {Promise<{check, status, reason?, findings, counts, data}>}
 */
/**
 * Phase 07.C: validate a scopeSelector for targeted (component/region)
 * scans. Rules: exactly one selector (no commas — one context), reasonable
 * length, and it must match an element in the current DOM. Returns a
 * validation record, never throws.
 */
export { resolveScopeSelector };


async function resolveScopeSelector(page, scopeSelector) {
	if (typeof scopeSelector !== 'string' || scopeSelector.trim() === '') return null;
	const selector = scopeSelector.trim();
	if (selector.length > 200) return { valid: false, reason: 'is too long (max 200 chars)' };
	if (selector.includes(',')) return { valid: false, reason: 'contains commas — one selector only (multi-target scans run per selector)' };
	try {
		const found = await page.evaluate(sel => Boolean(document.querySelector(sel)), selector);
		if (!found) return { valid: false, reason: 'did not match any element in the current DOM' };
		return { valid: true };
	} catch (error) {
		return { valid: false, reason: `is not a valid selector: ${String(error?.message ?? error).slice(0, 120)}` };
	}
}

export async function runAxeScan(page, { pageUrl, stepId, tags, timeoutMs = AXE_RUN_TIMEOUT_MS, scopeSelector = null } = {}) {
	const resolvedTags = resolveAxeTags(tags);
	const startedAt = Date.now();
	// A typo'd tag set would silently run zero rules while still reporting
	// 'completed' — surface it as an honest configuration failure instead.
	const tagCheck = validateAxeTags(resolvedTags);
	if (!tagCheck.valid) {
		return {
			check: 'axe', status: 'failed',
			reason: tagCheck.reason
				? `axe tag set invalid: ${tagCheck.reason}`
				: `axe tag set contains unknown tags (axe would run zero rules): ${tagCheck.unknown.join(', ').slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
		};
	}
	// Phase 07.C: targeted component/region scan. scopeSelector is validated
	// as a single simple selector (no commas — one context, never a surprise
	// multi-context run); an invalid/missing element → honest failed check,
	// never a silent full-page fallback.
	// resolveScopeSelector returns null for a non-string/empty selector
	// (full-page run) — await handles both null and the validation record.
	const scopeValidation = scopeSelector ? await resolveScopeSelector(page, scopeSelector) : null;
	if (scopeValidation && !scopeValidation.valid) {
		return {
			check: 'axe', status: 'failed',
			reason: `scopeSelector "${String(scopeSelector).slice(0, 200)}" ${scopeValidation.reason ?? 'did not match an element'} — targeted scan not performed, no fallback to full page.`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, scopeSelector, durationMs: Date.now() - startedAt }
		};
	}
	try {
		await page.addScriptTag({ path: AXE_SCRIPT_PATH });
	} catch (error) {
		return {
			check: 'axe', status: 'partially-completed',
			reason: `axe-core injection failed: ${String(error?.message ?? error).slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
		};
	}

	try {
		const results = await Promise.race([
			scopeSelector
				? page.evaluate(
					({ tagList, scope }) => window.axe?.run(scope ? document.querySelector(scope) : document, { runOnly: { type: 'tags', values: tagList.split(',') }, resultTypes: ['violations', 'incomplete', 'passes'] }),
					{ tagList: resolvedTags, scope: scopeSelector })
				: page.evaluate(
					(tagList) => window.axe?.run(document, { runOnly: { type: 'tags', values: tagList.split(',') }, resultTypes: ['violations', 'incomplete', 'passes'] }),
					resolvedTags),
			new Promise((_, reject) => setTimeout(() => reject(new AxeTimeoutError(timeoutMs)), timeoutMs))
		]);
		const normalized = normalizeAxeResults(results, { pageUrl, stepId, tags: resolvedTags });
		normalized.data.durationMs = Date.now() - startedAt;
		normalized.data.scopedTo = scopeSelector ?? null;
		return normalized;
	} catch (error) {
		// Timeout → partially-completed (scan MAY work on retry); other
		// execution failures → failed. Both record the reason, never silent.
		const timedOut = Boolean(error?.timedOut);
		return {
			check: 'axe', status: timedOut ? 'partially-completed' : 'failed',
			reason: `axe-core execution failed: ${String(error?.message ?? error).slice(0, 200)}`,
			findings: [], counts: {}, data: { axeTags: resolvedTags, durationMs: Date.now() - startedAt }
		};
	} finally {
		// Remove the injected global AND the <script> node so repeated scans
		// never accumulate DOM nodes (the injection is transient by contract).
		try {
			await page.evaluate(() => {
				if (window.axe) { delete window.axe; }
				// addScriptTag appends a node; find the axe bundle by its content signature.
				for (const s of Array.from(document.querySelectorAll('script'))) {
					const t = s.textContent ?? '';
					if (t.length > 100000 && t.includes('axe')) { s.remove(); }
				}
			});
		} catch { /* page navigated — nothing to clean */ }
	}
}

/**
 * Normalize raw axe.run() output into shared a11y findings.
 * violations → potential_violation (classification finalized in classify.js),
 * incomplete → inconclusive (evidence insufficient by axe's own admission).
 * HTML snippets are sanitized; axe's own tags cross-checked in wcag.js later.
 */
export function normalizeAxeResults(results, { pageUrl, stepId, tags } = {}) {
	const findings = [];
	if (!results || typeof results !== 'object') {
		return { check: 'axe', status: 'failed', reason: 'axe.run returned no result object', findings, counts: {}, data: {} };
	}

	const collect = (entries, status, defaultClassification) => {
		for (const entry of entries ?? []) {
			for (const node of entry.nodes ?? []) {
				const sanitizedHtml = sanitizeA11yHtml(String(node.html ?? ''));
				const selectors = (node.target ?? []).map(t => Array.isArray(t) ? t.join(' >> ') : String(t));
				findings.push(a11yFinding({
					rule: `axe.${entry.id}`,
					title: `${entry.help ?? entry.id} (axe-core ${entry.id})`,
					description: String(entry.description ?? entry.help ?? ''),
					classification: defaultClassification,
					severity: impactToSeverity(entry.impact),
					actual: `${entry.help ?? entry.id}: ${String(node.failureSummary ?? 'detected by axe-core').slice(0, 300)}`,
					expected: 'axe-core rule satisfied.',
					fix: entry.helpUrl ? `Remediation guidance: ${entry.helpUrl}` : 'See axe-core rule documentation.',
					evidence: sanitizedHtml,
					url: results.url ?? pageUrl,
					pageUrl,
					stepId,
					elementMapping: null, // element mapping is NOT resolved here — findings without selectors stay honestly unmapped (engine maps via elementMap join where possible)
					data: {
						ruleId: `axe.${entry.id}`, sources: ['axe'], occurrences: 1,
						axeStatus: status, axeImpact: entry.impact ?? null,
						axeTags: (entry.tags ?? []).slice(0, 12),
						selectors,
						axeHelpUrl: entry.helpUrl ?? null
					}
				}));
			}
		}
	};

	collect(results.violations, 'violations', 'potential_violation');
	collect(results.incomplete, 'incomplete', 'inconclusive');

	return {
		check: 'axe',
		status: 'completed',
		findings,
		counts: {
			violations: (results.violations ?? []).reduce((n, v) => n + (v.nodes?.length ?? 0), 0),
			incomplete: (results.incomplete ?? []).reduce((n, v) => n + (v.nodes?.length ?? 0), 0),
			passes: (results.passes ?? []).length
		},
		data: {
			axeVersion: results.testEngine?.version ?? null,
			axeTags: tags ?? resolveAxeTags(),
			pageUrl: results.url ?? pageUrl
		}
	};
}

/**
 * axe impact → provisional severity. The final severity is assigned in
 * classify.js from actual user impact — this is only the starting point.
 */
function impactToSeverity(impact) {
	switch (impact) {
		case 'critical': return 'critical';
		case 'serious': return 'high';
		case 'moderate': return 'medium';
		case 'minor': return 'low';
		default: return 'medium';
	}
}
