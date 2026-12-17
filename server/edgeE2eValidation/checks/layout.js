/**
 * PROMPT B · Phase 3 (#25017) — CSS / layout validation checks (phase 06).
 *
 * Runs the REAL Edge layer (createEdgeLayer → createSession →
 * runPhase6LayoutInspection) against seeded defect fixtures and the clean
 * scenario pages. Ground truth mirrors the phase6Inspection.edge.test
 * assertions: seeded overflow/clipping rules appear, computed styles
 * harvested from real Edge, provenance recorded — and the responsive
 * scenario page (intentional layout) yields no un-evidenced defect noise.
 */

export const LAYOUT_CHECKS_VERSION = '1.0.0';

const OVERFLOW_FIXTURE = `<!DOCTYPE html><html><head><style>
  body { margin: 0; }
  #wide { width: 1600px; height: 50px; background: #fcc; }
  #clip { width: 100px; height: 40px; overflow: hidden; white-space: nowrap; background: #cfc; }
</style></head><body>
  <div id="wide">wide element beyond 1280px viewport</div>
  <div id="clip">this text is far too long for a 100px clipped container</div>
</body></html>`;

const CLEAN_FIXTURE = `<!DOCTYPE html><html><head><style>
  body { margin: 0; font-family: sans-serif; }
  main { max-width: 600px; margin: 0 auto; padding: 16px; }
</style></head><body><main><p>Clean layout fixture for E2E validation.</p></main></body></html>`;

async function withLayerSession(env, pageSetup, fn) {
	const { createEdgeLayer } = await import('../../edge/layer.js');
	const layer = await createEdgeLayer({ env: { ...env, QASE_EDGE_ENABLED: 'true', QASE_RUN_BROWSER_TESTS: '1' } });
	await layer.connect();
	const created = await layer.createSession({ ownerId: 'e2e-p06', viewport: { width: 1280, height: 800 } });
	if (!created.ok) {
		await layer.disconnect().catch(() => {});
		return { status: 'Blocked', reason: `createSession failed: ${created.reason ?? created.status}`, evidence: null };
	}
	const sessionId = created.data.sessionId;
	try {
		const page = layer.pageForSession(sessionId);
		await pageSetup(page);
		return await fn({ layer, sessionId, page });
	} finally {
		await layer.closeSession(sessionId).catch(() => {});
		await layer.disconnect().catch(() => {});
	}
}

/** E2E-P06-001 — seeded layout defects flagged + clean stays clean. */
export async function checkLayoutDefects(env = process.env) {
	const started = Date.now();
	return withLayerSession(env, async (page) => {
		await page.setContent(OVERFLOW_FIXTURE);
	}, async ({ layer, sessionId }) => {
		const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
		const failures = [];
		if (!out.ok) failures.push(`layer outcome: ${out.code} ${out.reason ?? ''}`);
		const records = out.report?.phase6?.layout?.records ?? [];
		const rules = records.map(r => r.rule);
		if (!rules.includes('horizontal-overflow')) failures.push(`expected horizontal-overflow; rules: ${rules.join(',')}`);
		if (!(rules.includes('text-overflow-clipped') || rules.includes('clipped-by-parent'))) failures.push(`expected a clipping rule; rules: ${rules.join(',')}`);
		if (out.report?.edge?.provenance !== 'real-microsoft-edge-playwright') failures.push(`provenance: ${out.report?.edge?.provenance}`);
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.join('; ') : null,
			evidence: {
				rules,
				recordCount: records.length,
				provenance: out.report?.edge?.provenance ?? null,
				status: out.report?.status ?? null,
				durationMs: Date.now() - started,
			},
		};
	});
}

/** E2E-COV-010 — responsive page: intentional layout NOT flagged without evidence. */
export async function checkResponsiveClean(env = process.env, url) {
	const started = Date.now();
	return withLayerSession(env, async (page) => {
		await page.goto(url, { waitUntil: 'load' });
	}, async ({ layer, sessionId, page }) => {
		// Intentional responsive behavior at a narrow viewport.
		await page.setViewportSize({ width: 400, height: 800 }).catch(() => {});
		const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 }, viewports: [] });
		const failures = [];
		if (!out.ok) failures.push(`layer outcome: ${out.code} ${out.reason ?? ''}`);
		const records = out.report?.phase6?.layout?.records ?? [];
		// Media-query column stacking is intentional; only record-level
		// hard defects (zero-size interactive, covered link) count as noise here.
		const hardNoise = records.filter(r => /zero|tiny|invisible/i.test(String(r.rule ?? '')) && /box-[abcd]/.test(String(r.element ?? '')));
		if (hardNoise.length > 0) failures.push(`un-evidenced hard defects on intentional layout: ${hardNoise.map(r => r.rule).join(',')}`);
		const summary = out.report?.phase6?.layout?.summary ?? {};
		if ((summary.elements ?? 0) < 4) failures.push(`harvested elements: ${summary.elements}`);
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.join('; ') : null,
			evidence: {
				rules: records.map(r => r.rule),
				elements: summary.elements ?? null,
				provenance: out.report?.edge?.provenance ?? null,
				durationMs: Date.now() - started,
			},
		};
	});
}

/** Clean fixture pass — false-positive control. */
export async function checkLayoutClean(env = process.env) {
	const started = Date.now();
	return withLayerSession(env, async (page) => {
		await page.setContent(CLEAN_FIXTURE);
	}, async ({ layer, sessionId }) => {
		const out = await layer.runPhase6LayoutInspection({ sessionId, monitor: { shiftWatchMs: 0 } });
		const records = out.report?.phase6?.layout?.records ?? [];
		const failures = [];
		if (!out.ok) failures.push(`layer outcome: ${out.code} ${out.reason ?? ''}`);
		const defectish = records.filter(r => /overflow|clipped|overlap|covered|zero/i.test(String(r.rule ?? '')));
		if (defectish.length > 0) failures.push(`clean fixture produced defect records: ${defectish.map(r => r.rule).join(',')}`);
		return {
			status: failures.length === 0 ? 'Passed' : 'Failed',
			reason: failures.length ? failures.join('; ') : null,
			evidence: {
				rules: records.map(r => r.rule),
				recordCount: records.length,
				durationMs: Date.now() - started,
			},
		};
	});
}
