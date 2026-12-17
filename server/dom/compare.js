/**
 * Snapshot comparison engine (Phase 4.2).
 *
 * Matches elements by fingerprint (never CDP node IDs), then diffs matched
 * pairs across the 12 change categories, reclassifies removed+added pairs
 * with matching fingerprints as ONE moved change, guards cross-document
 * comparison, and records which noise rules were applied on every change.
 */
import { createHash } from 'node:crypto';
import { elementFingerprint, fingerprintSnapshot } from './fingerprint.js';
import { createNoiseRules } from './noiseRules.js';

export const DEFAULT_COMPARE_THRESHOLDS = Object.freeze({
	rectPx: 4,      // bounds must move by ≥4px (either axis) to count
	stylePx: 2,     // numeric style dims by ≥2px
	exactProps: ['display', 'visibility', 'opacity', 'position', 'color', 'background-color', 'font-weight'], // discrete
	ignoreProps: [],
});

/**
 * Phase 05.2 — the five-tier matching confidence taxonomy. Every change
 * record carries one of these values; ambiguous and no-match are never
 * silently treated as confirmed matches.
 */
export const MATCH_CONFIDENCE = Object.freeze(['high', 'medium', 'low', 'no-match', 'ambiguous']);

/** Documented criteria for each tier (machine-checkable, human-readable). */
export const CONFIDENCE_CRITERIA = Object.freeze({
	high: 'Unique element id in the document: the primary fingerprint key (#id) matched exactly one element on both sides.',
	medium: 'Stable identity attribute matched (data-testid/data-test/data-qa, name, or aria-label) with a unique candidate among the unmatched elements.',
	low: 'Structural match only: tag + normalized text + parent chain + sibling ordinal (secondary fingerprint) agreed, but no stable identifying attribute did.',
	'no-match': 'No candidate matched: the element exists on only one side of the comparison (added or removed) and no relocation partner was identified.',
	ambiguous: 'Multiple equally plausible candidates matched the identifying properties; the matcher refuses to choose and reports the ambiguity instead of forcing a match.',
});

const CHANGE_TYPES = Object.freeze([
	'added', 'removed', 'modified', 'moved', 'parent-child-change', 'text-change',
	'attribute-change', 'class-change', 'state-change', 'computed-style-change',
	'visibility-change', 'dimension-position-change', 'frame-membership-change',
]);

export const CHANGE_TYPES_EXPORT = CHANGE_TYPES;

/**
 * Compares two decoded snapshots. Returns a structured difference result:
 * { status, previousSnapshotId, currentSnapshotId, changes, counts,
 *   appliedRules (per change), unmatched, reason, comparisonMode, cache }.
 *
 * Status: 'completed' (compared), 'skipped' (unrelated documents — Req 8
 * guard), 'failed' (malformed input).
 *
 * Phase 05.4 — incremental comparison with full-comparison fallback:
 * `options.cache` may carry the cache returned by a previous completed
 * comparison. A cached pair (identified by content-hash of the pair across
 * the SAME document) whose stored hashes match both sides again is provably
 * unchanged and skips pair-diffing. Any mismatch, missing entry, or a cache
 * that fails validation falls back to the full comparison path — the cache
 * can only skip provably-unchanged work, never hide a change. The mode is
 * reported honestly on the result (`comparisonMode: 'full' |
 * 'incremental'`), together with `cachedSkipped` (pairs skipped) and the
 * fresh `cache` for the NEXT comparison.
 */
