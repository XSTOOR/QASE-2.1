/**
 * Shared finding shape for the accessibility engine (Phase 6).
 *
 * Every check (names, images, forms, headings, landmarks, aria, interactive,
 * keyboard, focus, axe) normalizes its raw detections into this one shape
 * BEFORE anything is handed to QA's findings.candidate(). Classification
 * (verified/potential/…) and final severity assignment live in classify.js;
 * here we only enforce structural validity + a stable internal shape.
 */
import { randomUUID } from 'node:crypto';

export const A11Y_CHECK_STATUSES = ['completed', 'partially-completed', 'failed', 'skipped'];

const CLASSIFICATIONS = ['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/**
 * @param {object} raw detection from a check
 *   { rule, title, description, category, source:'custom', actual, expected,
 *     fix, evidence, elementMapping, data, wcag? }
 * @returns normalized accessibility finding
 */
export function a11yFinding(raw) {
  if (!raw?.rule) throw new Error('a11yFinding requires a rule id.');
  const mapping = raw.elementMapping ?? null;
  return {
    id: raw.id ?? randomUUID(),
    source: 'a11y',
    detector: `a11y.${raw.rule}`,
    rule: raw.rule,
    title: clip(raw.title ?? raw.rule, 240),
    description: clip(raw.description ?? '', 2000),
    classification: CLASSIFICATIONS.includes(raw.classification) ? raw.classification : 'potential_violation',
    severity: SEVERITIES.includes(raw.severity) ? raw.severity : 'medium',
    priority: raw.priority ?? null,
    wcag: Array.isArray(raw.wcag) ? raw.wcag : [],
    elementMapping: mapping,
    element: mapping?.element ?? null,
    mappingStatus: mapping?.mappingStatus ?? 'unmapped',
    url: clip(raw.url ?? '', 2000),
    stepId: raw.stepId ?? null,
    actual: clip(raw.actual ?? '', 2500),
    expected: clip(raw.expected ?? '', 1500),
    fix: clip(raw.fix ?? '', 2500) || null,
    evidence: clip(raw.evidence ?? '', 4000) || null,
    data: {
      ruleId: raw.rule,
      sources: raw.data?.sources ?? (raw.source ? [raw.source] : ['custom']),
      occurrences: raw.data?.occurrences ?? 1,
      ...(raw.data ?? {})
    },
    ts: Date.now()
  };
}

/** Coerce into QA candidate() input shape (used by the executor, Ticket 7). */
export function toCandidateInput(finding) {
  return {
    id: finding.id,
    source: 'a11y',
    detector: finding.detector,
    category: 'accessibility',
    severity: finding.severity,
    confidence: confidenceOf(finding),
    title: finding.title,
    url: finding.url,
    selector: finding.element?.cssSelector ?? undefined,
    // Phase 11 A (#21820): structured element detail (tag/role/name/selector/
    // xpath/fingerprint/rect) so correlation can cluster by element
    // fingerprint, not just selector. Reuses elementDetail's caps + redaction.
    element: finding.element ? {
      tag: finding.element.tag, role: finding.element.role,
      accessibleName: String(finding.element.accessibleName ?? '').slice(0, 120),
      selector: finding.element.cssSelector || undefined,
      xpath: finding.element.xpathSelector || undefined,
      fingerprint: finding.element.domFingerprint,
      rect: finding.element.rect ?? undefined,
      visibility: finding.element.visibilityState
    } : undefined,
    expected: finding.expected,
    actual: finding.actual,
    evidence: finding.evidence,
    fix: finding.fix,
    data: {
      ...finding.data,
      classification: finding.classification,
      wcag: finding.wcag,
      element: finding.element ? {
        tag: finding.element.tag, role: finding.element.role,
        accessibleName: String(finding.element.accessibleName ?? '').slice(0, 120),
        xpath: finding.element.xpathSelector || undefined
      } : null,
      mappingStatus: finding.mappingStatus,
      domFingerprint: finding.element?.domFingerprint ?? 'unmapped',
      // Req 14 QA-side dedupe: findings.fingerprint() hashes
      // detector|category|url-path|selector|data.key. Two occurrences of the
      // SAME a11y defect must collapse (no duplicate bug reports), so we pin
      // the merge key to the engine's fingerprint and exclude the selector
      // from the QA hash (ignoreSelector) — the a11y fingerprint already
      // includes the DOM element fingerprint.
      key: finding.fingerprint ?? finding.data?.a11yFingerprint ?? `${finding.detector}|${finding.element?.domFingerprint ?? 'unmapped'}`,
      ignoreSelector: true
    }
  };
}

/** Confidence mapping: classification quality + selector reliability. */
function confidenceOf(finding) {
  if (finding.classification === 'verified_violation') return 0.9;
  if (finding.classification === 'potential_violation') return 0.6;
  if (finding.classification === 'best_practice') return 0.5;
  if (finding.classification === 'informational') return 0.4;
  return 0.3;
}

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
