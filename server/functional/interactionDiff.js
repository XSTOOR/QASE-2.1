/**
 * Phase 08 C (#22636): interaction-association snapshot delta.
 *
 * The DOM Intelligence Phase 04 snapshot engine needs the run CDP manager,
 * which the functional actor does not own. For the interaction engine we
 * therefore use the SAME honest fallback the Phase 05 layout engine uses:
 * a page-level `playwright-evaluate` model (query-selector based, sensitive
 * VALUES excluded, geometry + styles + text-length only), recorded with
 * `capabilities.harvest: 'playwright-evaluate'` so the report never claims
 * a CDP DOMSnapshot it did not take.
 *
 * Pure functions: diffInteractionSnapshots(before, after) classifies the
 * delta between two harvests into the Phase 08 change categories:
 *   added / removed / text-changed / visibility-changed / attribute-changed
 *   / geometry-changed / style-changed / structural-changed
 * Node identity = the inspection FINGERPRINT-style key (tag + id + testid
 * + generated-class-filtered identity + child count + text length) — the
 * same stability philosophy as server/dom/inspectionFingerprint.js, never
 * a live node reference. No fixed delays: the actor settles via the
 * bridge's own MutationObserver settle() before the after-model is taken.
 */
'use strict';

const MAX_NODES = 2000;
const MAX_TEXT_LENGTH = 120;
const GENERATED_CLASS = /(?:^|\s)(?:css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}/i;

/** Identity key: stable properties only, never position or node reference. */
function identityOf(record) {
	return [record.tag, record.id, record.testId, record.name, record.identity].join('|');
}

const MODEL_SCRIPT = String.raw`
(() => {
  const OUT = { elements: [], capped: false, takenAt: Date.now(), url: location.href.split('#')[0] };
  const SKIP = new Set(['script','style','link','meta','title','base','noscript']);
  const SELECTOR = 'a,button,input,select,textarea,label,summary,[role],[onclick],[contenteditable="true"],h1,h2,h3,p,li,td,th,img,svg,[id],[data-testid]';
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(SELECTOR)).slice(0, __QASE_CAP__); } catch {}
  if (nodes.length >= __QASE_CAP__) OUT.capped = true;
  for (const node of nodes) {
    try {
      const tag = (node.tagName || '').toLowerCase();
      if (SKIP.has(tag)) continue;
      const id = node.id || '';
      const testId = node.getAttribute?.('data-testid') || '';
      const name = node.getAttribute?.('name') || '';
      const ariaLabel = node.getAttribute?.('aria-label') || '';
      const ariaExpanded = node.getAttribute?.('aria-expanded') || '';
      const ariaHidden = node.getAttribute?.('aria-hidden') || '';
      const disabled = node.hasAttribute?.('disabled') || node.getAttribute?.('aria-disabled') === 'true';
      const classes = Array.from(node.classList || []).filter(c => !/(?:^|\s)(?:css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}/i.test(c));
      // State classes (open/active/selected/collapsed...) are part of the
      // OBSERVED state, not the node's identity — including them would make
      // an opening menu look like remove+add instead of one changed node.
      const identityClasses = classes.filter(c => !/^(open|opened|active|selected|collapsed|expanded|show|showing|visible|hidden|disabled|checked|loading|in)$/i.test(c));
      const identity = identityClasses.join('.') || '';
      const rect = node.getBoundingClientRect();
      const style = node.ownerDocument.defaultView.getComputedStyle(node);
      // A descendant of a display:none ancestor keeps its OWN computed
      // display (not 'none') but collapses to a zero rect — visibility must
      // account for both, else hidden submenus report visible.
      const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      const text = (node.textContent || '').trim().slice(0, __QASE_TEXT_CAP__);
      OUT.elements.push({
        tag, id, testId, name, ariaLabel, ariaExpanded, ariaHidden, disabled, identity,
        visible,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        display: style.display, position: style.position, overflow: style.overflow,
        textLength: (node.textContent || '').trim().length,
        text,
        childCount: node.children ? node.children.length : 0,
      });
    } catch {}
  }
  return OUT;
})();
`;

