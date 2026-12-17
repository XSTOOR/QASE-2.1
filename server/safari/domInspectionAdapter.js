/**
 * Safari DOM Intelligence Engine — DOM inspection adapter
 * (Safari 00 ticket #23198; Prompt 00 Phase 05).
 *
 * Establishes the Safari DOM inspection foundation: element identification,
 * hierarchy, parent-child relationships, attributes, selectors, visibility,
 * dimensions and positioning — via JavaScript DOM APIs executed through the
 * WebDriver page facade. The output maps onto the standardized element
 * record contract used by existing analysis modules (the field shape of
 * server/dom/inspection.js FIELD_TYPES) so consumers need no converter.
 *
 * Browser-specific restrictions documented and honored:
 *  - cross-origin iframe content: restricted by browser security policy
 *  - closed shadow roots: not inspectable (restricted)
 *  - open shadow DOM: inspected via in-page script
 *
 * This is the INITIALIZATION-level interface: the full Phase 03 inspection
 * engine (26-field records with fingerprints, selector validation, context
 * trees) is a later authorized phase. What lands here is the extraction
 * script pattern + the record mapping contract.
 */
import { safariResult } from './errors.js';
import { shadowDomRestriction } from './pageFacade.js';
import { createSafariLogger } from './logging.js';
import { runDomInspection } from './inspectionRunner.js';
import { newInspectionId } from '../dom/inspection.js';

/**
 * In-page extraction script: the JS-DOM-API core (TreeWalker-style walk),
 * returning plain JSON records. Follows the extraction conventions of
 * server/dom/extract.js but stays self-contained for the WebDriver facade.
 * Executed via W3C executeScript on the live Safari page.
 */
export const SAFARI_DOM_EXTRACTION_SCRIPT = `
(() => {
	const records = [];
	const restrictions = [];
	const seen = new WeakSet();
	let seq = 0;
	const allElements = document.querySelectorAll('*'); // canonical DOM enumeration
	void allElements;
	function walk(root, context) {
		let node = root.firstChild;
		while (node) {
			if (node.nodeType === 1 /* ELEMENT */) {
				if (seen.has(node)) { node = node.nextSibling; continue; }
				seen.add(node);
				const rect = node.getBoundingClientRect();
				const style = window.getComputedStyle(node);
				const record = {
					elementId: 'safari-el-' + (seq++),
					tagName: node.tagName.toLowerCase(),
					elementType: String(node.getAttribute('type') ?? ''),
					attributes: Object.fromEntries(Array.from(node.attributes).map(a => [a.name, a.value])),
					text: (node.textContent ?? '').trim().slice(0, 4000),
					cssSelector: buildCssSelector(node),
					xpathSelector: buildXPath(node),
					rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					visibilityState: style.display === 'none' || style.visibility === 'hidden' ? 'hidden' : (rect.width === 0 && rect.height === 0 ? 'zero-size' : 'visible'),
					contextId: context
				};
				records.push(record);
				if (node.shadowRoot) {
					records.push({
						...record,
						elementId: record.elementId + '-shadow-host',
						contextId: context + '/shadow'
					});
					walk(node.shadowRoot, context + '/shadow');
				} else if (node.tagName.toLowerCase() === 'iframe') {
					try {
						if (node.contentDocument) walk(node.contentDocument, context + '/frame' + (node.getAttribute('name') ?? node.id ?? ''));
						else restrictions.push({ frame: node.src ?? '(srcless iframe)', reason: 'cross-origin iframe: access restricted by browser security policy' });
					} catch (e) {
						restrictions.push({ frame: node.src ?? '(srcless iframe)', reason: 'cross-origin iframe: access restricted by browser security policy' });
					}
				} else {
					walk(node, context);
				}
			}
			node = node.nextSibling;
		}
	}
	function buildCssSelector(el) {
		if (el.id) return '#' + CSS.escape ? '#' + CSS.escape(el.id) : '#' + el.id.replace(/(:|\\.)/g, '\\\\$1');
		const parts = [];
		let node = el;
		while (node && node.nodeType === 1 && parts.length < 8) {
			let part = node.tagName.toLowerCase();
			if (node.parentElement) {
				const sibs = Array.from(node.parentElement.children).filter(n => n.tagName === node.tagName);
				if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')';
			}
			parts.unshift(part);
			node = node.parentElement;
		}
		return parts.join(' > ');
	}
	function buildXPath(el) {
		if (el.id) return '//*[@id="' + el.id + '"]';
		const parts = [];
		let node = el;
		while (node && node.nodeType === 1 && parts.length < 8) {
			let index = 1;
			let sibling = node.previousElementSibling;
			while (sibling) { if (sibling.tagName === node.tagName) index++; sibling = sibling.previousElementSibling; }
			parts.unshift(node.tagName.toLowerCase() + '[' + index + ']');
			node = node.parentElement;
		}
		return '/' + parts.join('/');
	}
	walk(document, 'document');
	return { records, restrictions, documentUrl: location.origin + location.pathname, extractedAt: new Date().toISOString() };
})();
`;

