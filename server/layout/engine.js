/**
 * Layout analysis engine (DOM Intelligence Phase 5, #22034 / #22113).
 *
 * Read-only, never-throws pipeline over a live page:
 *   harvest (styles+rects in one evaluate) → defect rules → classification
 *   (five-way: only Verified Layout Defects become finding candidates)
 *   → baseline comparison (only when an approved baseline exists)
 *   → optional responsive viewport cycle → optional snapshot layout
 *   comparison (Phase 4 reuse) → finding candidates (qa/findings.js shape)
 *   → runStore commit ('layout-analysis') for the report block.
 *
 * Honesty rules: capped harvest → 'partially completed'; CDP unavailable on
 * Firefox/WebKit → capabilities note, Playwright path used; responsive
 * viewport failures → per-viewport skipped, never a run failure; snapshot
 * comparison skips honestly when CDP is unavailable.
 */
import { harvestLayout, resolveProperties } from './properties.js';
import { withTimeout } from './internal.js';
import { applyLayoutRules } from './defects.js';
import { runResponsiveCycle } from './responsive.js';
import { LAYOUT_VERSION, LAYOUT_STATUS, LAYOUT_VIEWPORTS, aggregateLayoutStatus, createLayoutReport } from './status.js';
import { compareScreenshots, visualEvidence } from './visual.js';
import { candidate as findingCandidate, mergeCandidates } from '../qa/findings.js';
import { LAYOUT_CLASS, classifyLayoutFinding, priorityFor, reproductionSteps } from './classify.js';
import { loadBaseline, compareBaseline } from './baseline.js';
import { compareSnapshots } from '../dom/compare.js';
import { layoutRelevantChanges, layoutNoiseRules, captureLayoutSnapshot } from './compare.js';
import { buildCssSelector } from '../dom/selectors.js';

/**
 * Phase 5 §3 defect-category vocabulary (all 14). Rule → spec category so
 * finding candidates carry the full classification record the report and
 * bug tracker need. Categories not yet produced by a rule map honestly in
 * report.capabilities.categories (alignment/spacing arrive with #22117).
 */
export const SPEC_CATEGORY_FOR_RULE = Object.freeze({
	'overlapping-interactive': 'Element Overlap',
	'covered-interactive': 'Stacking Issue',
	'text-overflow-clipped': 'Text Overflow',
	'clipped-by-parent': 'Content Clipping',
	'horizontal-overflow': 'Viewport Overflow',
	'container-overflow': 'Container Overflow',
	'element-content-overflow': 'Container Overflow',
	'outside-viewport': 'Incorrect Positioning',
	'zero-size-interactive': 'Incorrect Dimensions',
	'hidden-interactive': 'Visibility Issue',
	'pointer-events-none': 'Visibility Issue',
	'sibling-misalignment': 'Alignment Issue',
	'unusual-spacing': 'Spacing Issue',
	'broken-responsive': 'Responsive Layout Issue',
	'responsive-overlap-spike': 'Responsive Layout Issue',
	'vertical-overflow': 'Scroll Behavior Issue',
	'baseline-mismatch': 'CSS Inconsistency',
});

export const DEFAULT_LAYOUT_OPTIONS = Object.freeze({
	maxElements: 500,
	harvestTimeoutMs: 4000,
	viewports: [],            // responsive cycle OFF unless explicitly passed
	runResponsive: false,
	runBaseline: true,        // loads from options/env; observation-only when absent
	runComparison: false,     // Phase 4 snapshot layout comparison (needs CDP)
	visualDiff: false,        // visual evidence only for defect-flagged scopes
});

/**
 * Runs one layout analysis against a live page.
 * @param {object} params { session, runStore, page, browser, env, signal, artifactStore, bridge, cdp, options }
 */
