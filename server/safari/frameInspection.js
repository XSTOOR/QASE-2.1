/**
 * Safari DOM Intelligence Engine — Phase 04 · Frame document inspection +
 * cross-origin handling (ticket #23654).
 *
 * Inspects the document structure inside ACCESSIBLE (same-origin,
 * non-sandboxed-out) iframe contexts via the frame-switching service, using
 * the Phase 03 extraction script executed IN the frame context. Each
 * accessible frame yields its own inspection result, connected to its parent
 * frame. Cross-origin/sandboxed/failed frames yield honest restriction
 * records — content is NEVER accessed through any bypass.
 *
 * Security rules (enforced):
 * - Never bypass the browser's same-origin policy. Never inject scripts into
 *   cross-origin frames. Never access closed shadow internals.
 * - Legitimate browser security restrictions are recorded as restrictions,
 *   NEVER classified as application bugs.
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

import { originClassificationOf, isSandboxed } from '../dom/frames.js';
import { safariResult } from './errors.js';

export const FRAME_ACCESS_STATUS = Object.freeze({
	ACCESSIBLE: 'accessible',
	CROSS_ORIGIN_RESTRICTED: 'cross-origin-restricted',
	SANDBOX_RESTRICTED: 'sandbox-restricted',
	LOAD_FAILED: 'load-failed',
	DETACHED: 'detached',
	INACCESSIBLE: 'inaccessible',
	INSPECTED: 'inspected',
	INSPECT_FAILED: 'inspect-failed',
});

const MAX_FRAMES = 300;

/**
 * Decides frame accessibility BEFORE any switch attempt — pure classification
 * from frame registry facts. Sandbox with allow-same-origin remains
 * potentially accessible (honest: classification says sandbox-restricted only
 * when the sandbox token set lacks allow-same-origin).
 */
export function classifyFrameAccess(frame) {
	const origin = frame?.originClassification ?? 'unknown';
	const sandboxed = frame?.sandboxed === true;
	const tokens = String(frame?.attributes?.sandbox ?? '').split(/\s+/).filter(Boolean);
	const sameOriginAllowed = !sandboxed || tokens.includes('allow-same-origin');
	if (frame?.detached === true || frame?.visibility === 'detached') {
		return { status: FRAME_ACCESS_STATUS.DETACHED, reason: 'frame detached before inspection' };
	}
	if (frame?.loadingStatus === 'load-failed') {
		return { status: FRAME_ACCESS_STATUS.LOAD_FAILED, reason: 'frame document failed to load' };
	}
	if (origin === 'cross-origin') {
		return { status: FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED, reason: 'browser security restriction: cross-origin document content is not accessible' };
	}
	if (sandboxed && !sameOriginAllowed) {
		return { status: FRAME_ACCESS_STATUS.SANDBOX_RESTRICTED, reason: 'sandbox restrictions deny same-origin access to the frame document' };
	}
	if (origin === 'unknown') {
		return { status: FRAME_ACCESS_STATUS.INACCESSIBLE, reason: 'frame origin could not be determined (no src observed)' };
	}
	return { status: FRAME_ACCESS_STATUS.ACCESSIBLE, reason: null };
}

/**
 * Inspects one frame document through the frame-switching service.
 * `operation` runs in the frame context (caller supplies the Phase 03
 * extraction execution). Availability is classified BEFORE the switch so a
 * cross-origin frame never even attempts a content access.
 *
 * @returns per-frame result record { frameId, accessStatus, reason, elements?, title?, url?, counts, timestamps }
 */
