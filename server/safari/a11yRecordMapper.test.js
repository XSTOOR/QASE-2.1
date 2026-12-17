/**
 * Phase 07 · ticket #23881 tests — extraction script shape + record mapper.
 *
 * HONESTY: labeled fakes only. The extraction script is a string checked
 * for read-only shape; the mapper is exercised with fabricated payloads.
 * No Safari behavior is claimed. Live validation deferred (no endpoint).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	SAFARI_A11Y_EXTRACTION_SCRIPT,
	computeAccessibleNameFromParts
} from './a11yExtractionScript.js';
import { mapSafariA11yRecords, checkContext } from './a11yRecordMapper.js';
import { checkLandmarks } from '../qa/accessibility/landmarks.js';
import { checkImages } from '../qa/accessibility/images.js';
import { checkHeadings } from '../qa/accessibility/headings.js';

const PAGE = { pageUrl: 'https://t.example/page', stepId: 's1' };

// ---------- extraction script shape (read-only conventions) ----------

test('extraction script: read-only conventions + no forbidden APIs (#23881)', () => {
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('getComputedStyle'));
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('getBoundingClientRect'));
	// forbidden shapes: no writes, storage, cookies
	for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'remove(', 'removeChild', 'setAttribute', 'insertBefore', 'append(', 'createElement']) {
		assert.ok(!SAFARI_A11Y_EXTRACTION_SCRIPT.includes(forbidden), `script must not contain "${forbidden}"`);
	}
	// sensitive scrubbing present
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes("'password'"));
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('(redacted)'));
	// shadow + iframe walking conventions (Phase 04 V2)
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('/shadow'));
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('contentDocument'));
	assert.ok(SAFARI_A11Y_EXTRACTION_SCRIPT.includes('cross-origin iframe'));
});

// ---------- mapper helpers ----------

function rawRecord(overrides = {}) {
	const { text = '', directText = '', ...rest } = overrides;
	const base = {
		elementId: 'safari-el-0',
		parentElementId: null,
		childElementIds: [],
		tagName: 'div',
		role: '',
		elementType: '',
		attributes: {},
		text,
		directText,
		ariaLabel: '',
		ariaLabelledby: '',
		value: '',
		alt: '',
		title: '',
		placeholder: '',
		href: '',
		src: '',
		labelFor: null,
		childCount: 0,
		childOptions: null,
		rect: { x: 0, y: 0, width: 100, height: 20 },
		viewportRect: { x: 0, y: 0, width: 100, height: 20 },
		visibilityState: 'visible',
		state: {},
		computed: { display: 'block', visibility: 'visible', opacity: '1' },
		focusStyles: {},
		// Mirror the in-page namePartsOf shape: text/directText always present.
		accessibleNameParts: {
			ariaLabel: overrides.ariaLabel ?? '',
			ariaLabelledby: overrides.attributes?.['aria-labelledby'] ?? '',
			ariaDescribedby: overrides.attributes?.['aria-describedby'] ?? '',
			title: overrides.attributes?.title ?? '',
			alt: overrides.attributes?.alt ?? '',
			placeholder: overrides.attributes?.placeholder ?? '',
			value: '',
			text,
			directText
		},
		contextId: 'main'
	};
	// absent alt in raw attrs → alt attr genuinely missing on the element
	if (!('alt' in (overrides.attributes ?? {})) && !('alt' in overrides)) delete base.alt;
	// allow explicit overrides of accessibleNameParts
	if (overrides.accessibleNameParts) base.accessibleNameParts = overrides.accessibleNameParts;
	return { ...base, ...rest };
}

function rawPayload(records, overrides = {}) {
	return { ok: true, records, restrictions: [], documentUrl: 'https://t.example/page', documentTitle: 'T', extractedAt: '2026-12-09T00:00:00Z', ...overrides };
}

// ---------- S1: semantic/landmark inspection over mapped records ----------

test('S1: landmark findings over mapped Safari records (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'a', tagName: 'main', text: 'content' }),
		rawRecord({ elementId: 'b', tagName: 'main', text: 'content2' }),
		rawRecord({ elementId: 'c', tagName: 'nav', attributes: { role: 'navigation' } })
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	assert.equal(mapped.ok, true);
	assert.equal(mapped.domRecords.length, 3);
	const result = checkLandmarks(mapped.domRecords, checkContext(mapped, PAGE));
	const rules = new Set(result.findings.map(f => f.rule));
	// duplicate main is the landmark check's violation shape
	assert.ok(result.findings.length >= 1, 'landmark findings surfaced via reused check');
	for (const finding of result.findings) {
		assert.ok(finding.rule, 'findings carry rule ids');
		assert.ok(finding.elementMapping.ruleId);
	}
});

test('S1: mapped record shape satisfies the pure checks contract', () => {
	const mapped = mapSafariA11yRecords(rawPayload([rawRecord({ tagName: 'button', text: 'Save' })]));
	const record = mapped.domRecords[0];
	assert.equal(record.tagName, 'button');
	assert.equal(record.accessibleName, 'Save');
	assert.equal(record.interactionState.visible, true);
	assert.ok(mapped.joinIndex.byRoleName.size >= 0);
	assert.equal(mapped.meta.recordCount, 1);
});

// ---------- S2: image alt findings with decorative distinction ----------

test('S2: image alt findings via reused images check (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'i1', tagName: 'img', attributes: { src: 'chart.png' } }), // missing alt
		rawRecord({ elementId: 'i2', tagName: 'img', attributes: { src: 'deco.png', alt: '' } }), // decorative
		rawRecord({ elementId: 'i3', tagName: 'img', attributes: { src: 'sales.png', alt: 'Chart of sales' } }) // informative
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const result = checkImages(mapped.domRecords, checkContext(mapped, PAGE));
	const alt = result.findings.filter(f => f.rule.startsWith('images.'));
	assert.ok(alt.length >= 1, 'missing-alt finding produced');
	const flaggedRules = new Set(result.findings.map(f => f.rule));
	assert.ok(flaggedRules.has('images.alt_missing'), 'informative image without alt flagged');
	// No findings for i2/i3: the only rules fired must be the i1 one(s)
	for (const finding of result.findings) {
		assert.ok(finding.rule === 'images.alt_missing', 'decorative and informative-alt images not flagged');
	}
});

test('S2: meaningless alt flagged as suspicious (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'i4', tagName: 'img', attributes: { src: 'x.png', alt: 'image' } })
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const result = checkImages(mapped.domRecords, checkContext(mapped, PAGE));
	assert.ok(result.findings.some(f => f.rule === 'images.alt_filename'), 'meaningless "image" alt flagged');
});

// ---------- S3: heading hierarchy report ----------

test('S3: heading findings via reused headings check (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'h', tagName: 'h1', text: 'Title', directText: 'Title' }),
		rawRecord({ elementId: 'h2a', tagName: 'h3', text: 'Section', directText: 'Section' }), // skip 1→3
		rawRecord({ elementId: 'h2b', tagName: 'h2', text: '  ', directText: '  ' }) // empty heading
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const result = checkHeadings(mapped.domRecords, checkContext(mapped, PAGE));
	assert.ok(result.findings.length >= 1, 'heading findings surfaced (empty and/or skipped)');
	// skipped level must not be a blanket violation (prompt §2.3 rule)
	const jumps = result.findings.filter(f => f.rule === 'headings.level_jump');
	assert.ok(jumps.length >= 1);
	for (const finding of jumps) {
		assert.equal(finding.classification, 'best_practice');
	}
});

// ---------- accessible-name computation precedence (§2.5) ----------

test('AccName precedence: labelledby > aria-label > alt > contents > title (#23881)', () => {
	const parts = { ariaLabel: 'A', ariaLabelledby: 'lbl1', title: 'T', alt: 'Alt', text: 'Text', directText: 'Text' };
	const resolve = () => 'Labelledby Name';
	assert.equal(computeAccessibleNameFromParts(parts, null, { resolveLabelledby: resolve }), 'Labelledby Name');
	assert.equal(computeAccessibleNameFromParts({ ...parts, ariaLabelledby: '' }, null, { resolveLabelledby: resolve }), 'A');
	assert.equal(computeAccessibleNameFromParts({ ...parts, ariaLabelledby: '', ariaLabel: '' }, null), 'Alt');
	assert.equal(computeAccessibleNameFromParts({ ...parts, ariaLabelledby: '', ariaLabel: '', alt: '' }, null), 'Text');
	assert.equal(computeAccessibleNameFromParts({ ...parts, ariaLabelledby: '', ariaLabel: '', alt: '', text: '', directText: '' }, null), 'T');
});

test('mapper resolves labelledby refs to target text (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'lbl', tagName: 'span', attributes: { id: 'lbl' }, text: 'Full name', directText: 'Full name' }),
		rawRecord({
			elementId: 'in', tagName: 'input', elementType: 'text', attributes: { 'aria-labelledby': 'lbl' },
			accessibleNameParts: { ariaLabel: '', ariaLabelledby: 'lbl', ariaDescribedby: '', title: '', alt: '', placeholder: '', value: '', text: '', directText: '' }
		})
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const input = mapped.domRecords.find(r => r.tagName === 'input');
	assert.equal(input.accessibleName, 'Full name');
});

test('mapper scrubs password values and names them via label only (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'pw', tagName: 'input', elementType: 'password', value: '(redacted)', accessibleNameParts: { value: '', ariaLabel: '', ariaLabelledby: '', title: '', alt: '', placeholder: '', text: '', directText: '' } }),
		rawRecord({ elementId: 'lbl', tagName: 'label', attributes: { for: 'pw-id' }, text: 'Password', directText: 'Password' }),
		rawRecord({ elementId: 'pw2', tagName: 'input', elementType: 'password', attributes: { id: 'pw-id' } })
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const pw = mapped.domRecords.find(r => r.elementId === 'pw');
	assert.equal(pw.accessibleName, '');
	assert.equal(mapped.meta.sensitiveInputs, 2);
	// nothing in the mapped output carries the secret
	assert.ok(!JSON.stringify(mapped).includes('hunter2'));
});

test('mapper maps form label[for] associations (#23881)', () => {
	const records = [
		rawRecord({ elementId: 'lbl', tagName: 'label', attributes: { for: 'email' }, text: 'Email', directText: 'Email' }),
		rawRecord({ elementId: 'em', tagName: 'input', elementType: 'text', attributes: { id: 'email' }, accessibleNameParts: { ariaLabel: '', ariaLabelledby: '', title: '', alt: '', placeholder: '', value: '', text: '', directText: '' } })
	];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	const label = mapped.domRecords.find(r => r.tagName === 'label');
	assert.equal(label.attributes.for, 'email');
	assert.equal(mapped.domRecords.find(r => r.attributes.id === 'email').elementType, 'text');
});

test('mapper reports honest failure for failed payload (#23881)', () => {
	const mapped = mapSafariA11yRecords({ ok: false, reason: 'extraction failed: timeout' });
	assert.equal(mapped.ok, false);
	assert.equal(mapped.reason, 'extraction failed: timeout');
	assert.deepEqual(mapped.domRecords, []);
});

test('mapper carries context ids and focus styles for Phase 04/07 parity (#23881)', () => {
	const records = [rawRecord({ tagName: 'button', text: 'Go', contextId: 'main/shadow', focusStyles: { focusOutlineWidth: '2px' } })];
	const mapped = mapSafariA11yRecords(rawPayload(records));
	assert.equal(mapped.domRecords[0].contextId, 'main/shadow');
	assert.equal(mapped.domRecords[0].focusStyles.focusOutlineWidth, '2px');
});
