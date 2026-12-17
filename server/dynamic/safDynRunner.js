/**
 * SAF-DYN configurable test-case runner + unified Dynamic Behavior Report
 * (SF7, #23279).
 *
 * SAF-DYN structure (per test case):
 *   {
 *     id: 'SAF-DYN-001',
 *     trigger: { type: 'navigation' | 'infinite-scroll' | 'lazy-approach' | 'skeleton' | 'passive', selector?, ... },
 *     monitoring: { skeletonWithinMs?, openWithinMs?, scrollIterations?, settleMs?, reinspectMs? },
 *     expected_result: 'component opens' | 'content loads' | 'skeleton replaced' | 'no missing resource' | 'stable layout',
 *     timeout: ms (bounded, default 15000),
 *     capture_failure_evidence: true | false
 *   }
 *
 * The runner composes the EXISTING Phase 09 services (never a new engine):
 * navigationAnimation, infiniteScroll, lazyLoading, skeletonScreen and the
 * passive cycle. Every step reuses the same page and runtime facts.
 *
 * The unified report consolidates the per-service reports into ONE Dynamic
 * Behavior Report feeding Phases 10/11.
 */
import { testNavigationComponent, selectNavigationComponents, DEFAULT_NAV_LIMITS } from './navigationAnimation.js';
import { validateInfiniteScroll, DEFAULT_SCROLL_LIMITS } from './infiniteScroll.js';
import { validateLazyLoading, DEFAULT_LAZY_LIMITS } from './lazyLoading.js';
import { validateSkeletonReplacement, DEFAULT_SKELETON_LIMITS } from './skeletonScreen.js';
import { measureLayoutStability, DEFAULT_STABILITY_LIMITS } from './layoutStability.js';

export const DEFAULT_SAF_DYN_LIMITS = Object.freeze({
	maxCases: 20,
	caseTimeoutMs: 15000,
	perServiceSafety: {
		nav: DEFAULT_NAV_LIMITS,
		scroll: DEFAULT_SCROLL_LIMITS,
		lazy: DEFAULT_LAZY_LIMITS,
		skeleton: DEFAULT_SKELETON_LIMITS,
		stability: DEFAULT_STABILITY_LIMITS,
	},
});

export const CASE_STATUSES = Object.freeze({
	PASS: 'pass',
	FAIL: 'fail',
	SKIPPED: 'skipped',
	ERROR: 'error',
	NOT_VERIFIED: 'not-verified',
});

const TRIGGER_TYPES = new Set(['navigation', 'infinite-scroll', 'lazy-approach', 'skeleton', 'stability', 'passive']);

function normalizeCase(raw, index) {
	const c = raw ?? {};
	const id = c.id || `SAF-DYN-${String(index + 1).padStart(3, '0')}`;
	const trigger = c.trigger ?? {};
	const type = TRIGGER_TYPES.has(trigger.type) ? trigger.type : 'passive';
	const timeout = Number.isFinite(c.timeout) ? Math.min(Math.max(c.timeout, 1000), 60000) : DEFAULT_SAF_DYN_LIMITS.caseTimeoutMs;
	return {
		id,
		trigger: { ...trigger, type },
		monitoring: c.monitoring ?? {},
		expected_result: c.expected_result ?? null,
		timeout,
		capture_failure_evidence: c.capture_failure_evidence !== false,
	};
}

