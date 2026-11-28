/**
 * Phase 11 B (#21821): cross-run duplicate detection for findings.
 *
 * matchFinding() compares a NEW finding against previously stored findings
 * and bugs (both provided by the caller — no new store reads). Result:
 *   new                  — no meaningful overlap
 *   potential_duplicate  — likely the same defect; still surfaces as a row,
 *                          flagged for QA review (never auto-merged)
 *   confirmed_duplicate  — fingerprint equality; linked to the original, the
 *                          row itself is not re-surfaced by aggregation
 *   related              — similar symptom, different root-cause key; flagged
 *                          only, two rows stay two rows
 *
 * Matching is structural + capped string similarity — no semantic vectors, no
 * new dependencies (documented limit). A match NEVER deletes or overwrites
 * anything: links are additive.
 */

/** Jaccard-ish token similarity over capped token sets. */
function textSimilarity(a, b) {
	const tokens = value => new Set(String(value ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(token => token.length > 2).slice(0, 60));
	const left = tokens(a), right = tokens(b);
	if (!left.size || !right.size) return 0;
	let shared = 0;
	for (const token of left) if (right.has(token)) shared++;
	return shared / Math.max(left.size, right.size);
}

/** Structural variant match: same defect observed through a slightly different lens. */
function fingerprintVariant(a, b) {
	if (!a || !b) return false;
	// Same detector family + same normalized URL path.
	return sameDetectorFamily(a, b) && pathOf(a.url) === pathOf(b.url);
}

const sameDetectorFamily = (a, b) => {
	const family = detector => String(detector ?? '').split('.').slice(0, 1)[0];
	return family(a.detector) === family(b.detector) && Boolean(family(a.detector));
};

const pathOf = url => {
	try { return new URL(String(url)).pathname.replace(/\/\d+(?=\/|$)/g, '/:id') || '/'; } catch { return String(url ?? '').slice(0, 100); }
};

const selectorsOverlap = (a, b) => {
	const left = String(a?.selector ?? '').toLowerCase().slice(0, 200);
	const right = String(b?.selector ?? '').toLowerCase().slice(0, 200);
	if (!left || !right) return false;
	return left === right || left.includes(right) || right.includes(left);
};

const errorTextOverlap = (a, b) => textSimilarity(a?.actual, b?.actual) >= 0.6;

/**
 * Match a new finding against stored findings and bugs.
 * `findings`/`bugs` are arrays of stored records (any iterable is accepted);
 * each may carry {id, title, url, detector, category, severity, selector,
 * actual, fingerprint, runId?, bugNumber?}. Returns the match report; when
 * nothing matches, status is 'new' with an empty matches list.
 */
export function matchFinding(finding, { findings = [], bugs = [], limit = 50 } = {}) {
	const matches = [];
	const list = [...findings].slice(0, limit);
	const bugList = [...bugs].slice(0, limit);

	for (const stored of list) {
		const match = matchOne(finding, stored, 'finding', stored.runId);
		if (match) matches.push(match);
	}
	for (const bug of bugList) {
		const match = matchOne(finding, { ...bug, detector: bug.detector ?? bug.source }, 'bug', undefined, bug.bugNumber ?? bug.number);
		if (match) matches.push(match);
	}
	matches.sort((a, b) => b.matchScore - a.matchScore);
	const top = matches.slice(0, 5);
	if (!top.length) return { status: 'new', matches: [] };
	// Status comes from the best match only.
	const best = top[0];
	const status = best.matchScore >= 0.95 ? 'confirmed_duplicate' : best.matchScore >= 0.6 ? 'potential_duplicate' : 'related';
	return { status, matches: top };
}

function matchOne(finding, stored, kind, runId, bugNumber) {
	const matchedOn = [];
	let score = 0;

	// 1. Fingerprint equality (exact same normalized defect).
	if (finding.fingerprint && stored.fingerprint && finding.fingerprint === stored.fingerprint) {
		matchedOn.push('fingerprint');
		score = 1;
	} else if (fingerprintVariant(finding, stored) && (selectorsOverlap(finding, stored) || errorTextOverlap(finding, stored))) {
		matchedOn.push('fingerprint-variant');
		score = 0.7;
	}

	// 2. Element/selector overlap.
	if (!score && selectorsOverlap(finding, stored) && String(finding.category ?? '') === String(stored.category ?? '')) {
		matchedOn.push('selector');
		score = Math.max(score, 0.55);
	}

	// 3. Symptom text similarity — only strong matches count; similar titles
	// alone are NOT a duplicate (guard against false merges). Detector
	// boilerplate (e.g. dead-control actual text is templated) inflates raw
	// similarity: two DIFFERENT controls on different pages reading the same
	// template must at most be 'related', never a duplicate. Same detector
	// family + same selector + same URL path is required to upgrade
	// text similarity to a duplicate-level score.
	const similarity = textSimilarity(`${finding.title} ${finding.actual}`, `${stored.title} ${stored.actual}`);
	const sameElement = selectorsOverlap(finding, stored) && pathOf(finding.url) === pathOf(stored.url);
	if (similarity >= 0.75 && String(finding.category ?? '') === String(stored.category ?? '')) {
		if (sameElement) {
			matchedOn.push('symptom-text');
			score = Math.max(score, similarity);
		} else if (selectorsOverlap(finding, stored) || sameDetectorFamily(finding, stored)) {
			// Templated symptom on a different element/page: related only.
			matchedOn.push('related-symptom');
			score = Math.max(score, 0.3);
		}
	} else if (similarity >= 0.4 && pathOf(finding.url) === pathOf(stored.url) && selectorsOverlap(finding, stored)) {
		matchedOn.push('related-symptom');
		score = Math.max(score, 0.3);
	}

	if (!matchedOn.length) return undefined;
	return {
		kind,
		id: stored.id,
		...(runId !== undefined ? { runId } : {}),
		...(bugNumber !== undefined ? { bugNumber } : {}),
		...(stored.fingerprint ? { fingerprint: stored.fingerprint } : {}),
		title: String(stored.title ?? '').slice(0, 160),
		matchScore: Math.round(score * 100) / 100,
		matchedOn
	};
}

/**
 * Link a repeated finding to its original. NEVER mutates or deletes the
 * original: returns the patch to apply to the NEW finding row and the
 * occurrence entry to append to the ORIGINAL (caller commits both).
 */
export function linkFinding(finding, original, match) {
	const occurrence = {
		findingId: finding.id,
		runId: finding.runId,
		ts: finding.ts ?? Date.now(),
		matchScore: match?.matchScore,
		matchedOn: match?.matchedOn ?? ['fingerprint']
	};
	const patch = {
		dedupe: {
			status: match?.matchScore >= 0.95 ? 'confirmed_duplicate' : 'potential_duplicate',
			originalId: original.id,
			originalKind: match?.kind ?? 'finding',
			...(match?.kind === 'bug' ? { bugNumber: match.bugNumber } : {}),
			matchedOn: match?.matchedOn ?? ['fingerprint'],
			matchScore: match?.matchScore ?? 1,
			linkedAt: Date.now()
		}
	};
	return { occurrence, patch };
}

/**
 * Append an occurrence to the original finding record (bounded history).
 * Returns the ORIGINAL with occurrences appended (pure — caller persists).
 */
export function appendOccurrence(original, occurrence) {
	const occurrences = [...(Array.isArray(original.occurrences) ? original.occurrences : []), occurrence].slice(-50);
	return { ...original, occurrences };
}
