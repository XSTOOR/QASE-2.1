/**
 * Selector generation + validation + reliability for the DOM Inspection
 * Engine (Phase 3.3).
 *
 * Strategy order (Requirement 4): #id (when unique) > [data-test*] / [aria-*]
 * / semantic role+name > nth-of-type path. Dynamic classnames and any
 * __qase-generated attribute are NEVER used. Validation re-queries the live
 * page (passive: querySelectorAll only) and computes reliability:
 *   high   = unique, stable strategy (id / data-test / aria / role+name)
 *   medium = unique but positional (nth-of-type path)
 *   low    = ambiguous or invalid
 */
const MAX_TEXT_IN_SELECTOR = 40;
const CLASS_PATTERN = /^[A-Za-z_-][\w-]{0,40}$/;
/** Classnames that look machine-generated (css-modules/hashed) — unstable. */
const GENERATED_CLASS = /^(is|has|css|jsx|sc|chakra|svelte)-|[\w-]*\d[\d\w]{5,}|^_?[a-z]*-_?[a-z0-9]{6,}/i;
const UNSTABLE_ATTR = /^(data-(?:reactid|v-|svelte-|vueid)|ng-|aria-owns|formcontrolname)/i;

/** Build positional context from every visited node, including non-interactive parents. */
export function selectorContext(records) {
	const byId = new Map();
	const seenIds = new Set();
	const duplicateIds = new Set();
	const groups = new Map();
	const siblingCounts = new Map();
	for (const record of records) {
		byId.set(record.elementId, record);
		const id = record.attributes?.id;
		if (id && seenIds.has(id)) duplicateIds.add(id);
		if (id) seenIds.add(id);
		const key = JSON.stringify([record.parentElementId, record.tagName]);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(record.elementId);
	}
	for (const siblings of groups.values()) {
		siblings.forEach((id, index) => siblingCounts.set(id, { sameTag: siblings.length, index }));
	}
	return { byId, duplicateIds, siblingCounts };
}

