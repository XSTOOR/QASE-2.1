/**
 * Phase 4 (#24592) — Cross-Browser Visual Comparison Engine.
 *
 * Renders the SAME page in multiple engines at multiple viewports, captures
 * comparable layout screenshots, and compares each pair three ways:
 *
 *   - pixel diff (pixelmatch + pngjs via layout/visual.js compareScreenshots
 *     — reused, never re-implemented),
 *   - DOM geometry comparison (element bounding boxes collected in-page),
 *   - structural evidence on the record (matched element counts).
 *
 * Honesty contract (the whole point of this module):
 *   - an engine that cannot run is BLOCKED with the registry's REAL reason;
 *   - a capture that crashes mid-way BLOCKS its pairs only — the loop
 *     continues, other pairs still compare;
 *   - DPR or size mismatch BLOCKS the pair instead of producing a false diff;
 *   - status vocabulary is strictly PASSED / FAILED / BLOCKED / NOT EXECUTED
 *     / PARTIAL — an untested pair is NEVER reported as passed.
 *
 * Thresholds (spec §4): diffRatio <0.5% informational (not filed),
 * 0.5–2% low, >2% high; geometry deltas >8px are defects, with a ±15px
 * scrollbar/font-AA tolerance on the affected edge.
 */

import { compareScreenshots } from '../layout/visual.js';
import { VIEWPORTS } from './browser.js';
import { resolveEngine } from '../browserEngines.js';
import { candidate } from './findings.js';

