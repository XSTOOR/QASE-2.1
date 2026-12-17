/**
 * UCB-06 (#24465) · Cross-browser comparison & compatibility report.
 *
 * Pure computation over REAL run data only. It classifies the run's findings
 * against the engines that actually executed (the XB1 engine dimension and
 * the XB2 sub-execution rows) and produces a structured compatibility report:
 *
 *  - engine coverage: which engines executed, with real version + evidence
 *    (executionId / artifactId per engine), or their honest blocked reason.
 *  - classification: application-wide (observed on EVERY executed engine —
 *    the defect is in the app) vs browser-specific (observed on a strict
 *    subset; single-engine observation is the strongest signal). Findings
 *    without an engine stamp are NEVER classified (legacy rows make no
 *    engine claim).
 *  - severity preserved: the report never re-ranks severities; each finding
 *    keeps its own. Aggregates are counts, not verdicts.
 *  - image policy: screenshot comparison is only allowed within the same
 *    engine family AND same viewport; anything else is metadata-only.
 *    We NEVER blind-screenshot-diff across OS/fonts/viewports. This module
 *    only records the policy + the per-engine evidence links — no pixel
 *    comparison is performed here.
 *
 * Output shape (all additive — a single-engine run gets null and callers
 * skip the section):
 * {
 *   engines: [{engine, label, family, status, isPrimary, version, viewport,
 *              reason?, executionId?, evidence: {screenshots: n}}],
 *   executedEngines: [...], attemptedEngines: [...],
 *   classification: {
 *     applicationWide: [{id, title, severity, category, engines, evidence?}],
 *     browserSpecific: [{id, title, severity, category, engines, evidence?}]
 *   },
 *   comparisonPolicy: { images: 'same-engine-family-and-viewport-only',
 *                       note: '…' },
 *   totals: { findingsClassified, applicationWide, browserSpecific },
 *   compatibilityNote: honest per-run sentence
 * }
 *
 * No I/O, no browser work, no fabrication: absent data stays absent.
 */

import { ENGINE_IDS } from '../browserEngines.js';

export const COMPARISON_IMAGE_POLICY = 'same-engine-family-and-viewport-only';

const ENGINE_LABELS = { chromium: 'Chromium', edge: 'Microsoft Edge', firefox: 'Firefox', webkit: 'WebKit (Safari engine)' };
const ENGINE_FAMILY = { chromium: 'chromium', edge: 'chromium', firefox: 'gecko', webkit: 'webkit' };

const text = (value, max) => String(value ?? '').slice(0, max);

/** Engines that actually executed (completed sub-executions + the primary). */
function executedEnginesOf(crossBrowserData, primaryEngine) {
	const engines = new Set();
	if (primaryEngine) engines.add(primaryEngine);
	for (const sub of crossBrowserData?.subExecutions ?? []) {
		if (sub.status === 'completed') engines.add(sub.engine);
	}
	return [...engines];
}

/** All engines the run ATTEMPTED (executed, blocked or failed). */
function attemptedEnginesOf(crossBrowserData, primaryEngine) {
	const engines = new Set();
	if (primaryEngine) engines.add(primaryEngine);
	for (const sub of crossBrowserData?.subExecutions ?? []) {
		if (sub.status) engines.add(sub.engine);
	}
	return [...engines];
}

/** Screenshot pairs that MAY be pixel-compared: same family + same viewport. */
export function comparableScreenshotPairs(artifactsByEngine = {}) {
	const entries = Object.entries(artifactsByEngine)
		.filter(([engine]) => ENGINE_IDS.includes(engine))
		.flatMap(([engine, arts]) => (Array.isArray(arts) ? arts.map(a => ({ engine, artifact: a })) : []));
	const pairs = [];
	for (let i = 0; i < entries.length; i++) {
		for (let j = i + 1; j < entries.length; j++) {
			const a = entries[i];
			const b = entries[j];
			const sameFamily = ENGINE_FAMILY[a.engine] === ENGINE_FAMILY[b.engine];
			const viewportA = a.artifact?.viewport;
			const viewportB = b.artifact?.viewport;
			const sameViewport = viewportA && viewportB && viewportA.width === viewportB.width && viewportA.height === viewportB.height;
			pairs.push({
				a: { engine: a.engine, artifactId: a.artifact?.artifactId ?? a.artifact?.id },
				b: { engine: b.engine, artifactId: b.artifact?.artifactId ?? b.artifact?.id },
				allowed: sameFamily && sameViewport === true,
				basis: sameFamily
					? (sameViewport ? 'same engine family and viewport' : 'viewport differs — metadata comparison only')
					: 'different engine family — metadata comparison only'
			});
		}
	}
	return pairs;
}

