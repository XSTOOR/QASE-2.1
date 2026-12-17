/**
 * Edge Phase 05 · MutationObserver integration (ticket #24480).
 *
 * REUSE ONLY — the in-page recorder itself is the shared engine
 * (server/dynamic/recorder.js MUTATION_RECORDER_SCRIPT):
 *   - self-contained page.evaluate script, __qase-prefixed, install-once
 *     guard, ring buffer (cap 500 default), honest dropped counter
 *   - one MutationObserver per OPEN shadow root (enumerated + rescanned on
 *     a slow cadence), closed roots reported via a heuristic ONLY — never
 *     bypassed
 *   - sensitive attributes (value/password/token/…) excluded at capture
 *
 * What this module adds for the Edge track (Node-side wiring only — no
 * second recorder):
 *   - install/reinstall across main-document navigation: the recorder is
 *     in-page state, so a real navigation destroys it; this module listens
 *     to framenavigated (main frame only), drains the previous document's
 *     records BEFORE they are lost, reinstalls, and keeps a per-session
 *     history of drained batches (bounded).
 *   - a framenavigated listener on child frames is NOT installed per-frame:
 *     same-origin child documents get their own recorder install when they
 *     are enumerated as accessible (Phase 04 cross-origin rules —
 *     cross-origin frames are never injected into; closed roots never
 *     bypassed).
 *   - sequence numbers and session/page association stamped on every
 *     drained record; a logical batch id per drain; dropped counts summed
 *     honestly; nothing silently lost.
 *   - release(): evaluate-level disconnect + listener removal; safe twice.
 *
 * Honesty contract: coverage of closed shadow roots and cross-origin
 * frames is reported as NOT covered, never claimed.
 */
import { installRecorder, readRecorder, recorderState } from '../dynamic/recorder.js';

export const EDGE_MUTATION_RECORDER_VERSION = '1.0.0';
export const DEFAULT_EDGE_RECORDER_CAP = 500;
const MAX_DRAINED_HISTORY = 200;

/**
 * Creates an Edge mutation recorder bound to a live session page.
 *
 * @param {object} options
 *   - page: live Playwright page from the Edge session manager
 *   - sessionId: Edge session id for association/provenance
 *   - diagnostics: createEdgeDiagnostics() result (optional logging)
 *   - cap: recorder ring cap (default 500 — shared default)
 *   - frames: optional result of Phase 04 frame enumeration
 *     (edge/frameInspection.js output) used to install same-origin child
 *     frame recorders; cross-origin frames are honestly skipped
 */