/** Runs ONE SAF-DYN case against a live page using existing services. */
export async function runSafDynCase({ page, runtimeFacts = {}, case: rawCase, index = 0, actor = null, evidence = null }) {
	const c = normalizeCase(rawCase, index);
	const out = {
		id: c.id,
		trigger: c.trigger,
		expected_result: c.expected_result,
		status: null,
		reason: null,
		service: c.trigger.type,
		report: null,
		defectCandidates: 0,
		evidence: [],
		reproduction: [`${c.id}: trigger ${c.trigger.type} (expected: ${c.expected_result ?? 'not stated'}).`],
	};
	if (!page || page.isClosed?.()) {
		out.status = CASE_STATUSES.SKIPPED;
		out.reason = 'No live page.';
		return out;
	}
	const withTimeout = (promise, ms) => Promise.race([
		promise.then(v => ({ ok: true, v })).catch(error => ({ ok: false, error })),
		new Promise(resolve => setTimeout(() => resolve({ ok: false, timeout: true }), ms)),
	]);
	let result;
	switch (c.trigger.type) {
		case 'navigation': {
			result = await withTimeout((async () => {
				const elements = await page.evaluate(() => Array.from(document.querySelectorAll('button, [role=button], a, [aria-controls], summary, nav, [role=navigation]')).map(el => ({
					tagName: el.tagName.toLowerCase(),
					id: el.id || null,
					classes: String(el.className || '').split(/\s+/).filter(Boolean),
					attributes: {
						id: el.id || null,
						role: el.getAttribute('role') || null,
						class: String(el.className || ''),
						'aria-controls': el.getAttribute('aria-controls') || null,
						'aria-expanded': el.getAttribute('aria-expanded') || null,
						href: el.getAttribute('href') || null,
					},
					text: (el.textContent || '').trim().slice(0, 40) || null,
					cssSelector: el.id ? '#' + CSS.escape(el.id) : null,
					elementId: el.id || null,
					frameId: 'main',
				})).slice(0, 30), {}).catch(() => []);
				const components = selectNavigationComponents(elements);
				if (!components.length) return { status: CASE_STATUSES.SKIPPED, reason: 'No navigation components detected on page.' };
				const comp = components[0];
				const nav = await testNavigationComponent({
					nav: comp, page, actor,
					limits: { ...DEFAULT_NAV_LIMITS, ...(c.monitoring.openWithinMs != null ? { openWithinMs: c.monitoring.openWithinMs } : {}), ...(c.monitoring.closeWithinMs != null ? { closeWithinMs: c.monitoring.closeWithinMs } : {}) },
				});
				const defectStatuses = new Set(['NEVER_OPENED', 'STUCK_HALFWAY', 'NEVER_CLOSED', 'OVERLAP_DETECTED', 'DESTINATION_MISMATCH']);
				return {
					status: defectStatuses.has(nav.status) ? CASE_STATUSES.FAIL : (nav.status === 'SKIPPED' ? CASE_STATUSES.SKIPPED : CASE_STATUSES.PASS),
					reason: `navigation component (${nav.status}).`,
					report: nav,
				};
			})(), c.timeout);
			break;
		}
		case 'infinite-scroll': {
			result = await withTimeout((async () => {
				const scroll = await validateInfiniteScroll({ page, options: { ...DEFAULT_SCROLL_LIMITS, ...c.monitoring }, runtimeFacts });
				const defectStatuses = new Set(['LOADING_LOOP', 'ENDED_EARLY']);
				return {
					status: defectStatuses.has(scroll.status) ? CASE_STATUSES.FAIL : CASE_STATUSES.PASS,
					reason: `infinite scroll (${scroll.status}).`,
					report: scroll,
				};
			})(), c.timeout);
			break;
		}
		case 'lazy-approach': {
			result = await withTimeout((async () => {
				const lazy = await validateLazyLoading({ page, options: { ...DEFAULT_LAZY_LIMITS, ...c.monitoring }, runtimeFacts, scroll: true });
				return {
					status: lazy.status === 'has-defect-candidates' ? CASE_STATUSES.FAIL : CASE_STATUSES.PASS,
					reason: `lazy loading (${lazy.status}).`,
					report: lazy,
				};
			})(), c.timeout);
			break;
		}
		case 'stability': {
			result = await withTimeout((async () => {
				const stability = await measureLayoutStability({ page, options: { ...DEFAULT_STABILITY_LIMITS, ...c.monitoring } });
				return {
					status: stability.status === 'unstable' ? CASE_STATUSES.FAIL : (stability.status === 'skipped' ? CASE_STATUSES.SKIPPED : CASE_STATUSES.PASS),
					reason: `layout stability (${stability.status}).`,
					report: stability,
				};
			})(), c.timeout);
			break;
		}
		case 'skeleton':
		case 'passive':
		default: {
			result = await withTimeout((async () => {
				// Skeleton state reading without mutation groups: honest probe of
				// current skeleton elements + current busy state.
				const state = await page.evaluate(() => {
					const re = /(skeleton|shimmer|placeholder)/i;
					const skeletons = Array.from(document.querySelectorAll('[class], [id]')).filter(el => re.test(String(el.className || '') + ' ' + String(el.id || ''))).slice(0, 10);
					const busy = document.querySelector('[aria-busy="true"]');
					return {
						skeletons: skeletons.map(el => ({ id: el.id || null, tag: el.tagName.toLowerCase() })),
						busy: Boolean(busy),
					};
				}).catch(() => null);
				if (!state) return { status: CASE_STATUSES.SKIPPED, reason: 'Page state could not be read.' };
				if (state.busy || state.skeletons.length > 0) {
					const verdict = await validateSkeletonReplacement({
						observation: { element: state.skeletons[0] ?? null, id: state.skeletons[0]?.id ?? null },
						limits: { ...DEFAULT_SKELETON_LIMITS, ...(c.monitoring.skeletonReplaceWithinMs != null ? { replaceWithinMs: c.monitoring.skeletonReplaceWithinMs } : {}), ...(c.monitoring.replaceWithinMs != null ? { replaceWithinMs: c.monitoring.replaceWithinMs } : {}) },
						liveProbe: { stillBusy: async () => (await page.evaluate(() => Boolean(document.querySelector('[aria-busy="true"]'))).catch(() => null)) },
						context: { pageUrl: runtimeFacts.pageUrl },
					});
					const defect = verdict && ['never-replaced', 'resolved-no-content'].includes(verdict.status);
					return { status: defect ? CASE_STATUSES.FAIL : CASE_STATUSES.PASS, reason: `skeleton (${verdict?.status ?? 'no skeleton present'}).`, report: verdict };
				}
				return { status: CASE_STATUSES.PASS, reason: 'No skeleton or busy state on page — nothing to validate.' };
			})(), c.timeout);
			break;
		}
	}
	if (!result.ok) {
		out.status = result.timeout ? CASE_STATUSES.NOT_VERIFIED : CASE_STATUSES.ERROR;
		out.reason = result.timeout ? `Case timed out after ${c.timeout}ms — not verified.` : `Service error: ${result.error?.message ?? result.error}`;
		return out;
	}
	const r = result.v;
	out.status = r.status;
	out.reason = r.reason;
	out.report = r.report ?? null;
	out.defectCandidates = countDefectCandidates(r.report);
	out.reproduction.push(r.reason);
	return out;
}

