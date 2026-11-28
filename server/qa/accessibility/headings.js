/**
 * Heading hierarchy validation (Phase 6, Requirement 5) and
 * landmark / page structure validation (Requirement 6).
 * Reports structural/navigation IMPACT — skipped levels are not
 * automatically WCAG violations (per the request's explicit rule).
 */
import { isHiddenFromAt, isHeading, headingLevel, landmarkRoleOf, makeFinding, checkResult } from './checksCommon.js';

const NO_MAIN_HEADING_RULE = 'headings.no_main_heading';
const EMPTY_HEADING_RULE = 'headings.empty';
const LEVEL_JUMP_RULE = 'headings.level_jump';
const STYLING_ONLY_RULE = 'headings.styling_only';
const HEADING_MISSING_SECTION_RULE = 'headings.section_without_heading';

const H_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

export function checkHeadings(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];
  const headings = [];
  for (const record of domRecords) {
    if (!isHeading(record)) continue;
    if (isHiddenFromAt(record)) continue;
    headings.push({ record, level: headingLevel(record) });
  }
  if (headings.length === 0) return checkResult('headings', findings);

  // --- Missing main heading ---
  const h1s = headings.filter(h => h.level === 1);
  const mainContent = domRecords.find(r => landmarkRoleOf(r) === 'main' || String(r.tagName) === 'main');
  if (h1s.length === 0 && (domRecords.length > 15 || mainContent)) {
    findings.push(makeFinding(mainContent ?? domRecords[0], {
      rule: NO_MAIN_HEADING_RULE,
      title: 'Page has no main heading (h1)',
      description: 'No level-1 heading was found on a content page. Screen-reader users lose the primary landmark of what the page is about when navigating by headings.',
      actual: 'No h1 present.',
      expected: 'Content pages start with a single h1 describing the page topic.',
      fix: 'Make the visually main title an <h1> (exactly one per page).',
      evidence: `<${mainContent?.tagName ?? 'body'}> … ${headings.length} headings, none at level 1`,
      classification: 'potential_violation',
      severity: 'medium',
      joinIndex, pageUrl, stepId
    }));
  }

  // --- Empty headings ---
  for (const { record, level } of headings) {
    if (!String(record.text ?? '').trim() && !String(record.accessibleName ?? '').trim()) {
      findings.push(makeFinding(record, {
        rule: EMPTY_HEADING_RULE,
        title: `Empty h${level ?? '?'}`,
        description: `An h${level} has no text content — screen-reader users encounter an empty heading entry in the heading list, adding noise without information.`,
        actual: `h${level} with no accessible name.`,
        expected: 'Headings contain their topic text.',
        fix: 'Add the heading text, or remove the empty heading element.',
        evidence: `<${record.tagName}></${record.tagName}>`,
        classification: 'verified_violation',
        severity: 'low',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  // --- Heading level jumps: impact report, not automatic violation ---
  let prev = null;
  for (const { record, level } of headings) {
    if (prev && level != null && prev.level != null && level > prev.level + 1) {
      findings.push(makeFinding(record, {
        rule: LEVEL_JUMP_RULE,
        title: `Heading level jumps from h${prev.level} to h${level}`,
        description: `The heading structure skips levels (h${prev.level} → h${level}). This is not automatically a WCAG failure, but it flattens the structural outline: screen-reader users infer missing subsections and heading-list navigation becomes misleading.`,
        actual: `h${prev.level} followed by h${level}.`,
        expected: 'Heading levels increase by one for nested subsections.',
        fix: 'Use h' + (prev.level + 1) + ' for this subsection, or restructure the outline.',
        evidence: `…<${prev.record.tagName}>${clip(prev.record.text)}</${prev.record.tagName}> <${record.tagName}>${clip(record.text)}</${record.tagName}>`,
        classification: 'best_practice',
        severity: 'low',
        joinIndex, pageUrl, stepId,
        data: { from: prev.level, to: level }
      }));
    }
    prev = { record, level };
  }

  // --- Headings used only for visual styling (no section content / wrong level pattern) ---
  for (const { record, level } of headings) {
    const text = String(record.text ?? '').trim();
    if (H_TAGS.has(String(record.tagName)) && record.childCount === 0 && text.length > 0 && level >= 3 && (record.computed?.fontSize ?? '').endsWith('px')) {
      // Heuristic: tiny font at deep heading level with no children → likely styling-only use.
      const px = parseFloat(record.computed.fontSize);
      if (px && px < 13) {
        findings.push(makeFinding(record, {
          rule: STYLING_ONLY_RULE,
          title: `h${level} appears to be used for visual styling only`,
          description: `A small-font h${level} with no content structure suggests headings are being used to achieve a visual size rather than to structure content, which pollutes the heading outline.`,
          actual: `h${level} rendered at ${record.computed.fontSize} with no child structure.`,
          expected: 'Visual styling uses CSS, not heading levels.',
          fix: 'Restyle with CSS classes and use the semantically correct heading level.',
          evidence: `<${record.tagName} style="font-size:${record.computed.fontSize}">${clip(text)}</${record.tagName}>`,
          classification: 'informational',
          severity: 'low',
          joinIndex, pageUrl, stepId
        }));
      }
    }
  }

  // --- Important sections without headings ---
  const byId = new Map(domRecords.map(r => [r.elementId, r]));
  for (const record of domRecords) {
    const landmark = landmarkRoleOf(record);
    if (landmark !== 'main' && landmark !== 'complementary' && landmark !== 'region' && String(record.tagName) !== 'section') continue;
    if (isHiddenFromAt(record)) continue;
    const children = record.childElementIds ?? [];
    if (children.length < 3) continue;
    const childHeadings = children.map(id => byId.get(id)).filter(child => child && isHeading(child));
    const textVolume = children.map(id => byId.get(id)).filter(child => child && String(child.text ?? '').length > 40).length;
    if (childHeadings.length === 0 && textVolume >= 3) {
      findings.push(makeFinding(record, {
        rule: HEADING_MISSING_SECTION_RULE,
        title: `Substantial ${landmark ?? 'section'} region has no internal headings`,
        description: `A content region with several text blocks exposes no headings inside it. Screen-reader users browsing by headings cannot jump into or within this region.`,
        actual: `${textVolume} content blocks, no headings.`,
        expected: 'Content regions structure their content with headings.',
        fix: 'Add a heading for the region and for its main blocks.',
        evidence: `<${record.tagName}${record.attributes?.id ? ` id="${record.attributes.id}"` : ''}> (${children.length} children, no headings)`,
        classification: 'best_practice',
        severity: 'low',
        joinIndex, pageUrl, stepId
      }));
    }
  }

  return checkResult('headings', findings);
}

const clip = s => String(s ?? '').slice(0, 60);
