/**
 * Layout analysis engine (DOM Intelligence Phase 5, #22034).
 *
 * Read-only, never-throws pipeline over a live page:
 *   harvest (styles+rects in one evaluate) → defect rules → optional
 *   responsive viewport cycle → finding candidates (qa/findings.js shape)
 *   → runStore commit ('layout-analysis') for the report block.
 *
 * Honesty rules: capped harvest → 'partially completed'; CDP unavailable on
 * Firefox/WebKit → capabilities note, Playwright path used; responsive
 * viewport failures → per-viewport skipped, never a run failure.
 */
import { harvestLayout } from './properties.js';
import { applyLayoutRules } from './defects.js';
import { runResponsiveCycle } from './responsive.js';
import { LAYOUT_VERSION, LAYOUT_STATUS, LAYOUT_VIEWPORTS, aggregateLayoutStatus, createLayoutReport } from './status.js';
import { compareScreenshots, visualEvidence } from './visual.js';
import { candidate as findingCandidate, mergeCandidates } from '../qa/findings.js';

export const DEFAULT_LAYOUT_OPTIONS = Object.freeze({
	maxElements: 500,
	harvestTimeoutMs: 4000,
	viewports: [],            // responsive cycle OFF unless explicitly passed
	runResponsive: false,
	visualDiff: false,        // visual evidence only for defect-flagged scopes
});

/**
 * Runs one layout analysis against a live page.
 * @param {object} params { session, runStore, page, browser, env, signal, artifactStore, options }
 */
export async function runLayoutAnalysis({ session, runStore, page, browser, env = process.env, signal, artifactStore = null, options = {} } = {}) {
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
		report.summary.elements = harvest.elements.length;

		const ruleFindings = applyLayoutRules(harvest, null);
		report.records = ruleFindings;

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

		// Harvest capped → honest partial.
		if (harvest.capped === true) report.status = LAYOUT_STATUS.PARTIAL;

		// Finding candidates through the shared findings pipeline (dedup by
		// fingerprint; layout category; severity from the rule). Element
		// screenshot evidence (ART- id) is attached per finding when an
		// artifactStore is available — best-effort, never a failure.
		const candidates = [];
		for (const f of ruleFindings) {
			let artifactId = null;
			if (artifactStore && typeof artifactStore.save === 'function' && f.elements?.length && page.locator) {
				try {
					const selector = selectorOf(f.elements[0]);
					if (selector) {
						const locator = page.locator(selector).first();
						const buffer = await locator.screenshot({ timeout: 2000 }).catch(() => null);
						if (buffer) {
							const saved = await artifactStore.save({ session, type: 'png', kind: 'layout-defect', label: `defect-${f.rule}`, data: buffer });
							artifactId = saved?.id ?? saved ?? null;
						}
					}
				} catch { /* screenshot is best-effort evidence; absence is honest */ }
			}
			candidates.push(findingCandidate({
				source: 'detector',
				detector: `layout:${f.rule}`,
				category: f.rule === 'broken-responsive' ? 'responsive' : 'layout',
				severity: f.severity ?? 'medium',
				confidence: 0.7,
				title: f.title,
				url: report.url ?? '',
				viewport: f.viewport,
				selector: selectorOf(f.elements?.[0]),
				expected: f.expected,
				actual: f.actual,
				evidence: artifactId ? `Screenshot artifact ${artifactId}` : undefined,
				artifactId,
				data: { key: f.key, rule: f.rule, elements: (f.elements ?? []).map(selectorOf).slice(0, 4) },
			}));
		}
		report.findings = mergeCandidates(candidates);
		report.summary.defects = ruleFindings.length;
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

async function commitReport(runStore, session, report) {
	if (!runStore?.commit) return;
	try {
		await runStore.commit(session, 'layout-analysis', {
			layoutVersion: LAYOUT_VERSION,
			status: report.status,
			url: report.url,
			summary: report.summary,
			responsive: report.responsive ?? [],
			findings: report.findings?.map(({ fingerprint, title, severity, category, selector, url, data, viewport, artifactId }) => ({ fingerprint, title, severity, category, selector, url, viewport, artifactId, rule: data?.rule })),
		});
	} catch { /* report persistence is best-effort; analysis already returned */ }
}

function selectorOf(record) {
	if (!record) return undefined;
	const id = record.id ? `#${record.id}` : '';
	const cls = Array.isArray(record.classes) && record.classes.length ? `.${record.classes[0]}` : '';
	return `${record.tag ?? '*'}${id}${cls}` || undefined;
}

export { LAYOUT_VIEWPORTS, compareScreenshots, visualEvidence };
