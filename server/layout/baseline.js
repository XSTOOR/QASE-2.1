/**
 * CSS baseline comparison (Phase 5 Requirement 6, #22113).
 *
 * Only ever compares against an APPROVED baseline: a JSON document supplied
 * via options.baseline or QASE_LAYOUT_BASELINE (a filesystem path, JSON
 * string, or inline object). When no baseline exists the module produces NO
 * findings and NO invented expectations — at most informational records are
 * produced by the caller's similarity heuristic, which never claims a defect.
 *
 * Baseline shape (forgiving):
 * {
 *   "selectors": {
 *     "#primary-button": { "font-size": "16px", "padding-top": "8px" }
 *   }
 * }
 *
 * Selector keys are CSS selectors; matched harvest elements are compared
 * per property. Numeric px values compare with 1px tolerance.
 */
import { readFile } from 'node:fs/promises';

const PX_TOLERANCE = 1;

export const BASELINE_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

/**
 * Resolves the baseline from options/env. Never throws: a missing or
 * malformed baseline is honestly reported as skipped with a reason.
 * The resolved baseline object is { version, source, selectors } or null.
 */
export async function loadBaseline({ env = process.env, options = {} } = {}) {
	if (options.baseline && typeof options.baseline === 'object' && !Array.isArray(options.baseline)) {
		return normalizeBaseline(options.baseline, 'options.baseline');
	}
	if (typeof options.baseline === 'string') {
		return resolveBaselineString(options.baseline, 'options.baseline');
	}
	const raw = env.QASE_LAYOUT_BASELINE;
	if (!raw) return null;
	return resolveBaselineString(String(raw), 'QASE_LAYOUT_BASELINE');
}

async function resolveBaselineString(raw, source) {
	const trimmed = raw.trim();
	if (trimmed.startsWith('{')) {
		try { return normalizeBaseline(JSON.parse(trimmed), source); } catch { return null; }
	}
	// Filesystem path
	try {
		const content = await readFile(trimmed, 'utf8');
		return normalizeBaseline(JSON.parse(content), source);
	} catch { return null; }
}

function normalizeBaseline(input, source) {
	const selectors = input?.selectors && typeof input.selectors === 'object' ? input.selectors : null;
	if (!selectors) return null;
	const clean = {};
	for (const [selector, props] of Object.entries(selectors)) {
		if (!props || typeof props !== 'object') continue;
		const entries = {};
		for (const [prop, value] of Object.entries(props)) {
			entries[prop] = String(value ?? '');
		}
		clean[selector] = entries;
	}
	if (Object.keys(clean).length === 0) return null;
	return { version: input?.version ?? '1', source, selectors: clean };
}

/**
 * Compares harvested element styles against the baseline.
 * Pure function over harvest records; never throws.
 * Returns { status, checked, mismatches, unmatchedSelectors, records }.
 */
export function compareBaseline(baseline, harvest, { className = 'css-inconsistency' } = {}) {
	if (!baseline) {
		return { status: BASELINE_STATUS.SKIPPED, reason: 'No approved baseline configured — CSS consistency is observation-only.', checked: 0, mismatches: [], unmatchedSelectors: [], records: [] };
	}
	const records = [];
	const mismatches = [];
	const unmatchedSelectors = [];
	let checked = 0;

	// Index harvest elements by selector-ish identity so baseline selectors
	// resolve against them (id selector, class selector, tag).
	const elements = harvest?.elements ?? [];
	for (const [selector, expectedProps] of Object.entries(baseline.selectors)) {
		const matches = elements.filter(el => elementMatchesSelector(el, selector));
		if (matches.length === 0) {
			unmatchedSelectors.push(selector);
			continue;
		}
		for (const element of matches) {
			for (const [property, expected] of Object.entries(expectedProps)) {
				checked++;
				const actual = element?.style?.[property];
				if (actual === undefined || actual === null || actual === '') {
					records.push(cssRecord({ selector, property, expected, actual: null, element, unavailable: true, className }));
					continue;
				}
				if (!valuesMatch(expected, actual)) {
					const mismatch = cssRecord({ selector, property, expected, actual, element, className });
					mismatches.push(mismatch);
					records.push(mismatch);
				}
			}
		}
	}

	const status = unmatchedSelectors.length && !checked
		? BASELINE_STATUS.PARTIAL
		: BASELINE_STATUS.COMPLETED;
	return { status, checked, mismatches, unmatchedSelectors, records };
}

function cssRecord({ selector, property, expected, actual, element, unavailable = false, className }) {
	return {
		rule: className,
		class: 'Verified Layout Defect',
		evidence: { baseline: true },
		severity: 'Low',
		key: `baseline:${selector}:${property}`,
		title: `CSS property ${property} differs from the approved baseline`,
		expected: `${property}: ${expected} (baseline)`,
		actual: unavailable ? `${property} not recorded by the harvest (unavailable)` : `${property}: ${actual} (rendered)`,
		elements: [element].filter(Boolean),
		baselineSelector: selector,
		property,
	};
}

function elementMatchesSelector(element, selector) {
	if (!element) return false;
	const tag = String(element.tag ?? '').toLowerCase();
	const id = String(element.id ?? '');
	const classes = Array.isArray(element.classes) ? element.classes : [];
	if (selector.startsWith('#')) return id === selector.slice(1);
	if (selector.includes('.')) {
		const match = /^([a-z]*)\.([A-Za-z0-9_-]+)/.exec(selector);
		if (match) {
			const [, selTag, selClass] = match;
			return classes.includes(selClass) && (!selTag || selTag === tag);
		}
	}
	if (selector.includes('[')) return false; // attribute selectors not matched passively
	return selector.toLowerCase() === tag;
}

function valuesMatch(expected, actual) {
	if (String(expected).trim() === String(actual).trim()) return true;
	const ePx = parsePx(expected);
	const aPx = parsePx(actual);
	if (ePx !== null && aPx !== null) return Math.abs(ePx - aPx) <= PX_TOLERANCE;
	return false;
}

function parsePx(value) {
	const m = /^([\d.]+)px$/.exec(String(value ?? '').trim());
	return m ? Number(m[1]) : null;
}
