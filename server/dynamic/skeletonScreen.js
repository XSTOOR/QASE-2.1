/**
 * Skeleton screen validation (Phase 09 Safari SF2, #23274).
 *
 * A skeleton screen is a PLACEHOLDER painted while real content loads; the
 * healthy lifecycle is skeleton-visible → content-replaces-skeleton within a
 * configurable window. This module observes that swap WITHOUT triggering it:
 * observations come from the mutation recorder's real records (skeleton
 * appearance + removal / content insertion in the same scope) plus one
 * bounded live probe of the skeleton element's current busy state.
 *
 * Honest contract:
 *  - statuses: replaced-in-time | replaced-late | never-replaced | resolved-no-content
 *    (resolved-no-content: skeleton went away but nothing replaced it — the
 *    container ended up EMPTY, an incomplete-content case, not a stuck case).
 *  - only `never-replaced` and `resolved-no-content` are defect candidates;
 *    `replaced-late` is a performance observation, `replaced-in-time` a pass.
 *  - classification goes through classify.js as the stuck-loading family
 *    (defectKind 'stuck-loading' / 'lazy-content-missing') so the existing
 *    14-class taxonomy stays the single vocabulary — no new taxonomy.
 *  - never fabricated: a skeleton that was never observed is not reported.
 */
import { COMPONENT_STATUSES } from './components.js';

export const DEFAULT_SKELETON_LIMITS = Object.freeze({
	/** Window within which the skeleton must be replaced after it appears. */
	replaceWithinMs: 8000,
});

/** Skeleton detection vocabulary — same families as the loading archetype. */
const SKELETON_RE = /(^|[-_. |/])(skeleton|shimmer|placeholder|placeholder-card)([-_ ./|]|$)|(skeleton|shimmer)(?=[-_ ]|s)/i;

/**
 * Pure matcher on a fingerprint/descriptor string OR a node descriptor:
 * does this look like a skeleton element? The recorder's fingerprint is
 * `tag|#id|[role]|text` (classes are NOT in it), so a descriptor object is
 * matched on its classes/id/fingerprint joined together.
 */
export function looksLikeSkeleton(candidate) {
	if (!candidate) return false;
	if (typeof candidate === 'object') {
		const d = candidate;
		const parts = [d.fingerprint, d.id, ...(Array.isArray(d.classes) ? d.classes : [])].filter(v => typeof v === 'string' && v);
		return parts.some(p => SKELETON_RE.test(p));
	}
	if (typeof candidate !== 'string') return false;
	return SKELETON_RE.test(candidate);
}

