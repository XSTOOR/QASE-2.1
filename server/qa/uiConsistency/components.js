/**
 * UIC-02 (#24544) — Component identification & fingerprinting.
 *
 * In-browser multi-signal collector that identifies candidate UI components
 * (buttons, headers, navigation, inputs, cards, modals, footers, tables…) and
 * builds component-level fingerprints whose hash encodes IDENTITY, not
 * CONTENT: text, ids, hrefs are deliberately excluded from the fingerprint
 * hash so the same component on two pages matches even when its label,
 * generated ids or link targets differ.
 *
 * Pure functions (no browser) here; the in-page collector script is
 * self-contained and `__qase`-prefixed, following extract.js conventions.
 *
 * Confidence scoring 0..1; below MIN_CONFIDENCE components are reported but
 * never grouped across pages (Inconclusive, never guessed).
 */
import { createHash } from 'node:crypto';

/** Component categories the collector looks for (spec §3). */
export const COMPONENT_CATEGORIES = Object.freeze([
	'button', 'header', 'navigation', 'input', 'card', 'modal', 'footer', 'table', 'heading', 'link', 'list', 'other-interactive'
]);

/** Minimum similarity for two components to group across pages. */
export const MIN_GROUP_SIMILARITY = 0.62;
/** Confidence floor: below this a component is never matched across pages. */
export const MIN_CONFIDENCE = 0.45;

const COMPONENT_TAG_SET = new Set(['button', 'a', 'input', 'select', 'textarea', 'header', 'nav', 'footer', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol']);
const ROLE_HINTS = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'menuitem', 'tab', 'dialog', 'navigation', 'banner', 'contentinfo', 'table', 'heading']);
/** Structural CSS clues (class patterns / roles) that identify components. */
const COMPONENT_CLUE_RE = /\b(btn|button|header|nav|navigation|menu|card|modal|dialog|input|field|form-control|footer|table|list|link)\b/i;

/** Numeric bucketing so near-equal dimensions hash equal (identity, not size). */
function bucket(value, step) {
	if (!Number.isFinite(value)) return 'x';
	return String(Math.round(value / step));
}

/** Class-pattern signature: stable classes (exclude generated/css-modules junk). */
const GENERATED_CLASS = /^(css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}$|^[a-z0-9]{6,}$|_/;
function classSignature(classes) {
	const meaningful = String(classes || '')
		.split(/\s+/)
		.filter(Boolean)
		.filter(cls => !GENERATED_CLASS.test(cls))
		.slice(0, 8)
		.sort();
	return meaningful.join('.');
}

/** Child-structure signature: bounded child tag/role sequence (shape, not content). */
function childSignature(children) {
	return (children || [])
		.slice(0, 12)
		.map(child => `${child.tag}:${child.role || '-'}:${child.childCount}`)
		.join('>');
}

/** Parent-context signature: bounded ancestor chain (tag:role). */
function parentSignature(parents) {
	return (parents || [])
		.slice(0, 5)
		.map(parent => `${parent.tag}:${parent.role || '-'}`)
		.join('<');
}

/**
 * Fingerprint one collected component record.
 * Signals (spec: semantic element, role, accessible name-class, DOM structure,
 * class patterns, key computed CSS, parent-child, text patterns):
 *   - semanticTag, role, elementType (category)
 *   - structural signature (child tag/role sequence, bounded)
 *   - class-pattern signature
 *   - parent-context signature
 *   - key computed props: font-size band, height band, radius band, color bucket
 * EXCLUDED from the hash: text content, ids, hrefs (content/destination, not identity).
 * @returns {{ category, signals, fingerprint: string, confidence: number }}
 */