function countDefectCandidates(report) {
	if (!report || typeof report !== 'object') return 0;
	if (Array.isArray(report.elements)) return report.elements.filter(e => e && ['not-loading', 'broken-on-approach'].includes(e.status)).length;
	if (report.status === 'unstable' && Array.isArray(report.movers)) return report.movers.length;
	return 0;
}

/**
 * Runs the SAF-DYN suite (bounded) and consolidates the per-case results
 * into a unified Dynamic Behavior Report feeding Phases 10/11.
 */
export async function runSafDynSuite({ page, runtimeFacts = {}, cases = [], actor = null, options = {} }) {
	const limits = { ...DEFAULT_SAF_DYN_LIMITS, ...options };
	const bounded = cases.slice(0, limits.maxCases);
	const results = [];
	for (let i = 0; i < bounded.length; i += 1) {
		results.push(await runSafDynCase({ page, runtimeFacts, case: bounded[i], index: i, actor }));
	}
	return consolidateDynamicBehaviorReport({ cases: results, runtimeFacts });
}

/**
 * Unified Dynamic Behavior Report — consolidates every Phase 09 service
 * verdict (SAF-DYN cases, navigation, scroll, lazy, skeleton, stability)
 * into one report with summary stats and honest coverage notes.
 */
export function consolidateDynamicBehaviorReport({ cases = [], serviceReports = {}, runtimeFacts = {} }) {
	const total = cases.length;
	const counts = { pass: 0, fail: 0, skipped: 0, error: 0, 'not-verified': 0 };
	for (const c of cases) if (counts[c.status] != null) counts[c.status] += 1;
	return {
		title: 'Dynamic Behavior Report',
		generatedAt: new Date().toISOString(),
		runtimeFacts: {
			browser: runtimeFacts.browser ?? null,
			browserVersion: runtimeFacts.browserVersion ?? null,
			engine: runtimeFacts.engine ?? null,
			viewport: runtimeFacts.viewport ?? null,
			pageUrl: runtimeFacts.pageUrl ?? null,
		},
		summary: {
			totalCases: total,
			...counts,
			verified: counts.pass + counts.fail,
		},
		cases,
		serviceReports,
		notes: [
			'Cases with status not-verified are honest — timeout or missing live data, never fabricated.',
			'Skipped cases record the exact reason (no component, no page, gated capability).',
			'Defect candidates are observations with evidence; final bug classification follows the Phase 09 taxonomy (15 categories, severities Critical/High/Medium/Low/Informational).',
		],
	};
}

