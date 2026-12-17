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
import { collectStackingContexts, ruleStackingContextConflict, stackingEvidenceNote } from './stacking.js';
import { detectStickyObstruction, DEFAULT_SCROLL_OFFSETS } from './sticky.js';
import { compareAgainstBaseline, persistDiffArtifact } from './visualBaseline.js';
import { LAYOUT_VERSION, LAYOUT_STATUS, LAYOUT_VIEWPORTS, aggregateLayoutStatus, createLayoutReport } from './status.js';
import { compareScreenshots, visualEvidence } from './visual.js';
import { candidate as findingCandidate, mergeCandidates } from '../qa/findings.js';
import { LAYOUT_CLASS, classifyLayoutFinding, priorityFor, reproductionSteps, detectionStatusFor } from './classify.js';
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
	'stacking-context-conflict': 'Stacking Issue',
	'sticky-obstruction': 'Sticky/Fixed Issue',
});

export const DEFAULT_LAYOUT_OPTIONS = Object.freeze({
	maxElements: 500,
	harvestTimeoutMs: 4000,
	viewports: [],            // responsive cycle OFF unless explicitly passed
	runResponsive: false,
	runBaseline: true,        // loads from options/env; observation-only when absent
	runComparison: false,     // Phase 4 snapshot layout comparison (needs CDP)
	visualDiff: false,        // visual evidence only for defect-flagged scopes
	visualBaseline: null,     // Phase 06 §6.6: an approved baseline {bytes,viewport} for guarded comparison
	visualMask: null,         // documented, opt-in mask rectangles [{x,y,width,height}]
	visualThreshold: 0.1,     // pixelmatch threshold for the baseline comparison
	runStacking: true,        // Phase 06 §11 rendered stacking walk (one evaluate)
	runStickyProbe: true,    // Phase 06 §6.5 sticky/fixed obstruction scroll probe
	stickyScrollOffsets: DEFAULT_SCROLL_OFFSETS,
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
		// Phase XB3 (#23155) Gap 10: structured page context for findings.
		try { report.pageTitle = await page.title(); } catch { /* page gone — honest absence */ }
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

		// Phase 06 §11: rendered stacking-context walk — one evaluate, run
		// BEFORE the rules so overlap/coverage decisions cite paint order
		// (never raw z-index). Honest skip when the walk cannot run.
		let stack = null;
		if (merged.runStacking !== false) {
			stack = await collectStackingContexts(page, { maxElements: merged.maxElements, timeoutMs: merged.harvestTimeoutMs });
			report.capabilities.stacking = stack.ok
				? { contexts: stack.contexts.length, elements: stack.elements.length, capped: stack.capped === true }
				: { status: 'unavailable', reason: stack.reason };
			if (stack.ok) {
				// Re-run the geometric rules with paint-order evidence now
				// that the stack exists (overlap rule cites rendered order).
				ruleFindings = applyLayoutRules(harvest, null, { stacking: stack });
				const conflicts = ruleStackingContextConflict(stack);
				ruleFindings = [...ruleFindings, ...conflicts];
			}
		}
		report.summary.stackingContexts = stack?.ok ? stack.contexts.length : null;

		// Phase 06 §6.5: sticky/fixed obstruction scroll probe — hit-tests
		// interactive elements under sticky bands at configured offsets,
		// restoring the scroll position after. Honest skip on failure.
		if (merged.runStickyProbe !== false) {
			const { probe, findings: stickyFindings } = await detectStickyObstruction(page, { scrollOffsets: merged.stickyScrollOffsets });
			if (probe.ok) {
				ruleFindings = [...ruleFindings, ...stickyFindings];
				report.capabilities.stickyProbe = { probedOffsets: merged.stickyScrollOffsets.length, blockedRecords: probe.records.length };
			} else {
				report.capabilities.stickyProbe = { status: 'unavailable', reason: probe.reason };
			}
		}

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

		// Phase 06 §6.6: visual baseline comparison — guarded on viewport +
		// deviceScaleFactor. Differences WITHOUT an approved baseline are
		// reported as Potential Issue (never a confirmed defect, spec §11).
		if (merged.visualBaseline) {
			try {
				const currentBytes = await page.screenshot({ fullPage: false });
				const currentViewport = merged.viewport ?? null;
				const comparison = compareAgainstBaseline({
					baseline: merged.visualBaseline,
					currentBytes,
					viewport: currentViewport,
					mask: merged.visualMask,
					threshold: merged.visualThreshold,
				});
				if (comparison.ok && comparison.status === 'diff' && comparison.diffPng) {
					const diffArtifactId = await persistDiffArtifact(comparison.diffPng, {
						session, artifactStore, viewport: currentViewport,
					});
					if (diffArtifactId) comparison.diffArtifactId = diffArtifactId;
				}
				report.visual = {
					status: comparison.status,
					reason: comparison.reason ?? null,
					...(comparison.diffPixels != null ? { diffPixels: comparison.diffPixels, diffRatio: comparison.diffRatio } : {}),
					...(comparison.baseline ? { baselineViewport: comparison.baseline.viewport } : {}),
					...(comparison.mask ? { mask: comparison.mask } : {}),
					...(comparison.diffArtifactId ? { diffArtifactId: comparison.diffArtifactId } : {}),
				};
			} catch (error) {
				report.visual = { status: LAYOUT_STATUS.SKIPPED, reason: String(error?.message ?? error).slice(0, 200) };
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
			// Phase 06 §13: review-facing detection status (7-status lifecycle).
			const detectionStatus = detectionStatusFor({ ...f, classification });
			return { ...f, classification, detectionStatus };
		});
		report.records = classified.map(({ classification, detectionStatus, ...rest }) => ({
			rule: rest.rule, class: classification.class, detectionStatus,
			severity: classification.severity,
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
				const candidate = findingCandidate({
				source: 'detector',
				detector: `layout:${f.rule}`,
				category: f.rule === 'broken-responsive' || f.rule === 'responsive-overlap-spike' ? 'responsive' : 'layout',
				severity: (classification.severity ?? f.severity ?? 'medium').toLowerCase(),
				confidence: 0.85,
				title: f.title,
				url: report.url ?? '',
				// Phase XB3 (#23155) Gap 10: page title as structured page context.
				pageTitle: report.pageTitle ?? undefined,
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
					data: { key: f.key, rule: f.rule, detectionStatus: f.detectionStatus, elements: (f.elements ?? []).map(e => recordSelector(e) ?? selectorOf(e)).filter(Boolean).slice(0, 4), classification: classification.class },
				});
				if (candidate) candidates.push(candidate);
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