/**
 * Build the structured cross-browser comparison report. Returns null when
 * the run has no cross-browser dimension (single engine, no sub-executions)
 * — the caller then omits the section entirely.
 */
export function buildCrossBrowserComparison({ crossBrowserData, findings = [], primaryEngine, artifactsByEngine } = {}) {
	const attempted = attemptedEnginesOf(crossBrowserData, primaryEngine);
	const executed = executedEnginesOf(crossBrowserData, primaryEngine);
	if (attempted.length < 2) return null;

	// Engine coverage rows — real status, real version, honest reason.
	const engines = attempted.map(engineId => {
		const sub = (crossBrowserData?.subExecutions ?? []).find(s => s.engine === engineId);
		const isPrimary = engineId === primaryEngine;
		const status = isPrimary ? 'completed' : sub?.status ?? 'not attempted';
		const artifacts = artifactsByEngine?.[engineId];
		return {
			engine: engineId,
			label: ENGINE_LABELS[engineId] ?? engineId,
			family: ENGINE_FAMILY[engineId] ?? engineId,
			status,
			isPrimary,
			version: sub?.runtimeFacts?.browserVersion ?? null,
			viewport: sub?.runtimeFacts?.viewport ?? null,
			...(status !== 'completed' && !isPrimary ? { reason: text(sub?.reason ?? 'no execution recorded', 300) } : {}),
			executionId: sub?.executionId ?? null,
			evidence: { screenshots: Array.isArray(artifacts) ? artifacts.length : 0 }
		};
	});

	// Classification. Findings grouped per engine (the XB1 dimension;
	// correlated unions count for every engine they were observed on).
	const perEngine = new Map(attempted.map(id => [id, []]));
	for (const finding of findings) {
		const engineStamps = finding.engines?.length ? finding.engines : (finding.engine ? [finding.engine] : []);
		if (!engineStamps.length) continue; // legacy finding: no engine claim, never classified
		for (const id of engineStamps) if (perEngine.has(id)) perEngine.get(id).push(finding);
	}

	const applicationWide = [];
	const browserSpecific = [];
	const seen = new Set();
	for (const engineId of executed) {
		for (const finding of perEngine.get(engineId) ?? []) {
			if (seen.has(finding.id)) continue;
			seen.add(finding.id);
			const engineStamps = finding.engines?.length ? finding.engines : [finding.engine];
			const onAllExecuted = executed.every(id => engineStamps.includes(id));
			const row = {
				id: finding.id,
				title: text(finding.title, 240),
				severity: finding.severity, // preserved, never re-ranked
				category: finding.category,
				engines: engineStamps,
				...(finding.artifactId ? { evidence: { artifactId: finding.artifactId } } : {})
			};
			(onAllExecuted ? applicationWide : browserSpecific).push(row);
		}
	}

	const totals = {
		findingsClassified: applicationWide.length + browserSpecific.length,
		applicationWide: applicationWide.length,
		browserSpecific: browserSpecific.length
	};

	const compatibilityNote = executed.length < attempted.length
		? `Cross-browser comparison is PARTIAL: ${executed.length} of ${attempted.length} attempted engines completed their cycles. Missing engines are listed with their real reasons; no cell was filled by assumption.`
		: executed.length > 1
			? `All ${executed.length} executed engines completed their cycles; ${totals.findingsClassified} finding${totals.findingsClassified === 1 ? '' : 's'} classified (${totals.applicationWide} application-wide, ${totals.browserSpecific} browser-specific).`
			: 'Only one engine completed its cycles; no cross-browser classification is possible.';

	return {
		engines,
		executedEngines: executed,
		attemptedEngines: attempted,
		classification: { applicationWide, browserSpecific },
		comparisonPolicy: {
			images: COMPARISON_IMAGE_POLICY,
			note: 'Screenshots are compared pixel-wise only within the same engine family and identical viewport; anything else is compared by metadata only. No blind screenshot comparison across OS, fonts or viewports.'
		},
		...(artifactsByEngine ? { screenshotPairs: comparableScreenshotPairs(artifactsByEngine).slice(0, 40) } : {}),
		totals,
		compatibilityNote
	};
}
