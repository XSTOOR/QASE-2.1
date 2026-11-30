/**
 * Layout comparison via Phase 4 DOM snapshots (Phase 5 Requirement 9, #22113).
 *
 * Wraps dom/snapshot.js captureSnapshot + dom/compare.js compareSnapshots to
 * surface LAYOUT-RELEVANT changes only:
 *   dimension-position-change, computed-style-change (geometry props),
 *   visibility-change, parent-child-change, added/removed of visible
 *   interactive elements, moved.
 *
 * Expected-change context (modal opened, menu expanded, SPA soft
 * navigation) is honored through the Phase 4 noise rules AND an explicit
 * expectedKeys list the caller passes from step context — changes whose
 * key matches an expected change are classified Expected Behavior.
 *
 * Honest statuses: a snapshot capture that skips (non-Chromium, CDP
 * unavailable) is reported as a skipped comparison, never a failure.
 */
import { captureSnapshot, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_CSS_PROPS } from '../dom/snapshot.js';
import { compareSnapshots } from '../dom/compare.js';
import { createNoiseRules } from '../dom/noiseRules.js';
import { LAYOUT_CLASS } from './classify.js';

const GEOMETRY_RELEVANT = new Set([
	'dimension-position-change',
	'computed-style-change',
	'visibility-change',
	'parent-child-change',
	'moved',
]);

const GEOMETRY_STYLE_PROPS = new Set([
	'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'font-size', 'line-height', 'display', 'position', 'flex-direction',
	'grid-template-columns', 'grid-template-rows', 'gap',
]);

/**
 * Captures a layout snapshot on the given page via the run's CDP manager.
 * Returns an honest capture result ({ status, snapshot } on success).
 */
export async function captureLayoutSnapshot({ bridge, cdp, page, session, sequenceNumber, testStep, limits, cssProps } = {}) {
	const result = await captureSnapshot({
		bridge,
		page,
		cdp,
		cssProps: cssProps ?? [...DEFAULT_CSS_PROPS, ...GEOMETRY_STYLE_PROPS],
		limits: { ...DEFAULT_SNAPSHOT_LIMITS, ...(limits ?? {}) },
		context: {
			projectId: session?.projectId ?? 'unknown-project',
			runId: session?.runId ?? session?.id ?? 'unknown-run',
			pageUrl: safeUrl(page),
			sequenceNumber,
			testStep,
		},
	});
	const status = result?.snapshotStatus ?? result?.status ?? 'skipped';
	if (status !== 'completed' && status !== 'partially completed') {
		return { status: 'skipped', reason: result?.reason ?? 'snapshot capture did not complete', snapshot: null };
	}
	return { status, snapshot: result };
}

/**
 * Compares two snapshots and returns layout-relevant change records.
 * Pure post-processing over compareSnapshots output.
 */
export function layoutRelevantChanges(diff, { expectedKeys = [] } = {}) {
	if (!diff || diff.status !== 'completed') {
		return { status: diff?.status ?? 'skipped', reason: diff?.reason ?? null, records: [] };
	}
	const expected = new Set(expectedKeys);
	const records = [];
	for (const change of diff.changes ?? []) {
		const type = change.changeType;
		let relevant = GEOMETRY_RELEVANT.has(type);
		let changedProps = change.changedProperties ?? [];
		if (type === 'computed-style-change') {
			// Only geometry-affecting style changes matter for layout.
			const geometryProps = (change.details ?? []).map(d => d.propertyName).filter(p => GEOMETRY_STYLE_PROPS.has(p));
			if (geometryProps.length === 0) { relevant = false; }
			else { changedProps = geometryProps; }
		}
		if (type === 'added' || type === 'removed') {
			relevant = isInteractiveElement(change.element ?? change.newValue ?? change.previousValue ?? {});
		}
		if (!relevant) continue;

		const key = changeKey(change);
		const isExpected = expected.has(key) || expected.has(type) ||
			(change.appliedRules ?? []).length > 0; // a noise rule matched → expected churn
		records.push({
			rule: 'layout-change',
			key,
			changeType: type,
			changedProperties: changedProps,
			previousValue: summarizeValue(change.previousValue),
			newValue: summarizeValue(change.newValue),
			appliedRules: change.appliedRules ?? [],
			previousSnapshotId: change.previousSnapshotId,
			currentSnapshotId: change.currentSnapshotId,
			class: isExpected ? LAYOUT_CLASS.EXPECTED_BEHAVIOR : LAYOUT_CLASS.POTENTIAL_DEFECT,
			evidence: { geometry: !isExpected },
			severity: 'Low',
			title: `Layout ${type.replace(/-/g, ' ')} detected between snapshots`,
			expected: 'Layout changes only occur where the test context expects them.',
			actual: describeChange(change, changedProps),
			elements: [],
		});
	}
	return { status: 'completed', reason: null, records };
}

function describeChange(change, changedProps) {
	const props = (changedProps ?? []).slice(0, 6).join(', ') || 'layout';
	const prev = summarizeValue(change.previousValue);
	const next = summarizeValue(change.newValue);
	if (prev && next) return `${props}: ${prev} → ${next}`;
	return `${props} changed (${change.changeType}).`;
}

function summarizeValue(value) {
	if (value === null || value === undefined) return '';
	if (typeof value === 'number' || typeof value === 'string') return String(value).slice(0, 120);
	if (typeof value === 'object') {
		try { return JSON.stringify(value).slice(0, 160); } catch { return ''; }
	}
	return '';
}

function changeKey(change) {
	const fingerprint = change.fingerprint?.primary ?? change.fingerprint ?? null;
	return `${change.changeType}:${String(fingerprint).slice(0, 80)}`;
}

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'label']);
function isInteractiveElement(element) {
	if (!element) return false;
	const tag = String(element.tag ?? element.tagName ?? '').toLowerCase();
	return INTERACTIVE_TAGS.has(tag);
}

/** Builds the noise-rule set with layout-specific custom rules. */
export function layoutNoiseRules(custom = []) {
	return createNoiseRules({ custom });
}

function safeUrl(page) {
	try { return page?.url?.() ?? 'about:blank'; } catch { return 'about:blank'; }
}
