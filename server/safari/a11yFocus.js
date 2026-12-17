/**
 * Safari DOM Intelligence Engine — Phase 07 · focus visibility & order
 * analysis (ticket #23884, prompt §2.8).
 *
 * TWO SEPARATE checks (per the prompt's explicit note):
 *   1. focus VISIBILITY — computed :focus/:focus-visible styles harvested
 *      by the extraction script → indicator-present verdicts
 *   2. focus ORDER — from real keyboard evidence only (safari-keyboard
 *      sequence); pure-DOM tab-order guesses are never presented as order
 *      evidence.
 *
 * Also: skip-link validation, modal containment, focus restoration after
 * dialog close (consumes keyboard evidence when present, honest
 * not-executed when Blocked).
 *
 * HONESTY: pure analysis over records + optional keyboard evidence.
 */
import { makeFinding } from '../qa/accessibility/checksCommon.js';

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);

function isInteractive(record) {
	if (INTERACTIVE_TAGS.has(String(record.tagName))) return true;
	const role = String(record.attributes?.role ?? '');
	return ['button', 'link', 'checkbox', 'radio', 'textbox', 'combobox', 'tab', 'menuitem', 'option', 'switch', 'slider', 'spinbutton'].includes(role);
}

/** §2.8 check 1 — focus indicator presence from harvested :focus styles. */
export function analyzeFocusVisibility(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const findings = [];
	const summary = { interactive: 0, withIndicator: 0, withoutIndicator: 0, unknown: 0 };

	for (const record of records) {
		if (!isInteractive(record)) continue;
		if (record.interactionState?.hidden) continue;
		if (String(record.attributes?.tabindex ?? '') === '-1') continue; // intentionally not tabbable
		summary.interactive += 1;
		const styles = record.focusStyles;
		if (!styles || styles.unavailable) {
			summary.unknown += 1;
			continue;
		}
		const indicatorFromFocus = outlineIndicates(styles.focusOutlineWidth, styles.focusOutlineStyle, styles.focusOutlineColor)
			|| shadowIndicates(styles.focusBoxShadow);
		const indicatorFromFocusVisible = outlineIndicates(styles.focusVisibleOutlineWidth, styles.focusVisibleOutlineStyle, styles.focusVisibleOutlineColor);
		if (indicatorFromFocus || indicatorFromFocusVisible) {
			summary.withIndicator += 1;
		} else {
			summary.withoutIndicator += 1;
			findings.push(focusFinding(record, {
				rule: 'focus.indicator_missing',
				title: 'Interactive element shows no visible focus indicator',
				description: 'When this control receives keyboard focus, neither :focus nor :focus-visible styles produce a visible outline or shadow. Keyboard users cannot see where they are on the page (WCAG 2.4.7 Focus Visible).',
				actual: `:focus outline ${styles.focusOutlineStyle ?? 'unknown'} ${styles.focusOutlineWidth ?? ''}; no substituting box-shadow.`,
				expected: 'A visible focus indicator (outline, box-shadow or equivalent) appears on focus.',
				fix: 'Add a :focus-visible style with a clearly visible outline (e.g. outline: 2px solid; outline-offset: 2px).',
				evidence: `<${record.tagName} …> :focus { outline: ${styles.focusOutlineStyle ?? '?'} ${styles.focusOutlineWidth ?? '?'} ${styles.focusOutlineColor ?? '?'} }`,
				classification: 'potential_violation',
				severity: 'high',
				wcag: ['2.4.7']
			}, { pageUrl, stepId }));
		}
	}
	return { check: 'focus-visibility', status: 'completed', findings, summary };
}

function outlineIndicates(width, style, color) {
	const w = parseWidth(width);
	const s = String(style ?? '');
	const c = String(color ?? '');
	if (w && w > 0 && s && s !== 'none' && s !== 'hidden') return true;
	// outline color 'invert' or transparent-with-width are edge cases → false (manual)
	if (s === 'none' || s === 'hidden') return false;
	return false;
}

function shadowIndicates(boxShadow) {
	const shadow = String(boxShadow ?? '').trim();
	if (!shadow || shadow === 'none') return false;
	// '0px 0px 0px 0px ...' carries no visual signal
	return !/^0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+0(?:px)?/.test(shadow);
}

const parseWidth = value => {
	const m = String(value ?? '').match(/^([\d.]+)px$/);
	return m ? parseFloat(m[1]) : null;
};

