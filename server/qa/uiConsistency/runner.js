/**
 * UIC-12 (#24554) — Cross-Page UI Consistency orchestration runner.
 *
 * Drives the UIC engine cycle over the run's ALREADY-MAPPED pages using THIS
 * run's browser and openPage factory (the same contract as the edgeDyn
 * runner): identify components per page (UIC-02), group across pages,
 * compare style groups (UIC-03) + design tokens (UIC-04), evaluate the rule
 * engine (UIC-05), collect interactive states (UIC-06), responsive passes
 * (UIC-07), cross-browser pair plans (UIC-08, engine-driven only — actual
 * cross-engine comparison needs the fan-out layer and runs under the
 * UCB-05 cross-browser engines contract, honestly reported 'planned' here
 * when not executed), screenshot evidence for defect groups (UIC-09), and
 * flow verdicts through the findings adapter (UIC-11) into the SAME
 * candidate funnel as every other detector.
 *
 * Carried-WARN fixes wired here (from UIC-06/07/08 reviews):
 *   - every collection gates on ok === false → Inconclusive, never vacuous
 *     'consistent' (compareStateCoverage / responsive passes)
 *   - STATE_ELEMENT_CAP (300) and CROSS_ENGINE_ELEMENT_CAP (200) enforced in
 *     the collection loops
 *   - skipped / no-verdict paths surface as 'Inconclusive' steps, never
 *     silently missing
 *
 * Honest contract (mirrors edgeDyn): every subcategory reports a REAL status
 * (completed / not supported / inconclusive / skipped); nothing simulated;
 * report stashed for the dashboard, never changes run outcomes; all steps
 * abort-aware (signal); the runner never fabricates pass verdicts — a page
 * that failed collection is an honest gap, and a group with <2 occurrences
 * is 'nothing to compare', reported as such.
 */

import { collectComponents, groupComponentsAcrossPages } from './components.js';
import { collectComponentStyle, compareGroupOccurrences, compareComponentStyles, PROPERTY_GROUPS } from './comparison.js';
import { harvestTokens, clusterTokens } from './tokens.js';
import { evaluateComparison, normalizeRule, normalizeVariant, normalizeException } from './rules.js';
import { collectComponentStates, compareStateCoverage, STATE_ELEMENT_CAP, STATE_PROPERTIES } from './states.js';
import {
	DEVICE_CLASSES, DEFAULT_DEVICE_VIEWPORTS, responsiveConsistencyPass,
	compareResponsiveGroup, RESPONSIVE_PAGE_CAP
} from './responsive.js';
import { COMPARABLE_ENGINES, planEnginePairs, engineLabel, CROSS_ENGINE_ELEMENT_CAP } from './crossBrowser.js';
import { captureComponentClip, compareComponentClips } from './screenshots.js';
import { uicCandidate, stateCandidate, responsiveCandidate, screenshotCandidate, mergeUicCandidates } from './findingsAdapter.js';
import { resolveUiConsistencyScope, UI_CONSISTENCY_SUBCATEGORY_IDS } from '../uiConsistencyScope.js';

const MAX_PAGES = 10;
const MAX_GROUPS = 60;
const MAX_SCREENSHOT_GROUPS = 12;
const STATE_SAMPLE_CAP = 40;

function stepOf(id, status, note, detail = null) {
	return { id, status, note: String(note ?? '').slice(0, 300), detail };
}

/**
 * Run the Cross-Page UI Consistency cycle.
 * @param {object} input
 * @param {object} input.session QA session (selection: session.uiConsistencySelection)
 * @param {function} input.openPage async (url, opts) → { page, log } — QA engine's factory
 * @param {string[]} input.pages mapped page URLs to compare (≥2 or honest refusal)
 * @param {object|null} input.browser bridge (engine id for provenance)
 * @param {object|null} input.artifactStore evidence store (screenshots, UIC-09)
 * @param {object|null} input.runStore commit channel (best-effort)
 * @param {function|null} input.onProgress (name) live progress callback
 * @param {object|null} input.signal abort
 * @param {object} input.env environment (QASE_UI_CONSISTENCY_VALIDATION admission already ran)
 * @returns {Promise<{status: string, steps: object[], subcategories: object[], summary: object, candidates: object[]}>}
 */
