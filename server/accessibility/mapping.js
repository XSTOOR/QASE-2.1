/**
 * WCAG mapping (DOM Intelligence Phase 6, #22035).
 *
 * Data-driven: axe rule ids and custom check ids → WCAG criterion ids,
 * severity defaults, and human descriptions. Unknown rule ids map
 * honestly to 'Unmapped' — still a finding, never dropped.
 */
export const WCAG_MAP = Object.freeze({
	// --- custom checks ---
	'nameless-interactive': { criteria: ['4.1.2'], level: 'A', default: 'high', name: 'Name, Role, Value' },
	'image-alt-missing': { criteria: ['1.1.1'], level: 'A', default: 'medium', name: 'Non-text Content' },
	'image-alt-filename': { criteria: ['1.1.1'], level: 'A', default: 'low', name: 'Non-text Content' },
	'input-unlabeled': { criteria: ['1.3.1', '4.1.2'], level: 'A', default: 'high', name: 'Info and Relationships / Name, Role, Value' },
	'heading-level-skip': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'landmark-main-missing': { criteria: ['1.3.1', '2.4.1'], level: 'A', default: 'low', name: 'Bypass Blocks' },
	'positive-tabindex': { criteria: ['2.4.3'], level: 'A', default: 'medium', name: 'Focus Order' },
	'aria-role-conflict': { criteria: ['4.1.2'], level: 'A', default: 'medium', name: 'Name, Role, Value' },
	'focus-indicator-invisible': { criteria: ['2.4.7'], level: 'AA', default: 'high', name: 'Focus Visible' },
	'landmark-nav-missing': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'landmark-header-missing': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'landmark-footer-missing': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	// --- common axe rule ids (subset that appears in practice) ---
	'button-name': { criteria: ['4.1.2'], level: 'A', default: 'high', name: 'Name, Role, Value' },
	'link-name': { criteria: ['4.1.2'], level: 'A', default: 'high', name: 'Name, Role, Value' },
	'image-alt': { criteria: ['1.1.1'], level: 'A', default: 'medium', name: 'Non-text Content' },
	'image-redundant-alt': { criteria: ['1.1.1'], level: 'A', default: 'low', name: 'Non-text Content' },
	'input-image-alt': { criteria: ['1.1.1'], level: 'A', default: 'medium', name: 'Non-text Content' },
	'label': { criteria: ['1.3.1', '4.1.2'], level: 'A', default: 'high', name: 'Info and Relationships' },
	'form-field-multiple-labels': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'heading-order': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'page-has-heading-one': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'page-has-main': { criteria: ['1.3.1', '2.4.1'], level: 'A', default: 'low', name: 'Bypass Blocks' },
	'landmark-one-main': { criteria: ['1.3.1', '2.4.1'], level: 'A', default: 'low', name: 'Bypass Blocks' },
	'landmark-unique': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'region': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'aria-valid-attr-value': { criteria: ['4.1.2'], level: 'A', default: 'medium', name: 'Name, Role, Value' },
	'aria-required-attr': { criteria: ['4.1.2'], level: 'A', default: 'medium', name: 'Name, Role, Value' },
	'aria-roles': { criteria: ['4.1.2'], level: 'A', default: 'medium', name: 'Name, Role, Value' },
	'tabindex': { criteria: ['2.4.3'], level: 'A', default: 'medium', name: 'Focus Order' },
	'color-contrast': { criteria: ['1.4.3'], level: 'AA', default: 'medium', name: 'Contrast (Minimum)' },
	'duplicate-id-active': { criteria: ['4.1.1'], level: 'A', default: 'low', name: 'Parsing' },
	'duplicate-id-aria': { criteria: ['4.1.1'], level: 'A', default: 'low', name: 'Parsing' },
	'html-has-lang': { criteria: ['3.1.1'], level: 'A', default: 'medium', name: 'Language of Page' },
	'html-lang-valid': { criteria: ['3.1.1'], level: 'A', default: 'medium', name: 'Language of Page' },
	'html-page-lang': { criteria: ['3.1.1'], level: 'A', default: 'medium', name: 'Language of Page' },
	'document-title': { criteria: ['2.4.2'], level: 'A', default: 'medium', name: 'Page Titled' },
	'list': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'listitem': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'definition-list': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'table-fake-caption': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'td-headers-attr': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'blink': { criteria: ['2.2.2'], level: 'A', default: 'medium', name: 'Pause, Stop, Hide' },
	'marquee': { criteria: ['2.2.2'], level: 'A', default: 'medium', name: 'Pause, Stop, Hide' },
	'aria-hidden-focus': { criteria: ['4.1.2'], level: 'A', default: 'high', name: 'Name, Role, Value' },
	'focus-order-semantics': { criteria: ['2.4.3'], level: 'A', default: 'medium', name: 'Focus Order' },
	'frame-title': { criteria: ['2.4.1', '4.1.2'], level: 'A', default: 'medium', name: 'Bypass Blocks' },
	'empty-table-header': { criteria: ['1.3.1'], level: 'A', default: 'low', name: 'Info and Relationships' },
	'nested-interactive': { criteria: ['4.1.2'], level: 'A', default: 'high', name: 'Name, Role, Value' },
});

const AXE_SEVERITY_RANK = { critical: 'critical', serious: 'high', moderate: 'medium', minor: 'low' };

/**
 * Maps an axe violation or custom check to its WCAG criterion info.
 * Unknown ids map honestly to Unmapped — still a finding.
 */
export function mapToWcag(ruleId, { impact } = {}) {
	const entry = WCAG_MAP[ruleId];
	if (!entry) {
		return {
			criteria: ['Unmapped'],
			level: 'Unmapped',
			name: 'Unmapped rule',
			severity: AXE_SEVERITY_RANK[impact] ?? 'medium',
		};
	}
	// axe's own impact outranks the default when present.
	const severity = AXE_SEVERITY_RANK[impact] ?? entry.default;
	return {
		criteria: entry.criteria,
		level: entry.level,
		name: entry.name,
		severity,
	};
}

/** Criteria summary for a report: counts per criterion id. */
export function criteriaSummary(findings) {
	const counts = new Map();
	for (const finding of findings ?? []) {
		for (const criterion of finding.data?.criteria ?? ['Unmapped']) {
			counts.set(criterion, (counts.get(criterion) ?? 0) + 1);
		}
	}
	return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30));
}
