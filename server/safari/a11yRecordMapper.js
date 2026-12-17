/**
 * Safari DOM Intelligence Engine — Phase 07 · record mapper (ticket #23881).
 *
 * PURE: converts the raw Safari a11y extraction payload (records from
 * SAFARI_A11Y_EXTRACTION_SCRIPT) into the Chrome static-check input shape —
 * the record array the 7 reused pure checks consume
 * (names/images/forms/headings/landmarks/aria/interactive), plus the
 * joinIndex built by elementMap.buildDomJoinIndex.
 *
 * Accessible names are computed in AccName precedence order
 * (aria-labelledby > aria-label > label[for]/wrapping > alt > contents >
 * title > value) per prompt §2.5 — NOT mere aria-label presence.
 * Sensitive values (password) stay scrubbed — naming for sensitive inputs
 * is judged via label/aria mechanisms only (checksCommon.hasValidNaming).
 *
 * HONESTY: no Safari behavior is claimed — the mapper is pure and unit
 * tested with labeled fakes. Live validation deferred (no macOS endpoint).
 */
import { buildDomJoinIndex } from '../qa/accessibility/elementMap.js';
import { computeAccessibleNameFromParts } from './a11yExtractionScript.js';

const INTERACTIVE_INPUT_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary']);

function ariaBlock(record) {
	const out = {};
	for (const [key, value] of Object.entries(record.attributes ?? {})) {
		if (/^aria-/.test(key) || key === 'role') {
			if (key === 'role' && !String(value ?? '').trim()) continue;
			out[key] = value;
		}
	}
	return out;
}

function interactionState(record) {
	const state = record.state ?? {};
	const computed = record.computed ?? {};
	// Visible = element is rendered (display:none/visibility:hidden) AND has
	// geometry. Zero-size elements can still be visible (e.g. inline empty
	// spans) — but inputs with no rect at all are treated as not rendered.
	// A record without rect data is NOT assumed hidden (honesty: absence of
	// data is not invisibility); zero AREA is kept as visible=false only
	// when display/visibility explicitly hide the element.
	const hiddenByStyle = computed.display === 'none' || computed.visibility === 'hidden';
	const visible = record.visibilityState === 'visible' && !hiddenByStyle;
	return {
		visible,
		hidden: !visible,
		disabled: state.disabled === true,
		required: state.required === true,
		readonly: state.readonly === true,
		checked: state.checked ?? null,
		selected: state.selected ?? null
	};
}

/**
 * @param {object} rawPayload — { ok, records, restrictions, documentUrl, ... }
 * @param {object} [options] — { pageUrl, stepId }
 * @returns {{ ok, reason?, domRecords, joinIndex, restrictions, pageUrl,
 *            meta: { recordCount, restrictionCount, documentUrl,
 *                    documentTitle, extractedAt, sensitiveInputs } }}
 */
export function mapSafariA11yRecords(rawPayload, options = {}) {
	const pageUrl = options.pageUrl ?? rawPayload?.documentUrl ?? '';
	const stepId = options.stepId ?? null;
	if (!rawPayload || rawPayload.ok !== true || !Array.isArray(rawPayload.records)) {
		return {
			ok: false,
			reason: rawPayload?.reason ?? 'extraction payload missing or failed',
			domRecords: [],
			joinIndex: buildDomJoinIndex([]),
			restrictions: rawPayload?.restrictions ?? [],
			pageUrl,
			meta: null
		};
	}

	// id index for labelledby/describedby resolution + label[for] index.
	const byElementId = new Map(rawPayload.records.map(r => [r.elementId, r]));
	const byDomId = new Map();
	for (const record of rawPayload.records) {
		const id = record.attributes?.id;
		if (id) {
			if (!byDomId.has(String(id))) byDomId.set(String(id), []);
			byDomId.get(String(id)).push(record);
		}
	}

	const labelIndex = { byFor: new Map(), wrapping: new Map(), byElementId };
	for (const record of rawPayload.records) {
		if (record.tagName === 'label' && record.attributes?.for) {
			if (!labelIndex.byFor.has(String(record.attributes.for))) {
				labelIndex.byFor.set(String(record.attributes.for), record);
			}
		}
	}

	const domRecords = rawPayload.records.map(record => {
		const aria = ariaBlock(record);
		const resolveLabelledby = refList => {
			const names = [];
			for (const ref of String(refList).split(/\s+/).filter(Boolean)) {
				const targets = byDomId.get(ref);
				if (!targets || !targets.length) continue; // broken refs → names.js flags them
				const target = targets[0];
				names.push(String(target.accessibleNameParts?.directText ?? target.text ?? '').trim());
			}
			return names.filter(Boolean).join(' ').trim() || null;
		};

		const accessibleName = computeAccessibleNameFromParts(
			record.accessibleNameParts,
			labelIndex,
			{ resolveLabelledby }
		);

		const inputType = record.elementType || (record.tagName === 'input' ? 'text' : undefined);
		return {
			elementId: record.elementId,
			parentElementId: record.parentElementId ?? null,
			childElementIds: record.childElementIds ?? [],
			childCount: record.childCount ?? (record.childElementIds ?? []).length,
			tagName: record.tagName,
			role: record.role ?? '',
			elementType: inputType,
			attributes: record.attributes ?? {},
			text: record.text ?? '',
			directText: record.directText ?? '',
			accessibleName,
			aria,
			ariaLabel: record.ariaLabel ?? '',
			ariaLabelledby: record.ariaLabelledby ?? '',
			alt: record.alt ?? '',
			title: record.title ?? '',
			placeholder: record.placeholder ?? '',
			href: record.href ?? '',
			src: record.src ?? '',
			labelFor: record.labelFor ?? null,
			inputType,
			value: record.value ?? '',
			childOptions: record.childOptions ?? null,
			rect: record.rect ?? null,
			viewportRect: record.viewportRect ?? record.rect ?? null,
			visibilityState: record.visibilityState ?? 'visible',
			state: record.state ?? {},
			interactionState: interactionState(record),
			computed: record.computed ?? {},
			focusStyles: record.focusStyles ?? null,
			frameId: 'main',
			contextId: record.contextId ?? 'main'
		};
	});

	const sensitiveInputs = domRecords.filter(r =>
		r.inputType === 'password' || r.inputType === 'hidden').length;

	return {
		ok: true,
		domRecords,
		joinIndex: buildDomJoinIndex(domRecords),
		restrictions: rawPayload.restrictions ?? [],
		pageUrl,
		meta: {
			recordCount: domRecords.length,
			restrictionCount: (rawPayload.restrictions ?? []).length,
			documentUrl: rawPayload.documentUrl ?? '',
			documentTitle: rawPayload.documentTitle ?? '',
			extractedAt: rawPayload.extractedAt ?? null,
			sensitiveInputs,
			stepId
		}
	};
}

/** Convenience: build the check-call context the pure checks expect. */
export function checkContext(mapped, { pageUrl, stepId } = {}) {
	return {
		joinIndex: mapped.joinIndex,
		pageUrl: pageUrl ?? mapped.pageUrl,
		stepId: stepId ?? mapped.meta?.stepId ?? null
	};
}
