/**
 * Safari CSS & Layout Analysis — Phase 06 · in-page harvest script
 * (ticket #23872).
 *
 * In-page extraction for CSSInspectionService / ElementGeometryService,
 * injected via pageFacade.evaluate (script-length-capped, write-blocking
 * guard active). Read-only by construction: only tree walking,
 * getComputedStyle, getBoundingClientRect and scroll-dimension reads —
 * no event dispatch, no DOM writes.
 *
 * Element records carry the Phase 05 element-id convention
 * ("snap-el-<n>") so CSS/layout findings link back to DOM snapshot ids,
 * plus contextId paths ('document', '.../shadow', '.../frame<segment>')
 * mirroring SAFARI_DOM_SNAPSHOT_SCRIPT.
 *
 * HONESTY: unit tests feed this script's output via labeled fake drivers.
 * Live validation runs on real WebKit via launchTestBrowser
 * (QASE_WEBKIT_TESTS=1); real Safari deferred to a macOS WebDriver
 * endpoint. No CDP, no Chromium APIs.
 */
export const SAFARI_LAYOUT_SCRIPT_ID = 'safari-layout-harvest-v1';

/**
 * The harvest script. MAX_ELEMENTS, MAX_DEPTH and the property list are
 * templated by the server via buildSafariLayoutScript().
 */
import { trustedScript } from './trustedProbe.js';

