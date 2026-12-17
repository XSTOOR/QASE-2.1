/**
 * QA inventory filter for the DOM Inspection Engine (Phase 3.2).
 *
 * The full structural tree is always extracted (extract.js); this filter
 * derives the QA-facing inventory: interactive elements and meaningful
 * content, with script contents, technical metadata and oversized text
 * blocks dropped. Hidden interactive elements are KEPT (they are exactly
 * what an interactive-availability bug report needs). The output always
 * reports both counts so coverage is honest.
 */
import { ELEMENT_TYPES } from './classify.js';

const SCRIPT_TAGS = new Set(['script', 'noscript', 'template', 'style', 'head', 'meta', 'base', 'link', 'title', 'col', 'colgroup']);
const INTERACTIVE_TYPES = new Set(['button', 'link', 'input', 'textarea', 'form', 'select', 'option', 'checkbox', 'radio', 'tab', 'tabpanel', 'menu', 'menuitem', 'dialog', 'custom-interactive']);
const CONTENT_TYPES = new Set(['heading', 'text', 'image', 'table', 'table-cell', 'list', 'listitem', 'media', 'svg', 'iframe']);

const TEXT_CAP_DEFAULT = 2000;

/**
 * @param {Array} records  assembled element records from extract.js
 * @param {object} options { textCap }
 * @returns {{ inventory: Array, fullTreeCount: number, inventoryCount: number, excluded: number, reasons: object }}
 */
export function filterInventory(records, { textCap = TEXT_CAP_DEFAULT } = {}) {
	const reasons = { script: 0, metadata: 0, oversized: 0, generic: 0, internal: 0, container: 0 };
	const inventory = [];
	for (const record of records) {
		const tag = String(record.tagName || '').toLowerCase();
		if (SCRIPT_TAGS.has(tag)) { reasons.script++; continue; }
		// Browser-generated / inspector-internal nodes never make the inventory.
		if (tag.includes('qase-') || record.attributes?.['data-qase-ignore'] === '') { reasons.internal++; continue; }
		const isInteractive = INTERACTIVE_TYPES.has(record.elementType);
		if (!isInteractive && !CONTENT_TYPES.has(record.elementType)) {
			// Containers are noise unless they are referenceable landmarks (an id,
			// or a shadow-root host) — those are valid selector targets.
			const referenceable = record.attributes?.id || record.hasShadowRoot || record.shadowRoot === true;
			if (!referenceable) { reasons.generic++; continue; }
			reasons.container++;
			inventory.push(record);
			continue;
		}
		// Oversized text blocks: drop from inventory but keep in the full tree.
		if (!isInteractive && (record.text?.length ?? 0) > textCap) { reasons.oversized++; continue; }
		inventory.push(record);
	}
	return {
		inventory,
		fullTreeCount: records.length,
		inventoryCount: inventory.length,
		excluded: records.length - inventory.length,
		reasons,
	};
}