export function componentFingerprint(record) {
	const tag = String(record?.tag || '').toLowerCase();
	const role = String(record?.role || '').toLowerCase();
	const category = record?.category || classifyCategory({ tag, role, classes: record?.classes });
	const interactive = Boolean(record?.interactive);

	// Signal weights (sum of max weights = 1.0 when every signal is strong).
	const weights = { strongRole: 0.3, classPattern: 0.25, structure: 0.2, style: 0.15, parent: 0.1 };
	let score = 0;
	const signals = { category, tag, role: role || null };

	// Role: ARIA/semantic role is the strongest identity carrier.
	if (ROLE_HINTS.has(role)) score += weights.strongRole;
	else if (COMPONENT_TAG_SET.has(tag)) score += weights.strongRole * 0.8;
	signals.roleStrength = ROLE_HINTS.has(role) ? 'aria' : (COMPONENT_TAG_SET.has(tag) ? 'semantic-tag' : 'clue');

	// Class pattern.
	const classSig = classSignature(record?.classes);
	if (classSig) score += weights.classPattern;
	signals.classes = classSig;

	// Structure: child sequence shape.
	const structureSig = childSignature(record?.children);
	if (structureSig) score += weights.structure;
	signals.structure = structureSig;

	// Key computed props (bucketed — identity bands, not exact sizes).
	const fontSize = parsePx(record?.computed?.fontSize);
	const height = parsePx(record?.rect?.height || record?.computed?.height);
	const radius = parsePx(record?.computed?.borderRadius);
	const colorBucket = colorBucketOf(record?.computed?.color);
	signals.styleBands = {
		font: bucket(fontSize, 4),
		height: bucket(height, 8),
		radius: bucket(radius, 4),
		color: colorBucket
	};
	if (colorBucket || fontSize > 0) score += weights.style;

	// Parent context.
	const parentSig = parentSignature(record?.parents);
	if (parentSig) score += weights.parent;
	signals.parent = parentSig;

	// Non-interactive divs with NO component clues (no classes matching the
	// component vocabulary, no role, no semantic tag) can never be
	// high-confidence components — they're layout wrappers. Divs with real
	// component clues (e.g. .card) keep their signal score.
	if (tag === 'div' && !role && !classSig && !COMPONENT_TAG_SET.has(tag)) score = Math.min(score, 0.3);

	const fingerprint = createHash('sha256')
		.update([category, tag, role, classSig, structureSig, signals.styleBands.font,
			signals.styleBands.height, signals.styleBands.radius, signals.styleBands.color,
			parentSig].join('§'))
		.digest('hex')
		.slice(0, 24);

	return { category, signals, fingerprint, confidence: Math.round(Math.min(1, score) * 100) / 100 };
}

/** Categorize a component from tag/role/classes (classify.js vocabulary). */
export function classifyCategory({ tag = '', role = '', classes = '' } = {}) {
	const t = tag.toLowerCase();
	const r = role.toLowerCase();
	const c = String(classes || '');
	if (r === 'banner' || t === 'header') return 'header';
	if (r === 'navigation' || t === 'nav') return 'navigation';
	if (r === 'contentinfo' || t === 'footer') return 'footer';
	if (r === 'dialog' || t === 'modal' || /modal/i.test(c) || t === 'dialog') return 'modal';
	if (t === 'button' || r === 'button' || /\bbtn\b/i.test(c)) return 'button';
	if (t === 'a' || r === 'link' || r === 'menuitem' || r === 'tab') return 'link';
	if (t === 'input' || t === 'select' || t === 'textarea' || ['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio'].includes(r)) return 'input';
	if (t === 'table' || r === 'table' || /\btable\b/i.test(c)) return 'table';
	if (t === 'card' || /\bcard\b/i.test(c)) return 'card';
	if (/^h[1-6]$/.test(t) || r === 'heading') return 'heading';
	if (t === 'ul' || t === 'ol' || r === 'list') return 'list';
	return 'other-interactive';
}

/** In-page component collector: identifies components with identity signals.
 * Self-contained; __qase-prefixed artifacts only; read-only. */
