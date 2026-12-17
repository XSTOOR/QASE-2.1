/**
 * Phase 11 (#22674) · Duplicate detection engine.
 *
 * Multi-attribute similarity over: generation key, title/objective
 * (paraphrase-aware term overlap), target page, element fingerprint,
 * selector, and action-sequence (steps). Classifications:
 *
 *   Exact Duplicate    — same generation key, or normalized title AND
 *                        expected AND step-sequence match
 *   Likely Duplicate   — ≥ 0.80 composite similarity
 *   Related Scenario   — 0.60 – 0.80 composite similarity, or same element
 *                        fingerprint with a different objective
 *   Unique             — < 0.60 composite
 *   Requires Review    — borderline band 0.72 – 0.80 (cannot be decided
 *                        mechanically without risking a false merge)
 *
 * NEVER auto-deletes: the engine only reports. Persistence (#22676) drops
 * Exact Duplicates, persists Likely Duplicates with a warning, and leaves
 * everything else alone.
 *
 * Two passes, matching the plan:
 *   withinBatch(newRecords)  — dedupe a fresh generation batch internally;
 *   againstExisting(newRecords, existingRecords) — classify each new record
 *                        against what already lives in the case store.
 */
import { createHash } from 'node:crypto';

export const DUPLICATES_VERSION = '1.0.0';

export const CLASSIFICATIONS = Object.freeze([
	'Exact Duplicate',
	'Likely Duplicate',
	'Related Scenario',
	'Unique',
	'Requires Review',
]);

/** Rank order for "worst" escalation when a record matches several existing. */
const RANKS = { 'Unique': 0, 'Related Scenario': 1, 'Requires Review': 2, 'Likely Duplicate': 3, 'Exact Duplicate': 4 };

const norm = v => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const canonicalUrl = v => {
	const value = String(v ?? '');
	if (!value) return '';
	try { const u = new URL(value); return `${u.host}${u.pathname}`.replace(/\/+$/, ''); }
	catch { return value.replace(/\/+$/, ''); }
};

/** QA-paraphrase aliasing (aligned with domCaseGenerator.termsOf). */
const ALIASES = { invalid: 'malformed', incorrect: 'malformed', valid: 'wellformed', blank: 'empty', mandatory: 'required', choose: 'select', selection: 'select', minimum: 'min', maximum: 'max', maximums: 'max', boundary: 'boundary' };
const STOPWORDS = new Set(['a', 'an', 'the', 'check', 'verify', 'test', 'field', 'input', 'address', 'enter', 'format', 'page', 'on', 'with', 'for', 'and', 'of', 'to', 'scenario', 'case']);

function termsOf(title) {
	const words = norm(title).replace(/well formed/g, 'wellformed').split(' ').filter(Boolean);
	const filtered = words.map(w => ALIASES[w] ?? w).filter(w => !STOPWORDS.has(w));
	return new Set(filtered.length ? filtered : words);
}

/** Jaccard overlap over paraphrase-aware term sets. */
export function titleSimilarity(a, b) {
	const A = termsOf(a), B = termsOf(b);
	if (!A.size || !B.size) return 0;
	let shared = 0;
	for (const term of A) if (B.has(term)) shared++;
	return shared / (A.size + B.size - shared);
}

/** Action-sequence similarity: normalized step strings as token sets. */
export function actionSimilarity(stepsA, stepsB) {
	const A = normalizeSteps(stepsA), B = normalizeSteps(stepsB);
	if (!A.length || !B.length) return 0;
	if (A.length !== B.length) {
		// Different step counts: compare the smaller as a subsequence signal.
		const longer = A.length > B.length ? A : B;
		const shorter = A.length > B.length ? B : A;
		const contained = shorter.every(s => longer.some(l => l.includes(s) || s.includes(l)));
		if (!contained) return 0;
	}
	let matched = 0;
	const used = new Set();
	for (const step of A) {
		for (let i = 0; i < B.length; i++) {
			if (used.has(i)) continue;
			if (step === B[i] || step.includes(B[i]) || B[i].includes(step)) { matched++; used.add(i); break; }
		}
	}
	return matched / Math.max(A.length, B.length);
}

function normalizeSteps(steps) {
	if (!Array.isArray(steps)) return [];
	return steps.map(s => norm(s).slice(0, 300)).filter(Boolean);
}

/**
 * Composite similarity between a new draft and an existing record.
 * Weights: title/objective 0.35, action sequence 0.25, selector 0.15,
 * page 0.10, fingerprint 0.10, expected text 0.05 — fingerprint/selector
 * similarity alone never crosses Likely (element-centric but distinct
 * objectives must stay distinct).
 */
export function compositeSimilarity(draft, record) {
	const parts = {
		title: titleSimilarity(draft.title, record.title),
		actions: actionSimilarity(draft.steps, record.steps),
		selector: selectorSimilarity(draft.selector, record.selector),
		page: canonicalUrl(draft.targetPage) && canonicalUrl(record.targetPage) && canonicalUrl(draft.targetPage) === canonicalUrl(record.targetPage) ? 1 : 0,
		fingerprint: draft.fingerprint && record.fingerprint && draft.fingerprint === record.fingerprint ? 1 : 0,
		expected: titleSimilarity(expectedText(draft), expectedText(record)),
	};
	return parts.title * 0.35 + parts.actions * 0.25 + parts.selector * 0.15 + parts.page * 0.10 + parts.fingerprint * 0.10 + parts.expected * 0.05;
}