/** Captures the page model, bounded. Returns null on failure (honest skip). */
export async function captureInteractionModel(page, { timeoutMs = 4000, maxNodes = MAX_NODES } = {}) {
	if (!page?.evaluate || page.isClosed?.()) return null;
	try {
		const script = MODEL_SCRIPT
			.replaceAll('__QASE_CAP__', String(maxNodes))
			.replaceAll('__QASE_TEXT_CAP__', String(MAX_TEXT_LENGTH));
		const result = await Promise.race([
			page.evaluate(script),
			new Promise((_, reject) => setTimeout(() => reject(new Error('interaction model timed out')), timeoutMs)),
		]);
		if (!result || typeof result !== 'object' || !Array.isArray(result.elements)) return null;
		return { ...result, capabilities: { harvest: 'playwright-evaluate' } };
	} catch {
		return null;
	}
}

const DIFF_CACHE = new Map();

function classifyDelta(beforeRecord, afterRecord) {
	const changes = [];
	if (beforeRecord.text !== afterRecord.text || beforeRecord.textLength !== afterRecord.textLength) changes.push('text-changed');
	if (Boolean(beforeRecord.visible) !== Boolean(afterRecord.visible)) changes.push('visibility-changed');
	if (beforeRecord.disabled !== afterRecord.disabled || beforeRecord.ariaExpanded !== afterRecord.ariaExpanded || beforeRecord.ariaHidden !== afterRecord.ariaHidden) changes.push('attribute-changed');
	if (beforeRecord.childCount !== afterRecord.childCount) changes.push('structural-changed');
	if (Math.abs(beforeRecord.rect.x - afterRecord.rect.x) > 2 || Math.abs(beforeRecord.rect.y - afterRecord.rect.y) > 2
		|| Math.abs(beforeRecord.rect.w - afterRecord.rect.w) > 2 || Math.abs(beforeRecord.rect.h - afterRecord.rect.h) > 2) changes.push('geometry-changed');
	if (beforeRecord.display !== afterRecord.display || beforeRecord.position !== afterRecord.position) changes.push('style-changed');
	return changes;
}

/**
 * Diffs two interaction models. Returns { added, removed, changed } maps
 * (identity key → record) with the change categories per changed node, and
 * an `unchanged` count. Pure; returns empty result for null inputs so a
 * failed model capture yields an honest no-diff, never a fabricated one.
 */
export function diffInteractionSnapshots(before, after) {
	if (!before?.elements || !after?.elements) {
		return { available: false, added: {}, removed: {}, changed: {}, unchanged: 0, reason: 'snapshot models unavailable (capture failed or page closed)' };
	}
	const beforeMap = new Map(before.elements.map(r => [identityOf(r), r]));
	const afterMap = new Map(after.elements.map(r => [identityOf(r), r]));
	const added = {};
	const removed = {};
	const changed = {};
	let unchanged = 0;
	for (const [key, record] of beforeMap) {
		if (!afterMap.has(key)) { removed[key] = summarize(record); continue; }
		const delta = classifyDelta(record, afterMap.get(key));
		if (delta.length) changed[key] = { changes: delta, before: summarize(record), after: summarize(afterMap.get(key)) };
		else unchanged++;
	}
	for (const [key, record] of afterMap) if (!beforeMap.has(key)) added[key] = summarize(record);
	return { available: true, added, removed, changed, unchanged, capabilities: 'playwright-evaluate' };
}

function summarize(record) {
	return {
		tag: record.tag,
		id: record.id || null,
		visible: Boolean(record.visible),
		ariaExpanded: record.ariaExpanded || null,
		disabled: Boolean(record.disabled),
		text: record.text?.slice(0, 80) ?? '',
		rect: record.rect,
	};
}

/**
 * The 'state' change channel derived from a snapshot diff: any visible
 * change that is attributable to the interaction. Returns the channel
 * object the verdict layer expects (or null when no diff is available).
 */
export function stateChannelFromDiff(diff) {
	if (!diff?.available) return null;
	const addedCount = Object.keys(diff.added).length;
	const removedCount = Object.keys(diff.removed).length;
	const changedCount = Object.keys(diff.changed).length;
	const changed = addedCount + removedCount + changedCount > 0;
	return {
		changed,
		kind: changed ? 'snapshot-diff' : 'none',
		addedCount,
		removedCount,
		changedCount,
		unchanged: diff.unchanged,
		capabilities: diff.capabilities,
	};
}
