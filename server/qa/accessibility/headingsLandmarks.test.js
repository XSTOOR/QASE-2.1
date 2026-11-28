import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHeadings } from './headings.js';
import { checkLandmarks } from './landmarks.js';

const PAGE = { pageUrl: 'https://t.example/page', stepId: 's1' };

function rec(overrides = {}) {
  return {
    elementId: 'e1', parentElementId: null, tagName: 'h2',
    attributes: {}, text: 'Title', accessibleName: 'Title',
    childElementIds: [], childCount: 0,
    interactionState: { visible: true }, visibilityState: 'visible',
    computed: { fontSize: '16px' }, aria: {}, ...overrides
  };
}

// ---------- headings ----------
test('headings: h1 → h2 → h3 produces no findings', () => {
  const records = [
    rec({ elementId: 'h1a', tagName: 'h1' }),
    rec({ elementId: 'h2a', tagName: 'h2' }),
    rec({ elementId: 'h3a', tagName: 'h3' })
  ];
  assert.equal(checkHeadings(records, PAGE).findings.length, 0);
});

test('headings: level jump reported as best practice with impact wording, not violation', () => {
  const records = [
    rec({ elementId: 'a', tagName: 'h1' }),
    rec({ elementId: 'b', tagName: 'h4', text: 'Deep section' })
  ];
  const findings = checkHeadings(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'headings.level_jump');
  assert.equal(findings[0].classification, 'best_practice');
  assert.ok(findings[0].description.includes('not automatically a WCAG failure'), 'must state impact, not violation');
  assert.equal(findings[0].data.from, 1);
  assert.equal(findings[0].data.to, 4);
});

test('headings: missing h1 on a content page flagged as potential violation', () => {
  const records = [
    rec({ elementId: 'm', tagName: 'main' }),
    rec({ elementId: 'h2a', tagName: 'h2' })
  ];
  // needs > 15 elements or a main landmark to require an h1
  const many = records.concat(Array.from({ length: 16 }, (_, i) => rec({ elementId: `p${i}`, tagName: 'p', text: 'filler' })));
  const findings = checkHeadings(many, PAGE).findings;
  assert.equal(findings.filter(f => f.rule === 'headings.no_main_heading').length, 1);
  assert.equal(findings[0].classification, 'potential_violation');
});

test('headings: small sparse page without h1 NOT flagged (page-type accounting)', () => {
  const records = [rec({ elementId: 'a', tagName: 'h3', text: 'Widget' })];
  assert.equal(checkHeadings(records, PAGE).findings.length, 0);
});

test('headings: empty heading flagged as verified violation', () => {
  const records = [rec({ elementId: 'a', tagName: 'h1' }), rec({ elementId: 'b', tagName: 'h2', text: '', accessibleName: '' })];
  const findings = checkHeadings(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'headings.empty');
  assert.equal(findings[0].classification, 'verified_violation');
});

test('headings: tiny deep heading flagged as styling-only (informational)', () => {
  const records = [
    rec({ elementId: 'a', tagName: 'h1' }),
    rec({ elementId: 'b', tagName: 'h4', text: 'Fine print', computed: { fontSize: '11px' } })
  ];
  const findings = checkHeadings(records, PAGE).findings;
  const styling = findings.find(f => f.rule === 'headings.styling_only');
  assert.ok(styling);
  assert.equal(styling.classification, 'informational');
});

test('headings: role=heading with aria-level respected', () => {
  // h2 → div[role=heading][aria-level=3]: correct sequential level when the
  // level is taken from aria-level (3), not from the div tag.
  const records = [
    rec({ elementId: 'a', tagName: 'h2' }),
    rec({ elementId: 'b', tagName: 'div', attributes: { role: 'heading', 'aria-level': '3' }, text: 'Sub' })
  ];
  assert.equal(checkHeadings(records, PAGE).findings.length, 0);
});

// ---------- landmarks ----------
test('landmarks: page with main + banner + contentinfo produces no findings', () => {
  const records = [
    rec({ elementId: 'hdr', tagName: 'header' }),
    rec({ elementId: 'mn', tagName: 'main' }),
    rec({ elementId: 'ftr', tagName: 'footer' })
  ];
  assert.equal(checkLandmarks(records, PAGE).findings.length, 0);
});

test('landmarks: content-rich page without main flagged', () => {
  const records = Array.from({ length: 30 }, (_, i) => rec({ elementId: `p${i}`, tagName: 'p', text: 'filler' }));
  const findings = checkLandmarks(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'landmarks.no_main');
  assert.equal(findings[0].classification, 'potential_violation');
});

test('landmarks: sparse page without main NOT flagged (page-type accounting)', () => {
  const records = [rec({ elementId: 'p1', tagName: 'p', text: 'tiny page' })];
  assert.equal(checkLandmarks(records, PAGE).findings.length, 0);
});

test('landmarks: duplicate main flagged on the extras', () => {
  const records = [
    rec({ elementId: 'm1', tagName: 'main' }),
    rec({ elementId: 'm2', tagName: 'div', attributes: { role: 'main' } })
  ];
  const findings = checkLandmarks(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'landmarks.duplicate_main');
  // Without a join index the mapping is honestly unmapped, but the evidence
  // identifies the redundant <div role="main">.
  assert.ok(findings[0].evidence.includes('role="main"'));
});

test('landmarks: multiple unlabeled navs flagged as best practice', () => {
  const records = [
    rec({ elementId: 'n1', tagName: 'nav', text: '', accessibleName: '' }),
    rec({ elementId: 'n2', tagName: 'nav', text: '', accessibleName: '' })
  ];
  const findings = checkLandmarks(records, PAGE).findings;
  assert.equal(findings.length, 2);
  assert.equal(findings[0].classification, 'best_practice');
});
test('landmarks: multiple navs, all labeled, NOT flagged', () => {
  const records = [
    rec({ elementId: 'n1', tagName: 'nav', accessibleName: 'Primary', attributes: { 'aria-label': 'Primary' } }),
    rec({ elementId: 'n2', tagName: 'nav', accessibleName: 'Footer', attributes: { 'aria-label': 'Footer' } })
  ];
  assert.equal(checkLandmarks(records, PAGE).findings.length, 0);
});

test('landmarks: typo landmark role flagged as verified', () => {
  const records = [
    rec({ elementId: 'm1', tagName: 'main' }),
    rec({ elementId: 'x1', tagName: 'div', attributes: { role: 'navigaton' } })
  ];
  const findings = checkLandmarks(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'landmarks.invalid_role');
  assert.equal(findings[0].classification, 'verified_violation');
});

test('landmarks: valid non-landmark roles are NOT flagged here', () => {
  const records = [
    rec({ elementId: 'm1', tagName: 'main' }),
    rec({ elementId: 'b1', tagName: 'div', attributes: { role: 'button' }, accessibleName: 'Go' })
  ];
  assert.equal(checkLandmarks(records, PAGE).findings.length, 0);
});

test('landmarks: banner nested in complementary flagged as best practice', () => {
  const records = [
    rec({ elementId: 'as1', tagName: 'aside' }),
    rec({ elementId: 'hdr', tagName: 'header', parentElementId: 'as1' })
  ];
  const findings = checkLandmarks(records, PAGE).findings;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'landmarks.incorrectly_nested');
  assert.equal(findings[0].classification, 'best_practice');
});

test('landmarks: banner directly in body (no landmark parent) NOT flagged', () => {
  const records = [
    rec({ elementId: 'hdr', tagName: 'header' }),
    rec({ elementId: 'mn', tagName: 'main' })
  ];
  assert.equal(checkLandmarks(records, PAGE).findings.length, 0);
});