function expectedText(record) {
	return typeof record.expected === 'string' ? record.expected : record.expected?.text ?? '';
}

export function selectorSimilarity(a, b) {
	const A = String(a ?? '').trim(), B = String(b ?? '').trim();
	if (!A || !B || A === '(page)' || B === '(page)') return 0;
	if (A === B) return 1;
	if (A.startsWith(B + ' ') || B.startsWith(A + ' ') || A.startsWith(B + '[') || B.startsWith(A + '[') || A.startsWith(B + ':') || B.startsWith(A + ':')) return 0.6;
	// Shared meaningful selector fragments (ids, classes, attribute names).
	const tokensA = selectorTokens(A), tokensB = selectorTokens(B);
	if (!tokensA.size || !tokensB.size) return 0;
	let shared = 0;
	for (const t of tokensA) if (tokensB.has(t)) shared++;
	return shared / (tokensA.size + tokensB.size - shared) * 0.9;
}

function selectorTokens(selector) {
	const tokens = new Set();
	for (const match of String(selector).matchAll(/[.#]?[\w-]+/g)) {
		const token = match[0];
		if (token && !/^(input|button|form|select|textarea|a|div|span|label|link)$/i.test(token)) tokens.add(token.toLowerCase());
	}
	return tokens;
}

function exactDuplicate(draft, record) {
	if (draft.generation?.key && record.generation?.key) return draft.generation.key === record.generation.key;
	if (!draft.generation?.key && !record.generation?.key) {
		return norm(draft.title) === norm(record.title)
			&& norm(expectedText(draft)) === norm(expectedText(record))
			&& normalizeSteps(draft.steps).join('|') === normalizeSteps(record.steps).join('|');
	}
	return false;
}

/** Classify one draft against one existing record. */
export function classifyPair(draft, record) {
	// Deleted records are out of the store for matching purposes entirely —
	// an exact key match against a deleted record is still exact (the case
	// exists, just tombstoned); anything less is Unique.
	if (record.deleted) {
		if (draft.generation?.key && record.generation?.key && draft.generation.key === record.generation.key) return 'Exact Duplicate';
		return 'Unique';
	}
	if (exactDuplicate(draft, record)) return 'Exact Duplicate';
	const similarity = compositeSimilarity(draft, record);
	const sameElement = draft.fingerprint && record.fingerprint && draft.fingerprint === record.fingerprint;
	if (similarity >= 0.80) return 'Likely Duplicate';
	if (similarity >= 0.72) return 'Requires Review';
	if (similarity >= 0.60) return 'Related Scenario';
	if (sameElement && titleSimilarity(draft.title, record.title) >= 0.3) return 'Related Scenario';
	return 'Unique';
}

/**
 * Pass 1 — within a fresh batch: keep the FIRST occurrence, mark later ones.
 * @returns {kept, dropped: [{index, kind, matches, similarity}]}
 */
export function withinBatch(records) {
	const kept = [];
	const dropped = [];
	records.forEach((record, index) => {
		let best = { kind: 'Unique', matches: [], similarity: 0 };
		for (let i = 0; i < kept.length; i++) {
			const kind = classifyPair(record, kept[i].record);
			if (RANKS[kind] > RANKS[best.kind]) best = { kind, matches: [kept[i].index], similarity: compositeSimilarity(record, kept[i].record) };
			else if (kind === best.kind && best.kind !== 'Unique' && best.matches.length < 8) best.matches.push(kept[i].index);
		}
		if (best.kind === 'Exact Duplicate' || best.kind === 'Likely Duplicate') {
			dropped.push({ index, kind: best.kind, matches: best.matches, similarity: best.similarity });
		} else {
			kept.push({ index, record });
		}
	});
	return { kept, dropped };
}

/**
 * Pass 2 — classify each new record against the existing case store.
 * @returns per-record report: {index, kind, matches: [caseNumbers], similarity}
 */
export function againstExisting(newRecords, existingRecords) {
	return newRecords.map((record, index) => {
		let best = { kind: 'Unique', matches: [], similarity: 0 };
		for (const existing of existingRecords ?? []) {
			if (existing.deleted) continue;
			const kind = classifyPair(record, existing);
			const similarity = compositeSimilarity(record, existing);
			if (RANKS[kind] > RANKS[best.kind]) best = { kind, matches: [existing.caseNumber], similarity };
			else if (kind === best.kind && kind !== 'Unique' && best.matches.length < 8) best.matches.push(existing.caseNumber);
		}
		return { index, ...best };
	});
}

/** Duplicate fingerprint for the generation record (audit trail). */
export function duplicateFingerprint(record) {
	const material = [
		canonicalUrl(record.targetPage),
		norm(record.title),
		String(record.selector ?? ''),
		normalizeSteps(record.steps ?? []).join('|'),
	].join('\u241F');
	return createHash('sha256').update(material).digest('hex').slice(0, 24);
}