/** Strips undefined keys so a patch never clobbers existing evidence. */
function definedOnly(patch) {
	const out = {};
	for (const [k, v] of Object.entries(patch)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

/**
 * Derives skeleton observations from the mutation groups. A group whose
 * container or records involve a skeleton-like element yields one
 * observation keyed by the element fingerprint:
 *   { elementFingerprint, presentSince, removedAt, contentAddedInScope }
 * `removedAt` and `contentAddedInScope` come from the same group's records
 * (or a later group in the same scope) — evidence, never guesses.
 */
export function deriveSkeletonObservations(groups) {
	const observations = new Map();
	// A changed/target descriptor's identity: fingerprint plus id and classes
	// (classes are not part of the recorder fingerprint).
	const descriptorIdentities = (d) => {
		if (!d || typeof d !== 'object') return [];
		const out = [String(d.fingerprint ?? '')];
		if (d.id) out.push(String(d.id));
		for (const c of Array.isArray(d.classes) ? d.classes : []) out.push(String(c));
		return out.filter(Boolean);
	};
	const record = (identity, patch) => {
		if (!identity) return;
		const key = String(identity);
		const current = observations.get(key) ?? { elementFingerprint: key, presentSince: null, removedAt: null, contentAddedInScope: false, groups: 0 };
		observations.set(key, { ...current, ...definedOnly(patch), groups: current.groups + 1 });
	};
	const skeletonIdentityOf = (rec) => {
		// The changed node (added/removed child) is the skeleton itself in
		// childList mutations; attribute mutations flip it on the target.
		for (const d of [rec.changed, rec.target]) {
			if (!d) continue;
			const hit = descriptorIdentities(d).find(id => looksLikeSkeleton(id));
			if (hit) return String(hit);
		}
		return null;
	};
	for (const group of Array.isArray(groups) ? groups : []) {
		const container = String(group.container ?? '');
		const groupRecords = group.records ?? [];
		const containerIsSkeleton = looksLikeSkeleton(container);
		for (const rec of groupRecords) {
			const identity = skeletonIdentityOf(rec);
			if (!identity) continue;
			const removal = rec.mutationType === 'removed';
			const appear = rec.mutationType === 'added';
			const attributeHidden = rec.mutationType === 'attribute'
				&& ['hidden', 'aria-hidden', 'class', 'style'].includes(String(rec.attributeName ?? ''));
			record(identity, {
				presentSince: (appear || attributeHidden) && observations.get(identity)?.presentSince == null
					? (rec.timestamp ?? group.startedAt ?? Date.now())
					: undefined,
				removedAt: removal ? (rec.timestamp ?? Date.now()) : undefined,
			});
		}
		if (containerIsSkeleton) {
			// Content inserted INSIDE a skeleton-bearing scope while the skeleton
			// is (or was) present — the real-content evidence half of the swap.
			for (const rec of groupRecords) {
				if (rec.mutationType === 'added' && !skeletonIdentityOf(rec)) {
					for (const obs of observations.values()) {
						if (String(obs.elementFingerprint) === container || container.includes(String(obs.elementFingerprint))) {
							obs.contentAddedInScope = true;
						}
					}
				}
			}
		}
		// Same-scope fallback: a group whose records BOTH remove a skeleton and
		// add non-skeleton content (the classic swap) marks content added — the
		// added node's parent (the mutation target) is the skeleton's own scope.
		// #24955: two-pass — the skeleton removal may arrive in ANY record order
		// (recorder emits added-records before removed-records for an
		// innerHTML swap), so removed-at-group-level is computed first and the
		// content-added pass runs afterwards against the final state.
		const skeletonRemovedHere = groupRecords.some(rec => rec.mutationType === 'removed' && skeletonIdentityOf(rec));
		if (skeletonRemovedHere) {
			for (const rec of groupRecords) {
				if (rec.mutationType === 'added' && !skeletonIdentityOf(rec)) {
					for (const obs of observations.values()) {
						if (!obs.contentAddedInScope) obs.contentAddedInScope = true;
					}
				}
			}
		}
	}
	return [...observations.values()].filter(o => o.presentSince != null || o.removedAt != null);
}

/**
 * Validates ONE skeleton observation.
 * `liveProbe`: { stillBusy: boolean|null } from a bounded live re-read at the
 * evaluation moment — null when the page is unavailable (honest: no probe).
 * Returns an honest record; statuses map:
 *   removed + content        → replaced-in-time / replaced-late (by timing)
 *   removed + NO content     → resolved-no-content (defect candidate)
 *   still busy / never removed → never-replaced (defect candidate when the
 *                               probe confirms it, else requires-verification)
 *   no probe + not removed   → requires-verification (honest)
 */
export function validateSkeletonReplacement({ observation, liveProbe = {}, limits = {}, context = {} }) {
	const effective = { ...DEFAULT_SKELETON_LIMITS, ...limits };
	if (!observation) return null;
	const now = context.now ?? Date.now();
	const presentSince = observation.presentSince ?? null;
	const removedAt = observation.removedAt ?? null;
	const record = {
		status: null,
		reason: null,
		elementFingerprint: observation.elementFingerprint,
		presentSince,
		removedAt,
		replaceWithinMs: effective.replaceWithinMs,
		probe: liveProbe.stillBusy === null ? 'unavailable' : (liveProbe.stillBusy ? 'busy' : 'gone'),
		evidence: { ...observation },
	};
	if (presentSince === null && removedAt === null) {
		record.status = 'skipped';
		record.reason = 'Observation carried no appearance or removal evidence.';
		return record;
	}
	const removed = removedAt !== null || liveProbe.stillBusy === false;
	const confirmedBusy = liveProbe.stillBusy === true;
	const replacedMs = removedAt !== null && presentSince !== null ? removedAt - presentSince : null;

	if (removed) {
		if (!observation.contentAddedInScope && liveProbe.contentPresent === false) {
			record.status = 'resolved-no-content';
			record.reason = `Skeleton removed${replacedMs != null ? ` after ${replacedMs}ms` : ''} but no content replaced it — the scope ended empty.`;
			return record;
		}
		if (replacedMs != null && replacedMs > effective.replaceWithinMs) {
			record.status = 'replaced-late';
			record.reason = `Skeleton was replaced after ${replacedMs}ms — beyond the ${effective.replaceWithinMs}ms window (performance observation, not a failure).`;
			return record;
		}
		record.status = 'replaced-in-time';
		record.reason = replacedMs != null
			? `Skeleton replaced by content after ${replacedMs}ms.`
			: 'Skeleton is gone from the live state.';
		return record;
	}
	if (confirmedBusy) {
		const presentMs = now - (presentSince ?? now);
		record.status = presentMs > effective.replaceWithinMs ? 'never-replaced' : 'pending';
		record.reason = presentMs > effective.replaceWithinMs
			? `Skeleton still busy after ${presentMs}ms (probe confirmed) — never replaced within ${effective.replaceWithinMs}ms.`
			: `Skeleton present ${presentMs}ms — within the ${effective.replaceWithinMs}ms window.`;
		return record;
	}
	// No removal evidence and no probe: honest requires-verification.
	record.status = 'requires-verification';
	record.reason = 'Skeleton was observed but neither its removal nor its persistence could be confirmed — recorded, not flagged.';
	return record;
}

/**
 * Maps a validation record onto the existing dynamic classification input:
 * returns { source, defectKind, details } for classifyDynamicObservation, or
 * null when the status is a pass/skip (nothing to classify).
 */
export function skeletonToClassificationInput(validation, context = {}) {
	if (!validation?.status) return null;
	switch (validation.status) {
		case 'never-replaced':
			// Stuck loading family — the busy placeholder never resolved.
			return { source: 'network', defectKind: 'stuck-loading', details: {
				reason: validation.reason, elementFingerprint: validation.elementFingerprint,
				skeletonStatus: validation.status, ...context } };
		case 'resolved-no-content':
			// Incomplete dynamic content family — replacement is empty.
			return { source: 'network', defectKind: 'lazy-content-missing', details: {
				reason: validation.reason, elementFingerprint: validation.elementFingerprint,
				skeletonStatus: validation.status, ...context } };
		case 'replaced-late':
			// Performance observation — honest, never a finding.
			return { source: 'network', defectKind: null, details: {
				reason: validation.reason, elementFingerprint: validation.elementFingerprint,
				skeletonStatus: validation.status, ...context } };
		case 'requires-verification':
			return { source: 'mutation', defectKind: null, details: { reason: validation.reason,
				elementFingerprint: validation.elementFingerprint, skeletonStatus: validation.status,
				uncertain: true, ...context } };
		default:
			return null; // replaced-in-time / pending / skipped — no record
	}
}

/** Loading-indicator health service (SF2 second deliverable): wraps
 * evaluateLoadingHealth into the full dynamic classification input so the
 * QA cycle has ONE entry point for indicator health. Pure. */
export function loadingHealthToClassificationInput(health, context = {}) {
	if (!health?.classification) return null;
	const finding = health.classification === 'stuck-no-request' || health.classification === 'stuck-after-failure';
	return {
		source: 'network',
		defectKind: finding ? health.classification : null,
		details: { reason: health.reason, ...health, ...context },
	};
}