const _LAYOUT_SCRIPT = `
(() => {
	const MAX_ELEMENTS = __MAX_ELEMENTS__;
	const MAX_DEPTH = __MAX_DEPTH__;
	const PROPERTIES = __PROPERTIES__;
	const SWEEP_CUSTOM = __SWEEP_CUSTOM__;
	const MAX_STYLE_TEXT = 300;
	const records = [];
	const restrictions = [];
	const seen = new WeakSet();
	let seq = 0;
	let truncatedDepth = false;
	let truncatedElements = false;
	let discovered = 0;

	function readStyle(node, contextId) {
		const style = {};
		try {
			const computed = window.getComputedStyle(node);
			for (const property of PROPERTIES) {
				try {
					const value = computed.getPropertyValue(property);
					style[property] = value === undefined ? null : String(value).slice(0, MAX_STYLE_TEXT);
				} catch (error) {
					style[property] = null;
					restrictions.push({ contextId, reason: 'computed style property "' + property + '" unavailable for ' + node.tagName.toLowerCase() + ': ' + String(error && error.message ? error.message : error) });
				}
			}
		} catch (error) {
			restrictions.push({ contextId, reason: 'getComputedStyle failed for ' + node.tagName.toLowerCase() + ': ' + String(error && error.message ? error.message : error) });
		}
		return style;
	}

	function customPropertiesOf(node, computed) {
		// CSS custom properties sweep: declared inline custom properties plus
		// any custom properties visible in computed style (full profile only).
		if (!SWEEP_CUSTOM) return {};
		const custom = {};
		try {
			const inline = node.style;
			if (inline) {
				for (let i = 0; i < inline.length; i++) {
					const name = inline.item(i);
					if (name && name.startsWith('--')) {
						custom[name] = String(inline.getPropertyValue(name)).slice(0, MAX_STYLE_TEXT);
					}
				}
			}
			if (computed) {
				// Custom properties inherit: computed style on WebKit exposes
				// declared custom properties (including inherited ones).
				for (let i = 0; i < computed.length; i++) {
					const name = computed.item(i);
					if (name && name.startsWith('--')) {
						try {
							const value = computed.getPropertyValue(name);
							if (value && value !== '') custom[name] = String(value).slice(0, MAX_STYLE_TEXT);
						} catch (error) { /* per-property failure tolerated */ }
					}
				}
			}
		} catch (error) {
			restrictions.push({ contextId: 'document', reason: 'custom property sweep failed for ' + node.tagName.toLowerCase() + ': ' + String(error && error.message ? error.message : error) });
			// (document-level fallback: the sweep runs per element, but the
			// failing context is not always recoverable here)
		}
		return custom;
	}

	function rectOf(node) {
		try {
			const r = node.getBoundingClientRect();
			return {
				x: Math.round(r.x), y: Math.round(r.y),
				width: Math.round(r.width), height: Math.round(r.height),
				top: Math.round(r.top), right: Math.round(r.right),
				bottom: Math.round(r.bottom), left: Math.round(r.left)
			};
		} catch (error) {
			return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, unavailable: true };
		}
	}

	function visibilityStateOf(node, rect, style) {
		if (style && (style.display === 'none' || style.visibility === 'hidden')) return 'hidden';
		if (style && style.opacity === '0') return 'transparent';
		if (rect.width === 0 && rect.height === 0) return 'zero-size';
		return 'visible';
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
				try {
					for (const attribute of node.attributes) attributes[attribute.name] = attribute.value;
				} catch (error) { /* attributes unavailable: tolerated */ }
				let style = {};
				let computed = null;
				try { computed = window.getComputedStyle(node); } catch (error) { computed = null; }
				style = readStyle(node, contextId);
				const rect = rectOf(node);
				const record = {
					elementId,
					parentElementId: parentElementId ?? null,
					tagName: node.tagName.toLowerCase(),
					id: node.id ?? '',
					classes: attributes.class ? attributes.class.split(/\\s+/).filter(Boolean) : [],
					role: attributes.role ?? '',
					attributes,
					rect,
					styles: style,
					customProperties: customPropertiesOf(node, computed),
					scrollWidth: tryNum(node, 'scrollWidth'),
					scrollHeight: tryNum(node, 'scrollHeight'),
					clientWidth: tryNum(node, 'clientWidth'),
					clientHeight: tryNum(node, 'clientHeight'),
					visibilityState: visibilityStateOf(node, rect, style),
					contextId,
					invisible: visibilityStateOf(node, rect, style) !== 'visible'
				};
				records.push(record);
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

	function tryNum(node, prop) {
		try { return Number(node[prop]) || 0; } catch (error) { return 0; }
	}

	walk(document, 'document', null, 0);
	return {
		records,
		restrictions,
		counts: { records: records.length, discovered, truncatedDepth, truncatedElements, maxElements: MAX_ELEMENTS, maxDepth: MAX_DEPTH },
		viewport: {
			innerWidth: window.innerWidth,
			innerHeight: window.innerHeight,
			devicePixelRatio: window.devicePixelRatio,
			scrollX: window.scrollX,
			scrollY: window.scrollY
		},
		document: {
			scrollWidth: document.documentElement.scrollWidth,
			scrollHeight: document.documentElement.scrollHeight,
			clientWidth: document.documentElement.clientWidth,
			clientHeight: document.documentElement.clientHeight
		},
		documentUrl: location.origin + location.pathname,
		documentTitle: document.title,
		capturedAt: new Date().toISOString()
	};
})();
`;

export const SAFARI_LAYOUT_SCRIPT = trustedScript(_LAYOUT_SCRIPT);
/** Substitute config limits + property list into the script template. */
export function buildSafariLayoutScript({ maxElements = 20000, maxDepth = 60, properties = [], sweepCustom = false } = {}) {
	// Config-parameterized variant of the trusted harvest script (provenance
	// mark re-applied to the substituted text — still module-authored).
	return trustedScript(String(SAFARI_LAYOUT_SCRIPT)
		.replace('__MAX_ELEMENTS__', String(Math.max(1, Math.floor(maxElements))))
		.replace('__MAX_DEPTH__', String(Math.max(1, Math.floor(maxDepth))))
		.replace('__PROPERTIES__', JSON.stringify(Array.isArray(properties) && properties.length > 0 ? properties : ['display']))
		.replace('__SWEEP_CUSTOM__', sweepCustom === true ? 'true' : 'false'));
}

/**
 * Fingerprint of the script shape for tests: the harvest script must never
 * reference write/destructive globals.
 */
export function assertLayoutScriptReadOnly(scriptText) {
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
	const text = String(scriptText);
	const hits = FORBIDDEN.filter(pattern => pattern.test(text));
	return hits;
}