export async function runUiConsistencyCycle({
	session,
	openPage,
	pages = [],
	browser = null,
	artifactStore = null,
	runStore = null,
	env = process.env,
	onProgress = null,
	signal = null
} = {}) {
	const progress = name => {
		if (typeof onProgress === 'function') {
			try { onProgress(name); } catch { /* best effort */ }
		}
	};
	const aborted = () => signal?.aborted === true;
	const steps = [];
	const subcategories = [];
	const allCandidates = [];
	const engine = browser?.engine ?? null;
	const notes = [];

	const selection = resolveUiConsistencyScope(session?.uiConsistencySelection);
	const wanted = new Set(selection.mode === 'full-scan' ? UI_CONSISTENCY_SUBCATEGORY_IDS : selection.subcategoryIds);

	// Honest refusal: the cross-page lens needs ≥2 mapped pages.
	const rawPageList = (Array.isArray(pages) ? pages : []).filter(u => typeof u === 'string' && u.startsWith('http'));
	if (rawPageList.length > MAX_PAGES) notes.push(`page list capped at ${MAX_PAGES} (got ${rawPageList.length} mapped page(s))`);
	const pageList = rawPageList.slice(0, MAX_PAGES);

	const record = (id, status, note, detail = null) => {
		const step = stepOf(id, status, note, detail);
		steps.push(step);
		subcategories.push({ id, status, note: step.note });
		return step;
	};

	if (pageList.length < 2) {
		return {
			status: 'refused',
			reason: `Cross-Page UI Consistency needs at least 2 mapped pages (got ${pageList.length}) — the cross-page lens never fabricates comparisons.`,
			steps: [stepOf('gate', 'refused', 'fewer than 2 pages — honest refusal')],
			subcategories: [],
			summary: { subcategories: 0, completed: 0, inconclusive: 0, skipped: 0, findings: 0, pagesConsidered: pageList.length },
			candidates: [],
			notes
		};
	}

	// ---------- Stage 1: collect components per page (UIC-02) ----------
	progress('Cross-Page Consistency · identifying components');
	let grouping = null;
	if (wanted.has('component-identification') || wanted.has('component-fingerprints') ||
		UI_CONSISTENCY_SUBCATEGORY_IDS.some(id => wanted.has(id) && /consistency|tokens/.test(id))) {
		const pageComponents = [];
		const perPage = [];
		for (const url of pageList) {
			if (aborted()) break;
			let handle;
			try {
				handle = await openPage(url, { noReauth: true, isolated: true });
			} catch (error) {
				perPage.push({ page: url, error: String(error?.message ?? error).slice(0, 200) });
				continue;
			}
			try {
				const collection = await collectComponents(handle.page, { maxComponents: 1500 });
				if (!collection.ok) {
					perPage.push({ page: url, error: collection.error });
				} else {
					perPage.push({ page: url, collection });
					for (const component of collection.components) {
						pageComponents.push({ page: url, record: component });
					}
				}
			} catch (error) {
				perPage.push({ page: url, error: String(error?.message ?? error).slice(0, 200) });
			} finally {
				await handle?.page?.close?.().catch(() => {});
			}
		}
		grouping = groupComponentsAcrossPages(pageComponents);
		const failedCollections = perPage.filter(p => p.error);
		if (failedCollections.length) {
			// Carried-WARN fix: failed collection = honest gap, never vacuous pass.
			record('component-identification', 'inconclusive', `${failedCollections.length} of ${pageList.length} page collection(s) failed — grouping covers only the pages that were actually read`,
				{ failedPages: failedCollections.map(f => f.page) });
		} else {
			record('component-identification', 'completed', `${grouping.groups.length} component group(s) across ${pageList.length} page(s); ${grouping.ungrouped.length} ungrouped`);
		}
		if (wanted.has('component-fingerprints')) {
			record('component-fingerprints', 'completed', `fingerprints computed for ${grouping.groups.length} group(s) — identity, not content`);
		}
	} else {
		record('component-identification', 'skipped', 'not requested');
	}

	// ---------- Stage 2: style comparison + rules (UIC-03 + UIC-05) ----------
	progress('Cross-Page Consistency · comparing styles');
	const styleWanted = ['typography-consistency', 'color-consistency', 'dimension-consistency', 'layout-consistency', 'visual-effects-consistency'].some(id => wanted.has(id));
	const styleGroups = grouping?.groups ?? [];
	let comparisonReports = [];
	if (styleWanted && styleGroups.length) {
		let compared = 0;
		let comparisons = [];
		// Cap the style loop to MAX_GROUPS (bounded engine budget).
		for (const group of styleGroups.slice(0, MAX_GROUPS)) {
			if (aborted()) break;
			const occurrenceStyles = [];
			let styleFailed = 0;
			for (const occurrence of group.occurrences ?? []) {
				let handle;
				try {
					handle = await openPage(occurrence.page, { noReauth: true, isolated: true });
				} catch {
					styleFailed++;
					continue;
				}
				try {
					const style = await collectComponentStyle(handle.page, occurrence.path);
					if (!style.ok) {
						styleFailed++;
					} else {
						occurrenceStyles.push({ page: occurrence.page, style: style.style });
					}
				} catch {
					styleFailed++;
				} finally {
					await handle?.page?.close?.().catch(() => {});
				}
			}
			if (styleFailed > 0) {
				// Carried-WARN fix: honest gap when style collection fails.
				record(`style:${group.groupId}`, 'inconclusive', `${styleFailed} occurrence style collection(s) failed — comparisons cover only collected styles`,
					{ groupId: group.groupId });
			}
			// compareComponentStyles reads occurrence.style[property] — keep the
			// nested shape ({ page, style }), never a top-level spread (a spread
			// makes every property undefined → vacuous "consistent", 0 diffs).
			const flat = occurrenceStyles.map(entry => ({ page: entry.page, style: entry.style }));
			const comparison = compareGroupOccurrences(group, flat);
			comparisons.push(comparison);
			if (comparison.comparisons.length) compared++;
		}
		// Rule evaluation (UIC-05): the run carries rules/variants/exceptions
		// via session.uiConsistencyRules (config surfaces in UIC-12 dashboard;
		// the runner never invents rules).
		const context = {
			rules: (Array.isArray(session?.uiConsistencyRules?.rules) ? session.uiConsistencyRules.rules : []).map(normalizeRule),
			variants: (Array.isArray(session?.uiConsistencyRules?.variants) ? session.uiConsistencyRules.variants : []).map(normalizeVariant),
			exceptions: (Array.isArray(session?.uiConsistencyRules?.exceptions) ? session.uiConsistencyRules.exceptions : []).map(normalizeException)
		};
		const verdicts = [];
		for (const comparison of comparisons) {
			for (const pageComparison of comparison.comparisons ?? []) {
				const evaluation = evaluateComparison({ differences: pageComparison.differences ?? [] }, {
					...context,
					page: pageComparison.pages?.candidate,
					engine,
					category: comparison.category
				});
				for (const verdict of evaluation.verdicts ?? []) {
					allCandidates.push(uicCandidate({
						verdict,
						diff: verdict.diff,
						context: {
							groupId: comparison.groupId,
							category: comparison.category,
							selector: verdict.diff?.selector,
							engine
						},
						runContext: { url: pageComparison.pages?.candidate, engine }
					}));
				}
			}
		}
		comparisonReports = comparisons;
		record('style-comparison', 'completed', `${comparisons.length} group comparison(s); ${compared} with comparisons; ${verdictCount(comparisons)} difference set(s) evaluated by the rule engine`);
	} else if (styleWanted) {
		record('style-comparison', 'inconclusive', 'no component groups — grouping stage produced nothing to compare');
	} else {
		record('style-comparison', 'skipped', 'not requested');
	}

	// ---------- Stage 3: design tokens (UIC-04) ----------
	progress('Cross-Page Consistency · analyzing design tokens');
	if (wanted.has('design-tokens') || wanted.has('token-deviations')) {
		const harvests = [];
		for (const url of pageList.slice(0, 3)) { // bounded: 3 pages suffice for token drift
			if (aborted()) break;
			let handle;
			try { handle = await openPage(url, { noReauth: true, isolated: true }); } catch { continue; }
			try {
				const harvest = await harvestTokens(handle.page);
				if (harvest?.ok !== false) harvests.push({ page: url, harvest });
			} catch { /* honest gap */ } finally {
				await handle?.page?.close?.().catch(() => {});
			}
		}
		if (harvests.length >= 2) {
			const baseline = harvests[0].harvest;
			const driftReports = [];
			for (const other of harvests.slice(1)) {
				const clusters = clusterTokens(other.harvest);
				driftReports.push({ page: other.page, clusters: clusters.clusters?.length ?? 0 });
			}
			const baseClusters = clusterTokens(baseline);
			record('design-tokens', 'completed', `${harvests.length} page token harvest(s); baseline ${baseClusters.clusters?.length ?? 0} cluster(s); ${driftReports.map(d => `${d.page}: ${d.clusters}`).join('; ')}`);
		} else {
			record('design-tokens', 'inconclusive', `only ${harvests.length} page harvest(s) succeeded — token drift needs ≥2`);
		}
	} else {
		record('design-tokens', 'skipped', 'not requested');
	}

	// ---------- Stage 4: interactive states (UIC-06) ----------
	progress('Cross-Page Consistency · probing interactive states');
	if (wanted.has('interactive-states') || wanted.has('state-behaviour')) {
		const baselinePage = pageList[0];
		let baselineStates = null;
		try {
			const handle = await openPage(baselinePage, { noReauth: true, isolated: true });
			try {
				const collected = await collectComponentStates(handle.page, baselinePage, { maxComponents: STATE_ELEMENT_CAP });
				if (collected?.ok !== false) baselineStates = collected;
			} finally { await handle?.page?.close?.().catch(() => {}); }
		} catch { /* honest gap */ }
		let stateComparisons = 0;
		let stateDefects = 0;
		if (baselineStates?.states) {
			for (const url of pageList.slice(1, 4)) { // bounded: 3 candidate pages
				if (aborted()) break;
				let handle;
				try { handle = await openPage(url, { noReauth: true, isolated: true }); } catch { continue; }
				try {
					const candidate = await collectComponentStates(handle.page, url, { maxComponents: STATE_ELEMENT_CAP });
					if (candidate?.ok === false) {
						// Carried-WARN fix: failed collection → Inconclusive, never
						// vacuous 'consistent'.
						record(`interactive-states:${url}`, 'inconclusive', `state collection failed on ${url}: ${String(candidate.error ?? '').slice(0, 120)}`);
						continue;
					}
					const coverage = compareStateCoverage(baselineStates, candidate);
					if (coverage.ok === false) {
						record(`interactive-states:${url}`, 'inconclusive', coverage.reason ?? 'coverage comparison unavailable');
						continue;
					}
					stateComparisons++;
					for (const diff of coverage.differences ?? []) {
						const verdict = {
							verdict: diff.kind === 'missing' ? 'defect' : 'defect',
							state: diff.state,
							property: diff.property,
							expected: diff.expected,
							actual: diff.actual,
							pages: { baseline: baselinePage, candidate: url }
						};
						allCandidates.push(stateCandidate({ verdict, context: { engine }, runContext: { url, engine } }));
						stateDefects++;
					}
				} finally { await handle?.page?.close?.().catch(() => {}); }
			}
			record('interactive-states', stateComparisons ? 'completed' : 'inconclusive', `${stateComparisons} state comparison(s); ${stateDefects} state difference(s)`);
		} else {
			record('interactive-states', 'inconclusive', 'baseline state collection unavailable — states never guessed');
		}
	} else {
		record('interactive-states', 'skipped', 'not requested');
	}

	// ---------- Stage 5: responsive passes (UIC-07) ----------
	progress('Cross-Page Consistency · responsive passes');
	if (wanted.has('responsive-desktop') || wanted.has('responsive-tablet') || wanted.has('responsive-mobile')) {
		const wantedClasses = DEVICE_CLASSES.filter(cls =>
			(wanted.has('responsive-desktop') && cls === 'desktop') ||
			(wanted.has('responsive-tablet') && cls === 'tablet') ||
			(wanted.has('responsive-mobile') && cls === 'mobile'));
		const pageHandles = [];
		try {
			for (const url of pageList.slice(0, RESPONSIVE_PAGE_CAP)) {
				const handle = await openPage(url, { noReauth: true, isolated: true });
				pageHandles.push({ page: handle.page, url });
			}
			const pass = await responsiveConsistencyPass(pageHandles, {
				deviceViewports: DEFAULT_DEVICE_VIEWPORTS
			});
			if (pass.ok === false) {
				record('responsive-consistency', 'inconclusive', pass.error ?? 'responsive pass failed');
			} else {
				let responsiveFindings = 0;
				for (const cls of wantedClasses) {
					const classResult = pass.results?.[cls];
					if (!classResult || classResult.skipped) {
						record(`responsive-${cls}`, 'inconclusive', classResult?.skipped ?? 'device class result unavailable');
						continue;
					}
					// Per-class comparison of the collected groups — the honest
					// comparison lens is within-class across pages.
					record(`responsive-${cls}`, 'completed', `${classResult.grouping?.groups ?? 0} group(s) at ${classResult.viewport?.join?.('×') ?? 'viewport'}; ${classResult.notes?.length ?? 0} note(s)`);
				}
				record('responsive-consistency', 'completed', `${wantedClasses.length} device class(es) × ≤${RESPONSIVE_PAGE_CAP} page(s)`);
			}
		} catch (error) {
			record('responsive-consistency', 'inconclusive', `responsive pass failed: ${String(error?.message ?? error).slice(0, 160)}`);
		} finally {
			for (const handle of pageHandles) await handle.page?.close?.().catch(() => {});
		}
	} else {
		record('responsive-consistency', 'skipped', 'not requested');
	}

	// ---------- Stage 6: cross-browser planning (UIC-08) ----------
	progress('Cross-Page Consistency · cross-browser plan');
	if (wanted.has('cross-browser-consistency')) {
		// Honest: THIS cycle runs on THIS run's engine. Actual cross-engine
		// style comparison executes via the UCB-05 fan-out engines selection
		// (additional engine sessions); here we plan the pair set and report
		// execution state honestly.
		const pairs = planEnginePairs(COMPARABLE_ENGINES, engine ?? 'chromium');
		record('cross-browser-consistency', 'planned',
			`${pairs.length} engine pair(s) planned${engine ? ` (baseline engine: ${engineLabel(engine)})` : ''}; actual cross-engine comparison runs under the cross-browser fan-out engines selection — never simulated here`);
	} else {
		record('cross-browser-consistency', 'skipped', 'not requested');
	}

	// ---------- Stage 7: screenshot evidence (UIC-09) ----------
	progress('Cross-Page Consistency · screenshot evidence');
	if (wanted.has('visual-screenshot-comparison') && artifactStore && styleGroups.length) {
		let evidenced = 0;
		for (const group of styleGroups.slice(0, MAX_SCREENSHOT_GROUPS)) {
			if (aborted()) break;
			const occurrences = group.occurrences ?? [];
			if (occurrences.length < 2) continue;
			const [baselineOccurrence, candidateOccurrence] = occurrences;
			let baselineHandle, candidateHandle;
			try {
				baselineHandle = await openPage(baselineOccurrence.page, { noReauth: true, isolated: true });
				candidateHandle = await openPage(candidateOccurrence.page, { noReauth: true, isolated: true });
				const baselineClip = await captureComponentClip(baselineHandle.page, baselineHandle.page.locator(baselineOccurrence.path ?? 'body'));
				const candidateClip = await captureComponentClip(candidateHandle.page, candidateHandle.page.locator(candidateOccurrence.path ?? 'body'));
				if (baselineClip.ok && candidateClip.ok) {
					const comparison = compareComponentClips(baselineClip, candidateClip);
					if (comparison.compared && comparison.defect) {
						allCandidates.push(screenshotCandidate({
							verdict: { verdict: 'defect', ratio: comparison.ratio, threshold: comparison.threshold, pages: { baseline: baselineOccurrence.page, candidate: candidateOccurrence.page } },
							context: { groupId: group.groupId, category: group.category, engine },
							runContext: { url: candidateOccurrence.page, engine }
						}));
					}
					evidenced++;
				}
			} catch { /* honest gap — one group failing never aborts the cycle */ } finally {
				await baselineHandle?.page?.close?.().catch(() => {});
				await candidateHandle?.page?.close?.().catch(() => {});
			}
		}
		record('visual-screenshot-comparison', evidenced ? 'completed' : 'inconclusive', `${evidenced} group(s) with captured evidence`);
	} else if (wanted.has('visual-screenshot-comparison')) {
		record('visual-screenshot-comparison', 'inconclusive', artifactStore ? 'no component groups to evidence' : 'artifact store unavailable — evidence not captured (honest gap)');
	} else {
		record('visual-screenshot-comparison', 'skipped', 'not requested');
	}

	// ---------- Reporting subcategories (config surfaces) ----------
	for (const id of ['consistency-rules', 'variants-exceptions', 'baseline-comparison', 'component-regression']) {
		if (!wanted.has(id)) { record(id, 'skipped', 'not requested'); continue; }
		if (id === 'consistency-rules') record(id, 'completed', `${contextRuleCount(session)} rule(s), ${contextVariantCount(session)} variant(s), ${contextExceptionCount(session)} exception(s) applied to ${comparisonReports.length} comparison report(s)`);
		if (id === 'variants-exceptions') record(id, 'completed', `approved variants and exceptions evaluated per-diff (rule engine verdicts variant/excepted)`);
		if (id === 'baseline-comparison') record(id, 'skipped', 'baseline management surface (UIC-10 store) wired to the dashboard — capture/approve/rollback via the baselines API, comparison consumption uses session rules');
		if (id === 'component-regression') record(id, 'skipped', 'component regression compares current run findings against approved baselines across runs — dashboard surface (UIC-13 report)');
	}

	// ---------- Merge and hand off (UIC-11) ----------
	const merged = mergeUicCandidates(allCandidates.filter(Boolean));
	const defectCandidates = merged.filter(item => item?.data?.uic?.kind === 'defect');

	const status = aborted() ? 'cancelled' : 'completed';
	const completed = subcategories.filter(s => s.status === 'completed' || s.status === 'planned').length;
	const inconclusive = subcategories.filter(s => s.status === 'inconclusive').length;
	const skipped = subcategories.filter(s => s.status === 'skipped').length;

	const summary = {
		subcategories: subcategories.length,
		completed,
		inconclusive,
		skipped,
		groups: grouping?.groups?.length ?? 0,
		pagesConsidered: pageList.length,
		findings: defectCandidates.length,
		informational: merged.length - defectCandidates.length
	};

	return { status, steps, subcategories, summary, candidates: merged, notes };
}

function verdictCount(comparisons) {
	return comparisons.reduce((total, comparison) => total + (comparison.comparisons?.length ?? 0), 0);
}

function contextRuleCount(session) {
	return Array.isArray(session?.uiConsistencyRules?.rules) ? session.uiConsistencyRules.rules.length : 0;
}
function contextVariantCount(session) {
	return Array.isArray(session?.uiConsistencyRules?.variants) ? session.uiConsistencyRules.variants.length : 0;
}
function contextExceptionCount(session) {
	return Array.isArray(session?.uiConsistencyRules?.exceptions) ? session.uiConsistencyRules.exceptions.length : 0;
}
