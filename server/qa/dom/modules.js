/**
 * Phase 12 DOM Engine module descriptors.
 *
 * The module registry is DATA, not hardcoded behavior — the orchestrator
 * (T1, orchestrator.js) runs descriptors in dependency order with failure
 * isolation. domModulesFor(coverage) returns the modules available for a
 * run; T5 will filter by the run's coverage selection. Today the snapshot
 * module (T3) is the first real implementation; ids for later tickets
 * arrive WITH their implementations, never before (no phantom modules).
 */

/**
 * The snapshot + change detection module (T3). Captures a bounded
 * structural snapshot of the page, compares it against the previous
 * snapshot of the same URL captured by this same page run (in-run
 * memory), and records honest metrics. Dedup contract: an unchanged page
 * produces no findings (only metrics + digest); a genuinely changed page
 * reports the coarse diff — but does NOT duplicate the dom_idle churn
 * detector's job (no idle-churn findings from here).
 */
function snapshotModule() {
	return {
		id: 'snapshot',
		requires: [],
		optional: true,
		run: async ctx => {
			const { captureSnapshot, compareSnapshots } = await import('./snapshot.js');
			const snapshot = await captureSnapshot(ctx.page);
			// Latest-capture slot: first scan returns undefined (first snapshot),
			// every later scan compares against the PREVIOUS capture and stores
			// itself as the new latest — atomic via the shared bag's latest().
			const slotKey = `dom:snapshot-latest:${ctx.url}`;
			const previous = ctx.shared.latest(slotKey, snapshot);
			const comparison = previous ? compareSnapshots(previous, snapshot) : null;
			const metrics = {
				...snapshot,
				...(comparison ? { comparison: comparison.summary, changed: comparison.changed, counts: comparison.counts } : { comparison: 'first snapshot for this URL in this run', changed: false })
			};
			return {
				status: 'completed',
				metrics,
				candidates: [],
				artifacts: []
			};
		}
	};
}

/**
 * The CSS/layout module (T4). One page.evaluate pass of REAL geometry
 * facts (bounding rects, document scroll width, viewport size) for the
 * two layout signals page_audit's multi-screen scroll pipeline
 * structurally under-serves in the DOM Engine's one-pass contract:
 * small touch targets and elements extending beyond the horizontal
 * scroll extent. Candidates use the 'dom.css.' detector namespace (NOT
 * page.*, NOT a11y.*) so QA fingerprints never collide.
 */
function cssLayoutModule() {
	return {
		id: 'css_layout',
		requires: [],
		optional: true,
		run: async ctx => {
			const { collectLayoutFacts, layoutCandidates } = await import('./cssLayout.js');
			const facts = await collectLayoutFacts(ctx.page);
			const metrics = {
				viewport: facts.metrics.viewport,
				scrollWidth: facts.metrics.scrollWidth,
				pageOverflowsViewport: facts.metrics.pageOverflowsViewport,
				smallTouchTargetCount: facts.touchTargets.length,
				horizontalOverflowCount: facts.horizontalOverflow.length
			};
			return {
				status: 'completed',
				metrics,
				candidates: layoutCandidates(facts, ctx.url),
				artifacts: []
			};
		}
	};
}

/** Modules that have a real implementation today. */
export const AVAILABLE_DOM_MODULES = [
	snapshotModule(),
	cssLayoutModule()
];

/**
 * The module registry the dom_engine executor consults for a run. Only
 * modules with real implementations are returned; unavailable ids are
 * simply absent (the orchestrator has no phantom modules to skip).
 * @param {object} coverage the run's DOM coverage. T5 passes
 *   { moduleIds: [...] } from deriveDomEngineCoverage — ids resolve to
 *   registry descriptors in registry order, unknown ids are dropped
 *   (honest: only real modules run). Tests may pass { modules: [...] }
 *   to inject a throwaway module list WITHOUT mutating the production
 *   registry (the export is shared state — tests must not push into it).
 * @returns {Array} module descriptors in registry order
 */
export function domModulesFor(coverage = {}) {
	if (Array.isArray(coverage?.modules)) return coverage.modules;
	if (Array.isArray(coverage?.moduleIds)) {
		const wanted = new Set(coverage.moduleIds);
		return AVAILABLE_DOM_MODULES.filter(module => wanted.has(module.id));
	}
	return AVAILABLE_DOM_MODULES;
}