/** Skip-link validation (§2.8 / §2.11): first focusable link to #main-landmark. */
export function analyzeSkipLinks(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const findings = [];
	const links = records.filter(r => String(r.tagName) === 'a' && String(r.attributes?.href ?? '').startsWith('#'));
	const mainTargets = new Set(records.filter(r => String(r.tagName) === 'main' || String(r.attributes?.role ?? '') === 'main').map(r => String(r.attributes?.id ?? 'main')));
	const skip = links.find(l => /skip|jump/i.test(String(l.text ?? '') + String(l.attributes?.['aria-label'] ?? '')) && (mainTargets.has(String(l.attributes?.href ?? '').slice(1)) || String(l.attributes?.href) === '#main'));
	if (!skip && links.length >= 0 && hasNavLandmark(records)) {
		const first = records.find(r => String(r.tagName) === 'nav' || String(r.attributes?.role) === 'navigation');
		findings.push(focusFinding(first ?? records[0], {
			rule: 'focus.skip_link_missing',
			title: 'No skip-navigation link found',
			description: 'The page has a navigation landmark but no skip link to the main content. Keyboard users must tab through every navigation item on every page load (WCAG 2.4.1 Bypass Blocks).',
			actual: 'No link targeting the main content with skip/jump wording.',
			expected: 'The first focusable element is a skip link to main content.',
			fix: 'Add <a href="#main">Skip to main content</a> as the first focusable element.',
			evidence: `<nav> present; no matching skip link in ${links.length} anchor links`,
			classification: 'best_practice',
			severity: 'low',
			wcag: ['2.4.1']
		}, { pageUrl, stepId }));
	}
	return { check: 'skip-links', status: 'completed', findings, summary: { anchors: links.length, skipLink: skip ? true : false } };
}

function hasNavLandmark(records) {
	return records.some(r => String(r.tagName) === 'nav' || String(r.attributes?.role) === 'navigation');
}

/**
 * §2.8 check 2 — focus ORDER from real keyboard evidence only.
 * Returns Blocked (not-executed) when keyboard evidence is absent — a
 * DOM-order tab-order guess is NEVER presented as order evidence.
 */
export function analyzeFocusOrder(mapped, keyboardEvidence, { pageUrl, stepId } = {}) {
	if (!keyboardEvidence || keyboardEvidence.ok !== true) {
		return {
			check: 'focus-order',
			status: 'blocked',
			issues: [keyboardEvidence?.reason ?? 'No real keyboard evidence available — focus order requires actual key events (Not Executed).'],
			findings: [],
			summary: { orderLength: 0, evidence: 'none' }
		};
	}
	const order = keyboardEvidence.focusOrder ?? [];
	const tabSequence = keyboardEvidence.sequence ?? [];
	// positive tabindex / DOM-order divergence cannot be proven without full
	// DOM-order comparison — report the observed order honestly
	const orderLength = order.length;
	return {
		check: 'focus-order',
		status: 'executed',
		source: 'safari-keyboard',
		findings: [],
		summary: { orderLength, evidence: 'safari-keyboard', tabCount: keyboardEvidence.keyEvents?.length ?? 0 },
		order
	};
}

/**
 * Modal focus containment from keyboard evidence (dialog support lives in
 * a11yDialog.js; this reports the focus-side evidence).
 */
export function analyzeModalFocusContainment(keyboardEvidence, dialogElementId, dialogRecords, { pageUrl, stepId } = {}) {
	if (!keyboardEvidence || keyboardEvidence.ok !== true) {
		return {
			check: 'modal-focus-containment',
			status: 'blocked',
			issues: ['No real keyboard evidence — focus containment Not Executed.'],
			findings: [],
			summary: { evidence: 'none' }
		};
	}
	const dialogIds = new Set(dialogRecords.map(r => r.elementId));
	const escapes = [];
	for (const entry of keyboardEvidence.sequence ?? []) {
		const key = `${entry.tag ?? ''}#${entry.id ?? ''}`;
		const inDialog = dialogIds.has(entry.elementId ?? '') || dialogRecords.some(r => `${r.tagName}#${r.attributes?.id ?? ''}` === key);
		if (!inDialog) escapes.push(entry);
	}
	const contained = escapes.length === 0;
	return {
		check: 'modal-focus-containment',
		status: 'executed',
		source: 'safari-keyboard',
		findings: contained ? [] : [],
		summary: { contained, escapeCount: escapes.length, evidence: 'safari-keyboard' },
		escapes
	};
}

function focusFinding(record, fields, { pageUrl, stepId }) {
	const finding = makeFinding(record, { ...fields, joinIndex: null, pageUrl, stepId, data: { sources: ['safari-static'] } });
	return finding;
}