export const COMPONENT_COLLECT_SCRIPT = String.raw`
(() => {
  const LIMIT = __QASE_CAP__;
  const ROLE_HINTS = ['button','link','textbox','searchbox','combobox','listbox','checkbox','radio','menuitem','tab','dialog','navigation','banner','contentinfo','table','heading'];
  const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role],[onclick],summary,details,header,nav,footer,table,ul,ol,h1,h2,h3,h4,h5,h6';
  const SKIP = new Set(['script','style','link','meta','title','noscript','template','base','head','html']);
  const clue = /btn|button|header|nav|navigation|menu|card|modal|dialog|input|field|form-control|footer|table|list|link/i;
  const interactiveSet = makeInteractiveSet();
  function makeInteractiveSet() {
    const set = new Set();
    try {
      const nodes = document.querySelectorAll('button,a,input,select,textarea,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=radio],label,summary,[onclick]');
      for (let i = 0; i < nodes.length; i++) set.add(nodes[i]);
    } catch (err) {}
    return set;
  }
  const components = [];
  let capped = false;
  const pathOf = node => {
    const path = [];
    let current = node;
    while (current.parentElement) {
      const parent = current.parentElement;
      const siblings = Array.from(parent.children);
      path.push({ type: 'child', index: siblings.indexOf(current) });
      current = parent;
    }
    return path.reverse();
  };
  const push = node => {
    if (components.length >= LIMIT) { capped = true; return; }
    const tag = (node.tagName || '').toLowerCase();
    if (SKIP.has(tag)) return;
    const cs = getComputedStyle(node);
    const r = node.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return; // not laid out
    const role = node.getAttribute('role') || '';
    const classes = node.getAttribute('class') || '';
    const children = Array.from(node.children || []).slice(0, 12).map(ch => ({
      tag: (ch.tagName || '').toLowerCase(),
      role: ch.getAttribute('role') || '',
      childCount: ch.children ? ch.children.length : 0
    }));
    const parents = [];
    let p = node.parentElement, depth = 0;
    while (p && depth < 5) {
      parents.push({ tag: (p.tagName || '').toLowerCase(), role: p.getAttribute('role') || '' });
      p = p.parentElement; depth++;
    }
    // Accessible-name CLASS (word-shape, first 3 words) — name-class, not the
    // literal name, so "Save File" and "Save Document" share a class.
    let nameClass = '';
    try {
      const el = node.closest('label') || node;
      const label = el.getAttribute('aria-label') || node.textContent || '';
      nameClass = (label || '').trim().toLowerCase().split(/\s+/).slice(0, 3).join(' ') || '';
    } catch {}
    components.push({
      elementIndex: null,
      path: pathOf(node).slice(-50),
      tag, role, classes,
      interactive: interactiveSet.has(node),
      childCount: node.children ? node.children.length : 0,
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      viewportRect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      computed: {
        fontSize: cs.fontSize, height: cs.height, borderRadius: cs.borderRadius,
        color: cs.color, display: cs.display, fontFamily: cs.fontFamily
      },
      children, parents, nameClass
    });
  };
  // Pass 1: explicitly semantic/interactive elements (never capped-out by generic divs).
  for (const node of document.querySelectorAll(INTERACTIVE_SEL)) push(node);
  // Pass 2: clue-classed non-interactive elements (cards, custom components).
  for (const node of document.querySelectorAll('*')) {
    if (interactiveSet.has(node)) continue;
    const cls = node.getAttribute('class') || '';
    if (!clue.test(cls)) continue;
    push(node);
  }
  return { ok: true, components, capped, viewport: { width: innerWidth, height: innerHeight }, url: location.href };
})()
`;

/**
 * Collect components from a live Playwright page (real browser, real DOM).
 * @returns {Promise<{ok:true,components:Array,capped:boolean,viewport:object,url:string}|{ok:false,error:string}>}
 */
