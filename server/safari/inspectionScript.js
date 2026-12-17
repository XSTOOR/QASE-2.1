/**
 * Safari DOM Intelligence Engine — Phase 03 · full-fidelity in-page
 * extraction script (ticket #23532).
 *
 * Runs INSIDE the Safari page via W3C Execute Script (facade.evaluate).
 * Read-only by construction (no writes, no storage, no cookie access — the
 * facade's write-blocking guard rejects scripts with those shapes).
 * Collects everything the 26-field record contract needs server-side:
 * hierarchy (parent/child ids), selectors, rects, visibility, state
 * booleans, accessible-name inputs, child <option> inventories, open
 * shadow DOM, same-origin iframes, and honest restriction records for
 * closed shadow roots and cross-origin frames.
 *
 * HONESTY: in tests this script is fed a fake payload by a labeled fake
 * driver — never presented as proof of native Safari behavior. Live
 * validation is deferred until a real macOS WebDriver endpoint exists.
 *
 * No CDP, no Chromium APIs, no WebKit branding: plain JS DOM APIs only.
 */
import { trustedScript } from './trustedProbe.js';

const _SAFARI_DOM_EXTRACTION_SCRIPT_V2 = `
(() => {
	const records = [];
	const restrictions = [];
	const seen = new WeakSet();
	let seq = 0;
	const MAX_TEXT = 4000;
	const MAX_DEPTH = 60;
	const MAX_OPTIONS = 25;

	function visibleState(node, rect) {
		const style = window.getComputedStyle(node);
		if (style.display === 'none' || style.visibility === 'hidden') return 'hidden';
		if (rect.width === 0 && rect.height === 0) return 'zero-size';
		return 'visible';
	}
	function stateOf(node, attributes) {
		const disabled = node.disabled === true || attributes.disabled !== undefined;
		const readonly = node.readOnly === true || attributes.readonly !== undefined;
		const required = node.required === true || attributes.required !== undefined;
		const checked = node.type === 'checkbox' || node.type === 'radio' ? (node.checked === true) : undefined;
		const selected = node.tagName === 'OPTION' ? (node.selected === true) : undefined;
		return { disabled, readonly, required, checked, selected, multiple: node.multiple === true };
	}
	function childOptionsOf(node) {
		if (node.tagName !== 'SELECT') return null;
		const options = [];
		try {
			for (const option of node.querySelectorAll('option')) {
				if (options.length >= MAX_OPTIONS) break;
				options.push({
					value: option.value ?? '',
					text: (option.textContent ?? '').trim().slice(0, 200),
					selected: option.selected === true
				});
			}
		} catch (error) { /* honest empty, re-query below catches detach */ }
		return options;
	}
	function walk(root, contextId, parentElementId, depth) {
		if (depth > MAX_DEPTH) {
			restrictions.push({ contextId, reason: 'max-depth reached: subtree beyond ' + MAX_DEPTH + ' levels recorded as limited' });
			return;
		}
		let node = root.firstChild;
		while (node) {
			if (node.nodeType === 1 /* ELEMENT_NODE */) {
				if (seen.has(node)) { node = node.nextSibling; continue; }
				seen.add(node);
				const elementId = 'safari-el-' + (seq++);
				const attributes = {};
				for (const attribute of node.attributes) attributes[attribute.name] = attribute.value;
				const rect = node.getBoundingClientRect();
				const record = {
					elementId,
					parentElementId: parentElementId ?? null,
					childElementIds: [],
					tagName: node.tagName.toLowerCase(),
					role: attributes.role ?? '',
					elementType: String(node.getAttribute('type') ?? ''),
					attributes,
					text: (node.textContent ?? '').trim().slice(0, MAX_TEXT),
					directText: (node.childNodes && node.childNodes.length) ? Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.nodeValue).join(' ').trim().slice(0, MAX_TEXT) : '',
					ariaLabel: attributes['aria-label'] ?? '',
					ariaLabelledby: attributes['aria-labelledby'] ?? '',
					value: (node.value !== undefined && node.value !== null && String(node.value).slice(0, 200)) || attributes.value ?? '',
					alt: attributes.alt ?? '',
					title: attributes.title ?? '',
					placeholder: attributes.placeholder ?? '',
					cssSelector: '',
					xpathSelector: '',
					rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					visibilityState: visibleState(node, rect),
					state: stateOf(node, attributes),
					childOptions: childOptionsOf(node),
					contextId
				};
				records.push(record);
				if (parentElementId) {
					const parent = records.find(r => r.elementId === parentElementId);
					if (parent) parent.childElementIds.push(elementId);
				}
				// Open shadow DOM: walk it as a shadow context.
				if (node.shadowRoot) {
					const shadowContextId = contextId + '/shadow';
					walk(node.shadowRoot, shadowContextId, elementId, depth + 1);
				} else if (node.tagName === 'IFRAME') {
					const frameSegment = 'frame' + (attributes.name || attributes.id || seq);
					const frameContextId = contextId + '/' + frameSegment;
					try {
						if (node.contentDocument) {
							walk(node.contentDocument, frameContextId, elementId, depth + 1);
						} else {
							restrictions.push({ contextId: frameContextId, frame: attributes.src ?? '(srcless iframe)', reason: 'cross-origin iframe: access restricted by browser security policy' });
						}
					} catch (error) {
						restrictions.push({ contextId: frameContextId, frame: attributes.src ?? '(srcless iframe)', reason: 'cross-origin iframe: access restricted by browser security policy' });
					}
				} else {
					walk(node, contextId, elementId, depth + 1);
				}
			}
			node = node.nextSibling;
		}
	}
	// CSS/XPath selectors are built server-side (dom/selectors.js pure
	// functions) — the script keeps transport lean; only raw tree data here.
	walk(document, 'document', null, 0);
	return {
		records,
		restrictions,
		closedShadowHosts: [],
		documentUrl: location.origin + location.pathname,
		extractedAt: new Date().toISOString()
	};
})();
`;
export const SAFARI_DOM_EXTRACTION_SCRIPT_V2 = trustedScript(_SAFARI_DOM_EXTRACTION_SCRIPT_V2);

