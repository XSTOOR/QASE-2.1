/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · change classification
 * (ticket #23807).
 *
 * Wraps dom/changeClassify.js (expected/unexpected/informational/uncertain
 * grounded in step context) and extends it with the user's nine-category
 * vocabulary: expected, structural, content, attribute, interactive-state,
 * visibility, layout, dynamic-update, potential-defect, security-relevant.
 * Every change carries changeId, snapshot pair, element fingerprint,
 * category + classification, previous/current values, timestamps,
 * executionId, detection source, confidence, and a classification reason.
 *
 * A DOM change NEVER auto-becomes a defect: 'potential-defect' requires
 * classification 'unexpected' (or an explicitly security-relevant shape)
 * with stated evidence. Uncertain evidence → 'uncertain', surfaced, never
 * promoted.
 */
import { classifyChanges, CLASSIFICATIONS } from '../dom/changeClassify.js';
import { createSafariLogger } from './logging.js';
import { createHash } from 'node:crypto';

export const CHANGE_CATEGORIES = Object.freeze([
	'expected', 'structural', 'content', 'attribute', 'interactive-state',
	'visibility', 'layout', 'dynamic-update', 'potential-defect', 'security-relevant',
]);

export const DETECTION_SOURCES = Object.freeze([
	'snapshot-diff', 'mutation-observer', 'state-monitor', 'layout-monitor',
]);

/** Structural change types from the comparison vocabulary. */
const STRUCTURAL_TYPES = new Set(['added', 'removed', 'moved', 'parent-child-change', 'reordered', 'frame-membership-change']);
const CONTENT_TYPES = new Set(['text-change']);
const ATTRIBUTE_TYPES = new Set(['attribute-change', 'class-change']);
const STATE_TYPES = new Set(['state-change']);
const VISIBILITY_TYPES = new Set(['visibility-change']);
const LAYOUT_TYPES = new Set(['dimension-position-change', 'computed-style-change']);

/** Attributes whose changes carry security relevance (never filtered as noise). */
const SECURITY_ATTRIBUTES = new Set([
	'href', 'src', 'action', 'formaction', 'rel', 'target', 'sandbox',
	'onclick', 'onerror', 'onload', 'onmouseover', 'onfocus', 'srcdoc',
	'http-equiv', 'content', 'xlink:href', 'data', 'ping',
]);

export function createSafariChangeClassifier(options = {}) {
	const logger = options.logger ?? createSafariLogger();
	const noiseRules = options.noiseRules ?? null;

	/**
	 * Classify a comparison result (or mutation/state/layout change stream).
	 * context: { snapshotId, previousSnapshotId, executionId, runId, action,
	 * expected, step, detectionSource }.
	 */
	function classify(comparison, context = {}) {
		const changes = Array.isArray(comparison?.changes) ? comparison.changes : [];
		if (!changes.length) {
			return { classification: { changes: [], counts: emptyCounts() }, categories: emptyCategories(), reasons: [] };
		}
		// Base classification (expected/unexpected/informational/uncertain)
		// grounded in step context.
		const base = classifyChanges(changes, {
			action: context.action,
			expected: context.expected,
			step: context.step,
			noiseRules,
		});
		const annotated = [];
		const categories = emptyCategories();
		const classificationCounts = emptyCounts();
		for (const change of base.changes) {
			const category = categoryOf(change, context);
			const security = securityRelevanceOf(change);
			const finalCategory = security.securityRelevant ? 'security-relevant' : category;
			categories[finalCategory]++;
			classificationCounts[change.classification] = (classificationCounts[change.classification] ?? 0) + 1;
			annotated.push(Object.freeze({
				...change,
				changeId: changeIdOf(change, context),
				snapshotId: context.snapshotId ?? comparison?.currentSnapshotId ?? null,
				previousSnapshotId: context.previousSnapshotId ?? comparison?.previousSnapshotId ?? null,
				executionId: context.executionId ?? null,
				runId: context.runId ?? null,
				category: finalCategory,
				detectionSource: context.detectionSource ?? 'snapshot-diff',
				confidence: confidenceOf(change),
				classificationReason: classificationReasonOf(change, finalCategory, security),
				timestamp: context.timestamp ?? new Date().toISOString(),
				at: change.at ?? context.timestamp ?? new Date().toISOString(),
				securityReason: security.securityRelevant ? security.reason : undefined,
			}));
		}
		return {
			classification: { changes: annotated, counts: classificationCounts },
			categories,
			reasons: base.reasons ?? [],
		};
	}

	function emptyCounts() {
		return { expected: 0, unexpected: 0, informational: 0, uncertain: 0 };
	}

	function emptyCategories() {
		return Object.fromEntries(CHANGE_CATEGORIES.map(category => [category, 0]));
	}

	return { classify, CHANGE_CATEGORIES };
}

/** Maps a change record onto the nine-category vocabulary. */
function categoryOf(change, context) {
	const type = String(change.changeType ?? '');
	// An UNEXPECTED structural change is a potential defect candidate — the
	// shape is structural, the classification says nobody expected it. Only
	// classification 'unexpected' (grounded in step context by
	// dom/changeClassify.js) triggers this — never the shape alone.
	if (STRUCTURAL_TYPES.has(type)) {
		if (change.classification === 'unexpected') return 'potential-defect';
		return 'structural';
	}
	if (CONTENT_TYPES.has(type)) return 'content';
	if (ATTRIBUTE_TYPES.has(type)) return 'attribute';
	if (STATE_TYPES.has(type)) return 'interactive-state';
	if (VISIBILITY_TYPES.has(type)) return 'visibility';
	if (LAYOUT_TYPES.has(type)) return 'layout';
	// Fallbacks: a classified-expected change with no structural type is a
	// dynamic update; unexpected non-structural changes are potential defects.
	if (change.classification === 'unexpected') return 'potential-defect';
	return change.classification === 'expected' ? 'expected' : 'dynamic-update';
}

/** Security-relevant shapes override the base category (never filtered as noise). */
function securityRelevanceOf(change) {
	const attributeName = String(change?.attributeName ?? change?.changedProperties?.[0] ?? '');
	if (SECURITY_ATTRIBUTES.has(attributeName)) {
		return { securityRelevant: true, reason: `attribute "${attributeName}" can alter navigation or script execution context — flagged for review` };
	}
	const details = Array.isArray(change?.details) ? change.details : [];
	for (const detail of details) {
		if (SECURITY_ATTRIBUTES.has(String(detail?.attributeName ?? ''))) {
			return { securityRelevant: true, reason: `attribute "${detail.attributeName}" can alter navigation or script execution context — flagged for review` };
		}
	}
	return { securityRelevant: false, reason: null };
}

function changeIdOf(change, context) {
	const key = [
		context.snapshotId ?? '', change.changeType ?? '', change.fingerprint?.hash ?? change.fingerprint?.primary ?? '',
		change.field ?? '', change.attributeName ?? '', JSON.stringify(change.changedProperties ?? [])
	].join('|');
	return `chg-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function confidenceOf(change) {
	const tier = change?.matchConfidence ?? change?.fingerprint?.confidence ?? 'low';
	// Tier map: high fingerprint → high confidence in the OBSERVATION.
	if (tier === 'high') return 'high';
	if (tier === 'medium') return 'medium';
	if (tier === 'low' || tier === 'ambiguous') return 'low';
	return 'low';
}

function classificationReasonOf(change, finalCategory, security) {
	if (security.securityRelevant) return security.reason;
	if (change.classificationRule?.reason) return String(change.classificationRule.reason);
	if (change.classification === 'uncertain' && change.classificationRule?.id === 'insufficient-evidence') {
		return 'No classification rule fired with sufficient evidence; preserved as an observation for review — never promoted to a defect.';
	}
	return `change type "${change.changeType}" maps to category "${finalCategory}" under classification "${change.classification}"`;
}

export { CLASSIFICATIONS };