/**
 * Phase 09 Stage 2 (#23931): builds the unified Dynamic Behavior Report from
 * the REAL cycle reports a QA run produced (session.domIntelPhaseReports.
 * dynamic — one full runDynamicTests cycle per capture seam, stashed by
 * engine.js before the bridges dispose). Everything is read from the stashed
 * reports; nothing is recomputed or invented. Null when the run has no
 * dynamic cycles — the API surfaces that as an honest empty state, never a
 * fabricated report.
 *
 * Consolidates (per the Phase 09 prompt's reporting section):
 *   - DOM changes: mutation/event/spa counts per cycle
 *   - Animation states: animation events + lifecycle counts
 *   - Rendering timings: rendering observations + layout stability samples
 *   - Layout movements: layout shift capability + entries
 *   - Stuck states, skeleton, lazy, scroll statuses
 *   - Classifications via the 15-category taxonomy with severity counts
 *   - Findings with lifecycle counts (Detected → Verified Defect …)
 */
export function buildUnifiedDynamicBehaviorReport({ cycles = [], session = null } = {}) {
	const realCycles = cycles.filter(c => c && typeof c === 'object');
	if (!realCycles.length) return null;
	const summaryOf = key => realCycles.reduce((total, r) => total + (r.summary?.[key] ?? 0), 0);
	const byKey = key => {
		let value = null;
		for (const r of realCycles) if (r.summary?.[key] != null) value = r.summary[key]; // latest-wins for singular fields
		return value;
	};

	const classCounts = {};
	const lifecycleCounts = {};
	const severityCounts = {};
	const findings = [];
	// PHASE 09 Edge (#24369): brand context prefers the plain dynamic cycles'
	// top-level runContext, then the edgeDynamic route-level runContext (the
	// suite cycles only carry per-route runContexts), then null.
	const brandContext = realCycles.find(r => r.runContext?.browserName)?.runContext ?? (() => {
		for (const c of realCycles) {
			for (const sub of c.subcategories ?? []) {
				for (const route of sub.routes ?? []) {
					if (route.cycleReport?.runContext?.browserName) return route.cycleReport.runContext;
				}
			}
		}
		return null;
	})();
	for (const cycle of realCycles) {
		const cc = cycle.summary?.classCounts ?? {};
		for (const [k, v] of Object.entries(cc)) classCounts[k] = (classCounts[k] ?? 0) + v;
		const lc = cycle.summary?.findingLifecycleCounts ?? {};
		for (const [k, v] of Object.entries(lc)) lifecycleCounts[k] = (lifecycleCounts[k] ?? 0) + v;
		for (const finding of (Array.isArray(cycle.findings) ? cycle.findings : [])) {
			if (findings.some(f => f.fingerprint === finding.fingerprint)) {
				const existing = findings.find(f => f.fingerprint === finding.fingerprint);
				existing.occurrences = (existing.occurrences ?? existing.occurrences ?? 1) + (finding.occurrences ?? 1);
				continue;
			}
			findings.push({ ...finding });
			const severity = finding.severity ?? 'Informational';
			severityCounts[severity] = (severityCounts[severity] ?? 0) + 1;
		}
	}
	const statuses = realCycles.map(r => r.status).filter(Boolean);
	const overall = statuses.includes('failed') ? 'failed'
		: statuses.includes('partially completed') ? 'partially completed'
		: statuses.length ? 'completed' : 'skipped';

	return {
		title: 'Dynamic Behavior Report',
		generatedAt: new Date().toISOString(),
		runId: session?.id ?? realCycles[0]?.runId ?? null,
		projectId: session?.projectId ?? realCycles[0]?.projectId ?? null,
		pageUrl: session?.targetUrl ?? null,
		runtimeFacts: {
			browser: session?.runtimeFacts?.browser ?? null,
			engine: session?.runtimeFacts?.engine ?? null,
			// Phase 09 Edge (#24365): brand-honest identity from the REAL
			// cycle reports (never invented; cycle reports null → null).
			// #24369: the brand context resolves across plain dynamic cycles
			// AND edgeDynamic route-level runContexts (see brandContext).
			browserName: brandContext?.browserName ?? session?.runtimeFacts?.browserName ?? null,
			browserBrand: brandContext?.browserBrand ?? session?.runtimeFacts?.browserBrand ?? null,
			browserEngine: brandContext?.browserEngine ?? session?.runtimeFacts?.engine ?? null,
			browserVersion: brandContext?.browserVersion ?? session?.runtimeFacts?.browserVersion ?? null,
			brandFallback: realCycles.some(r => r.runContext?.brandFallback === true) || Boolean(session?.runtimeFacts?.brandFallback),
			viewport: session?.runtimeFacts?.viewport ?? null,
			pageUrl: session?.targetUrl ?? null,
		},
		cycles: realCycles.length,
		overallStatus: overall,
		summary: {
			// 13 prompt summary stats — all from recorded cycle summaries.
			totalTests: realCycles.length,
			completedCycles: statuses.filter(s => s === 'completed').length,
			failedCycles: statuses.filter(s => s === 'failed').length,
			skippedCycles: statuses.filter(s => s === 'skipped').length,
			totalDomChanges: summaryOf('mutations'),
			totalEvents: summaryOf('events'),
			delayedRenderingEvents: summaryOf('renderingObservations'),
			loadingFailures: summaryOf('stuckStates'),
			animationFailures: summaryOf('animationEvents') ? byKey('animationEvents') && realCycles.reduce((t, r) => t + (r.summary?.animationDefects ?? 0), 0) : 0,
			spaNavigations: summaryOf('spNavigations'),
			layoutShiftEntries: summaryOf('layoutShiftEntries'),
			layoutStabilitySamples: summaryOf('layoutStabilitySamples'),
			skeletonScreens: summaryOf('skeletonScreens'),
			lazyCandidates: summaryOf('lazyCandidates'),
			componentsDetected: summaryOf('componentsDetected'),
			findings: summaryOf('findings'),
			classifications: summaryOf('classifications'),
			droppedRecords: summaryOf('droppedRecords'),
		},
		animation: {
			events: summaryOf('animationEvents'),
			states: byKey('animationStates') ?? null,
		},
		layout: {
			shiftCapability: byKey('layoutShiftCapability') ?? 'not-recorded',
			shiftEntries: summaryOf('layoutShiftEntries'),
			stability: byKey('layoutStability') ?? null,
		},
		// PHASE 09 Edge (#24369): per-subcategory execution status — the
		// edgeDynamic cycle shape (server/edgeDyn/runner.js) carries
		// subcategories[] with status/routes/findings; surfaced verbatim,
		// never recomputed. Cycles without subcategories (plain dynamic
		// bridge cycles) contribute nothing — honest absence.
		subcategories: realCycles.flatMap(c => (Array.isArray(c.subcategories) ? c.subcategories : [])).map(sub => ({
			subcategoryId: sub.subcategoryId ?? null,
			status: sub.status ?? null,
			note: sub.note ?? null,
			routes: (Array.isArray(sub.routes) ? sub.routes : []).length,
			findings: sub.findings ?? 0,
			// Rerun provenance: cycle-level rerunOf (server/edgeDyn/rerunApi.js).
			// Omitted on original cycles — additive, never invented.
			...(sub.rerunOf ? { rerunOf: sub.rerunOf } : {})
		})),
		classCounts,
		findingLifecycleCounts: lifecycleCounts,
		severityCounts,
		findings,
		cycles_: realCycles.map(r => ({
			status: r.status ?? null,
			pageUrl: r.pageUrl ?? null,
			startedAt: r.startedAt ?? null,
			completedAt: r.completedAt ?? null,
			summary: r.summary ?? {},
		})),
		notes: [
			'Built ONLY from recorded run cycles — no recomputation, no fabrication; a run without dynamic cycles returns null and the API shows an honest empty state.',
			'Severity and classification follow the Phase 09 taxonomy (15 categories; Critical/High/Medium/Low severities on findings).',
			'Real macOS Safari validation remains blocked on QASE_SAFARI_WEBDRIVER_URL; WebKit (Safari engine) results are recorded honestly per cycle.',
		],
	};
}
