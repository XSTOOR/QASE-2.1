/**
 * Layout stability scoring (SF6, #23278) and monitoring error handling.
 *
 * Layout stability: the WebKit capability probe showed the Layout
 * Instability API is NOT exposed (layoutShiftEntry false), so stability is
 * computed from REAL geometry samples — measured rect deltas between passes
 * for the same elements — and reported as an honest approximation with
 * method: 'geometry-approximation', NEVER as official CLS. When the
 * PerformanceObserver layout-shift path IS available (Chromium), the
 * existing layoutShift.js module already provides official entries and this
 * module simply reports the official path as available and defers.
 *
 * MonitoringErrorHandler: every passive monitor callback is wrapped so a
 * thrown error in one observer (page.evaluate, recorder, network probe)
 * CANNOT crash the whole dynamic cycle; the error is recorded, the monitor
 * is marked failed, and the cycle continues with honest coverage notes.
 */
export const DEFAULT_STABILITY_LIMITS = Object.freeze({
	/** Max elements sampled per pass. */
	maxElements: 40,
	/** Consecutive quiet passes (no move > threshold) considered stable. */
	quietPasses: 2,
	/** Move threshold (px, L1) below which an element is considered still. */
	movePx: 4,
	/** Max sampling passes (bounded). */
	maxPasses: 6,
	/** Delay between passes. */
	passIntervalMs: 300,
});

export const STABILITY_STATUSES = Object.freeze({
	STABLE: 'stable',
	STABILIZING: 'stabilizing',
	UNSTABLE: 'unstable',
	SKIPPED: 'skipped',
	OFFICIAL_SUPPORTED: 'official-supported',
});

/**
 * Pure: compute stability from sampled geometry arrays.
 * samples: Array of Maps (selector → {x,y,width,height}) or plain objects
 * keyed by selector. Only elements present in ALL passes are compared —
 * elements appearing/vanishing are mutation findings, not shift.
 */
export function computeStability(samples, limits = DEFAULT_STABILITY_LIMITS) {
	if (!Array.isArray(samples) || samples.length < 2) {
		return { status: STABILITY_STATUSES.SKIPPED, reason: 'Not enough geometry samples.', quietRuns: 0, movers: [], method: 'geometry-approximation' };
	}
	const first = samples[0];
	const last = samples[samples.length - 1];
	const movers = [];
	for (const key of Object.keys(first)) {
		const a = first[key];
		const b = last[key];
		if (!b) continue; // vanished: mutation territory, not stability
		const dx = Math.abs((a.x ?? 0) - (b.x ?? 0));
		const dy = Math.abs((a.y ?? 0) - (b.y ?? 0));
		const move = dx + dy;
		if (move > limits.movePx) {
			movers.push({ selector: key, movePx: Math.round(move), from: { x: a.x, y: a.y }, to: { x: b.x, y: b.y } });
		}
	}
	// Quiet-run analysis: count consecutive trailing passes with zero movers.
	let quietRuns = 0;
	for (let i = samples.length - 1; i > 0; i -= 1) {
		let moved = false;
		for (const key of Object.keys(samples[i - 1])) {
			const a = samples[i - 1][key];
			const b = samples[i][key];
			if (!b) continue;
			const move = Math.abs((a.x ?? 0) - (b.x ?? 0)) + Math.abs((a.y ?? 0) - (b.y ?? 0));
			if (move > limits.movePx) { moved = true; break; }
		}
		if (moved) break;
		quietRuns += 1;
	}
	const status = movers.length === 0
		? STABILITY_STATUSES.STABLE
		: (quietRuns >= limits.quietPasses ? STABILITY_STATUSES.STABLE : STABILITY_STATUSES.UNSTABLE);
	return {
		status,
		reason: movers.length === 0
			? `No element moved more than ${limits.movePx}px across ${samples.length} passes.`
			: `${movers.length} element(s) moved more than ${limits.movePx}px; last ${quietRuns} quiet pass(es).`,
		quietRuns,
		movers: movers.slice(0, 20),
		method: 'geometry-approximation',
		note: 'Approximate stability from measured geometry deltas. Not official CLS; the Layout Instability API is not exposed on this engine.',
	};
}

/**
 * Read one bounded geometry sample from the live page.
 * Stable selectors only (id/testid/tag[role]) — never generated classes.
 */
export async function readGeometrySample(page, limits = DEFAULT_STABILITY_LIMITS) {
	return page.evaluate(({ max }) => {
		const out = {};
		let seen = 0;
		for (const el of document.querySelectorAll('body *')) {
			if (seen >= max) break;
			const rect = el.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			const id = el.id ? '#' + el.id : (el.getAttribute('data-testid') ? '[data-testid="' + el.getAttribute('data-testid') + '"]' : null);
			if (!id) continue;
			seen += 1;
			out[id] = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
		}
		return out;
	}, { max: limits.maxElements }).catch(() => null);
}

/**
 * Sampling loop: bounded passes with the quiet-run contract. An UNSTABLE
 * verdict is an observation feeding layout analysis, never auto-filed as a
 * confirmed bug (Phase 09's classification handles that with evidence).
 */
export async function measureLayoutStability({ page, options = {}, officialAvailable = false } = {}) {
	const limits = { ...DEFAULT_STABILITY_LIMITS, ...options };
	const report = {
		status: null,
		reason: null,
		method: officialAvailable ? 'official-cls' : 'geometry-approximation',
		officialAvailable,
		samples: 0,
		limits,
	};
	if (officialAvailable) {
		// Chromium path: layoutShift.js already observes official entries.
		report.status = STABILITY_STATUSES.OFFICIAL_SUPPORTED;
		report.reason = 'Layout Instability API available — official entries handled by the existing layoutShift module; this sampler defers.';
		return report;
	}
	if (!page || page.isClosed?.()) {
		report.status = STABILITY_STATUSES.SKIPPED;
		report.reason = 'No live page for stability sampling.';
		return report;
	}
	const samples = [];
	for (let pass = 0; pass < limits.maxPasses; pass += 1) {
		const sample = await readGeometrySample(page, limits);
		if (!sample) break;
		samples.push(sample);
		if (pass < limits.maxPasses - 1) {
			await new Promise(resolve => setTimeout(resolve, limits.passIntervalMs));
		}
	}
	report.samples = samples.length;
	if (samples.length < 2) {
		report.status = STABILITY_STATUSES.SKIPPED;
		report.reason = 'Could not collect at least two geometry samples.';
		return report;
	}
	const verdict = computeStability(samples, limits);
	Object.assign(report, verdict);
	return report;
}

/**
 * MonitoringErrorHandler — wraps a monitor callback so a throw in one
 * monitor never crashes the cycle. Returns a wrapped fn that records the
 * failure and returns null (monitors treat null as "no data, honest").
 */
export function monitorGuard(name, fn, { onError = null, maxErrors = 3 } = {}) {
	let errors = 0;
	return async (...args) => {
		if (errors >= maxErrors) return null;
		try {
			return await fn(...args);
		} catch (error) {
			errors += 1;
			const record = { monitor: name, message: String(error?.message ?? error), at: new Date().toISOString(), occurrences: errors };
			if (typeof onError === 'function') {
				try { onError(record); } catch { /* never rethrow from the guard */ }
			}
			if (errors >= maxErrors) {
				record.disabled = true;
				record.reason = `Monitor ${name} disabled after ${maxErrors} consecutive errors.`;
			}
			return null;
		}
	};
}