export function compareSnapshots(previous, current, { noiseRules, thresholds = DEFAULT_COMPARE_THRESHOLDS, cache = null } = {}) {
	const noise = noiseRules ?? createNoiseRules();
	const effective = { ...DEFAULT_COMPARE_THRESHOLDS, ...thresholds, ignoreProps: new Set(thresholds?.ignoreProps ?? []) };

	if (!previous || !current) return failed('Comparison needs two snapshots.');
	const previousDocuments = previous.documents ?? [];
	const currentDocuments = current.documents ?? [];

	// Same-document guard: comparing unrelated documents fabricates diffs.
	if (!isSameDocument(previousDocuments, currentDocuments)) {
		return {
			status: 'skipped',
			reason: 'unrelated documents: the snapshots cover different document URLs or frame sets; refusing to fabricate a diff',
			previousSnapshotId: previous.snapshotId ?? null,
			currentSnapshotId: current.snapshotId ?? null,
			changes: [],
			counts: emptyCounts(),
		};
	}

	// Unchanged short-circuit: identical content hash → zero-diff, no work.
	const previousHash = contentHash(previous);
	const currentHash = contentHash(current);
	if (previousHash === currentHash) {
		return {
			status: 'completed',
			previousSnapshotId: previous.snapshotId ?? null,
			currentSnapshotId: current.snapshotId ?? null,
			changes: [],
			counts: emptyCounts(),
			contentHash: previousHash,
			shortCircuited: true,
		};
	}

	// Phase 05.4: validate the incremental cache before trusting it.
	const incrementalCache = validateCache(cache, previousHash, currentHash);
	let cachedSkipped = 0;
	const nextCacheEntries = [];

	const previousFingerprinted = fingerprintSnapshot(previous);
	const currentFingerprinted = fingerprintSnapshot(current);

	const changes = [];
	const ambiguous = [];
	// Phase 05.3: elements matched but unchanged — the negative space a
	// reviewer needs to judge a diff's scale honestly.
	let matchedCount = 0;
	let unchangedCount = 0;

	for (const previousDocument of previousFingerprinted.documents) {
		const currentDocument = currentFingerprinted.documents.find(doc => doc.frameId === previousDocument.frameId)
			?? currentFingerprinted.documents[0];
		if (!currentDocument) continue;

		const matched = new Map(); // previous element -> current element
		const consumed = new Set(); // current nodeIndex values already matched

		// Pass 1: primary equality.
		const byPrimary = new Map();
		for (const element of currentDocument.elements) {
			if (element.fingerprint?.primary) {
				if (!byPrimary.has(element.fingerprint.primary)) byPrimary.set(element.fingerprint.primary, []);
				byPrimary.get(element.fingerprint.primary).push(element);
			}
		}
		for (const previousElement of previousDocument.elements) {
			const key = previousElement.fingerprint?.primary;
			if (!key) continue;
			const candidates = (byPrimary.get(key) ?? []).filter(candidate => !consumed.has(candidate.nodeIndex));
			if (candidates.length === 1) {
				matched.set(previousElement, candidates[0]);
				consumed.add(candidates[0].nodeIndex);
			} else if (candidates.length > 1) {
				// Phase 05.2: ambiguous entries carry the tier, a reason, and
				// candidate summaries — never a forced match.
				ambiguous.push(ambiguousEntry('primary-duplicate', previousElement, candidates,
					`Multiple current elements share the primary fingerprint ${JSON.stringify(key)}; the matcher refuses to pick one.`));
			}
		}

		// Pass 2: secondary equality + parent-chain for unmatched.
		const remainingPrevious = previousDocument.elements.filter(element => !matched.has(element));
		const remainingCurrent = currentDocument.elements.filter(element => !consumed.has(element.nodeIndex));
		const bySecondary = new Map();
		for (const element of remainingCurrent) {
			const key = element.fingerprint?.secondary;
			if (!key) continue;
			if (!bySecondary.has(key)) bySecondary.set(key, []);
			bySecondary.get(key).push(element);
		}
		for (const previousElement of remainingPrevious) {
			const key = previousElement.fingerprint?.secondary;
			const candidates = key ? (bySecondary.get(key) ?? []).filter(candidate => !consumed.has(candidate.nodeIndex)) : [];
			if (candidates.length === 1) {
				matched.set(previousElement, candidates[0]);
				consumed.add(candidates[0].nodeIndex);
			} else if (candidates.length > 1) {
				ambiguous.push(ambiguousEntry('secondary-duplicate', previousElement, candidates,
					`Multiple current elements share the secondary fingerprint (tag/text/parent-chain/ordinal); the matcher refuses to pick one.`));
			}
		}

		// Pass 3: co-moved children. When a parent was matched but a child was
		// not (its parent-chain fingerprint changed because the parent moved),
		// match the child by (matched parent, tag, text slice). A relocation
		// must surface as ONE moved change for the subtree root — never
		// removed+added noise for the children that followed their parent.
		const remainingPreviousAfter2 = previousDocument.elements.filter(element => !matched.has(element));
		if (remainingPreviousAfter2.length) {
			const remainingCurrentByParent = new Map(); // matched-parent pair -> current children by parentIndex
			for (const [previousElement, currentElement] of matched) {
				if (!remainingCurrentByParent.has(currentElement)) remainingCurrentByParent.set(currentElement, new Set());
			}
			// Index current unmatched elements by their (new) parent nodeIndex.
			const currentByParentIndex = new Map();
			for (const element of currentDocument.elements) {
				if (consumed.has(element.nodeIndex)) continue;
				const parentIndex = element.parentIndex;
				if (parentIndex === null || parentIndex === undefined) continue;
				if (!currentByParentIndex.has(parentIndex)) currentByParentIndex.set(parentIndex, []);
				currentByParentIndex.get(parentIndex).push(element);
			}
			for (const previousElement of remainingPreviousAfter2) {
				const previousParentIndex = previousElement.parentIndex;
				if (previousParentIndex === null || previousParentIndex === undefined) continue;
				// Find the matched pair whose PREVIOUS parentIndex equals this child's parent.
				let matchedParentPair = null;
				for (const [prevParent, currentParent] of matched) {
					if (prevParent.nodeIndex === previousParentIndex) { matchedParentPair = { prevParent, currentParent }; break; }
				}
				if (!matchedParentPair) continue;
				// Candidates under the SAME (moved) parent with the same tag.
				// Text equality first (pure relocation); fall back to same-tag +
				// same sibling ordinal — a child whose text changed is still the
				// same child, and the pair diff then reports the text change
				// honestly instead of fabricating added+removed noise.
				const candidates = (currentByParentIndex.get(matchedParentPair.currentParent.nodeIndex) ?? [])
					.filter(candidate => !consumed.has(candidate.nodeIndex))
					.filter(candidate => String(candidate.nodeName ?? '').toUpperCase() === String(previousElement.nodeName ?? '').toUpperCase());
				const textEquals = candidates.filter(candidate => (candidate.fingerprint?.text ?? textSlice(candidate)) === (previousElement.fingerprint?.text ?? textSlice(previousElement)));
				if (textEquals.length === 1) {
					matched.set(previousElement, textEquals[0]);
					consumed.add(textEquals[0].nodeIndex);
					continue;
				}
				if (textEquals.length > 1) {
				ambiguous.push(ambiguousEntry('comoved-child-ambiguous', previousElement, textEquals,
					'Multiple children under the matched parent share the same tag and text; the matcher refuses to pick one.'));
				continue;
			}
			const byOrdinal = candidates.filter(candidate => siblingOrdinalOf(candidate, currentDocument) === siblingOrdinalOf(previousElement, previousDocument));
			if (byOrdinal.length === 1) {
				matched.set(previousElement, byOrdinal[0]);
				consumed.add(byOrdinal[0].nodeIndex);
			} else if (candidates.length > 0) {
				ambiguous.push(ambiguousEntry('comoved-child-ambiguous', previousElement, candidates,
					'Multiple children under the matched parent share the same tag and sibling ordinal; the matcher refuses to pick one.'));
			}
			}
		}

		// Diff phase for matched pairs.
		for (const [previousElement, currentElement] of matched) {
			matchedCount++;
			// Phase 05.4: incremental skip. A cached pair-hash that matches
			// BOTH sides again proves the pair unchanged since the cached
			// comparison — pair diffing is skipped for this pair.
			const pairPreviousHash = elementContentHash(previousElement);
			const pairCurrentHash = elementContentHash(currentElement);
			if (incrementalCache.valid && incrementalCache.byKey.has(pairPreviousHash) && incrementalCache.byKey.get(pairPreviousHash) === pairCurrentHash) {
				unchangedCount++;
				cachedSkipped++;
				nextCacheEntries.push(cacheEntry(previousDocument.frameId, pairPreviousHash, pairCurrentHash));
				continue;
			}
			const pairChanges = diffPair(previousElement, currentElement, {
				previousSnapshotId: previous.snapshotId,
				currentSnapshotId: current.snapshotId,
				frameId: previousDocument.frameId,
				thresholds: effective,
				noise,
			});
			// Phase 05.3: the 'modified' umbrella is a duplicate presentation of
			// the concrete categories, not an additional change. A matched pair
			// counts as unchanged only when NO concrete change exists.
			if (!pairChanges.some(change => change.changeType !== 'modified')) unchangedCount++;
			changes.push(...pairChanges);
			// Phase 05.4: this diffed pair becomes a cache entry for the NEXT
			// comparison — its (previousHash → currentHash) pair identity lets
			// the next comparison skip it when both hashes repeat.
			nextCacheEntries.push(cacheEntry(previousDocument.frameId, pairPreviousHash, pairCurrentHash));
		}

		// Added / removed / moved reclassification.
		const removedElements = previousDocument.elements.filter(element => !matched.has(element));
		const addedElements = currentDocument.elements.filter(element => !consumed.has(element.nodeIndex));
		const removalsByFingerprint = new Map();
		for (const element of removedElements) removalsByFingerprint.set(element, element);
		const reclassified = new Set();

		for (const addedElement of addedElements) {
			const relocation = removedElements.find(removedElement =>
				!reclassified.has(removedElement) && sameElementIdentity(removedElement, addedElement));
			if (relocation) {
				reclassified.add(relocation);
				changes.push(movedChange(relocation, addedElement, {
					previousSnapshotId: previous.snapshotId,
					currentSnapshotId: current.snapshotId,
					frameId: previousDocument.frameId,
				}));
			} else {
				changes.push(addedChange(addedElement, {
					currentSnapshotId: current.snapshotId,
					frameId: previousDocument.frameId,
				}));
			}
		}
		for (const removedElement of removedElements.filter(element => !reclassified.has(element))) {
			// Possible-match note when a removal vaguely resembles an addition
			// (same tag, similar text) — low-confidence, never a silent merge.
			const possibleMatch = addedElements.find(addedElement =>
				String(addedElement.nodeName).toUpperCase() === String(removedElement.nodeName).toUpperCase()
				&& textSlice(removedElement) && textSlice(removedElement) === textSlice(addedElement));
			changes.push(removedChange(removedElement, {
				previousSnapshotId: previous.snapshotId,
				frameId: previousDocument.frameId,
				possibleMatch: possibleMatch ? possibleMatch.fingerprint : null,
			}));
		}
	}

	return {
		status: 'completed',
		previousSnapshotId: previous.snapshotId ?? null,
		currentSnapshotId: current.snapshotId ?? null,
		changes,
		counts: { ...countChanges(changes), matched: matchedCount, unchanged: unchangedCount },
		contentHash: currentHash,
		// Phase 05.4: honest comparison-mode reporting + the fresh cache for
		// the next comparison. 'incremental' only when at least one pair was
		// skipped via the validated cache; otherwise the full path ran.
		comparisonMode: cachedSkipped > 0 && incrementalCache.valid ? 'incremental' : 'full',
		cachedSkipped: incrementalCache.valid ? cachedSkipped : 0,
		cache: buildCache(nextCacheEntries, previousHash, currentHash),
		// Phase 05.2: the full ambiguous entry (tier, reason, candidate
		// summaries) rides through — diffReport renders it as its own section.
		ambiguous: Object.freeze(ambiguous),
	};
}

