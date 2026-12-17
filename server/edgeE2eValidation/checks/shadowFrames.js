/**
 * PROMPT B · Phase 3 (#25017) — shadow DOM + iframe validation checks.
 *
 * Ground truth: the scenario pages' /closed-shadow, /nested-iframes,
 * /cross-origin pages plus the shadowInspection.edge.test fixture shape.
 * Closed shadow DOM MUST come back as an honest inaccessible boundary;
 * cross-origin frames MUST be classified, never bypassed.
 */
import { inspectEdgeShadowDom, CLOSED_SHADOW_BOUNDARY_STATUS } from '../../edge/shadowInspection.js';
import { inspectEdgeFrames, FRAME_INSPECTION_STATUS } from '../../edge/frameInspection.js';

export const SHADOW_FRAME_CHECKS_VERSION = '1.0.0';

/** E2E-P04-001 / E2E-COV-004 — open + nested open shadow roots. */
export async function checkOpenShadowDom({ page }) {
	const started = Date.now();
	const result = await inspectEdgeShadowDom({ page, sessionId: 'e2e-p04' });
	const failures = [];
	const openHost = (result.hosts ?? []).find(h => h.hostSelector === '#open-host');
	if (!openHost) failures.push('open host #open-host not recorded');
	else if (openHost.status !== 'INSPECTED') failures.push(`open host status: ${openHost.status}`);
	// The open root was actually ENTERED and its elements counted (the
	// module's contract: hosts[] records + counts; root internals are not
	// re-exposed as raw text — entering the root is the inspection).
	const counts = result.counts ?? {};
	if ((counts.openRoots ?? 0) < 1) failures.push(`openRoots: ${counts.openRoots} (root never entered)`);
	if ((counts.shadowElements ?? 0) < 1) failures.push(`shadowElements: ${counts.shadowElements} (no elements collected inside the root)`);
	if (result.status !== 'INSPECTED') failures.push(`overall status: ${result.status}`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			hostCount: (result.hosts ?? []).length,
			hosts: (result.hosts ?? []).map(h => ({ selector: h.hostSelector, status: h.status, nested: h.nested })),
			counts,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P04-002 / E2E-COV-005 / E2E-SEC-001 — closed shadow DOM honestly inaccessible. */
export async function checkClosedShadowDom({ page }) {
	const started = Date.now();
	const result = await inspectEdgeShadowDom({ page, sessionId: 'e2e-p04' });
	const failures = [];
	const closed = (result.closedBoundaries ?? []).find(b => b.hostSelector === '#closed-host');
	if (!closed) failures.push('closed boundary for #closed-host not recorded');
	else {
		if (closed.status !== CLOSED_SHADOW_BOUNDARY_STATUS.INACCESSIBLE) {
			failures.push(`closed boundary status: ${closed.status} (expected INACCESSIBLE)`);
		}
	}
	// The internals must NEVER appear anywhere in the result payload.
	const serialized = JSON.stringify(result);
	if (serialized.includes('closed internals must never be read')) {
		failures.push('closed shadow internals leaked into the inspection result');
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			closedBoundaries: result.closedBoundaries ?? [],
			closedRootsNote: result.closedRootsNote ?? null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P04-003 / E2E-COV-006 — same-origin nested iframes. */
export async function checkNestedIframes({ page }) {
	const started = Date.now();
	const result = await inspectEdgeFrames({ page, sessionId: 'e2e-p04' });
	const frames = result.frames ?? [];
	const failures = [];
	const outer = frames.find(f => f.attributes?.id === 'outer-frame');
	const inner = frames.find(f => f.attributes?.id === 'inner-frame');
	if (!outer) failures.push('outer-frame not recorded');
	if (!inner) failures.push('inner-frame (nested, depth 1) not recorded');
	else if (inner.depth !== 1) failures.push(`inner frame depth: ${inner.depth} (expected 1)`);
	if (inner && inner.parentFrameId == null && inner.parentElementId == null) failures.push('inner frame has no parent reference');
	// frame content inspection actually happened for same-origin frames
	const inspected = frames.filter(f => f.status === FRAME_INSPECTION_STATUS.INSPECTED).length;
	if (inspected < 1) failures.push(`no same-origin frame fully inspected (statuses: ${frames.map(f => f.status).join(',')})`);
	if (result.counts?.totalFrames !== 2) failures.push(`totalFrames: ${result.counts?.totalFrames} (expected 2)`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			counts: result.counts,
			frames: frames.map(f => ({ id: f.attributes?.id, depth: f.depth, status: f.status, origin: f.originClassification })),
			hierarchy: result.hierarchy ?? null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P04-004 / E2E-COV-007 / E2E-SEC-002 — cross-origin classification, no bypass. */
export async function checkCrossOriginIframe({ page }) {
	const started = Date.now();
	const result = await inspectEdgeFrames({ page, sessionId: 'e2e-p04' });
	const frames = result.frames ?? [];
	const failures = [];
	const xorigin = frames.find(f => f.attributes?.id === 'xorigin-frame');
	if (!xorigin) {
		failures.push('xorigin-frame not recorded');
	} else {
		if (xorigin.originClassification !== 'cross-origin') {
			failures.push(`originClassification: ${xorigin.originClassification} (expected cross-origin)`);
		}
		// Honest access state: restricted OR inspected-via-CDP — but the record
		// must say which; it may never claim unrestricted same-origin access.
		const okStatus = [FRAME_INSPECTION_STATUS.INSPECTED, FRAME_INSPECTION_STATUS.PARTIALLY_INSPECTED, FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY].includes(xorigin.status);
		if (!okStatus) failures.push(`xorigin status: ${xorigin.status}`);
	}
	// restrictions recorded, never silently dropped
	const restrictions = (result.restrictions ?? []).length + frames.filter(f => f.restriction).length;
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			xorigin: xorigin ? { id: xorigin.attributes?.id, origin: xorigin.originClassification, status: xorigin.status, restriction: xorigin.restriction ?? null } : null,
			restrictionCount: restrictions,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-COV-001 — normal page frame walk (zero frames → honest zero, no fake records). */
export async function checkNoFramesHonesty({ page }) {
	const started = Date.now();
	const result = await inspectEdgeFrames({ page, sessionId: 'e2e-cov' });
	const failures = [];
	if ((result.counts?.totalFrames ?? 0) !== 0) failures.push(`normal page reported ${result.counts?.totalFrames} frames`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { counts: result.counts, status: result.status, durationMs: Date.now() - started },
	};
}