/** Phase 4 viewports: the three committed profiles + laptop 1366×768. */
export const COMPARISON_VIEWPORTS = Object.freeze({
	...VIEWPORTS,
	laptop: Object.freeze({ name: 'laptop', label: 'Laptop 1366×768', viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
});

export const COMPARISON_VIEWPORT_LIST = Object.freeze(
	Object.values(COMPARISON_VIEWPORTS)
);

/** Honest status vocabulary — nothing outside this set is ever emitted. */
export const COMPARISON_STATUS = Object.freeze({
	PASSED: 'PASSED',
	FAILED: 'FAILED',
	BLOCKED: 'BLOCKED',
	NOT_EXECUTED: 'NOT EXECUTED',
	PARTIAL: 'PARTIAL'
});

/** diffRatio thresholds (fractions of total pixels). */
export const DIFF_THRESHOLDS = Object.freeze({ informational: 0.005, low: 0.02 });

/** Geometry rules (pixels). */
export const GEOMETRY_RULES = Object.freeze({ defectDelta: 8, tolerance: 15 });

/**
 * Classify a pixel diff ratio into its severity band.
 * informational → never filed; low → finding severity 'low'; high → 'high'.
 */
export function classifyDiff(diffRatio) {
	const ratio = Number(diffRatio);
	if (!Number.isFinite(ratio) || ratio < 0) return { band: 'invalid', severity: null };
	if (ratio < DIFF_THRESHOLDS.informational) return { band: 'informational', severity: null };
	if (ratio <= DIFF_THRESHOLDS.low) return { band: 'low', severity: 'low' };
	return { band: 'high', severity: 'high' };
}

/**
 * One geometry delta (signed px on one side of one element) is a defect when
 * it exceeds 8px AND sits outside the ±15px scrollbar/font-AA tolerance.
 * Inside the tolerance it is harmless rendering variance — not filed.
 */
export function isGeometryDefect(delta, { tolerance = GEOMETRY_RULES.tolerance, defectDelta = GEOMETRY_RULES.defectDelta } = {}) {
	const magnitude = Math.abs(Number(delta));
	if (!Number.isFinite(magnitude)) return false;
	if (magnitude <= defectDelta) return false;
	// A delta within the ±15px tolerance band is known-harmless variance
	// (scrollbar presence, font antialiasing shifting an edge by a few px).
	if (magnitude <= tolerance) return false;
	return true;
}

/** Pair id: stable per (page, engine pair, viewport) — VIS-###. */
function pairIdOf(index) {
	return `VIS-${String(index + 1).padStart(3, '0')}`;
}

/**
 * Compare ONE capture pair. Pure — bytes + facts in, record out.
 * BLOCKED (with the exact reason) on DPR mismatch or image size mismatch:
 * those would produce false diffs, so they never reach pixelmatch.
 */
export function comparePair({ a, b }) {
	const record = { a: sideFacts(a), b: sideFacts(b), status: null, reason: null };
	if (!a?.bytes?.length || !b?.bytes?.length) {
		record.status = COMPARISON_STATUS.BLOCKED;
		record.reason = 'one or both screenshots are missing';
		return record;
	}
	const dprA = a.dpr ?? a.deviceScaleFactor ?? 1;
	const dprB = b.dpr ?? b.deviceScaleFactor ?? 1;
	if (dprA !== dprB) {
		record.status = COMPARISON_STATUS.BLOCKED;
		record.reason = `deviceScaleFactor mismatch (${dprA} vs ${dprB}) — pixel comparison requires matching DPR`;
		return record;
	}
	const result = compareScreenshots(a.bytes, b.bytes);
	if (!result.ok) {
		record.status = COMPARISON_STATUS.BLOCKED;
		record.reason = result.error ?? 'pixel comparison failed';
		return record;
	}
	if (result.sizeMismatch) {
		record.status = COMPARISON_STATUS.BLOCKED;
		record.reason = `image size mismatch (${result.baseline.width}×${result.baseline.height} vs ${result.current.width}×${result.current.height}) — no false diff computed`;
		return record;
	}
	const band = classifyDiff(result.diffRatio);
	record.diffRatio = Number(result.diffRatio.toFixed(4));
	record.diffPixels = result.diffPixels;
	record.totalPixels = result.totalPixels;
	record.band = band.band;
	// FAILED when the pixel diff alone crosses the filing threshold.
	record.status = band.band === 'informational' ? COMPARISON_STATUS.PASSED : COMPARISON_STATUS.FAILED;
	return record;
}

function sideFacts(side) {
	if (!side) return null;
	return { engine: side.engine ?? null, viewport: side.viewport?.name ?? side.viewport ?? null, dpr: side.dpr ?? side.deviceScaleFactor ?? 1, width: side.width ?? null, height: side.height ?? null };
}

/**
 * DOM geometry comparison: two rect maps ({ selector: {x, y, width, height} })
 * from the same page in two engines. Returns per-element deltas and the
 * matched-element count; defects are judged per isGeometryDefect.
 */
export function compareGeometry({ a, b, tolerance } = {}) {
	const deltas = [];
	const selectors = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
	for (const selector of selectors) {
		const ra = a?.[selector];
		const rb = b?.[selector];
		if (!ra || !rb) continue; // element present in one engine only: structural, not geometric
		for (const side of ['x', 'y', 'width', 'height']) {
			const delta = Math.round(((rb[side] ?? 0) - (ra[side] ?? 0)) * 100) / 100;
			if (delta !== 0) {
				deltas.push({ selector, side, delta, defect: isGeometryDefect(delta, { tolerance }) });
			}
		}
	}
	return {
		matched: [...selectors].filter(selector => a?.[selector] && b?.[selector]).length,
		deltas,
		defectDeltas: deltas.filter(delta => delta.defect)
	};
}

/** In-page rect collector — one evaluate call, keyed by a stable selector. */
export const GEOMETRY_COLLECTOR = `(() => {
	const rects = {};
	for (const el of document.querySelectorAll('[data-vc-key], h1, h2, p, header, main, section, aside, footer, nav, button, a')) {
		const key = el.getAttribute('data-vc-key') || el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.split(/\\s+/)[0] : '');
		if (!key || rects[key]) continue;
		const r = el.getBoundingClientRect();
		rects[key] = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
	}
	return rects;
})()`;

/**
 * Capture one page on one engine at one viewport. Fail-soft: any error
 * (including a browser factory that rejects — simulated crash or a real
 * unavailable engine) is returned as a BLOCKED capture, never thrown — the
 * matrix loop continues.
 */
async function captureOnEngine({ createBrowser, engine, url, viewport, env }) {
	const session = { id: `vc-${engine}-${viewport.name}-${Math.random().toString(16).slice(2, 8)}`, engine };
	let browser = null;
	try {
		browser = await createBrowser({ session: { ...session, targetUrl: url }, env });
		const { page, log } = await browser.openPage(viewport);
		await browser.goto(page, url, log);
		await browser.settle?.(page, { quietMs: 300 }).catch?.(() => {});
		const bytes = await page.screenshot({ type: 'png', fullPage: false, animations: 'allow', timeout: 10000 });
		const geometry = await page.evaluate(GEOMETRY_COLLECTOR).catch(() => null);
		const dpr = (await page.evaluate(() => window.devicePixelRatio).catch(() => 1)) ?? 1;
		const version = typeof browser.version === 'function' ? await browser.version().catch(() => null) : browser.version ?? null;
		return { ok: true, engine, viewport, bytes, geometry, dpr, version, sessionId: session.id };
	} catch (error) {
		return { ok: false, engine, viewport, error: String(error?.message ?? error).slice(0, 300) };
	} finally {
		// A factory that never produced a browser leaves browser null —
		// closing it would mask the original capture error.
		if (browser) await browser.close().catch(() => {});
	}
}

/**
 * Run the full engine × viewport capture + comparison matrix. Never throws:
 * every failure is a BLOCKED row with its real reason. Returns the pair
 * records (also handed to `onPair` for state/candidate wiring).
 *
 * `createBrowser` is the qa/browser.js factory (dependency-injected so tests
 * and the engine wire it with the real env).
 */
export async function runVisualComparisonMatrix({ url, engines = ['chromium', 'firefox', 'webkit'], viewports = COMPARISON_VIEWPORT_LIST, createBrowser, env = process.env, onPair = () => {}, artifactStore = null, session = null, saveEvidence = true } = {}) {
	const captures = new Map(); // `${engine}|${viewport}` → capture
	const engineStatuses = [];

	// 1. Availability check per engine (real registry, honest reasons).
	for (const engine of engines) {
		try {
			const registry = await resolveEngine(engine);
			engineStatuses.push(registry?.available ? { engine, available: true } : { engine, available: false, reason: registry?.reason ?? `The ${engine} engine is not available on this server.` });
		} catch (error) {
			engineStatuses.push({ engine, available: false, reason: String(error?.message ?? error).slice(0, 300) });
		}
	}
	const availableEngines = engineStatuses.filter(status => status.available).map(status => status.engine);

	// 2. Capture phase — one engine at a time, fail-soft per cell.
	for (const engine of availableEngines) {
		for (const viewport of viewports) {
			const capture = await captureOnEngine({ createBrowser, engine, url, viewport, env });
			captures.set(`${engine}|${viewport.name}`, capture);
		}
	}

	// 3. Comparison phase — every unordered engine pair × viewport.
	const records = [];
	let index = 0;
	for (const viewport of viewports) {
		for (let i = 0; i < engines.length; i++) {
			for (let j = i + 1; j < engines.length; j++) {
				const engineA = engines[i];
				const engineB = engines[j];
				const capA = captures.get(`${engineA}|${viewport.name}`);
				const capB = captures.get(`${engineB}|${viewport.name}`);
				const id = pairIdOf(index++);
				let record;
				if (!capA || !capB) {
					const missing = [];
					if (!capA) missing.push(sideUnavailable(engineA, engineStatuses, capA));
					if (!capB) missing.push(sideUnavailable(engineB, engineStatuses, capB));
					record = { pairId: id, engines: [engineA, engineB], viewport: viewport.name, status: COMPARISON_STATUS.BLOCKED, reason: missing.filter(Boolean).join('; '), a: null, b: null };
				} else if (!capA.ok || !capB.ok) {
					const reasons = [capA.ok ? null : `${engineA}: ${capA.error}`, capB.ok ? null : `${engineB}: ${capB.error}`].filter(Boolean);
					record = { pairId: id, engines: [engineA, engineB], viewport: viewport.name, status: COMPARISON_STATUS.BLOCKED, reason: reasons.join('; '), a: null, b: null };
				} else {
					record = comparePair({ a: { ...capA, viewport }, b: { ...capB, viewport } });
					record.pairId = id;
					record.engines = [engineA, engineB];
					record.viewport = viewport.name;
					// DOM geometry comparison (both captures succeeded).
					if (capA.geometry && capB.geometry) {
						const geometry = compareGeometry({ a: capA.geometry, b: capB.geometry });
						record.geometry = { matched: geometry.matched, deltas: geometry.deltas.slice(0, 40) };
						record.geometryDefects = geometry.defectDeltas.length;
						if (geometry.defectDeltas.length > 0 && record.status === COMPARISON_STATUS.PASSED) {
							record.status = COMPARISON_STATUS.FAILED;
							record.reason = `${geometry.defectDeltas.length} geometry delta(s) beyond the ${GEOMETRY_RULES.defectDelta}px defect threshold (tolerance ±${GEOMETRY_RULES.tolerance}px)`;
						}
					}
					// Persist both screenshots as evidence on FAILED pairs.
					if (saveEvidence && artifactStore && session && record.status === COMPARISON_STATUS.FAILED) {
						try {
							const refA = artifactStore.save(session, { type: 'screenshot', fileName: `${id}-${engineA}.png`, bytes: capA.bytes, label: `${id} ${engineA} ${viewport.name}`, checkId: id, url });
							const refB = artifactStore.save(session, { type: 'screenshot', fileName: `${id}-${engineB}.png`, bytes: capB.bytes, label: `${id} ${engineB} ${viewport.name}`, checkId: id, url });
							record.evidenceRefs = [
								{ type: 'screenshot', id: refA?.artifactId ?? null, ref: `${id}-${engineA}.png`, matchedOn: [id] },
								{ type: 'screenshot', id: refB?.artifactId ?? null, ref: `${id}-${engineB}.png`, matchedOn: [id] }
							];
						} catch (error) {
							record.evidenceError = String(error?.message ?? error).slice(0, 200);
						}
					}
				}
				records.push(record);
				onPair(record);
			}
		}
	}

	return {
		url,
		engines,
		viewports: viewports.map(viewport => viewport.name),
		engineStatuses,
		pairs: records,
		totals: {
			pairs: records.length,
			passed: records.filter(record => record.status === COMPARISON_STATUS.PASSED).length,
			failed: records.filter(record => record.status === COMPARISON_STATUS.FAILED).length,
			blocked: records.filter(record => record.status === COMPARISON_STATUS.BLOCKED).length
		}
	};
}

function sideUnavailable(engine, engineStatuses, capture) {
	const status = engineStatuses.find(item => item.engine === engine);
	if (status && !status.available) return `${engine}: ${status.reason}`;
	return `${engine}: capture did not complete`;
}

/** Build a candidate (finding) for a FAILED pair — used by the wiring layer. */
export function visualComparisonFinding(record) {
	const band = classifyDiff(record.diffRatio ?? 0);
	const severity = record.geometryDefects > 0 ? 'high' : (band.severity ?? 'low');
	return candidate({
		detector: 'visual.cross_browser_diff',
		category: 'visual',
		severity,
		confidence: 0.85,
		title: `Cross-browser layout difference (${record.engines.join(' vs ')}, ${record.viewport})`,
		url: record.url,
		expected: 'The page renders consistently across engines at this viewport.',
		actual: `Pixel diff ${(record.diffRatio * 100).toFixed(2)}%${record.geometryDefects ? `, ${record.geometryDefects} geometry delta(s) beyond threshold` : ''}.`,
		evidence: [record.evidenceRefs?.map(ref => ref.ref).join(', '), record.reason].filter(Boolean).join('\n') || undefined,
		steps: [`Render ${record.url} in ${record.engines.join(' and ')}`, `Compare screenshots at ${record.viewport}`],
		data: {
			pairId: record.pairId,
			module: 'Cross-Browser Visual Comparison',
			engines: record.engines,
			viewport: record.viewport,
			diffRatio: record.diffRatio,
			geometryDeltas: record.geometry?.deltas?.slice(0, 20) ?? []
		},
		evidenceRefs: record.evidenceRefs ?? []
	});
}