export async function inspectFrameDocument({ frame, switching, extract, now = () => new Date().toISOString() } = {}) {
	if (!frame) throw new TypeError('inspectFrameDocument requires a frame record');
	if (!switching) throw new TypeError('inspectFrameDocument requires a frame-switching service');
	if (typeof extract !== 'function') throw new TypeError('inspectFrameDocument requires an extract operation');
	const startedAt = now();
	const access = classifyFrameAccess(frame);
	if (access.status !== FRAME_ACCESS_STATUS.ACCESSIBLE) {
		return {
			frameId: frame.frameId,
			frameKey: frame.frameKey,
			parentFrameKey: frame.parentFrameKey ?? null,
			accessStatus: access.status,
			reason: access.reason,
			restriction: access.status === FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED
				|| access.status === FRAME_ACCESS_STATUS.SANDBOX_RESTRICTED,
			startedAt,
			finishedAt: now(),
			elements: null,
			documentUrl: null,
			documentTitle: null,
			elementCount: 0
		};
	}
	const result = await switching.runWithFrame(frame.frameKey, extract, {
		revalidate: typeof frame.stillPresent === 'function' ? frame.stillPresent : undefined
	});
	if (result && result.ok !== true) {
		return {
			frameId: frame.frameId,
			frameKey: frame.frameKey,
			parentFrameKey: frame.parentFrameKey ?? null,
			accessStatus: FRAME_ACCESS_STATUS.INSPECT_FAILED,
			reason: result.reason ?? 'frame inspection failed',
			restriction: false,
			startedAt,
			finishedAt: now(),
			elements: null,
			documentUrl: null,
			documentTitle: null,
			elementCount: 0
		};
	}
	const payload = result?.data ?? result;
	return {
		frameId: frame.frameId,
		frameKey: frame.frameKey,
		parentFrameKey: frame.parentFrameKey ?? null,
		accessStatus: FRAME_ACCESS_STATUS.INSPECTED,
		reason: null,
		restriction: false,
		startedAt,
		finishedAt: now(),
		elements: payload?.records ?? [],
		restrictions: payload?.restrictions ?? [],
		documentUrl: payload?.documentUrl ?? frame.attributes?.src ?? null,
		documentTitle: payload?.documentTitle ?? null,
		elementCount: Array.isArray(payload?.records) ? payload.records.length : 0
	};
}

/**
 * Inspects every frame in registry order (bounded). Per-frame failure
 * isolation: one failure never stops the others. Nested frames found inside
 * inspection payloads are reported (their own entries come from the registry
 * snapshot).
 *
 * @returns { frames: results[], summary, restrictions }
 */
export async function inspectAllFrameDocuments({ frames, switching, extractFor, now = () => new Date().toISOString() } = {}) {
	if (!Array.isArray(frames)) throw new TypeError('inspectAllFrameDocuments requires a frames array');
	const results = [];
	const bounded = frames.slice(0, MAX_FRAMES);
	for (const frame of bounded) {
		// Cross-origin check FIRST — never attempt to inspect what the browser
		// restricts (no script injection into cross-origin frames).
		const extract = typeof extractFor === 'function' ? extractFor(frame) : null;
		if (!extract && classifyFrameAccess(frame).status === FRAME_ACCESS_STATUS.ACCESSIBLE) {
			results.push({
				frameId: frame.frameId,
				frameKey: frame.frameKey,
				accessStatus: FRAME_ACCESS_STATUS.INSPECT_FAILED,
				reason: 'no extract operation supplied for an accessible frame',
				startedAt: now(), finishedAt: now(),
				elements: null, elementCount: 0
			});
			continue;
		}
		const record = await inspectFrameDocument({ frame, switching, extract, now });
		results.push(record);
	}
	const summary = summarizeFrameInspection(results);
	return { frames: results, summary };
}

/**
 * Honest summary + restriction ledger for inaccessible frames.
 */
export function summarizeFrameInspection(results) {
	const counts = {
		total: results.length,
		inspected: 0,
		crossOriginRestricted: 0,
		sandboxRestricted: 0,
		loadFailed: 0,
		detached: 0,
		inspectFailed: 0,
		elementTotal: 0
	};
	const restrictions = [];
	for (const result of results) {
		if (result.accessStatus === FRAME_ACCESS_STATUS.INSPECTED) {
			counts.inspected += 1;
			counts.elementTotal += result.elementCount ?? 0;
		} else if (result.accessStatus === FRAME_ACCESS_STATUS.INSPECT_FAILED) counts.inspectFailed += 1;
		else if (result.accessStatus === FRAME_ACCESS_STATUS.CROSS_ORIGIN_RESTRICTED) counts.crossOriginRestricted += 1;
		else if (result.accessStatus === FRAME_ACCESS_STATUS.SANDBOX_RESTRICTED) counts.sandboxRestricted += 1;
		else if (result.accessStatus === FRAME_ACCESS_STATUS.LOAD_FAILED) counts.loadFailed += 1;
		else if (result.accessStatus === FRAME_ACCESS_STATUS.DETACHED) counts.detached += 1;
		if (result.restriction) {
			restrictions.push({
				frameId: result.frameId,
				frameKey: result.frameKey,
				reason: result.reason,
				timestamp: result.finishedAt,
				classification: 'browser-security-restriction'
			});
		}
	}
	return { counts, restrictions };
}
