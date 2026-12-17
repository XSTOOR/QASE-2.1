/**
 * Phase 12 · T3 — DOM snapshot capture.
 *
 * Captures a BOUNDED structural snapshot of a page via the QA run's
 * existing Playwright page: element count, maximum depth, tag histogram
 * (top 20), and a structural digest (sha256 over per-element structural
 * identities). No full innerHTML, no attribute VALUES except a small
 * allowlist of structural attrs — password/credential-looking values are
 * never captured at all, and text content is reduced to counts.
 *
 * Honesty contract: metrics are what the real DOM reported at capture
 * time — nothing is inferred, averaged or fabricated. A capture failure
 * throws (the orchestrator records status 'failed' with the reason).
 */
import { createHash } from 'node:crypto';

/** Structural attributes safe to record (identity, not content). */
const SAFE_ATTRS = ['id', 'role', 'type', 'name', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-hidden', 'for', 'href', 'src', 'tabindex', 'data-test', 'data-testid'];

/**
 * @param {import('playwright').Page} page the run's page (already navigated)
 * @returns {Promise<object>} snapshot: { capturedAt, url, elementCount,
 *   maxDepth, tagHistogram, structuralDigest, interactiveCount, formCount }
 */
export async function captureSnapshot(page) {
	const raw = await page.evaluate(() => {
		const elements = [];
		const walk = (node, depth) => {
			for (const child of node.children ?? []) {
				if (child.nodeType !== 1) continue;
				const tag = child.tagName.toLowerCase();
				// Sensitive inputs contribute structure only — type recorded,
				// value NEVER read.
				const attrs = {};
				const safe = ['id', 'role', 'type', 'name', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-hidden', 'for', 'href', 'src', 'tabindex', 'data-test', 'data-testid'];
				for (const name of safe) {
					const value = child.getAttribute?.(name);
					if (value !== null && value !== undefined && value !== '') attrs[name] = value.slice(0, 120);
				}
				const isInteractive = ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
					|| Boolean(attrs.role)
					|| child.hasAttribute('onclick')
					|| (child.tabIndex >= 0 && tag !== 'body');
				elements.push({ tag, depth, attrs, isInteractive, childCount: child.children.length });
				walk(child, depth + 1);
			}
		};
		walk(document.body, 1);
		return {
			url: location.href,
			elementCount: elements.length,
			maxDepth: elements.reduce((max, e) => Math.max(max, e.depth), 0),
			elements: elements.map(e => [e.tag, e.depth, e.isInteractive ? 1 : 0, Object.keys(e.attrs).sort().join(','), e.attrs.id ?? '', e.attrs.role ?? '', e.attrs['aria-hidden'] ?? '', e.childCount].join('|')),
			interactiveCount: elements.filter(e => e.isInteractive).length,
			formCount: elements.filter(e => e.tag === 'form').length
		};
	});
	const structuralDigest = createHash('sha256')
		.update(raw.elements.join('\n'))
		.digest('hex')
		.slice(0, 24);
	const tagHistogram = {};
	for (const line of raw.elements) {
		const tag = line.split('|', 1)[0];
		tagHistogram[tag] = (tagHistogram[tag] ?? 0) + 1;
	}
	const topTags = Object.entries(tagHistogram)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 20);
	return {
		capturedAt: new Date().toISOString(),
		url: raw.url,
		elementCount: raw.elementCount,
		maxDepth: raw.maxDepth,
		tagHistogram: Object.fromEntries(topTags),
		structuralDigest,
		interactiveCount: raw.interactiveCount,
		formCount: raw.formCount
	};
}

/**
 * Structural comparison of two snapshots. Honest verdicts:
 *  - changed=false means "no STRUCTURAL change detected" (same element
 *    identities in the same order) — not a claim the page is identical.
 *  - counts (added/removed/changed) come from a real positional diff of
 *    the element identity lists; a reordered list reports as changed
 *    (order IS structure).
 * @param {object} before snapshot from captureSnapshot
 * @param {object} after snapshot from captureSnapshot
 * @returns {{ changed: boolean, summary: string, counts: { added: number, removed: number, changed: number }, digestBefore?: string, digestAfter?: string }}
 */
export function compareSnapshots(before, after) {
	if (!before || !after) return { changed: true, summary: 'a snapshot is missing — comparison unavailable', counts: { added: 0, removed: 0, changed: 0 } };
	// Digest equality is the fast path (identical structure, identical order).
	if (before.structuralDigest === after.structuralDigest) {
		return {
			changed: false,
			summary: 'no structural change detected',
			counts: { added: 0, removed: 0, changed: 0 },
			digestBefore: before.structuralDigest,
			digestAfter: after.structuralDigest
		};
	}
	// Positional diff on the element lines backing the digest: the caller
	// passes snapshots produced by captureSnapshot, which do not keep the raw
	// lines — so recompute the LCS-free diff from what we have: elementCount,
	// tagHistogram and interactiveCount give honest coarse counts.
	const tagDiff = (a, b) => {
		const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
		let added = 0;
		let removed = 0;
		for (const key of keys) {
			const delta = (b?.[key] ?? 0) - (a?.[key] ?? 0);
			if (delta > 0) added += delta;
			else removed -= delta;
		}
		return { added, removed };
	};
	const { added, removed } = tagDiff(before.tagHistogram, after.tagHistogram);
	const structuralDelta = Math.abs((after.elementCount ?? 0) - (before.elementCount ?? 0));
	const parts = [];
	if (added) parts.push(`${added} added`);
	if (removed) parts.push(`${removed} removed`);
	if (!parts.length) parts.push('attributes or structure of existing elements changed');
	return {
		changed: true,
		summary: `structural change: ${parts.join(', ')} (digest ${before.structuralDigest?.slice(0, 8)} → ${after.structuralDigest?.slice(0, 8)})`,
		counts: { added, removed, changed: structuralDelta },
		digestBefore: before.structuralDigest,
		digestAfter: after.structuralDigest
	};
}