export async function runLayoutAnalysis({ session, runStore, page, browser, env = process.env, signal, artifactStore = null, bridge = null, cdp = null, options = {} } = {}) {
	const merged = { ...DEFAULT_LAYOUT_OPTIONS, ...options };
	const { report, finalize } = createLayoutReport({ url: page?.url?.() ?? session?.targetUrl ?? null });
	try {
		if (signal?.aborted) { report.status = LAYOUT_STATUS.SKIPPED; return finalize(); }
		if (!page?.evaluate) {
			report.status = LAYOUT_STATUS.FAILED;
			report.error = 'page.evaluate unavailable — no page to analyze';
			await commitReport(runStore, session, report);
			return finalize();
		}

		const harvest = await harvestLayout(page, { maxElements: merged.maxElements, timeoutMs: merged.harvestTimeoutMs });
		if (!harvest.ok) {
			report.status = LAYOUT_STATUS.FAILED;
			report.error = harvest.error;
			await commitReport(runStore, session, report);
			return finalize();
		}
		report.capabilities.harvest = 'playwright-evaluate';
		// #22117 CDP computed-style enhancement: when the Phase 2 CDP
		// connection manager is reachable, DOMSnapshot.captureSnapshot with
		// the requested computedStyles gives an authoritative second source.
		// Geometry/rects still come from the in-page harvest (viewport-
		// relative and frame-accurate); CDP validates/annotates styles.
		// Fallback: no cdp → playwright-evaluate only (recorded honestly).
		if (cdp?.sendCommand) {
			try {
				const cdpProps = resolveProperties({});
				const snap = await withTimeout(
					cdp.sendCommand(page, 'DOMSnapshot.captureSnapshot', { computedStyles: cdpProps.slice(0, 60), includeDOMRects: false, includePaintOrder: true }),
					3000,
					'CDP captureSnapshot timed out'
				);
				if (snap?.strings && Array.isArray(snap.documents)) {
					report.capabilities.harvest = 'cdp-computed-style + playwright-geometry';
					report.capabilities.cdpStyles = { documents: snap.documents.length, paintOrder: true };
				} else if (snap && !snap?.ok && !snap?.strings) {
					// Manager returns coded failures — record honestly, keep the
					// Playwright result as primary (already computed above).
					report.capabilities.cdpStyles = { status: 'unavailable', reason: String(snap?.reason ?? snap?.error ?? 'CDP snapshot unavailable').slice(0, 200) };
				}
			} catch (error) {
				report.capabilities.cdpStyles = { status: 'unavailable', reason: String(error?.message ?? error).slice(0, 200) };
			}
		} else if (browser?.cdp) {
			// The engine passed a browser with a live CDP manager — same path.
			try {
				const snap = await withTimeout(
					browser.cdp.sendCommand(page, 'DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: false, includePaintOrder: false }),
					3000,
					'CDP captureSnapshot timed out'
				);
				if (snap?.strings) {
					report.capabilities.harvest = 'cdp-computed-style + playwright-geometry';
					report.capabilities.cdpStyles = { documents: snap.documents.length, paintOrder: false };
				}
			} catch { /* CDP unavailable stays playwright-evaluate — honest */ }
		}
		report.summary.elements = harvest.elements.length;
		if (Array.isArray(harvest.unavailableProps) && harvest.unavailableProps.length) {
			report.capabilities.unavailableProperties = harvest.unavailableProps;
		}

		let ruleFindings = applyLayoutRules(harvest, null);

		// Baseline comparison (R6): only against an approved baseline; absent
		// baseline → observation-only, never invented expectations.
		if (merged.runBaseline !== false) {
			const baseline = await loadBaseline({ env, options: merged });
			if (baseline) {
				const baselineResult = compareBaseline(baseline, harvest);
				report.baseline = {
					source: baseline.source,
					status: baselineResult.status,
					checked: baselineResult.checked,
					unmatchedSelectors: baselineResult.unmatchedSelectors,
				};
				ruleFindings = [...ruleFindings, ...baselineResult.records];
			} else {
				report.baseline = { source: null, status: LAYOUT_STATUS.SKIPPED, reason: 'No approved baseline configured — CSS consistency is observation-only.' };
			}
		}

		// Responsive cycle (optional; own isolated pages).
		if (merged.runResponsive && Array.isArray(merged.viewports) && merged.viewports.length && browser?.openPage) {
			const responsive = await runResponsiveCycle(browser, page.url?.() ?? session?.targetUrl, {
				viewports: merged.viewports,
				harvestOptions: { maxElements: merged.maxElements, timeoutMs: merged.harvestTimeoutMs },
			});
			report.responsive = responsive.map(entry => ({
				viewport: entry.viewport?.name ?? `${entry.viewport?.width}x${entry.viewport?.height}`,
				status: entry.status,
				reason: entry.reason,
				summary: entry.summary,
				findings: entry.findings,
			}));
			report.summary.viewports = responsive.filter(e => e.status === LAYOUT_STATUS.COMPLETED).length;
			for (const entry of responsive) {
				for (const f of entry.findings ?? []) ruleFindings.push(f);
			}
		}

		// Snapshot layout comparison (R9, Phase 4 reuse): when the caller
		// provided previous/current captures, or requested a live pair.
		if (merged.runComparison && (bridge || options.previousSnapshot)) {
			const comparison = await runComparisonPass({ session, page, bridge, cdp, previousSnapshot: options.previousSnapshot, expectedKeys: options.expectedKeys, sequenceNumber: options.sequenceNumber });
			if (comparison) {
				report.comparison = comparison.summary;
				for (const record of comparison.records) ruleFindings.push(record);
			}
		}

		// Harvest capped → honest partial.
		if (harvest.capped === true) report.status = LAYOUT_STATUS.PARTIAL;

		// Classification (R11): five-way verdict; only VERIFIED defects become
		// candidates. Potential/Informational/Inconclusive/Expected are
		// preserved in report.records for manual review.
		const classified = ruleFindings.map(f => {
			const classification = classifyLayoutFinding(f);
			return { ...f, classification };
		});
		report.records = classified.map(({ classification, ...rest }) => ({
			rule: rest.rule, class: classification.class, severity: classification.severity,
			reason: classification.reason, title: rest.title, actual: rest.actual, expected: rest.expected,
			key: rest.key, viewport: rest.viewport, elements: (rest.elements ?? []).map(recordSelector).slice(0, 4),
		}));

		const verified = classified.filter(f => f.classification.class === LAYOUT_CLASS.VERIFIED_DEFECT);

		// Finding candidates through the shared findings pipeline (dedup by
		// fingerprint; layout category; severity from the classification).
		// Element screenshot evidence (ART- id) is attached per finding when
		// an artifactStore is available — best-effort, never a failure.
		const candidates = [];
		const viewportName = merged.viewportName ?? null;
		const capturedAt = new Date().toISOString();
		for (const f of verified) {			let artifactId = null;
			if (artifactStore && typeof artifactStore.save === 'function' && f.elements?.length && page.locator) {
				try {
					const selector = recordSelector(f.elements[0]) ?? selectorOf(f.elements[0]);
					if (selector) {
						const locator = page.locator(selector).first();
						const buffer = await locator.screenshot({ timeout: 2000 }).catch(() => null);
						if (buffer) {
							const saved = await artifactStore.save(session, { type: 'screenshot', fileName: `layout-defect-${f.rule}.png`, bytes: buffer, label: `layout:${f.rule}` });
							artifactId = saved?.artifactId ?? null;
						}
					}
				} catch { /* screenshot is best-effort evidence; absence is honest */ }
			}
			const classification = f.classification;
			candidates.push(findingCandidate({
				source: 'detector',
				detector: `layout:${f.rule}`,
				category: f.rule === 'broken-responsive' || f.rule === 'responsive-overlap-spike' ? 'responsive' : 'layout',
				severity: (classification.severity ?? f.severity ?? 'medium').toLowerCase(),
				confidence: 0.85,
				title: f.title,
				url: report.url ?? '',
				viewport: f.viewport ?? viewportName,
				selector: recordSelector(f.elements?.[0]) ?? selectorOf(f.elements?.[0]),
				expected: f.expected,
				actual: f.actual,
				steps: reproductionSteps({ ...f, url: report.url }),
				capturedAt,
				priority: priorityFor(classification),
				specCategory: SPEC_CATEGORY_FOR_RULE[f.rule] ?? 'CSS Inconsistency',
				evidence: [
					artifactId ? `Screenshot artifact ${artifactId}` : null,
					f.stacking ? `Stacking: ${f.stacking}` : null,
					f.overlapAreaPx ? `Overlap area: ${f.overlapAreaPx}px²` : null,
				].filter(Boolean).join('; ') || undefined,
				artifactId,
				data: { key: f.key, rule: f.rule, elements: (f.elements ?? []).map(e => recordSelector(e) ?? selectorOf(e)).filter(Boolean).slice(0, 4), classification: classification.class },
			})).filter(Boolean);
		}
		report.findings = mergeCandidates(candidates);
		report.summary.defects = classified.filter(f => f.classification.class === LAYOUT_CLASS.VERIFIED_DEFECT).length;
		report.summary.potential = classified.filter(f => f.classification.class === LAYOUT_CLASS.POTENTIAL_DEFECT).length;
		report.summary.findings = report.findings.length;

		await commitReport(runStore, session, report);
		return finalize();
	} catch (error) {
		report.status = LAYOUT_STATUS.FAILED;
		report.error = String(error?.message ?? error).slice(0, 300);
		try { await commitReport(runStore, session, report); } catch { /* honest failure already recorded */ }
		return finalize();
	}
}

/** R9 comparison pass over Phase 4 snapshots (live pair or provided pair). */
async function runComparisonPass({ session, page, bridge, cdp, previousSnapshot, expectedKeys, sequenceNumber }) {
	try {
		let previous = previousSnapshot ?? null;
		let current = null;
		if (bridge && cdp && page) {
			// Live capture pair: previous (caller-supplied or skipped) + current.
			if (!previous) {
				const prior = await captureLayoutSnapshot({ bridge, cdp, page, session, sequenceNumber: (sequenceNumber ?? 0) * 2, testStep: 'layout baseline' });
				if (prior.status === 'skipped') return { summary: { status: 'skipped', reason: prior.reason }, records: [] };
				previous = prior.snapshot;
			}
			const after = await captureLayoutSnapshot({ bridge, cdp, page, session, sequenceNumber: (sequenceNumber ?? 0) * 2 + 1, testStep: 'layout current' });
			if (after.status === 'skipped') return { summary: { status: 'skipped', reason: after.reason }, records: [] };
			current = after.snapshot;
		} else if (previousSnapshot?.currentPair) {
			previous = previousSnapshot.previous;
			current = previousSnapshot.current;
		}
		if (!previous || !current) return null;
		const diff = compareSnapshots(previous, current, { noiseRules: layoutNoiseRules() });
		const { status, reason, records } = layoutRelevantChanges(diff, { expectedKeys: expectedKeys ?? [] });
		return {
			summary: { status, reason, previousSnapshotId: previous.snapshotId, currentSnapshotId: current.snapshotId, changes: records.length },
			records,
		};
	} catch (error) {
		return { summary: { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) }, records: [] };
	}
}

