/**
 * Dynamic DOM / stale-reference revalidation (Phase 7.2).
 *
 * After actions (and before retries) the page may have re-rendered:
 * locators go stale, SPA routes change the URL without a document
 * navigation, or the page reloads outright. Revalidation re-locates the
 * element by its strongest selector, falls back to the Phase 3-style
 * fingerprint re-query, and reports honestly — a detached reference is
 * never interacted with, and failure to re-locate is a sync fact, not a
 * functional verdict.
 */

/**
 * revalidateElement(page, element) → { found, how, reason }.
 * `how`: 'selector' | 'text-name' | null.
 */
export async function revalidateElement(page, element) {
	if (!page || page.isClosed?.()) return { found: false, how: null, reason: 'page closed' };
	if (!element) return { found: false, how: null, reason: 'no element' };
	try {
		if (element.cssSelector) {
			const count = await page.locator(element.cssSelector).count().catch(() => 0);
			if (count === 1) return { found: true, how: 'selector', reason: `unique match on ${element.cssSelector}`, count };
			if (count > 1) return { found: false, how: 'selector', reason: `ambiguous: ${count} matches on ${element.cssSelector}`, count };
		}
		if (element.xpathSelector) {
			const count = await page.locator(`xpath=${element.xpathSelector}`).count().catch(() => 0);
			if (count === 1) return { found: true, how: 'selector', reason: `unique match on xpath`, count };
			if (count > 1) return { found: false, how: 'selector', reason: `ambiguous xpath: ${count} matches`, count };
		}
		// Fallback: role/accessible-name query against the live page.
		if (element.role && element.accessibleName) {
			const name = String(element.accessibleName).slice(0, 60);
			const count = await page.getByRole(element.role, { name, exact: false }).count().catch(() => 0);
			if (count === 1) return { found: true, how: 'text-name', reason: `unique role=${element.role} name="${name}"`, count };
			if (count > 1) return { found: false, how: 'text-name', reason: `ambiguous role match: ${count}`, count };
		}
		return { found: false, how: null, reason: 'selector and role/name both failed to re-locate' };
	} catch (error) {
		return { found: false, how: null, reason: String(error?.message ?? error).slice(0, 150) };
	}
}

/**
 * Detects what kind of transition the page went through since `beforeUrl`
 * and `beforeDocumentKey`: 'none' | 'spa-navigation' | 'document-navigation'
 * | 'reload'. SPA navigation = URL changed without a new document.
 */
export async function detectTransition(page, { beforeUrl, beforeDocumentKey } = {}) {
	if (!page || page.isClosed?.()) return { kind: 'disconnected', url: null };
	let url = null;
	try { url = page.url(); } catch { return { kind: 'disconnected', url: null }; }
	if (beforeUrl && url !== beforeUrl) {
		// A new document resets all page state (event listeners, observers).
		let documentKey = beforeDocumentKey;
		try {
			documentKey = await page.evaluate(() => window.__qaseFuncDocumentKey ?? null);
		} catch { /* page navigating */ }
		if (!beforeDocumentKey || documentKey !== beforeDocumentKey) {
			return { kind: 'document-navigation', url };
		}
		return { kind: 'spa-navigation', url };
	}
	return { kind: 'none', url };
}

/**
 * Stamps a document key so later transitions can tell reloads from SPA
 * route changes. Returns the key.
 */
export async function stampDocumentKey(page) {
	if (!page || page.isClosed?.()) return null;
	try {
		return await page.evaluate(() => {
			if (!window.__qaseFuncDocumentKey) window.__qaseFuncDocumentKey = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			return window.__qaseFuncDocumentKey;
		});
	} catch { return null; }
}

/**
 * Mark an element's references as stale after a re-render: the caller's
 * inventory entry survives (identification is still valid) but its live
 * locator must be re-resolved before the next action.
 */
export function markStale(element, reason) {
	return { ...element, stale: true, staleReason: String(reason).slice(0, 150) };
}
