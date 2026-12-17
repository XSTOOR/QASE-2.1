/**
 * Phase 03 (#22428): the six-status selector validation vocabulary.
 *
 * The request's taxonomy:
 *   valid-unique          — Valid and Unique
 *   valid-multiple        — Valid but Multiple Matches
 *   invalid               — Invalid (matched 0 on re-query)
 *   unstable              — Unstable (generated/hashed values would make it
 *                           sensitive to page rebuilds)
 *   unsupported           — Unsupported (shadow DOM `>>>` selectors that no
 *                           standard selector engine can re-query)
 *   not-verified          — Not Verified (validation could not run)
 *
 * `selectorReliability` stays as the numeric-ish coarse score used by earlier
 * consumers; this module is the exhaustive status derivation that consumes
 * the validation counts (BOTH the CSS and the previously-discarded XPath
 * counts) plus the selector's strategy and content.
 */
/** Generated-value shapes anywhere in a selector text (class lists, attrs). */
const GENERATED_VALUE = /(?:^|[.\s>"'])+(?:css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}/i;
const UNSTABLE_ATTR_NAME = /^(data-(?:reactid|v-|svelte-|vueid)|ng-|aria-owns|formcontrolname)/i;

export const SELECTOR_STATUS = Object.freeze({
	VALID_UNIQUE: 'valid-unique',
	VALID_MULTIPLE: 'valid-multiple',
	INVALID: 'invalid',
	UNSTABLE: 'unstable',
	UNSUPPORTED: 'unsupported',
	NOT_VERIFIED: 'not-verified',
});

const STATUSES = Object.freeze(new Set(Object.values(SELECTOR_STATUS)));

/** Selector text / strategy shape that marks the selector un-requeryable. */
function unsupportedShape(kind, selector, strategy) {
	if (strategy === 'shadow') return true;
	if (kind === 'css' && String(selector ?? '').includes('>>>')) return true;
	return false;
}

/**
 * @param {object} input
 * @param {string} input.kind 'css' | 'xpath'
 * @param {string} input.selector the stored selector text (may be '')
 * @param {string|null} input.strategy generation strategy ('id', 'path', …)
 * @param {number|undefined} input.matchCount validation count; undefined when
 *   validation did not produce an answer for this selector.
 */
export function selectorStatus({ kind, selector, strategy, matchCount }) {
	if (!STATUSES.has(undefined) && unsupportedShape(kind, selector, strategy)) {
		return { status: SELECTOR_STATUS.UNSUPPORTED, verified: false, matchCount: null };
	}
	if (matchCount === -1) {
		// Re-query itself failed (page context died or the engine rejected the
		// selector): honest "not verified", never "invalid".
		return { status: SELECTOR_STATUS.NOT_VERIFIED, verified: false, matchCount: null };
	}
	if (matchCount === undefined) {
		return { status: SELECTOR_STATUS.NOT_VERIFIED, verified: false, matchCount: null };
	}
	if (matchCount === 0) return { status: SELECTOR_STATUS.INVALID, verified: true, matchCount: 0 };
	if (matchCount > 1) return { status: SELECTOR_STATUS.VALID_MULTIPLE, verified: true, matchCount };
	// Unique match: still check the selector for unstable shape (generated
	// class/attr values) — a unique-but-fragile selector is honestly unstable.
	if (GENERATED_VALUE.test(String(selector ?? '')) || UNSTABLE_ATTR_NAME.test(String(selector ?? ''))) {
		return { status: SELECTOR_STATUS.UNSTABLE, verified: true, matchCount };
	}
	return { status: SELECTOR_STATUS.VALID_UNIQUE, verified: true, matchCount: 1 };
}

/**
 * Six-status view for one element record: CSS and XPath separately, plus a
 * combined view (the record's primary selector status).
 * @param {object} record assembled element record (has cssSelector, xpathSelector)
 * @param {Map} validation elementId → { css?: number, xpath?: number }
 * @param {string|null} strategy CSS generation strategy from the engine pass
 */
export function recordSelectorStatuses(record, validation = new Map(), strategy = null) {
	const counts = validation?.get?.(record.elementId) || validation || {};
	const css = selectorStatus({ kind: 'css', selector: record.cssSelector, strategy, matchCount: counts.css });
	const xpath = record.xpathSelector
		? selectorStatus({ kind: 'xpath', selector: record.xpathSelector, strategy, matchCount: counts.xpath })
		: { status: SELECTOR_STATUS.NOT_VERIFIED, verified: false, matchCount: null, absent: true };
	// The XPath validation counts were previously COLLECTED but never consumed;
	// now they determine the combined view (a valid-unique XPath is real
	// information even when the CSS path is positional).
	const rank = {
		[SELECTOR_STATUS.VALID_UNIQUE]: 5,
		[SELECTOR_STATUS.VALID_MULTIPLE]: 4,
		[SELECTOR_STATUS.UNSTABLE]: 3,
		[SELECTOR_STATUS.INVALID]: 2,
		[SELECTOR_STATUS.UNSUPPORTED]: 1,
		[SELECTOR_STATUS.NOT_VERIFIED]: 0,
	};
	const combined = rank[xpath.status] > rank[css.status] ? xpath.status : css.status;
	return { css, xpath, combined };
}

/**
 * Aggregates the six statuses over a record set — reported counts, never
 * guesses: elements with no validation carry not-verified.
 */
export function summarizeSelectorStatuses(records) {
	const summary = {
		[SELECTOR_STATUS.VALID_UNIQUE]: 0,
		[SELECTOR_STATUS.VALID_MULTIPLE]: 0,
		[SELECTOR_STATUS.INVALID]: 0,
		[SELECTOR_STATUS.UNSTABLE]: 0,
		[SELECTOR_STATUS.UNSUPPORTED]: 0,
		[SELECTOR_STATUS.NOT_VERIFIED]: 0,
	};
	for (const record of records) {
		const entry = record.selectorStatuses?.combined ?? record.selectorStatus;
		if (entry && STATUSES.has(entry)) summary[entry] += 1;
		else summary[SELECTOR_STATUS.NOT_VERIFIED] += 1; // no status = not verified, never silently valid
	}
	return summary;
}