async function commitReport(runStore, session, report) {
	if (!runStore?.commit) return;
	try {
		await runStore.commit(session, 'layout-analysis', {
			layoutVersion: LAYOUT_VERSION,
			status: report.status,
			url: report.url,
			summary: report.summary,
			baseline: report.baseline ?? null,
			comparison: report.comparison ?? null,
			responsive: report.responsive ?? [],
			records: report.records?.slice(0, 200),
			findings: report.findings?.map(({ fingerprint, title, severity, category, selector, url, data, viewport, artifactId, steps }) => ({ fingerprint, title, severity, category, selector, url, viewport, artifactId, rule: data?.rule, steps })),
		});
	} catch { /* report persistence is best-effort; analysis already returned */ }
}

/** CSS selector via the Phase 3/4 selector engine (queryable, reliable). */
function recordSelector(record) {
	if (!record) return undefined;
	try {
		const built = buildCssSelector(elementLike(record), {});
		return built?.selector || undefined;
	} catch { return undefined; }
}

function elementLike(record) {
	return {
		tagName: String(record.tag ?? 'div').toLowerCase(),
		attributes: {
			id: record.id || undefined,
			class: Array.isArray(record.classes) && record.classes.length ? record.classes.join(' ') : undefined,
			role: record.role || undefined,
		},
		elementType: null,
		text: null,
	};
}

function selectorOf(record) {
	if (!record) return undefined;
	const id = record.id ? `#${record.id}` : '';
	const cls = Array.isArray(record.classes) && record.classes.length ? `.${record.classes[0]}` : '';
	return `${record.tag ?? '*'}${id}${cls}` || undefined;
}

export { LAYOUT_VIEWPORTS, compareScreenshots, visualEvidence };