// ---------------------------------------------------------------------------
// Pair diffing — one matched pair across the 12 categories
// ---------------------------------------------------------------------------

function diffPair(previousElement, currentElement, context) {
	const changes = [];
	const { thresholds, noise } = context;
	const base = {
		frameId: context.frameId,
		previousSnapshotId: context.previousSnapshotId,
		currentSnapshotId: context.currentSnapshotId,
		fingerprint: currentElement.fingerprint,
		matchConfidence: currentElement.fingerprint?.confidence ?? previousElement.fingerprint?.confidence ?? 'low',
	};

	// 2. Text change
	const previousTextRaw = textSlice(previousElement);
	const currentTextRaw = textSlice(currentElement);
	const textAppliedRules = noise.appliedRules({ value: currentTextRaw, previousValue: previousTextRaw });
	const previousText = textAppliedRules.length ? noise.normalize(previousTextRaw) : previousTextRaw;
	const currentText = textAppliedRules.length ? noise.normalize(currentTextRaw) : currentTextRaw;
	if (previousText !== currentText) {
		if (!noise.isIgnored({ value: currentTextRaw, previousValue: previousTextRaw })) {
			changes.push({ ...base, changeType: 'text-change', changedProperties: ['text'], previousValue: previousTextRaw, newValue: currentTextRaw, appliedRules: textAppliedRules });
		}
	}

	// 2. Attribute change (excluding class) + 3. Class change separately +
	// Phase 05.3: state attributes (checked/selected/disabled) become their
	// own 'state-change' category — control state is distinguished from
	// ordinary attribute edits and never double-reported.
	const previousAttributes = previousElement.attributes ?? {};
	const currentAttributes = currentElement.attributes ?? {};
	const attributeChanges = [];
	const classChanges = [];
	const stateChanges = [];
	const STATE_ATTRIBUTE_NAMES = new Set(['checked', 'selected', 'disabled', 'readonly', 'required', 'open', 'expanded', 'aria-checked', 'aria-selected', 'aria-disabled', 'aria-expanded', 'aria-pressed']);
	for (const name of new Set([...Object.keys(previousAttributes), ...Object.keys(currentAttributes)])) {
		let previousValue = previousAttributes[name] ?? null;
		let newValue = currentAttributes[name] ?? null;
		if (previousValue === newValue) continue;
		const change = { attributeName: name, value: newValue, previousValue };
		const appliedRules = noise.appliedRules(change);
		const ignored = noise.isIgnored(change);
		// Normalize-kind rules rewrite both sides; equal after normalize → not a change.
		const normalizedPrevious = appliedRules.length ? noise.normalize(previousValue) : previousValue;
		const normalizedNew = appliedRules.length ? noise.normalize(newValue) : newValue;
		if (normalizedPrevious === normalizedNew) continue;
		if (STATE_ATTRIBUTE_NAMES.has(name.toLowerCase())) {
			if (!ignored) stateChanges.push({ attributeName: name, previousValue, newValue, appliedRules });
		} else if (name.toLowerCase() === 'class') {
			if (!ignored) classChanges.push({ attributeName: name, previousValue, newValue, appliedRules });
		} else {
			if (!ignored) attributeChanges.push({ attributeName: name, previousValue, newValue, appliedRules });
		}
	}
	if (stateChanges.length) {
		changes.push({ ...base, changeType: 'state-change', changedProperties: stateChanges.map(c => c.attributeName), previousValue: { attributes: Object.fromEntries(stateChanges.map(c => [c.attributeName, c.previousValue])) }, newValue: { attributes: Object.fromEntries(stateChanges.map(c => [c.attributeName, c.newValue])) }, details: stateChanges, appliedRules: [...new Set(stateChanges.flatMap(c => c.appliedRules))] });
	}
	if (classChanges.length) {
		changes.push({ ...base, changeType: 'class-change', changedProperties: classChanges.map(c => c.attributeName), previousValue: classChanges.map(c => c.previousValue).join(' '), newValue: classChanges.map(c => c.newValue).join(' '), details: classChanges, appliedRules: [...new Set(classChanges.flatMap(c => c.appliedRules))] });
	}
	if (attributeChanges.length) {
		changes.push({ ...base, changeType: 'attribute-change', changedProperties: attributeChanges.map(c => c.attributeName), details: attributeChanges, appliedRules: [...new Set(attributeChanges.flatMap(c => c.appliedRules))] });
	}
	// 'modified' umbrella: attribute, class, or state change present
	if (attributeChanges.length || classChanges.length || stateChanges.length) {
		changes.push({ ...base, changeType: 'modified', changedProperties: ['attributes'], summary: `${attributeChanges.length} attribute change(s), ${classChanges.length} class change(s), ${stateChanges.length} state change(s)` });
	}

	// 4. Parent-child relationship change + 7. dimension/position + moved
	const parentChanged = (previousElement.parentIndex ?? null) !== (currentElement.parentIndex ?? null);
	const positionChanged = boundsMoved(previousElement.bounds, currentElement.bounds, thresholds.rectPx);
	if (parentChanged && positionChanged) {
		// A matched element that changed parent AND moved: ONE consolidated
		// moved change (never parent-change + position-change + moved all
		// separately for the same relocation).
		changes.push({ ...base, changeType: 'moved', changedProperties: ['parentIndex', 'bounds'], previousValue: { parentIndex: previousElement.parentIndex ?? null, bounds: previousElement.bounds ?? null }, newValue: { parentIndex: currentElement.parentIndex ?? null, bounds: currentElement.bounds ?? null }, reclassified: false });
	} else {
		if (parentChanged) {
			changes.push({ ...base, changeType: 'parent-child-change', changedProperties: ['parentIndex'], previousValue: previousElement.parentIndex ?? null, newValue: currentElement.parentIndex ?? null });
		}
		// 7. Dimension/position change (bounds, rectPx threshold)
		if (positionChanged) {
			changes.push({ ...base, changeType: 'dimension-position-change', changedProperties: ['bounds'], previousValue: previousElement.bounds, newValue: currentElement.bounds });
		}
	}

	// 5. Computed style change (whitelisted, threshold-gated)
	const previousStyles = previousElement.styles ?? {};
	const currentStyles = currentElement.styles ?? {};
	const styleChanges = [];
	for (const name of new Set([...Object.keys(previousStyles), ...Object.keys(currentStyles)])) {
		if (thresholds.ignoreProps.has(name)) continue;
		const previousValue = previousStyles[name] ?? null;
		const newValue = currentStyles[name] ?? null;
		if (previousValue === newValue) continue;
		if (!styleChangedBeyondThreshold(name, previousValue, newValue, thresholds)) continue;
		const appliedRules = noise.appliedRules({ propertyName: name, value: newValue, previousValue });
		if (!noise.isIgnored({ attributeName: name, value: newValue, previousValue })) {
			styleChanges.push({ propertyName: name, previousValue, newValue, appliedRules });
		}
	}
	if (styleChanges.length) {
		changes.push({ ...base, changeType: 'computed-style-change', changedProperties: styleChanges.map(c => c.propertyName), details: styleChanges, appliedRules: [...new Set(styleChanges.flatMap(c => c.appliedRules))] });
	}

	// 6. Visibility change (derived from computed display/visibility/opacity)
	const previousVisibility = derivedVisibility(previousElement);
	const currentVisibility = derivedVisibility(currentElement);
	if (previousVisibility !== currentVisibility) {
		changes.push({ ...base, changeType: 'visibility-change', changedProperties: ['visibility'], previousValue: previousVisibility, newValue: currentVisibility });
	}

	// 8. Frame membership change
	if ((previousElement.frameId ?? 'main') !== (currentElement.frameId ?? 'main')) {
		changes.push({ ...base, changeType: 'frame-membership-change', changedProperties: ['frameId'], previousValue: previousElement.frameId ?? 'main', newValue: currentElement.frameId ?? 'main' });
	}

	return changes;
}