/** CSS selector for one element record (from extract.js) within page context. */
export function buildCssSelector(element, context = {}) {
	const tag = String(element.tagName || '').toLowerCase();
	const attributes = element.attributes || {};
	const type = element.elementType;

	// 1. #id — only when unique in the page snapshot.
	if (attributes.id && !context.duplicateIds?.has(attributes.id)) {
		return { selector: `#${cssEscape(attributes.id)}`, strategy: 'id' };
	}

	// 2. Stable test/automation attributes.
	for (const name of ['data-test', 'data-testid', 'data-test-id', 'data-qa', 'data-cy', 'data-automation-id']) {
		if (attributes[name] && !UNSTABLE_ATTR.test(name)) {
			return { selector: `${maybeTag(tag)}[${attr(name)}="${attrValue(attributes[name])}"]`, strategy: 'test-attribute' };
		}
	}

	// 3. ARIA name/role semantics (author's intent).
	const ariaLabel = element.aria?.label;
	if (ariaLabel && ariaLabel.length <= MAX_TEXT_IN_SELECTOR) {
		return { selector: `${maybeTag(tag)}[aria-label="${attrValue(ariaLabel)}"]`, strategy: 'aria-label' };
	}
	if (type === 'checkbox' || type === 'radio' || attributes.name) {
		if (attributes.name && ['input', 'select', 'textarea'].includes(tag)) {
			return { selector: `${maybeTag(tag)}[name="${attrValue(attributes.name)}"]`, strategy: 'name' };
		}
	}

	// 4. Text content for anchors/buttons (unique text short enough to be stable).
	// Real CSS: :nth-of-type scoped attribute-free text selectors are not
	// expressible in querySelectorAll, so text matching falls to XPath; the
	// CSS strategy here is a positional path and the TEXT selector is stored
	// via buildXPath. Playwright :has-text() would be queryable by the actor
	// but NOT by the passive querySelectorAll validation — keep the stored
	// CSS selector always document-queryable.
	if (['a', 'button'].includes(tag) && element.text && element.text.length <= MAX_TEXT_IN_SELECTOR && !/["\\]/.test(element.text)) {
		return { selector: buildPath(element, context), strategy: 'path', textMatch: element.text };
	}

	// 5. Positional path (medium reliability): port of pageAudit cssPath.
	return { selector: buildPath(element, context), strategy: 'path' };
}

/** Positional nth-of-type path, depth-capped like pageAudit's cssPath. */
function buildPath(element, context) {
	const parts = [];
	let node = element;
	let depth = 0;
	while (node && depth < 5 && node.tagName !== 'html' && node.tagName !== 'body') {
		let part = String(node.tagName || '').toLowerCase();
		const attributes = node.attributes || {};
		if (attributes.id && !context.duplicateIds?.has(attributes.id)) {
			parts.unshift(`#${cssEscape(attributes.id)}`);
			break;
		}
		const classes = [...(attributes.class || '').split(/\s+/)].filter(name => CLASS_PATTERN.test(name) && !GENERATED_CLASS.test(name)).slice(0, 2);
		if (classes.length) part += `.${classes.map(cssEscape).join('.')}`;
		const raw = context.siblingCounts?.get ? context.siblingCounts.get(node.elementId) : context.siblingCounts?.[node.elementId];
		const sibling = raw;
		if (sibling && sibling.sameTag > 1) part += `:nth-of-type(${sibling.index + 1})`;
		parts.unshift(part);
		node = node.parent ?? context.byId?.get(node.parentElementId);
		depth++;
	}
	if (!parts.length) return String(element.tagName || '*').toLowerCase();
	// A sibling index is relative to its parent. Without this anchor a
	// first button inside a dialog also matches a first button under body.
	if (node?.tagName === 'body' && parts[0].includes(':nth-of-type(')) parts.unshift('body');
	return parts.join(' > ');
}

/** XPath: only when it adds value over CSS (unique id absent). */
export function buildXPath(element, context = {}) {
	const tag = String(element.tagName || '').toLowerCase();
	const attributes = element.attributes || {};
	if (attributes.id && !context.duplicateIds?.has(attributes.id)) {
		return { selector: `//*[@id="${attrValue(attributes.id)}"]`, strategy: 'id' };
	}
	// Role+name XPath when CSS fell back to a positional path.
	const role = element.aria?.role;
	const label = element.aria?.label;
	if (role && label && label.length <= MAX_TEXT_IN_SELECTOR) {
		return { selector: `//*[@role="${attrValue(role)}" and @aria-label="${attrValue(label)}"]`, strategy: 'role-name' };
	}
	if (['a', 'button'].includes(tag) && element.text && element.text.length <= MAX_TEXT_IN_SELECTOR && !/["\\]/.test(element.text)) {
		return { selector: `//${tag}[normalize-space(text())="${attrValue(element.text)}"]`, strategy: 'text' };
	}
	return null; // CSS path already covers positional identity; XPath adds nothing.
}

/**
 * Validates selectors against the live page. Passive by construction:
 * only querySelectorAll / evaluate re-queries, never clicks.
 * Returns a per-element validation map keyed by elementId.
 */
export async function validateSelectors(page, records, { sample } = {}) {
	const chosen = sample ? sampleRecords(records, sample) : records;
	const results = new Map();
	const script = `((css, xpath) => {
    const out = [];
    for (const selector of css) {
      try { out.push(document.querySelectorAll(selector).length); } catch { out.push(-1); }
    }
    for (const selector of xpath) {
      try { out.push(document.evaluate(xpathCount(selector), document, null, 9, null) ? (function () { try { return document.evaluate('count(' + selector + ')', document, null, 1, null).numberValue; } catch { return -1; } })() : -1); } catch { out.push(-1); }
    }
    return out;
  })`;
	// Simpler and robust: run one evaluate that counts both kinds directly.
	const cssList = [];
	const xpathList = [];
	const order = [];
	for (const record of chosen) {
		if (record.cssSelector) { cssList.push(record.cssSelector); order.push({ id: record.elementId, kind: 'css' }); }
		if (record.xpathSelector) { xpathList.push(record.xpathSelector); order.push({ id: record.elementId, kind: 'xpath' }); }
	}
	const counts = await page.evaluate(`((css, xpath) => {
    const out = { css: [], xpath: [] };
    for (const selector of css) {
      try { out.css.push(document.querySelectorAll(selector).length); } catch { out.css.push(-1); }
    }
    for (const selector of xpath) {
      try { const r = document.evaluate(selector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); out.xpath.push(r.snapshotLength); } catch { out.xpath.push(-1); }
    }
    return out;
  })(${JSON.stringify(cssList)}, ${JSON.stringify(xpathList)})`).catch(() => null);
	let cssIndex = 0, xpathIndex = 0;
	for (const entry of order) {
		let count = -1;
		if (entry.kind === 'css') count = counts ? counts.css[cssIndex++] : -1;
		else count = counts ? counts.xpath[xpathIndex++] : -1;
		if (count === -1) continue; // evaluation failed: leave unvalidated (honest PARTIAL)
		const result = results.get(entry.id) || {};
		result[entry.kind] = count;
		results.set(entry.id, result);
	}
	return results;
}

function sampleRecords(records, sample) {
	if (!Number.isFinite(sample) || sample <= 0 || records.length <= sample) return records;
	const step = records.length / sample;
	const picked = [];
	for (let i = 0; i < sample; i++) picked.push(records[Math.floor(i * step)]);
	return picked;
}

/** Reliability for a record given its validation counts. */
export function selectorReliability(record, validation, strategy) {
	const counts = validation?.get?.(record.elementId) || validation || {};
	const cssCount = counts.css;
	const unique = cssCount === 1;
	if (cssCount === 0) return { score: 'low', reason: 'invalid', uniqueMatch: false, matchCount: 0 };
	if (!unique && cssCount > 1) return { score: 'low', reason: 'ambiguous', uniqueMatch: false, matchCount: cssCount };
	if (cssCount === undefined) return { score: 'unknown', reason: 'unvalidated', uniqueMatch: null };
	if (cssCount === 1) {
		const stable = ['id', 'test-attribute', 'aria-label', 'name', 'role-name'].includes(strategy);
		return { score: stable ? 'high' : 'medium', reason: stable ? 'stable strategy, unique' : 'unique but positional', uniqueMatch: true, matchCount: 1 };
	}
	return { score: 'low', reason: 'unexpected count', uniqueMatch: false, matchCount: cssCount };
}

const cssEscape = value => String(value).replace(/([^\w-])/g, '\\$1');
const attr = name => String(name).replace(/([^\w-])/g, '\\$1');
const attrValue = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const maybeTag = tag => tag || '';
