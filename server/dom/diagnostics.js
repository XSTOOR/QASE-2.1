/**
 * Identification diagnostics for the DOM Inspection Engine (Phase 3.3).
 *
 * Requirement-6 observations, record-only and passive: duplicate ids, empty
 * ids, interactive elements without accessible names, ambiguous selectors,
 * selectors dependent on unstable generated attributes, and elements that
 * cannot be uniquely identified. NEVER modifies the page.
 */

const INTERACTIVE_TYPES = new Set(['button', 'link', 'input', 'textarea', 'select', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'custom-interactive', 'dialog']);
const GENERATED_CLASS = /^(is|has|css|jsx|sc|chakra|svelte)-|[\w-]*\d[\d\w]{5,}|^_?[a-z]*-_?[a-z0-9]{6,}/i;
const GENERATED_ATTR_VALUE = /^[a-z0-9-]{6,}$/i;

/**
 * @param {Array} records assembled element records
 * @param {Map} validation elementId → { css: matchCount, xpath: matchCount }
 * @returns {Array} observations [{ kind, severity, selector, elementIds, reason }]
 */
export function identificationDiagnostics(records, validation = new Map()) {
	const observations = [];
	const byId = new Map(records.map(r => [r.elementId, r]));

	// Duplicate ids.
	const idOwners = new Map();
	for (const record of records) {
		const id = record.attributes?.id;
		if (!id) continue;
		if (!idOwners.has(id)) idOwners.set(id, []);
		idOwners.get(id).push(record.elementId);
	}
	for (const [id, elementIds] of idOwners) {
		if (elementIds.length > 1) {
			observations.push({
				kind: 'duplicate-id', severity: 'high',
				selector: `#${id}`, elementIds,
				reason: `${elementIds.length} elements share id="${id}"; the id cannot be used as a unique selector and may break assistive technology.`,
			});
		}
	}

	for (const record of records) {
		const attributes = record.attributes || {};
		const id = attributes.id;

		// Empty id attribute.
		if (id === '') {
			observations.push({
				kind: 'empty-id', severity: 'low',
				selector: record.cssSelector, elementIds: [record.elementId],
				reason: 'Element carries an empty id attribute (id=""), which is invalid HTML and never usable as a selector.',
			});
		}

		// Interactive element without an accessible name.
		if (INTERACTIVE_TYPES.has(record.elementType) && !record.accessibleName) {
			observations.push({
				kind: 'missing-accessible-name', severity: 'medium',
				selector: record.cssSelector, elementIds: [record.elementId],
				reason: `The ${record.tagName} ${describe(record)} is interactive but exposes no accessible name (no aria-label, label, text, or value). Screen readers announce it generically.`,
			});
		}

		// Selector validation results — the six-status vocabulary from
		// #22428 (selectorStatus.js) is the primary source; the raw counts
		// remain the fallback for records assembled before that pass.
		const counts = validation.get(record.elementId);
		if (counts) {
			if (counts.cssStatus === 'invalid' || (!counts.cssStatus && counts.css === 0)) {
				observations.push({
					kind: 'invalid-selector', severity: 'high',
					selector: record.cssSelector, elementIds: [record.elementId],
					reason: `The generated CSS selector matched 0 elements on re-query; it is not usable and was not stored as reliable.`,
				});
			} else if (counts.cssStatus === 'unstable') {
				observations.push({
					kind: 'unstable-selector-status', severity: 'low',
					selector: record.cssSelector, elementIds: [record.elementId],
					reason: `The selector is unique but carries a machine-generated value (${record.cssSelector}); it may break between builds.`,
				});
			} else if (counts.cssStatus === 'unsupported' || record.selectorStatuses?.css?.status === 'unsupported') {
				observations.push({
					kind: 'shadow-selector-unsupported', severity: 'low',
					selector: record.cssSelector, elementIds: [record.elementId],
					reason: 'The selector pierces a shadow root (">>>"); no standard selector engine can re-query it as written.',
				});
			} else if (counts.cssStatus === 'valid-multiple' || (!counts.cssStatus && counts.css > 1)) {
				observations.push({
					kind: 'ambiguous-selector', severity: 'medium',
					selector: record.cssSelector, elementIds: [record.elementId],
					reason: `The generated CSS selector matched ${counts.css} elements; it cannot uniquely identify this element.`,
				});
			}
		}

		// Unstable selector dependencies: generated-looking classnames/values.
		const classes = String(attributes.class || '').split(/\s+/).filter(Boolean);
		if (classes.some(name => GENERATED_CLASS.test(name))) {
			observations.push({
				kind: 'unstable-selector-dependency', severity: 'low',
				selector: record.cssSelector, elementIds: [record.elementId],
				reason: `The selector relies on classnames that look machine-generated (${classes.filter(name => GENERATED_CLASS.test(name)).slice(0, 2).join(', ')}); these often change between builds.`,
			});
		}
		for (const [name, value] of Object.entries(attributes)) {
			if (/^data-/i.test(name) && typeof value === 'string' && GENERATED_ATTR_VALUE.test(value) && value.length >= 8 && !/^(data-test|data-testid|data-qa|data-cy)/i.test(name)) {
				observations.push({
					kind: 'unstable-selector-dependency', severity: 'low',
					selector: record.cssSelector, elementIds: [record.elementId],
					reason: `Attribute ${name}="${value.slice(0, 16)}…" looks generated and may not be stable across builds.`,
				});
				break;
			}
		}
	}

	// Elements that cannot be uniquely identified at all (no unique selector available).
	for (const record of records) {
		const counts = validation.get(record.elementId);
		if (counts && counts.css > 1 && !record.attributes?.id && !record.accessibleName && record.strategy !== 'path') {
			observations.push({
				kind: 'not-uniquely-identifiable', severity: 'medium',
				selector: record.cssSelector, elementIds: [record.elementId],
				reason: 'No stable unique identifier (id, test attribute, or accessible name) exists for this element; automation can only target it positionally.',
			});
		}
	}

	return observations;
}

function describe(record) {
	return record.aria?.role ? `with role="${record.aria.role}"` : '';
}