function movedChange(previousElement, currentElement, context) {
	return {
		changeType: 'moved',
		frameId: context.frameId,
		previousSnapshotId: context.previousSnapshotId,
		currentSnapshotId: context.currentSnapshotId,
		fingerprint: currentElement.fingerprint,
		matchConfidence: currentElement.fingerprint?.confidence ?? 'low',
		changedProperties: ['parentIndex', 'bounds'],
		previousValue: { parentIndex: previousElement.parentIndex ?? null, bounds: previousElement.bounds ?? null },
		newValue: { parentIndex: currentElement.parentIndex ?? null, bounds: currentElement.bounds ?? null },
		reclassified: true,
	};
}

/**
 * Phase 05.2 — one ambiguous entry with the tier, reason, and honest
 * candidate summaries. Ambiguous matches are never promoted to changes.
 */
function ambiguousEntry(kind, previousElement, candidates, reason) {
	return Object.freeze({
		kind,
		confidence: 'ambiguous',
		reason,
		candidateCount: candidates.length,
		previousFingerprint: previousElement.fingerprint ?? null,
		previousElement: { nodeName: previousElement.nodeName, nodeIndex: previousElement.nodeIndex, text: textSlice(previousElement) },
		candidates: candidates.map(candidate => ({ nodeName: candidate.nodeName, nodeIndex: candidate.nodeIndex, text: textSlice(candidate), fingerprint: candidate.fingerprint ?? null })),
	});
}

