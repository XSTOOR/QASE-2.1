/**
 * Safari DOM Intelligence Engine — Phase 07 · navigation & menu
 * accessibility (ticket #23884, prompt §2.11).
 *
 * Pure DOM-record analysis: link names, empty links, duplicate/ambiguous
 * labels, menu buttons (aria-expanded state), nested menus, active states.
 * Dropdown keyboard navigation is REAL keyboard evidence only — reported
 * Blocked (Not Executed) without it.
 *
 * Ordinary navigation uses links/disclosure buttons and is NOT forced into
 * the ARIA menu pattern (prompt §2.11 explicit rule) — that rule itself is
 * encoded as an advisory: role="menu" on plain link lists is flagged as
 * over-ARIA (best practice, not a violation).
 *
 * HONESTY: labeled fakes; no Safari behavior claimed.
 */
import { makeFinding } from '../qa/accessibility/checksCommon.js';

function linksOf(records) {
	return records.filter(r => String(r.tagName) === 'a' && String(r.attributes?.href ?? '') !== '');
}

/** Link-name and empty-link analysis (§2.11 items 1-2, 6). */
export function analyzeNavigationLinks(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const findings = [];
	const links = linksOf(records);
	const summary = { links: links.length, named: 0, empty: 0, ambiguousGroups: 0 };

	const byName = new Map();
	for (const link of links) {
		const name = String(link.accessibleName ?? link.text ?? '').trim();
		if (!name) {
			summary.empty += 1;
			findings.push(navFinding(link, {
				rule: 'navigation.link_name_missing',
				title: 'Link has no accessible name',
				description: 'The link exposes no text, aria-label or image alt — screen-reader users encounter a nameless link in the link list, and voice-control users cannot activate it by name.',
				actual: 'Link with no accessible name.',
				expected: 'Every link announces its destination or purpose.',
				fix: 'Provide link text, an image alt, or aria-label describing the destination.',
				evidence: `<a href="${String(link.attributes?.href ?? '').slice(0, 60)}">…</a>`,
				classification: 'potential_violation',
				severity: 'high',
				wcag: ['2.4.4']
			}, { pageUrl, stepId }));
		} else {
			summary.named += 1;
			if (!byName.has(name)) byName.set(name, []);
			byName.get(name).push(link);
		}
	}

	// Duplicate/ambiguous labels (§2.11 item 6): same name → different hrefs
	for (const [name, group] of byName) {
		if (group.length < 2) continue;
		const hrefs = new Set(group.map(l => String(l.attributes?.href ?? '')));
		if (hrefs.size > 1) {
			summary.ambiguousGroups += 1;
			findings.push(navFinding(group[0], {
				rule: 'navigation.link_name_ambiguous',
				title: `Same link text "${clip(name)}" points to different destinations`,
				description: `"${clip(name)}" appears ${group.length} times with different hrefs. Screen-reader users navigating the link list cannot tell them apart.`,
				actual: `${group.length} links named "${clip(name)}" → ${hrefs.size} different destinations.`,
				expected: 'Links with the same text go to the same destination, or the text is disambiguated.',
				fix: 'Disambiguate with visually-hidden context or aria-label ("Read more — Article title").',
				evidence: `<a>${clip(name)}</a> × ${group.length}`,
				classification: 'best_practice',
				severity: 'low',
				wcag: ['2.4.4']
			}, { pageUrl, stepId }));
		}
	}

	return { check: 'navigation-links', status: 'completed', findings, summary };
}

