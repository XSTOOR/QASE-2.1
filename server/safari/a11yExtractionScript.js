/**
 * Safari DOM Intelligence Engine — Phase 07 · a11y in-page extraction
 * script (ticket #23881).
 *
 * Runs INSIDE the Safari page via W3C Execute Script (facade.evaluate).
 * Read-only by construction: no writes, no storage, no cookie access —
 * the facade's write-blocking guard rejects scripts with those shapes.
 *
 * Harvests, per element, everything the REUSED pure Chrome static checks
 * consume (names/images/forms/headings/landmarks/aria/interactive — checks
 * over a DOM record array), PLUS the Safari-only additions per the Phase 07
 * prompt: color/backgroundColor/opacity + fontSize/fontWeight for the
 * contrast engine (§2.9), focus/:focus-visible styles for the focus engine
 * (§2.8), accessible-name parts in AccName precedence order (§2.5), and
 * label[for] associations (§2.4).
 *
 * Walking conventions are the Phase 04 V2 patterns: open shadow roots walked
 * as '/shadow' contexts, same-origin iframes walked as '/frame<segment>'
 * contexts, closed shadow roots and cross-origin frames recorded as honest
 * restriction records — never accessed (§2.5 security rules).
 *
 * Sensitive values (password inputs, value attributes of password fields)
 * are scrubbed IN THE PAGE before the payload ever leaves the browser
 * (dom/properties.js redaction conventions).
 *
 * HONESTY: in tests this script is fed a fake payload by a labeled fake
 * driver — never presented as proof of native Safari behavior. Live
 * validation is deferred until a real macOS WebDriver endpoint exists.
 *
 * No CDP, no Chromium APIs, no WebKit branding: plain JS DOM APIs only.
 */
import { trustedScript } from './trustedProbe.js';