function addedChange(element, context) {
	return {
		changeType: 'added',
		frameId: context.frameId,
		currentSnapshotId: context.currentSnapshotId,
		fingerprint: element.fingerprint,
		previousValue: null,
		newValue: elementSummary(element),
		// Phase 05.2: one-sided elements are explicit no-match, not 'low'.
		matchConfidence: 'no-match',
	};
}

function removedChange(element, context) {
	return {
		changeType: 'removed',
		frameId: context.frameId,
		previousSnapshotId: context.previousSnapshotId,
		fingerprint: element.fingerprint,
		previousValue: elementSummary(element),
		newValue: null,
		matchConfidence: 'no-match',
		possibleMatch: context.possibleMatch ?? null,
	};
}

function elementSummary(element) {
	return {
		nodeName: element.nodeName,
		nodeIndex: element.nodeIndex,
		attributes: element.attributes,
		text: textSlice(element),
		bounds: element.bounds ?? null,
		frameId: element.frameId ?? 'main',
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sameElementIdentity(removed, added) {
	const removedFingerprint = removed.fingerprint ?? {};
	const addedFingerprint = added.fingerprint ?? {};
	if (removedFingerprint.primary && addedFingerprint.primary) return removedFingerprint.primary === addedFingerprint.primary;
	return removedFingerprint.secondary === addedFingerprint.secondary;
}

function isSameDocument(previousDocuments, currentDocuments) {
	if (!previousDocuments.length || !currentDocuments.length) return false;
	// Different document URLs (when both sides know theirs) are decisive:
	// comparing unrelated documents fabricates diffs. Empty URLs are unknown,
	// not decisive.
	const previousUrls = new Set(previousDocuments.map(doc => String(doc.documentURL ?? '')).filter(Boolean));
	const currentUrls = new Set(currentDocuments.map(doc => String(doc.documentURL ?? '')).filter(Boolean));
	if (previousUrls.size && currentUrls.size) {
		let shared = 0;
		for (const url of previousUrls) if (currentUrls.has(url)) shared++;
		if (shared > 0) return true;
		// Same-origin + identical document identity is a real same-document
		// change and must be compared. A pure pushState route change keeps the
		// SAME document node (identical backendNodeId on the #document element)
		// while the reported URL swaps; a real navigation mints a new one.
		const sameFrameSet = previousDocuments.length === currentDocuments.length
			&& previousDocuments.every((doc, i) => doc.frameId === currentDocuments[i]?.frameId);
		if (sameFrameSet) {
			const sameOrigin = [...previousUrls].every(url => {
				try { return [...currentUrls].some(other => new URL(other).origin === new URL(url).origin); } catch { return false; }
			});
			if (sameOrigin) {
				if (documentIdentityEqual(previousDocuments, currentDocuments)) return true;
				return false; // same origin but a NEW document — genuinely unrelated
			}
		}
	return false;
}

/**
 * Document identity: the #document element's backendNodeId (or, when that is
 * unavailable, the document node's nodeIndex). Stable across pushState route
 * changes, new across real navigations.
 */
function documentIdentityEqual(previousDocuments, currentDocuments) {
	const identityOf = documents => documents
		.map(doc => (doc.elements ?? []).find(element => element.nodeName === '#document'))
		.filter(Boolean)
		.map(element => element.backendNodeId ?? element.nodeIndex ?? null);
	const previousIdentity = identityOf(previousDocuments);
	const currentIdentity = identityOf(currentDocuments);
	if (!previousIdentity.length || !currentIdentity.length) return true; // unknown → not decisive
	return previousIdentity.join(',') === currentIdentity.join(',');
}
	// Otherwise frame sets must overlap meaningfully. The CDP string table
	// can yield odd frameId strings — treat the FIRST document of each side
	// as its main frame and require overlap between the sets.
	const previousFrames = new Set(previousDocuments.map(doc => doc.frameId));
	const currentFrames = new Set(currentDocuments.map(doc => doc.frameId));
	let overlap = 0;
	for (const frame of previousFrames) if (currentFrames.has(frame)) overlap++;
	return overlap > 0;
}

function styleChangedBeyondThreshold(name, previousValue, newValue, thresholds) {
	if (previousValue === null || newValue === null) return true; // appear/disappear
	if (thresholds.exactProps.includes(name)) return String(previousValue) !== String(newValue);
	// Numeric dimension props: threshold-gated (e.g. 10px -> 12px = 2px diff).
	const numeric = value => /^-?\d+(?:\.\d+)?(?:px)?$/.test(String(value ?? '')) ? parseFloat(String(value)) : null;
	const previousNumber = numeric(previousValue);
	const currentNumber = numeric(newValue);
	if (previousNumber !== null && currentNumber !== null) {
		return Math.abs(currentNumber - previousNumber) >= thresholds.stylePx;
	}
	return String(previousValue) !== String(newValue);
}

function boundsMoved(previousBounds, currentBounds, rectPx) {
	if (!previousBounds || !currentBounds) return Boolean(previousBounds) !== Boolean(currentBounds);
	const dx = Math.abs((previousBounds.x ?? 0) - (currentBounds.x ?? 0));
	const dy = Math.abs((previousBounds.y ?? 0) - (currentBounds.y ?? 0));
	const dw = Math.abs((previousBounds.width ?? 0) - (currentBounds.width ?? 0));
	const dh = Math.abs((previousBounds.height ?? 0) - (currentBounds.height ?? 0));
	return Math.max(dx, dy) >= rectPx || Math.max(dw, dh) >= rectPx;
}

function derivedVisibility(element) {
	const styles = element.styles ?? {};
	if (String(styles.display ?? '') === 'none') return 'hidden (display:none)';
	if (String(styles.visibility ?? '') === 'hidden') return 'hidden (visibility:hidden)';
	const opacity = parseFloat(String(styles.opacity ?? '1'));
	if (Number.isFinite(opacity) && opacity === 0) return 'hidden (opacity:0)';
	if (String(styles.display ?? '') === '' && String(styles.visibility ?? '') === '') return 'unknown';
	return 'visible';
}

function contentHash(snapshot) {
	try {
		const relevant = (snapshot.documents ?? []).map(doc => ({
			frameId: doc.frameId,
			elements: (doc.elements ?? []).map(element => [
				element.nodeName, element.nodeIndex, JSON.stringify(element.attributes ?? {}),
				textSlice(element), element.inputValue ?? null, element.parentIndex ?? null,
				JSON.stringify(element.styles ?? {}), JSON.stringify(element.bounds ?? null),
			]),
		}));
		return createHash('sha256').update(JSON.stringify(relevant)).digest('hex').slice(0, 32);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Phase 05.4 — incremental comparison cache
// ---------------------------------------------------------------------------

/**
 * Validates a caller-supplied cache. Only a well-formed object with an
 * `entries` array of { frameId, previousHash, currentHash } strings and a
 * matching source document-hash pair is trusted; ANYTHING else is rejected
 * and the comparison falls back to the full path. Invalid caches never
 * throw and never invalidate the comparison.
 */
function validateCache(cache, previousHash, currentHash) {
	if (!cache || typeof cache !== 'object' || !Array.isArray(cache.entries)) {
		return { valid: false, byKey: new Map() };
	}
	// The cache was built for a (previous → current) document pair; reusing
	// it makes sense only when the current comparison starts from the same
	// document hash that the cache ended on (chained comparisons). A cache
	// for unrelated document hashes is stale → full comparison.
	if (cache.currentHash !== previousHash && cache.previousHash !== previousHash) {
		return { valid: false, byKey: new Map() };
	}
	const byKey = new Map();
	for (const entry of cache.entries) {
		if (!entry || typeof entry !== 'object') continue;
		if (typeof entry.previousHash !== 'string' || typeof entry.currentHash !== 'string') continue;
		if (!entry.previousHash || !entry.currentHash) continue;
		byKey.set(entry.previousHash, entry.currentHash);
	}
	if (!byKey.size) return { valid: false, byKey: new Map() };
	return { valid: true, byKey, currentHash: cache.currentHash };
}

function cacheEntry(frameId, previousHash, currentHash) {
	return { frameId: frameId ?? 'main', previousHash, currentHash };
}

function buildCache(entries, previousHash, currentHash) {
	return Object.freeze({
		version: 1,
		entries: Object.freeze([...entries]),
		previousHash: previousHash ?? null,
		currentHash: currentHash ?? null,
		isValid: true,
	});
}

/** Content hash of a single element — the incremental cache's pair key. */
function elementContentHash(element) {
	try {
		return createHash('sha256').update(JSON.stringify([
			element.nodeName, JSON.stringify(element.attributes ?? {}),
			textSlice(element), element.inputValue ?? null,
			JSON.stringify(element.styles ?? {}), JSON.stringify(element.bounds ?? null),
		])).digest('hex').slice(0, 32);
	} catch {
		return null;
	}
}

function textSlice(node) {
	const source = node?.textValue ?? node?.nodeValue ?? node?.inputValue ?? '';
	return String(source ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function countChanges(changes) {
	const counts = { total: changes.length };
	for (const type of CHANGE_TYPES) counts[type] = 0;
	for (const change of changes) counts[change.changeType] = (counts[change.changeType] ?? 0) + 1;
	return Object.freeze(counts);
}

function emptyCounts() {
	const counts = { total: 0 };
	for (const type of CHANGE_TYPES) counts[type] = 0;
	return Object.freeze(counts);
}

function failed(reason) {
	return { status: 'failed', reason, changes: [], counts: emptyCounts() };
}

function siblingOrdinalOf(element, document) {
	const parentIndex = element?.parentIndex;
	if (parentIndex === null || parentIndex === undefined) return 'root';
	const siblings = (document?.elements ?? []).filter(candidate => candidate.parentIndex === parentIndex && candidate.nodeType !== 3 && candidate.nodeType !== 8);
	const tag = String(element?.nodeName ?? '').toUpperCase();
	const sameTag = siblings.filter(candidate => String(candidate.nodeName ?? '').toUpperCase() === tag);
	const position = sameTag.indexOf(element);
	return position === -1 ? `${tag}?` : `${tag}[${position}/${sameTag.length}]`;
}