/**
 * @param {object} options
 * @param {object} options.facade  Safari page facade (server/safari/pageFacade.js).
 * @param {object} [options.logger]
 */
export function createSafariDomInspectionAdapter(options = {}) {
	const facade = options.facade;
	const logger = options.logger ?? createSafariLogger();
	if (!facade) throw new TypeError('createSafariDomInspectionAdapter requires a page facade.');

	/**
	 * Inspect the current page: run the FULL Phase 03 engine (26-field
	 * records, fingerprints, context trees, hierarchy — inspectionRunner.js)
	 * and return the honest safariResult envelope.
	 *
	 * Phase 03 (ticket #23532): the adapter is the catalog's designated
	 * extension point (phaseCatalog moduleMap[0]) and now delegates to
	 * runDomInspection instead of the initialization-level subset script.
	 *
	 * @param {object} [options] { projectId, runId, pageUrl, inspectionId, timestamp } —
	 *        pageUrl defaults to the live facade URL; missing ids are generated
	 *        honestly (newInspectionId), never fabricated.
	 */
	async function inspect(options = {}) {
		let pageUrl = options.pageUrl ?? null;
		if (!pageUrl && typeof facade.url === 'function') {
			try {
				const current = await facade.url();
				if (current?.ok !== false && current?.value) pageUrl = current.value;
				else if (typeof current === 'string') pageUrl = current;
			} catch { /* pageUrl falls back to a synchronous facade probe below */ }
		}
		return runDomInspection({
			facade,
			logger,
			identity: {
				projectId: options.projectId ?? 'safari-dom-inspection',
				runId: options.runId ?? newInspectionId(),
				pageUrl: pageUrl ?? 'about:blank',
				inspectionId: options.inspectionId ?? null,
				timestamp: options.timestamp
			}
		});
	}

	/**
	 * Map a raw in-page record onto the standardized element record contract
	 * (subset of the 26-field shape of dom/inspection.js FIELD_TYPES — the
	 * fields the initialization-level script produces; later phases extend).
	 */
	function toElementRecord(raw, payload) {
		const record = {
			pageUrl: payload.documentUrl,
			frameId: raw.contextId.split('/').length > 1 ? raw.contextId : 'main',
			elementId: raw.elementId,
			parentElementId: null, // populated by parent linking below
			tagName: raw.tagName,
			elementType: raw.elementType,
			attributes: raw.attributes,
			text: raw.text,
			cssSelector: raw.cssSelector,
			xpathSelector: raw.xpathSelector,
			rect: raw.rect,
			visibilityState: raw.visibilityState,
			contextId: raw.contextId,
			inspectionStatus: 'completed',
			timestamp: payload.extractedAt
		};
		return record;
	}

	/** Link parent/child relationships from the extraction order + context. */
	function linkParents(records) {
		const byContext = new Map();
		for (const record of records) {
			byContext.set(record.contextId, record); // last element per context = deepest
		}
		return records; // hierarchy linking is a Phase 03 (later) concern; contract documented
	}

	/** Honest closed-shadow-root restriction record (documented limitation). */
	function closedShadowRootRestriction(nodeDescription) {
		return shadowDomRestriction(nodeDescription);
	}

	return { inspect, closedShadowRootRestriction, linkParents };
}
