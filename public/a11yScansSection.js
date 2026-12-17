/**
 * Phase 6 (#25220): accessibility scans surface for the SQA and Founder run
 * views (QA mode already renders its card via a11yFindingsView.js +
 * qaEvidenceView.js — same REST endpoint).
 *
 * Pattern of sqaComplianceView.js / founderReviewView.js: everything built
 * with DOM APIs (node() helper, textContent only) — API strings are
 * untrusted and never reach innerHTML. The card fetches
 * GET /api/sessions/:id/a11y-analysis and renders one section per view
 * convention (cmp-section for SQA, fdr-section for Founder — same CSS
 * family).
 *
 * Honesty rules (same contract as the QA card / report section):
 *   - scans render only when the run actually scanned; a run with no scans
 *     gets NO section, never a fabricated empty one
 *   - scan statuses + reasons verbatim (partial is partial)
 *   - no-conformance disclaimer on every rendered card
 */
import { a11yScanSummaryLines, a11yFindingSummaryLines } from './a11yFindingsView.js';

function node(doc, tag, className, text) {
	const item = doc.createElement(tag);
	if (className) item.className = className;
	if (text !== undefined && text !== null) item.textContent = String(text);
	return item;
}

function safeHref(value) {
	if (typeof value === 'string' && /^\/(?!\/)/.test(value)) return value;
	try {
		const url = new URL(String(value));
		return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
	} catch { return undefined; }
}

/**
 * Renders the accessibility scans section for an SQA or Founder run view.
 * Synchronous renderer over already-fetched data (the caller owns the fetch,
 * matching how these views receive their state; nothing here mutates the
 * session). Returns undefined when there are no scans — purely additive.
 *
 * @param {Document} doc - the document to build nodes with
 * @param {object} data - { scans } from GET /api/sessions/:id/a11y-analysis
 * @param {object} [options] - { sessionId, extraClass } — extraClass 'fdr'
 *   styles the section with the Founder CSS family (cmp styles otherwise).
 */
export function appendA11yScansSection(doc, data, { sessionId = null, extraClass = '' } = {}) {
	const scans = Array.isArray(data?.scans) ? data.scans : [];
	if (!scans.length) return undefined;
	const wrap = node(doc, 'section', `cmp-section a11y-scans-section${extraClass ? ` ${extraClass}` : ''}`);
	const head = node(doc, 'header', 'cmp-section-head');
	head.append(node(doc, 'h3', 'cmp-section-title', 'Accessibility scans'));
	wrap.append(head);
	// The no-conformance disclaimer rides every rendered card.
	wrap.append(node(doc, 'p', 'cmp-section-sub', 'Automated accessibility checks — not a WCAG conformance claim.'));
	for (const scan of scans.slice(0, 10)) {
		const entry = node(doc, 'div', 'cmp-evidence-row a11y-scan');
		for (const line of a11yScanSummaryLines(scan)) {
			entry.append(node(doc, 'p', '', line));
		}
		// Partial/failed scan reasons, verbatim (R3).
		for (const reason of (Array.isArray(scan?.reasons) ? scan.reasons : []).slice(0, 5)) {
			entry.append(node(doc, 'p', 'cmp-muted', `Reason: ${String(reason).slice(0, 200)}`));
		}
		const findings = Array.isArray(scan?.findings) ? scan.findings : [];
		if (findings.length) {
			const list = node(doc, 'ul', 'cmp-list a11y-findings');
			for (const finding of findings.slice(0, 50)) {
				const item = node(doc, 'li', 'a11y-finding');
				for (const line of a11yFindingSummaryLines(finding)) {
					item.append(node(doc, 'span', '', line));
				}
				const artifactId = finding?.screenshotArtifactId ?? finding?.artifactId;
				if (sessionId && artifactId) {
					const href = safeHref(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(String(artifactId))}`);
					if (href) item.append(node(doc, 'a', 'a11y-screenshot-link', 'View screenshot'));
					const anchor = item.querySelector('.a11y-screenshot-link');
					if (anchor) { anchor.href = href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; }
				}
				list.append(item);
			}
			entry.append(list);
		} else {
			entry.append(node(doc, 'p', 'cmp-muted', 'No findings recorded for this scan.'));
		}
		wrap.append(entry);
	}
	if (scans.length > 10) {
		wrap.append(node(doc, 'p', 'cmp-muted', `…and ${scans.length - 10} earlier scan${scans.length - 10 === 1 ? '' : 's'} not shown.`));
	}
	return wrap;
}

/**
 * Loads the run's a11y scans via the Phase 4 REST surface. Owner-gated by
 * the route (404 → null); failures degrade to null (no section), never a
 * spinner or error banner — the SQA/Founder views are report views, the
 * a11y surface is strictly additive.
 * @returns {Promise<object|null>} { scans } or null.
 */
export async function loadA11yScans(fetchImpl = globalThis.fetch, sessionId) {
	if (!sessionId) return null;
	try {
		const response = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}/a11y-analysis`, { credentials: 'same-origin' });
		if (!response.ok) return null;
		const body = await response.json();
		return Array.isArray(body?.scans) ? body : null;
	} catch {
		return null;
	}
}