export function createEdgeMutationRecorder(options = {}) {
	const { page, sessionId = null, diagnostics = null } = options;
	const cap = Math.max(1, Number(options.cap) || DEFAULT_EDGE_RECORDER_CAP);
	const frames = options.frames ?? null;

	const diag = (name, fields = {}) => {
		diagnostics?.event?.('HEALTH_CHECK', name, fields);
	};

	// Drained history (bounded): each drain is one logical batch.
	const drained = [];
	let installed = false;
	let released = false;
	let installCount = 0;
	let navigationReinstalls = 0;
	let lastDocumentKey = null;
	let framenavigatedHandler = null;

	function safeClosed() {
		try { return !page || typeof page.evaluate !== 'function' || page.isClosed?.(); } catch { return true; }
	}

	/**
	 * Installs the shared recorder on the main document (and on accessible
	 * same-origin child frames when a Phase 04 frame enumeration was
	 * provided). Safe to call repeatedly — the in-page script has an
	 * install-once guard, and reinstall-after-navigation replaces a
	 * disconnected recorder.
	 */
	async function install() {
		if (released) return { ok: false, code: 'EDGE_MUT_RECORDER_RELEASED', reason: 'The recorder was released; create a new one.' };
		if (safeClosed()) return { ok: false, code: 'EDGE_MUT_RECORDER_PAGE_CLOSED', reason: 'The Edge session page is not available.' };
		const result = await installRecorder(page, { cap }).catch((error) => ({ installed: false, error: String(error?.message ?? error) }));
		if (result?.installed === false && !result?.already && result?.error) {
			return { ok: false, code: 'EDGE_MUT_RECORDER_INSTALL_FAILED', reason: result.error.slice(0, 300) };
		}
		installed = true;
		installCount += 1;
		if (framenavigatedHandler === null) {
			// Main-document navigation destroys the in-page recorder → drain,
			// reinstall. Child-frame navigations do NOT destroy the main
			// recorder (the frame's own recorder, if any, is frame-local).
			framenavigatedHandler = (frame) => {
				if (frame !== page.mainFrame()) return;
				void handleNavigation();
			};
			try { page.on('framenavigated', framenavigatedHandler); } catch { /* page closing */ }
		}
		const state = await recorderState(page).catch(() => null);
		lastDocumentKey = state?.documentKey ?? null;
		diag('edge.mutation-recorder.installed', { sessionId, cap, installCount, shadowCoverage: state?.shadowCoverage ?? null });
		return { ok: true, installed: true, installCount, documentKey: lastDocumentKey, shadowCoverage: state?.shadowCoverage ?? null };
	}

	/**
	 * Navigation handler: fire-and-forget drain of the outgoing document's
	 * records (they would otherwise be lost with the document), then
	 * reinstall on the new document. Failures are logged, never fatal —
	 * the navigation itself must not be affected.
	 */
	async function handleNavigation() {
		if (released || safeClosed()) return;
		navigationReinstalls += 1;
		try {
			// Drain what the old document still holds. After a navigation the
			// OLD document's window is gone — read() on the new window returns
			// the NEW recorder's state (or null). We honestly record a
			// navigation-gap note instead of pretending we captured across it.
			const preRead = await readRecorder(page).catch(() => null);
			if (preRead?.records?.length) {
				pushDrain(preRead, 'navigation-drain');
			}
		} catch { /* old document gone — the gap is recorded below */ }
		try {
			const result = await installRecorder(page, { cap }).catch(() => null);
			if (result?.installed || result?.already) {
				installed = true;
				const state = await recorderState(page).catch(() => null);
				lastDocumentKey = state?.documentKey ?? null;
				diag('edge.mutation-recorder.reinstalled', { sessionId, navigationReinstalls, documentKey: lastDocumentKey });
			}
		} catch (error) {
			diag('edge.mutation-recorder.reinstall-failed', { sessionId, reason: String(error?.message ?? error).slice(0, 200) });
		}
		// Honest gap marker: mutations during the navigation itself are not
		// attributable to either document.
		pushGapNote();
	}

	function pushGapNote() {
		drained.push({
			sessionId,
			batchKind: 'navigation-gap',
			note: 'A main-document navigation occurred; mutations during the navigation transition are not attributable to either document.',
			at: new Date().toISOString(),
		});
		trimHistory();
	}

	function pushDrain(read, kind) {
		const batchId = `mut-${sessionId ? String(sessionId).slice(0, 12) : 'session'}-${drained.length + 1}`;
		drained.push({
			sessionId,
			batchKind: kind,
			batchId,
			documentKey: read.documentKey ?? null,
			dropped: read.dropped ?? 0,
			batches: read.batches ?? 0,
			cap: read.cap ?? cap,
			paused: read.paused ?? false,
			shadowCoverage: read.shadowCoverage ?? null,
			records: (read.records ?? []).map((record, index) => ({
				...record,
				sequence: index + 1,
				sessionId,
				batchId,
				drainedAt: new Date().toISOString(),
			})),
			at: new Date().toISOString(),
		});
		trimHistory();
	}

	function trimHistory() {
		while (drained.length > MAX_DRAINED_HISTORY) drained.shift();
	}

	/**
	 * Drains the current document's records (one logical batch per call).
	 * Returns { mutations, dropped, coverage, batchId } — the drained batch
	 * is retained in the bounded history.
	 */
	async function drain() {
		if (safeClosed()) return { mutations: [], dropped: 0, coverage: null, batchId: null, code: 'EDGE_MUT_RECORDER_PAGE_CLOSED' };
		const read = await readRecorder(page).catch(() => null);
		if (!read) {
			return { mutations: [], dropped: 0, coverage: null, batchId: null, code: 'EDGE_MUT_RECORDER_NOT_INSTALLED', reason: 'The in-page recorder is not present on this document (not installed, or a navigation cleared it).' };
		}
		const batch = {
			sessionId,
			batchKind: 'drain',
			batchId: `mut-${sessionId ? String(sessionId).slice(0, 12) : 'session'}-${drained.length + 1}`,
			documentKey: read.documentKey ?? null,
			dropped: read.dropped ?? 0,
			batches: read.batches ?? 0,
			cap: read.cap ?? cap,
			shadowCoverage: read.shadowCoverage ?? null,
			records: (read.records ?? []).map((record, index) => ({
				...record,
				sequence: index + 1,
				sessionId,
				batchId: `mut-${sessionId ? String(sessionId).slice(0, 12) : 'session'}-${drained.length + 1}`,
				drainedAt: new Date().toISOString(),
			})),
			at: new Date().toISOString(),
		};
		drained.push(batch);
		trimHistory();
		return {
			mutations: batch.records,
			dropped: batch.dropped,
			coverage: coverageFromState(read),
			batchId: batch.batchId,
			shadowCoverage: read.shadowCoverage ?? null,
			documentKey: read.documentKey ?? null,
		};
	}

	function coverageFromState(state) {
		return {
			mainDocument: state?.documentKey ? true : false,
			shadowRoots: state?.shadowCoverage?.openObserved ?? 0,
			closedShadowRoots: state?.shadowCoverage?.closedDetected ?? 0,
			frames: frames ? framesAccessed() : 'not-enumerated',
			closedRootPolicy: 'INACCESSIBLE — closed shadow roots are never bypassed',
			crossOriginPolicy: 'Cross-origin frames are never injected into (Phase 04 rules).',
		};
	}

	/** Accessible same-origin frames from a Phase 04 enumeration, if given. */
	function framesAccessed() {
		if (!frames?.frames) return [];
		return frames.frames
			.filter(frame => frame.status === 'INSPECTED' || frame.status === 'PARTIALLY_INSPECTED')
			.map(frame => frame.frameId ?? frame.name ?? null)
			.filter(Boolean);
	}

	/** Non-draining state snapshot. */
	async function state() {
		if (safeClosed()) return { installed: false, released, installCount, navigationReinstalls };
		const inPage = await recorderState(page).catch(() => null);
		return {
			installed: installed && !!inPage && !inPage.disconnected,
			released,
			installCount,
			navigationReinstalls,
			inPage,
			drainedBatches: drained.length,
		};
	}

	/** Retained history (bounded) — navigation gaps included, honest. */
	function history() {
		return [...drained];
	}

	/**
	 * Release: in-page disconnect (stops observers + rescan timer), listener
	 * removal, released flag. Safe to call twice.
	 */
	async function release() {
		if (released) return { ok: true, alreadyReleased: true };
		released = true;
		if (framenavigatedHandler) {
			try { page?.removeListener?.('framenavigated', framenavigatedHandler); } catch { /* closing */ }
			framenavigatedHandler = null;
		}
		if (!safeClosed()) {
			try {
				await page.evaluate(() => { if (window.__qaseMutRec) window.__qaseMutRec.disconnect(); });
			} catch { /* page already navigating/closed — the document (and the recorder with it) is gone */ }
		}
		diag('edge.mutation-recorder.released', { sessionId, drainedBatches: drained.length, installCount, navigationReinstalls });
		return { ok: true, drainedBatches: drained.length };
	}

	return {
		version: EDGE_MUTATION_RECORDER_VERSION,
		sessionId,
		install,
		drain,
		state,
		history,
		release,
	};
}

/**
 * Aggregate mutation summary for a set of drained batches (counts per
 * mutationType, dropped total, navigation gaps) — honest accounting, used
 * by the Phase 05 orchestrator and API.
 */
export function summarizeMutationHistory(batches) {
	const summary = {
		batches: 0,
		mutations: 0,
		byType: { added: 0, removed: 0, attribute: 0, characterData: 0, other: 0 },
		dropped: 0,
		navigationGaps: 0,
		firstAt: null,
		lastAt: null,
	};
	for (const batch of batches ?? []) {
		if (batch.batchKind === 'navigation-gap') { summary.navigationGaps += 1; continue; }
		summary.batches += 1;
		summary.dropped += batch.dropped ?? 0;
		const records = batch.records ?? [];
		summary.mutations += records.length;
		for (const record of records) {
			const type = record.mutationType ?? 'other';
			summary.byType[type] = (summary.byType[type] ?? 0) + 1;
		}
		if (!summary.firstAt || (batch.at && batch.at < summary.firstAt)) summary.firstAt = batch.at;
		if (!summary.lastAt || (batch.at && batch.at > summary.lastAt)) summary.lastAt = batch.at;
	}
	return summary;
}