const _SAFARI_A11Y_EXTRACTION_SCRIPT = `
(() => {
	const records = [];
	const restrictions = [];
	const seen = new WeakSet();
	let seq = 0;
	const MAX_TEXT = 2000;
	const MAX_DEPTH = 60;
	const SENSITIVE_INPUT_TYPES = ['password', 'hidden'];
	const SENSITIVE_ATTR_NAMES = ['value', 'data-secret', 'data-token'];

	function scrub(attributes, node) {
		const type = String(node.getAttribute('type') ?? '').toLowerCase();
		const out = {};
		for (const name of Object.keys(attributes)) {
			if (SENSITIVE_ATTR_NAMES.includes(name) || (name === 'value' && node.tagName === 'INPUT' && (type === 'password' || type === 'hidden'))) {
				out[name] = node.tagName === 'INPUT' && SENSITIVE_INPUT_TYPES.includes(type) ? '(redacted)' : '';
			} else {
				out[name] = String(attributes[name]).slice(0, 2000);
			}
		}
		return out;
	}

	function isSensitive(node) {
		const type = String(node.getAttribute('type') ?? '').toLowerCase();
		return node.tagName === 'INPUT' && SENSITIVE_INPUT_TYPES.includes(type);
	}

	function computedOf(node) {
		const style = window.getComputedStyle(node);
		return {
			display: style.display,
			visibility: style.visibility,
			opacity: style.opacity,
			position: style.position,
			overflow: style.overflow,
			cursor: style.cursor,
			fontSize: style.fontSize,
			fontWeight: style.fontWeight,
			zIndex: style.zIndex,
			color: style.color,
			backgroundColor: style.backgroundColor,
			backgroundImage: style.backgroundImage,
			outlineColor: style.outlineColor,
			outlineStyle: style.outlineStyle,
			outlineWidth: style.outlineWidth
		};
	}

	function focusStylesOf(node) {
		try {
			const focusStyle = window.getComputedStyle(node, ':focus');
			const focusVisibleStyle = window.getComputedStyle(node, ':focus-visible');
			const styles = {
				focusOutlineWidth: focusStyle.outlineWidth,
				focusOutlineStyle: focusStyle.outlineStyle,
				focusOutlineColor: focusStyle.outlineColor,
				focusBoxShadow: focusStyle.boxShadow,
				focusVisibleOutlineWidth: focusVisibleStyle.outlineWidth,
				focusVisibleOutlineStyle: focusVisibleStyle.outlineStyle,
				focusVisibleOutlineColor: focusVisibleStyle.outlineColor
			};
			// Some engines (Chromium-core, incl. Edge) return '' for pseudo-class
			// outline queries until the element is genuinely focused — an empty
			// computed value is NOT evidence of 'no indicator'. Mark unavailable so
			// the analyzer counts it unknown instead of emitting a false positive.
			if (String(styles.focusOutlineWidth) === '' && String(styles.focusVisibleOutlineWidth) === '') {
				return { ...styles, pseudoUnavailable: true, unavailable: true };
			}
			return styles;
		} catch (error) {
			return { unavailable: true };
		}
	}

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
				if (options.length >= 25) break;
				options.push({
					value: option.value ?? '',
					text: (option.textContent ?? '').trim().slice(0, 200),
					selected: option.selected === true
				});
			}
		} catch (error) { /* honest empty */ }
		return options;
	}

	function textOf(node) {
		return (node.textContent ?? '').trim().slice(0, MAX_TEXT);
	}

	function directTextOf(node) {
		if (!node.childNodes || !node.childNodes.length) return '';
		return Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.nodeValue).join(' ').trim().slice(0, MAX_TEXT);
	}

	function namePartsOf(node, attributes) {
		const parts = {
			ariaLabel: String(attributes['aria-label'] ?? '').slice(0, 500),
			ariaLabelledby: String(attributes['aria-labelledby'] ?? '').slice(0, 500),
			ariaDescribedby: String(attributes['aria-describedby'] ?? '').slice(0, 500),
			labelFor: node.tagName === 'LABEL' && attributes.for ? String(attributes.for).slice(0, 200) : (node.tagName !== 'LABEL' ? null : undefined),
			title: String(attributes.title ?? '').slice(0, 500),
			alt: String(attributes.alt ?? '').slice(0, 500),
			placeholder: String(attributes.placeholder ?? '').slice(0, 500),
			value: isSensitive(node) ? '' : String(node.value ?? '').slice(0, 500),
			text: textOf(node),
			directText: directTextOf(node)
		};
		return parts;
	}

	function walk(root, contextId, parentElementId, depth) {
		if (depth > MAX_DEPTH) {
			restrictions.push({ contextId, reason: 'max-depth reached: subtree beyond ' + MAX_DEPTH + ' levels recorded as limited' });
			return;
		}
		let node = root.firstChild;
		while (node) {
			if (node.nodeType === 1) {
				if (seen.has(node)) { node = node.nextSibling; continue; }
				seen.add(node);
				const elementId = 'safari-el-' + (seq++);
				const rawAttributes = {};
				for (const attribute of node.attributes) rawAttributes[attribute.name] = attribute.value;
				const attributes = scrub(rawAttributes, node);
				const rect = node.getBoundingClientRect();
				const tag = node.tagName.toLowerCase();
				const record = {
					elementId,
					parentElementId: parentElementId ?? null,
					childElementIds: [],
					tagName: tag,
					role: attributes.role ?? '',
					elementType: String(node.getAttribute('type') ?? ''),
					attributes,
					text: textOf(node),
					directText: directTextOf(node),
					ariaLabel: attributes['aria-label'] ?? '',
					ariaLabelledby: attributes['aria-labelledby'] ?? '',
					value: isSensitive(node) ? '(redacted)' : ((node.value !== undefined && node.value !== null && String(node.value).slice(0, 200)) || (attributes.value ?? '')),
					alt: attributes.alt ?? '',
					title: attributes.title ?? '',
					placeholder: attributes.placeholder ?? '',
					href: attributes.href ?? '',
					src: attributes.src ?? '',
					labelFor: node.tagName === 'LABEL' && attributes.for ? String(attributes.for) : null,
					childCount: 0,
					childOptions: childOptionsOf(node),
					rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					viewportRect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					visibilityState: visibleState(node, rect),
					state: stateOf(node, rawAttributes),
					computed: computedOf(node),
					focusStyles: focusStylesOf(node),
					accessibleNameParts: namePartsOf(node, rawAttributes),
					contextId
				};
				records.push(record);
				if (parentElementId) {
					const parent = records.find(r => r.elementId === parentElementId);
					if (parent) { parent.childElementIds.push(elementId); parent.childCount += 1; }
				}
				if (node.shadowRoot) {
					const shadowContextId = contextId + '/shadow';
					walk(node.shadowRoot, shadowContextId, elementId, depth + 1);
				} else if (tag === 'iframe') {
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

	try {
		walk(document, 'main', null, 0);
	} catch (error) {
		return { ok: false, reason: 'extraction failed: ' + String(error && error.message ? error.message : error) };
	}
	return {
		ok: true,
		records,
		restrictions,
		documentUrl: String(location.href),
		documentTitle: String(document.title ?? ''),
		extractedAt: new Date().toISOString(),
		truncated: { textAt: MAX_TEXT, depthAt: MAX_DEPTH }
	};
})()
`;
export const SAFARI_A11Y_EXTRACTION_SCRIPT = trustedScript(_SAFARI_A11Y_EXTRACTION_SCRIPT);

/**
 * PURE server-side helpers for the raw Safari payload (used by tests with
 * labeled fakes and by the record mapper). Kept out of the page script so
 * the injected payload stays minimal.
 */

/** Accessible name in AccName precedence order (spec §2.5 requirement). */
export function computeAccessibleNameFromParts(parts, labelIndex, { resolveLabelledby } = {}) {
	if (!parts) return '';
	// 1. aria-labelledby (refs resolved by the mapper which has the id index)
	if (String(parts.ariaLabelledby ?? '').trim()) {
		const resolved = resolveLabelledby ? resolveLabelledby(parts.ariaLabelledby) : null;
		if (resolved) return resolved;
	}
	// 2. aria-label
	if (String(parts.ariaLabel ?? '').trim()) return String(parts.ariaLabel).trim();
	// 3. native label association (resolved by the mapper via labelIndex)
	// 4. alt (images)
	if (String(parts.alt ?? '').trim()) return String(parts.alt).trim();
	// 5. contents (direct text first, full text as fallback)
	if (String(parts.directText ?? '').trim()) return String(parts.directText).trim();
	if (String(parts.text ?? '').trim()) return String(parts.text).trim();
	// 6. title
	if (String(parts.title ?? '').trim()) return String(parts.title).trim();
	// 7. value (inputs — sensitive values already scrubbed in-page)
	if (String(parts.value ?? '').trim()) return String(parts.value).trim();
	return '';
}