export async function collectComponents(page, { maxComponents = 1500, timeoutMs = 15000 } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const script = COMPONENT_COLLECT_SCRIPT.replace('__QASE_CAP__', String(Math.max(1, maxComponents)));
		const result = await Promise.race([
			page.evaluate(script),
			new Promise((_, reject) => setTimeout(() => reject(new Error('component collection timed out')), timeoutMs))
		]);
		if (!result || typeof result !== 'object') return { ok: false, error: 'component collection returned no data' };
		return result;
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/**
 * Group equivalent components across pages by fingerprint + signal similarity.
 * Same fingerprint → same group (identity match). Near-misses within a
 * category are scored on signal overlap; below MIN_GROUP_SIMILARITY they stay
 * ungrouped (never guessed). Output groups carry page/element provenance.
 *
 * @param {Array<{page: string, record: object}>} pageComponents — per-page {record} with .page set
 * @returns {{ groups: Array, ungrouped: Array, notes: string[] }}
 */
export function groupComponentsAcrossPages(pageComponents) {
	const groups = [];
	const ungrouped = [];
	const notes = [];
	if (!Array.isArray(pageComponents)) return { groups: [], ungrouped: [], notes: ['no components input'] };

	const entries = pageComponents
		.filter(entry => entry?.record)
		.map(entry => {
			const { category, signals, fingerprint, confidence } = componentFingerprint(entry.record);
			return { page: String(entry.page ?? 'unknown'), record: entry.record, category, signals, fingerprint, confidence };
		});

	// Bucket by exact fingerprint first (identity hash).
	const byFingerprint = new Map();
	for (const entry of entries) {
		if (!byFingerprint.has(entry.fingerprint)) byFingerprint.set(entry.fingerprint, []);
		byFingerprint.get(entry.fingerprint).push(entry);
	}
	const grouped = new Set();
	for (const [fingerprint, members] of byFingerprint) {
		const pages = new Set(members.map(member => member.page));
		const bestConfidence = Math.max(...members.map(member => member.confidence));
		// Identity hash match alone is not enough when the underlying signals are
		// too weak (generic empty divs): low-confidence components are never
		// grouped cross-page (Inconclusive, never guessed).
		if (members.length < 2 || pages.size < 2 || bestConfidence < MIN_CONFIDENCE) continue;
		groups.push({
			groupId: `uic-${fingerprint.slice(0, 12)}`,
			fingerprint,
			category: members[0].category,
			confidence: Math.max(...members.map(member => member.confidence)),
			match: 'exact',
			occurrences: members.map(member => ({
				page: member.page, rect: member.record.rect, viewportRect: member.record.viewportRect,
				path: member.record.path ?? null
			})),
			signals: members[0].signals
		});
		for (const member of members) grouped.add(member);
	}

	// Pass 2: similarity match the remaining cross-page candidates (same category).
	const remaining = entries.filter(entry => !grouped.has(entry));
	const pagesWithComponents = new Set(entries.map(entry => entry.page));
	for (let i = 0; i < remaining.length; i++) {
		const candidate = remaining[i];
		if (grouped.has(candidate)) continue;
		if (candidate.confidence < MIN_CONFIDENCE) { ungrouped.push(candidate); continue; }
		let best = null;
		let bestScore = 0;
		for (let j = 0; j < groups.length; j++) {
			if (groups[j].category !== candidate.category) continue;
			const score = similarity(candidate, groups[j]);
			if (score > bestScore) { best = j; bestScore = score; }
		}
		if (best !== null && bestScore >= MIN_GROUP_SIMILARITY) {
			const group = groups[best];
			group.match = group.match === 'exact' ? 'exact+similarity' : 'similarity';
			group.confidence = Math.max(group.confidence, candidate.confidence);
			group.occurrences.push({
				page: candidate.page, rect: candidate.record.rect, viewportRect: candidate.record.viewportRect,
				path: candidate.record.path ?? null
			});
			grouped.add(candidate);
		} else if (pagesWithComponents.size > 1 && new Set([...pagesWithComponents]).size > 1 && remaining.some(other => other !== candidate && other.page !== candidate.page && other.category === candidate.category)) {
			// Similar category exists on other pages but below threshold — Inconclusive.
			ungrouped.push({ ...candidate, inconclusive: true });
		} else {
			ungrouped.push(candidate);
		}
	}

	// Pass 3: form NEW cross-page groups from remaining entries by pairwise
	// similarity (same category, cross-page). Without this, a component whose
	// style band drifted (the exact defects this engine hunts — e.g. a
	// border-radius change shifting the radius band) would get a different
	// identity fingerprint and never be compared: identity must not be so
	// brittle that a styling divergence escapes the comparison lens.
	const stillRemaining = entries.filter(entry => !grouped.has(entry) && entry.confidence >= MIN_CONFIDENCE);
	for (let i = 0; i < stillRemaining.length; i++) {
		const seed = stillRemaining[i];
		if (grouped.has(seed)) continue;
		const cluster = [seed];
		const clusterPages = new Set([seed.page]);
		for (let j = i + 1; j < stillRemaining.length; j++) {
			const other = stillRemaining[j];
			if (grouped.has(other)) continue;
			if (other.category !== seed.category) continue;
			// Cross-page membership is the primary lens: a same-page occurrence
			// joins the cluster so repeated instances are covered, but only
			// clusters spanning ≥2 DISTINCT pages become groups (checked below).
			const score = similarity({ signals: seed.signals }, { signals: other.signals });
			if (score >= MIN_GROUP_SIMILARITY) {
				cluster.push(other);
				clusterPages.add(other.page);
			}
		}
		if (clusterPages.size < 2) continue; // cross-page definition — never guessed
		const bestConfidence = Math.max(...cluster.map(member => member.confidence));
		if (bestConfidence < MIN_CONFIDENCE) continue;
		groups.push({
			groupId: `uic-${seed.fingerprint.slice(0, 12)}-s`,
			fingerprint: seed.fingerprint,
			category: seed.category,
			confidence: bestConfidence,
			match: 'similarity',
			occurrences: cluster.map(member => ({
				page: member.page, rect: member.record.rect, viewportRect: member.record.viewportRect,
				path: member.record.path ?? null
			})),
			signals: seed.signals
		});
		for (const member of cluster) grouped.add(member);
	}

	// Groups must span ≥ 2 pages (cross-page definition); others fold into ungrouped.
	const crossPageGroups = [];
	for (const group of groups) {
		const distinctPages = new Set(group.occurrences.map(occurrence => occurrence.page));
		if (distinctPages.size >= 2) crossPageGroups.push(group);
	}

	if (entries.length === 0) notes.push('no components identified on any page');
	if (crossPageGroups.length === 0) notes.push('no cross-page component groups found');

	return { groups: crossPageGroups, ungrouped, notes };
}

/** Similarity 0..1 between two entries (signal overlap). */
function similarity(a, b) {
	const aSig = a.signals ?? a;
	const bSig = b.signals ?? b;
	let score = 0;
	if (aSig.tag === bSig.tag) score += 0.2;
	if (aSig.role === bSig.role && aSig.role) score += 0.2;
	if (aSig.classes && aSig.classes === bSig.classes) score += 0.25;
	if (aSig.styleBands.font === bSig.styleBands.font && aSig.styleBands.height === bSig.styleBands.height) score += 0.15;
	if (aSig.styleBands.color === bSig.styleBands.color) score += 0.1;
	if (aSig.structure === bSig.structure) score += 0.05;
	if (aSig.parent === bSig.parent) score += 0.05;
	return Math.round(score * 100) / 100;
}

function parsePx(value) {
	if (typeof value === 'number') return value;
	const match = /^([\d.]+)px/.exec(String(value ?? ''));
	return match ? Number(match[1]) : 0;
}

/** Coarse color bucket (identity of palette family, not exact RGB). */
function colorBucketOf(value) {
	const match = /rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(String(value ?? ''));
	if (!match) return null;
	const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])].map(channel => Math.round(channel / 64));
	return `${r}${g}${b}`;
}
