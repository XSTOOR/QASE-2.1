/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · capture script
 * (ticket #23805).
 *
 * In-page capture for DOMSnapshotService, injected via pageFacade.evaluate
 * (script-length-capped, write-blocking guard active). Read-only by
 * construction: only tree walking, getComputedStyle and
 * getBoundingClientRect reads — no event dispatch, no DOM writes.
 *
 * Output payload mirrors SAFARI_DOM_EXTRACTION_SCRIPT_V2 conventions
 * (records/restrictions/contextId paths) PLUS the snapshot-specific fields
 * the compareSnapshots record shape needs:
 *   - per element: tag/ids/classes/attributes, directText, parent/child ids,
 *     position/ordinal, rect, visibilityState, state (disabled/checked/
 *     selected/expanded), accessible role+name, open shadow traversal
 *     (contextId '/shadow' suffix), same-origin frame recursion
 *     ('/frame<segment>'), elementCount accounting.
 *   - dual value capture: valueAttribute (HTML attribute) AND valueProperty
 *     (runtime .value) — the runtime property is where user-typed state
 *     lives; the attribute never updates (2.6 requirement).
 *   - counts: { records, discovered, truncatedDepth, truncatedElements } so
 *     the server can mark partially completed honestly.
 *   - document fingerprints: pre/post structural digests taken by the caller
 *     (run the script twice or the settle probe) to detect DOM mutation
 *     DURING capture.
 *
 * HONESTY: in unit tests the script's output is fed by a labeled fake
 * driver. Live validation runs on real WebKit via launchTestBrowser
 * (QASE_WEBKIT_TESTS=1) and is deferred to a real macOS WebDriver endpoint
 * for actual Safari.
 *
 * No CDP, no Chromium APIs: plain JS DOM APIs only.
 */
export const SAFARI_SNAPSHOT_SCRIPT_ID = 'safari-dom-snapshot-v1';

/**
 * The capture script. MAX_ELEMENTS and MAX_DEPTH are templated by the
 * server (from resolved snapshot config) via buildSafariSnapshotScript().
 */
import { trustedScript } from './trustedProbe.js';

const _SNAPSHOT_SCRIPT = `
(() => {
	const MAX_ELEMENTS = __MAX_ELEMENTS__;
	const MAX_DEPTH = __MAX_DEPTH__;
	const MAX_TEXT = 4000;
	const records = [];
	const restrictions = [];
	const seen = new WeakSet();
	let seq = 0;
	let truncatedDepth = false;
	let truncatedElements = false;
	let discovered = 0;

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
		let expanded;
		try { if (typeof node.ariaExpanded === 'string') expanded = node.ariaExpanded; } catch (error) { /* absent */ }
		if (expanded === undefined && attributes['aria-expanded'] !== undefined) expanded = attributes['aria-expanded'];
		return { disabled, readonly, required, checked, selected, expanded, multiple: node.multiple === true };
	}
	function accessibleNameOf(node, attributes) {
		if (attributes['aria-labelledby']) return '';
		if (attributes['aria-label']) return attributes['aria-label'];
		if (node.labels && node.labels.length) return (node.labels[0].textContent || '').trim().slice(0, 200);
		if (attributes.title) return attributes.title;
		if (attributes.alt) return attributes.alt;
		return '';
	}
	function directTextOf(node) {
		let out = '';
		for (const child of node.childNodes) {
			if (child.nodeType === 3) out += child.nodeValue;
		}
		return out.replace(/\\s+/g, ' ').trim().slice(0, MAX_TEXT);
	}
	function walk(root, contextId, parentElementId, depth) {
		if (depth > MAX_DEPTH) {
			truncatedDepth = true;
			restrictions.push({ contextId, reason: 'max-depth reached: subtree beyond ' + MAX_DEPTH + ' levels recorded as limited' });
			return;
		}
		let node = root.firstChild;
		while (node) {
			if (node.nodeType === 1) {
				discovered++;
				if (records.length >= MAX_ELEMENTS) {
					truncatedElements = true;
					return;
				}
				if (seen.has(node)) { node = node.nextSibling; continue; }
				seen.add(node);
				const elementId = 'snap-el-' + (seq++);
				const attributes = {};
				for (const attribute of node.attributes) attributes[attribute.name] = attribute.value;
				const rect = node.getBoundingClientRect();
				const classes = attributes.class ? attributes.class.split(/\\s+/).filter(Boolean) : [];
				const isForm = node.value !== undefined && (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT' || node.tagName === 'OPTION');
				const record = {
					elementId,
					parentElementId: parentElementId ?? null,
					childElementIds: [],
					tagName: node.tagName.toLowerCase(),
					role: attributes.role ?? '',
					elementType: String(node.getAttribute('type') ?? ''),
					attributes,
					classes,
					text: (node.textContent ?? '').trim().slice(0, MAX_TEXT),
					directText: directTextOf(node),
					ariaLabel: attributes['aria-label'] ?? '',
					ariaLabelledby: attributes['aria-labelledby'] ?? '',
					accessibleName: accessibleNameOf(node, attributes),
					valueAttribute: isForm ? String(node.getAttribute('value') ?? '') : null,
					valueProperty: isForm ? (node.value === null || node.value === undefined ? '' : String(node.value).slice(0, 2000)) : null,
					alt: attributes.alt ?? '',
					title: attributes.title ?? '',
					placeholder: attributes.placeholder ?? '',
					rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					visibilityState: visibleState(node, rect),
					state: stateOf(node, attributes),
					contextId,
					interactive: isInteractive(node)
				};
				records.push(record);
				if (parentElementId) {
					const parent = records.find(r => r.elementId === parentElementId);
					if (parent) parent.childElementIds.push(elementId);
				}
				if (node.shadowRoot) {
					walk(node.shadowRoot, contextId + '/shadow', elementId, depth + 1);
				} else if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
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
	function isInteractive(node) {
		const tag = node.tagName;
		const attributes = {};
		for (const a of node.attributes) attributes[a.name] = a.value;
		if (tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'OPTION' || tag === 'SUMMARY' || tag === 'LABEL') return true;
		if (attributes.contenteditable !== undefined) return true;
		if (attributes.role && ['button', 'link', 'checkbox', 'radio', 'textbox', 'menuitem', 'tab', 'option', 'switch'].includes(attributes.role)) return true;
		return false;
	}
	walk(document, 'document', null, 0);
	return {
		records,
		restrictions,
		counts: { records: records.length, discovered, truncatedDepth, truncatedElements, maxElements: MAX_ELEMENTS, maxDepth: MAX_DEPTH },
		documentUrl: location.origin + location.pathname,
		documentTitle: document.title,
		capturedAt: new Date().toISOString()
	};
})();
`;

export const SAFARI_DOM_SNAPSHOT_SCRIPT = trustedScript(_SNAPSHOT_SCRIPT);
/** Substitute config limits into the script template. */
export function buildSafariSnapshotScript({ maxElements = 20000, maxDepth = 60 } = {}) {
	// Config-parameterized variant of the trusted snapshot script — still
	// module-authored (provenance mark re-applied to the substituted text).
	return trustedScript(String(SAFARI_DOM_SNAPSHOT_SCRIPT)
		.replace('__MAX_ELEMENTS__', String(Math.max(1, Math.floor(maxElements))))
		.replace('__MAX_DEPTH__', String(Math.max(1, Math.floor(maxDepth)))));
}

/**
 * Settle probe: readState complete + two animation frames elapsed. Cheap,
 * read-only; used by the readiness trigger and before comparing snapshots.
 */
const _SETTLE_SCRIPT = `
(() => {
	return new Promise((resolve) => {
		const ready = document.readyState;
		let frames = 0;
		function tick() {
			frames++;
			if (frames >= 2) {
				resolve({ readyState: ready, settledAt: new Date().toISOString(), frames });
			} else {
				requestAnimationFrame(tick);
			}
		}
		if (typeof requestAnimationFrame === 'function') {
			requestAnimationFrame(tick);
		} else {
			resolve({ readyState: ready, settledAt: new Date().toISOString(), frames: 0 });
		}
	});
})();
`;

export const SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT = trustedScript(_SETTLE_SCRIPT);
/**
 * Structural digest probe: a cheap fingerprint of the document's element
 * tree (tag + id + class + child count, in tree order). The capture service
 * runs this BEFORE and AFTER the capture script; a mismatch proves the DOM
 * mutated DURING capture → snapshot honestly marked partially completed.
 */
const _DIGEST_SCRIPT = `
(() => {
	let hash = 0;
	let count = 0;
	const LIMIT = 30000;
	function mix(part) {
		for (let i = 0; i < part.length; i++) {
			hash = (hash * 31 + part.charCodeAt(i)) | 0;
			count++;
			if (count > LIMIT) return;
		}
	}
	function digestNode(node) {
		if (count > LIMIT) return;
		mix(node.tagName + '|' + (node.id ?? '') + '|' + (node.className && typeof node.className === 'string' ? node.className : '') + '|' + node.childElementCount + ';');
		for (const child of node.children) digestNode(child);
	}
	digestNode(document.documentElement);
	return { digest: String(hash), elements: count };
})();
`;

export const SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT = trustedScript(_DIGEST_SCRIPT);
/**
 * Fingerprint of the capture script shape for tests: the script must never
 * reference write/destructive globals.
 */
export function assertSnapshotScriptReadOnly(scriptText) {
	const FORBIDDEN = [
		/document\s*\.\s*cookie\s*=/,
		/localStorage|sessionStorage/,
		/indexedDB/,
		/dispatchEvent|createEvent/,
		/\.click\(\)/,
		/appendChild|removeChild|insertBefore|replaceChild/,
		/\.remove\(\)/,
		/setAttribute|removeAttribute/,
		/innerHTML\s*=/,
		/outerHTML\s*=/,
		/window\.open/,
		/fetch\(|XMLHttpRequest/,
	];
	// Accept marked (String-object) trusted scripts transparently.
	const text = String(scriptText);
	const hits = FORBIDDEN.filter(pattern => pattern.test(text));
	return hits;
}
