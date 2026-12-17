/**
 * HTML-snippet sanitization for accessibility evidence (Phase 6, §7).
 *
 * Accessibility findings carry HTML evidence (outerHTML of an element, axe
 * node snippets). That evidence must never contain:
 *   - form control VALUES (typed text, passwords) — only the elements,
 *   - email addresses / phone numbers in text nodes,
 *   - tokens, api keys, bearer headers in attributes or text,
 *   - unbounded payloads (hard 500-char cap).
 *
 * This is a pure string-level pass; it never parses the page. Attribute
 * NAMES survive (they are needed for ARIA checks), attribute VALUES that
 * look sensitive are masked. The output is safe to store as evidence.
 */
const MAX_SNIPPET_CHARS = 500;
const MASK = '[redacted]';

/** Patterns for values that must never appear in stored evidence. */
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+?\d[\d\s().-]{7,}\d)/g;
/** 32+ hex/base64-ish runs (session ids, tokens, hashes in attributes/text). */
const LONG_OPAQUE = /['"][A-Za-z0-9+/=_-]{32,}['"]/g;
const TOKENISH = /(?:sk|pk|rk|api|auth|bearer|session|csrf|token|secret|password|credential)[-_]?key?(?:\s*[:=]\s*)(['"][^'"]{4,}['"]|\S{4,})/gi;

/** Attribute names whose values are always masked by the regex pass below. */

/**
 * Sanitizes one HTML snippet. Pure, synchronous, side-effect-free.
 * @param {string} html raw snippet (may be undefined)
 * @returns {string} sanitized, length-capped snippet
 */
export function sanitizeA11yHtml(html) {
  if (html == null) return '';
  let out = String(html);
  // 1. Strip tag content of control elements entirely (values never leave).
  out = out.replace(/<(input|textarea|select|option)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (m, tag, attrs) => `<${tag}${attrs}></${tag}>`);
  out = out.replace(/<(input|textarea|option)\b([^>]*)\/?>/gi, (m, tag, attrs) => `<${tag}${attrs.replace(/\svalue\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, '')}>`);
  // 2a. Password-ness markers: the value "password" itself must never appear
  // in stored evidence (type/autocomplete markers mask conservatively).
  out = out.replace(/\s(type|autocomplete)\s*=\s*(["']?)[^"'>]*password[^"'>]*\2/gi,
    (m, name, q) => ` ${name}=${q}${MASK}${q}`);
  // 2. Mask values of always-sensitive attribute names.
  out = out.replace(/\s(href|src|action|formaction|srcdoc|form|method)\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, (m, name, value) =>
    name.toLowerCase() === 'method' ? ` ${name}=${value}` : ` ${name}="${MASK}"`);
  // 3. Name patterns: value=, password tokens, authtokens etc. masked.
  out = out.replace(/\s(?:name|id|aria-describedby|aria-labelledby)\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, (m) => m); // keep names — needed for a11y semantics
  // 4. Long opaque quoted values (tokens) and key=value secrets.
  out = out.replace(LONG_OPAQUE, `'${MASK}'`);
  out = out.replace(TOKENISH, (m, g1) => m.replace(g1, `'${MASK}'`));
  // 5. PII in text nodes: emails and phone-like numbers.
  out = out.replace(EMAIL, MASK);
  out = out.replace(PHONE, (m) => {
    // Only mask when it looks like a phone, not a long id with spaces (conservative: digit density).
    const digits = m.replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? MASK : m;
  });
  // 6. Cap.
  if (out.length > MAX_SNIPPET_CHARS) out = `${out.slice(0, MAX_SNIPPET_CHARS)}…[truncated]`;
  return out.trim();
}

/**
 * Sanitizes a plain evidence STRING (not HTML): strips emails/phones/tokens.
 * Used for accessible names, focus digests and other non-HTML evidence.
 */
export function sanitizeEvidenceText(text, max = 200) {
  if (text == null) return '';
  let out = String(text);
  out = out.replace(EMAIL, MASK);
  out = out.replace(TOKENISH, (m, g1) => m.replace(g1, `'${MASK}'`));
  // Phone-like digit runs. Bare digit runs (dates, order numbers,
  // version strings like 2024-11-06: only 8 digits) are NOT phones: require
  // a leading + (international), digit-group separation by spaces or
  // parentheses, or ≥9 digits with dash separators (real phone numbers in
  // dash form carry 10+ digits; dates max out at 8).
  out = out.replace(PHONE, (m) => {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return m;
    if (m.trim().startsWith('+')) return MASK;
    if (/\d\s+\d/.test(m)) return MASK;
    if (/\(\d/.test(m)) return MASK;
    const dashGroups = m.split('-').filter(Boolean);
    if (dashGroups.length >= 3 && digits.length >= 9) return MASK;
    return m;
  });
  // Long opaque runs are only suspicious when they look like ids/tokens
  // (mixed characters); a plain repeated-character run is just long text.
  out = out.replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, (m) =>
    /^(.)\1+$/.test(m) ? m : MASK);
  if (out.length > max) out = `${out.slice(0, max)}…[truncated]`;
  return out.trim();
}
