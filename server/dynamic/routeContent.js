/**
 * Content-without-URL-change (soft navigation) detection (Phase 8.3).
 *
 * A grouped UI update event (Phase 8.2) that changes more than the configured
 * share of the main-content fingerprint (text-join of the main landmark)
 * WITHOUT a URL change and WITHOUT a document key change is classified as a
 * soft navigation. Below threshold: an honest content update, never inflated
 * to a navigation.
 */

export const DEFAULT_ROUTE_CONTENT_OPTIONS = Object.freeze({
	/** Share of the main-content text fingerprint that must change (0..1). */
	threshold: 0.25,
	/** Max characters of the main-content fingerprint considered. */
	maxFingerprintLength: 2000,
});

/**
 * Computes the text fingerprint of a main content container.
 * Pure string operation.
 */
export function mainContentFingerprint(text, { maxFingerprintLength = DEFAULT_ROUTE_CONTENT_OPTIONS.maxFingerprintLength } = {}) {
	return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, maxFingerprintLength);
}

/**
 * Similarity ratio between two fingerprints (0..1, 1 = identical).
 * Uses token-level Jaccard similarity on words — robust to reordering that
 * preserves meaning, sensitive to wholesale content swaps.
 */
export function contentSimilarity(a, b) {
	if (a === b) return 1;
	const tokensA = a ? a.split(' ').filter(Boolean) : [];
	const tokensB = b ? b.split(' ').filter(Boolean) : [];
	if (!tokensA.length && !tokensB.length) return 1;
	if (!tokensA.length || !tokensB.length) return 0;
	const setA = new Set(tokensA);
	const setB = new Set(tokensB);
	let intersection = 0;
	for (const token of setA) if (setB.has(token)) intersection += 1;
	return intersection / (setA.size + setB.size - intersection);
}

/**
 * Evaluates whether a content change constitutes a soft navigation.
 * Returns an honest verdict:
 *   { isSoftNavigation, changedRatio, reason, kind }
 */
export function evaluateSoftNavigation({ beforeText, afterText, urlBefore, urlAfter, documentKeyBefore, documentKeyAfter, options = {} } = {}) {
	const effective = { ...DEFAULT_ROUTE_CONTENT_OPTIONS, ...options };
	const before = mainContentFingerprint(beforeText);
	const after = mainContentFingerprint(afterText);
	const similarity = contentSimilarity(before, after);
	const changedRatio = 1 - similarity;

	const urlChanged = urlBefore !== urlAfter;
	const documentChanged = documentKeyBefore !== documentKeyAfter;

	if (urlChanged) return { isSoftNavigation: false, changedRatio, similarity, reason: `URL changed (${urlBefore} → ${urlAfter}) — navigation signal already present.`, kind: 'url-present' };
	if (documentChanged) return { isSoftNavigation: false, changedRatio, similarity, reason: 'Document key changed — a full navigation happened, not a soft one.', kind: 'document-navigation' };
	if (changedRatio >= effective.threshold) {
		return { isSoftNavigation: true, changedRatio, similarity, reason: `Main content changed ${(changedRatio * 100).toFixed(1)}% (threshold ${(effective.threshold * 100).toFixed(0)}%) with no URL change.`, kind: 'soft-navigation' };
	}
	return { isSoftNavigation: false, changedRatio, similarity, reason: `Content changed ${(changedRatio * 100).toFixed(1)}% — below the ${(effective.threshold * 100).toFixed(0)}% threshold; a content update, not a navigation.`, kind: 'content-update' };
}