/**
 * Validating re-query script: counts matches for each CSS/XPath selector
 * (passive: querySelectorAll / document.evaluate only, never clicks).
 * Mirrors the validation shape of dom/selectors.js validateSelectors.
 */
const _SAFARI_DOM_SELECTOR_VALIDATION_SCRIPT = `
((cssList, xpathList) => {
	const out = { css: [], xpath: [] };
	for (const selector of cssList) {
		try { out.css.push(document.querySelectorAll(selector).length); } catch { out.css.push(-1); }
	}
	for (const selector of xpathList) {
		try {
			const result = document.evaluate(selector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
			out.xpath.push(result.snapshotLength);
		} catch { out.xpath.push(-1); }
	}
	return out;
})`;

/**
 * In-page closed-shadow-host probe: elements with attachShadow patterns are
 * not detectable from JS when closed; the honest path is that shadowRoot
 * access returns null. We record the restriction when a custom element
 * host is encountered with no accessible shadowRoot (contextual best-effort).
 */
const _SAFARI_DOM_CLOSED_SHADOW_PROBE = `
(() => {
	const suspects = [];
	for (const node of document.querySelectorAll('*')) {
		if (node.tagName.includes('-') && !node.shadowRoot) {
			suspects.push(node.tagName.toLowerCase());
		}
	}
	return { closedShadowHosts: suspects.slice(0, 50) };
})()
`;
export const SAFARI_DOM_CLOSED_SHADOW_PROBE = trustedScript(_SAFARI_DOM_CLOSED_SHADOW_PROBE);
export const SAFARI_DOM_SELECTOR_VALIDATION_SCRIPT = trustedScript(_SAFARI_DOM_SELECTOR_VALIDATION_SCRIPT);