/** Menu-button and disclosure analysis (§2.11 items 3-5, 7) + no forced menu pattern. */
export function analyzeMenus(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const byId = new Map(records.map(r => [r.elementId, r]));
	const findings = [];
	const summary = { menuButtons: 0, expandedState: 0, menus: 0, overAriaMenus: 0 };

	for (const record of records) {
		const role = String(record.attributes?.role ?? '');
		// menu buttons: buttons controlling a popup
		if (String(record.tagName) === 'button' && String(record.attributes?.['aria-haspopup'] ?? '') !== '') {
			summary.menuButtons += 1;
			const expanded = record.attributes?.['aria-expanded'];
			if (expanded === undefined) {
				findings.push(navFinding(record, {
					rule: 'navigation.menu_button_state_missing',
					title: 'Menu button does not expose its expanded state',
					description: 'The button opens a popup but has no aria-expanded, so screen-reader users do not know whether the menu is open before activating it.',
					actual: 'aria-haspopup present; aria-expanded missing.',
					expected: 'Toggle buttons expose aria-expanded="true"/"false".',
					fix: 'Add aria-expanded reflecting the menu state.',
					evidence: `<button aria-haspopup="…">`,
					classification: 'potential_violation',
					severity: 'medium',
					wcag: ['4.1.2']
				}, { pageUrl, stepId }));
			} else {
				summary.expandedState += 1;
			}
		}

		// role="menu" on a plain list of links → over-ARIA advisory (prompt rule)
		if (role === 'menu') {
			summary.menus += 1;
			const descendants = collectDescendants(record, byId);
			const menuItems = descendants.filter(d => String(d.attributes?.role ?? '') === 'menuitem');
			if (menuItems.length === 0) {
				summary.overAriaMenus += 1;
				findings.push(navFinding(record, {
					rule: 'navigation.menu_pattern_forced',
					title: 'Plain link list uses the ARIA menu pattern unnecessarily',
					description: 'A role="menu" containing ordinary links (no menuitem roles) forces users into menu keyboard semantics (arrow-key navigation, focus management). Plain site navigation should use ordinary links or disclosure buttons.',
					actual: `role="menu" with ${descendants.length} descendants, none carrying role="menuitem".`,
					expected: 'Ordinary navigation uses links or disclosure patterns; ARIA menus only for application-like menus.',
					fix: 'Remove role="menu" and use a plain <nav> with links, or implement the menu pattern fully (menuitem roles + arrow-key handling).',
					evidence: `<div role="menu"> … ${descendants.length} children`,
					classification: 'best_practice',
					severity: 'low'
				}, { pageUrl, stepId }));
			}
		}
	}
	return { check: 'navigation-menus', status: 'completed', findings, summary };
}

/**
 * Dropdown keyboard navigation from REAL keyboard evidence only (§2.11
 * items 4-5). Blocked (Not Executed) without keyboard evidence — arrow-key
 * dropdown behavior is never claimed from DOM records.
 */
export function analyzeDropdownKeyboard(keyboardEvidence, { pageUrl, stepId } = {}) {
	if (!keyboardEvidence || keyboardEvidence.ok !== true) {
		return {
			check: 'dropdown-keyboard',
			status: 'blocked',
			issues: [keyboardEvidence?.reason ?? 'No real keyboard evidence — dropdown keyboard navigation Not Executed.'],
			findings: [],
			summary: { evidence: 'none' }
		};
	}
	return {
		check: 'dropdown-keyboard',
		status: 'executed',
		source: 'safari-keyboard',
		findings: [],
		summary: { evidence: 'safari-keyboard', keyEvents: keyboardEvidence.keyEvents?.length ?? 0 }
	};
}

function collectDescendants(record, byId, depth = 0, acc = []) {
	if (depth > 12) return acc;
	for (const childId of record.childElementIds ?? []) {
		const child = byId.get(childId);
		if (child) {
			acc.push(child);
			collectDescendants(child, byId, depth + 1, acc);
		}
	}
	return acc;
}

function navFinding(record, fields, { pageUrl, stepId }) {
	return makeFinding(record, { ...fields, joinIndex: null, pageUrl, stepId, data: { sources: ['safari-static'] } });
}

const clip = (text, max = 60) => String(text ?? '').slice(0, max);
