/**
 * Image alternative text validation (Phase 6, Requirement 3).
 * Distinguishes decorative from informative images; decorative images with
 * correct implementation (empty alt / presentation role) are never flagged.
 */
import { isHiddenFromAt, makeFinding, checkResult } from './checksCommon.js';
import { sanitizeA11yHtml } from './htmlSanitize.js';

const MISSING_ALT_RULE = 'images.alt_missing';
const FILENAME_ALT_RULE = 'images.alt_filename';
const IMAGE_CONTROL_RULE = 'images.image_control_unnamed';
const NOT_DECORATIVE_RULE = 'images.decorative_unmarked';

/** Filename/technical-identifier patterns that are meaningless as alt text. */
const FILENAME_ALT = /^(?:[\w\s-]*\.(?:jpe?g|png|gif|svg|webp|avif|bmp|ico)|img[_-]?\d+|image[_-]?\d+|photo[_-]?\d+|dsc[_-]?\d+|[\w-]*logo[\w-]*\.(?:jpe?g|png|svg)|untitled|picture|photo|image|graphic|spacer|blank|pic|img)$/i;
const MEANINGLESS_ALT = /^(?:\s*(?:[^\w\s]|[_•\-*])+|(?:logo|banner|icon|graphic|image|photo|picture)\s*)$/i;

export function checkImages(domRecords, { joinIndex, pageUrl, stepId } = {}) {
  const findings = [];

  for (const record of domRecords) {
    const isImg = String(record.tagName) === 'img' || record.elementType === 'image';
    if (!isImg) continue;
    if (isHiddenFromAt(record)) continue; // correctly hidden decorative → never flagged
    const attrs = record.attributes ?? {};
    const alt = attrs.alt;
    const role = String(record.aria?.role ?? attrs.role ?? '');
    const isDecorativeByRole = role === 'presentation' || role === 'none';

    // Informative image, no alt attribute at all.
    if (alt === undefined && !isDecorativeByRole && !attrs['aria-label'] && !attrs['aria-labelledby']) {
      findings.push(makeFinding(record, {
        rule: MISSING_ALT_RULE,
        title: 'Image is missing an alt attribute',
        description: 'The image has no alt attribute and no aria-label/labelledby, so screen-reader users get either nothing or the image filename.',
        actual: 'No alternative text provided.',
        expected: 'Informative images carry meaningful alternative text.',
        fix: 'Add an alt attribute describing the image\'s purpose, or alt="" if purely decorative.',
        evidence: imageSnippet(record),
        classification: 'potential_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId
      }));
      continue;
    }

    // Decorative intent (empty alt or presentation role) → correctly ignored.
    if ((alt === '' || isDecorativeByRole) && !attrs['aria-label'] && !attrs['aria-labelledby']) continue;

    const altText = String(alt ?? attrs['aria-label'] ?? '').trim();

    // Filename/technical identifier used as alt text.
    if (altText && (FILENAME_ALT.test(altText) || altText.length <= 2 || MEANINGLESS_ALT.test(altText))) {
      findings.push(makeFinding(record, {
        rule: FILENAME_ALT_RULE,
        title: `Meaningless alt text: "${clip(altText)}"`,
        description: 'The alt text looks like a filename or generic label rather than a description of the image content, so it does not convey the image\'s information.',
        actual: `alt="${clip(altText)}"`,
        expected: 'Alt text describes the image\'s information or function.',
        fix: `Replace "${clip(altText)}" with a short description of what the image shows; if decorative, use alt="".`,
        evidence: imageSnippet(record),
        classification: 'potential_violation',
        severity: 'medium',
        joinIndex, pageUrl, stepId,
        data: { alt: altText }
      }));
    }
  }

  // Image inside a link or button without a name on the control.
  const byId = new Map(domRecords.map(r => [r.elementId, r]));
  for (const record of domRecords) {
    const tag = String(record.tagName);
    if (tag !== 'a' && tag !== 'button') continue;
    if (isHiddenFromAt(record)) continue;
    if (String(record.accessibleName ?? '').trim()) continue;
    // Look for an img child contributing a name.
    const imgChild = (record.childElementIds ?? []).map(id => byId.get(id)).find(child =>
      child && (String(child.tagName) === 'img' || child.elementType === 'image' || child.inputType === 'image'));
    if (imgChild) {
      const imgAlt = String(imgChild.attributes?.alt ?? '').trim();
      const hasOtherNaming = String(record.attributes?.['aria-label'] ?? '').trim() ||
        String(record.attributes?.['aria-labelledby'] ?? '').trim();
      if (!imgAlt && !hasOtherNaming) {
        findings.push(makeFinding(record, {
          rule: IMAGE_CONTROL_RULE,
          title: `Image-based ${tag} has no accessible name`,
          description: `A <${tag}> contains only an image without alt text, so the control is announced without a name — screen-reader users cannot tell what it does.`,
          actual: `Image-only ${tag} announces no name.`,
          expected: 'Image links and buttons must have an accessible name (alt text on the image or aria-label on the control).',
          fix: 'Add alt text to the image describing the link destination or button action, or aria-label the control.',
          evidence: sanitizeA11yHtml(`<${tag}>…<img src="${imgChild.src ?? ''}">…</${tag}>`),
          classification: 'potential_violation',
          severity: 'high',
          joinIndex, pageUrl, stepId,
          data: { childImage: imgChild.elementId }
        }));
      }
    }
  }

  return checkResult('images', findings);
}

const imageSnippet = record => sanitizeA11yHtml(`<img${record.attributes?.id ? ` id="${record.attributes.id}"` : ''}${record.src ? ' src=…' : ''} alt="${String(record.attributes?.alt ?? '')}">`);
const clip = s => String(s).slice(0, 60);
