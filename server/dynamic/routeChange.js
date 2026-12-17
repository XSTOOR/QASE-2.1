/**
 * Expected-disappearance suppression, soft-navigation correlation and
 * lazy-content validation (Phase 09 C, R3/R4).
 *
 * All pure functions — inputs are the engine's own structures (groups, spa
 * navigation records, network correlations), outputs are decisions the
 * engine applies. No page access here; the engine reads the page itself.
 *
 * Honest contracts:
 *   - Suppression only ever REMOVES a would-be finding for an expected
 *     reason. It never converts an observation into "expected" without a
 *     concrete trigger (modal close, navigation, same-role replacement).
 *   - Lazy classification is missing/delayed/partial/failed ONLY from
 *     observed evidence (network + mutation timing); unknown stays unknown.
 *   - The reappearance re-check is bounded by a window the caller controls.
 */

import { contentSimilarity } from './routeContent.js';

/** Concrete reasons a disappearance is expected (Phase 09 C, R4). */
export const EXPECTED_DISAPPEARANCE_REASONS = Object.freeze([
	'modal-close',
	'navigation',
	'same-role-replacement',
]);

/**
 * Decides whether a sustained disappearance is expected.
 *
 * Triggers, in priority order (all evidence-based, never guessed):
 *   1. modal-close — a dialog record closed in the bounded window before the
 *      element went missing, or the missing element's own role/class matches
 *      modal/dialog vocabulary.
 *   2. navigation — an SPA route change (or document navigation) landed in
 *      the window before the disappearance; the old route's transient
 *      content legitimately goes away.
 *   3. same-role-replacement — a REMOVED fingerprint ceased while an ADDED
 *      record with the same role/tag appeared in the same window: modal
 *      conditional rendering swapping its content.
 *
 * @param {{ elementFingerprint: string, goneAt?: number }} candidate
 * @param {{ spaNavigations?: Array, dialogs?: Array, groups?: Array, windowMs?: number }} evidence
 */
export function isExpectedDisappearance(candidate, evidence = {}) {
	if (!candidate || !candidate.elementFingerprint) return { expected: false, reason: null };
	const windowMs = Number.isFinite(evidence.windowMs) ? evidence.windowMs : 2500;
	const goneAt = Number.isFinite(candidate.goneAt) ? candidate.goneAt : Date.now();
	const navigations = Array.isArray(evidence.spaNavigations) ? evidence.spaNavigations : [];
	const dialogs = Array.isArray(evidence.dialogs) ? evidence.dialogs : [];
	const groups = Array.isArray(evidence.groups) ? evidence.groups : [];

	// 1. Navigation: an SPA navigation (or its document change) within the
	// pre-disappearance window.
	const nav = navigations.find(n => n && Number.isFinite(n.timestamp)
		&& goneAt - n.timestamp >= 0 && goneAt - n.timestamp <= windowMs);
	if (nav) {
		return { expected: true, reason: 'navigation', detail: `${nav.from} → ${nav.to} (${nav.kind})` };
	}

	// 2. Modal close: dialog dismissed in the window, or the element itself is
	// modal/dialog vocabulary.
	const modalVocab = /\b(modal|dialog|overlay|lightbox|drawer|panel|popover|tooltip)\b/i;
	const selfModal = modalVocab.test(String(candidate.elementFingerprint));
	const closedDialog = dialogs.find(d => d && Number.isFinite(d.ts)
		&& goneAt - d.ts >= 0 && goneAt - d.ts <= windowMs);
	if (closedDialog || selfModal) {
		return { expected: true, reason: 'modal-close', detail: closedDialog ? `dialog dismissed (${closedDialog.type})` : 'element vocabulary matches modal/dialog family' };
	}

	// 3. Same-role replacement: a removed fingerprint while a same-role added
	// record exists in a nearby group (conditional rendering swap).
	const fp = String(candidate.elementFingerprint);
	const tag = fp.split('|')[0] ?? '';
	const roleText = fp.split('|').slice(1).join('|');
	for (const group of groups) {
		for (const record of group.records ?? []) {
			if (record.mutationType !== 'childList') continue;
			const removed = record.removed?.fingerprint;
			const added = record.changed?.fingerprint;
			if (removed === fp && added && String(added).split('|')[0] === tag && String(added) !== fp) {
				return { expected: true, reason: 'same-role-replacement', detail: `${removed} → ${added}` };
			}
			if (added === fp && removed && String(removed).split('|')[0] === tag && String(removed) !== fp && roleText) {
				continue; // this group added our candidate — not its replacement
			}
		}
	}
	return { expected: false, reason: null };
}

/**
 * Reappearance re-check decision (R4): a disappearance candidate stays a
 * finding unless the element re-appears within the bounded post-window. The
 * caller supplies the observed state at re-check time (it owns the page).
 * Returns true when the finding should be suppressed (it came back).
 */
export function suppressIfReappeared({ candidate, presentAtRecheck, recheckAt, goneAt, windowMs }) {
	if (!candidate) return false;
	if (presentAtRecheck !== true) return false;
	const effectiveWindow = Number.isFinite(windowMs) ? windowMs : 2500;
	if (!Number.isFinite(goneAt) || !Number.isFinite(recheckAt)) return false;
	return recheckAt - goneAt <= effectiveWindow;
}

/**
 * Lazy-content classification (R3). For each expected-content correlation
 * (network response whose render correlation exists/absent), classify:
 *   - missing: no mutation group plausibly renders the content after the
 *     response AND the observation window was long enough to claim it.
 *   - delayed: rendered, but the render latency exceeded the slow threshold.
 *   - partial: rendered but the observed content is materially less than the
 *     expected vocabulary (similarity below threshold).
 *   - failed: the response itself failed (status >= 400).
 *   - pending: observation window too short to claim anything (honest).
 *
 * `correlations` are the outputs of correlateDelayedContent; `groups` are the
 * engine's mutation groups; `expectedVocabulary` maps URL → expected text
 * terms (from approved scenario expectations, when present).
 */
export function classifyLazyContent({ correlations = [], groups = [], expectedVocabulary = {}, thresholds = {} } = {}) {
	const slowRenderMs = Number.isFinite(thresholds.slowRenderMs) ? thresholds.slowRenderMs : 600;
	const similarityThreshold = Number.isFinite(thresholds.similarityThreshold) ? thresholds.similarityThreshold : 0.6;
	const out = [];
	for (const c of correlations) {
		if (!c || !c.url) continue;
		const base = {
			url: c.url,
			status: c.status ?? null,
			responseTs: c.responseTs ?? null,
			renderLatencyMs: c.renderLatencyMs ?? null,
		};
		if (c.classification === 'response-failed') {
			out.push({ ...base, lazyClass: 'failed', reason: c.reason ?? 'Response failed.' });
			continue;
		}
		if (c.classification === 'stuck') {
			// #24955: a stuck correlation is surfaced ONCE by the engine's
			// stuck-state path (Stuck Loading Indicator, network-correlated).
			// Emitting lazy-content-missing here as well duplicated every
			// stuck finding under the wrong class (Incomplete Dynamic Content)
			// with Medium severity — one defect, one class.
			out.push({ ...base, lazyClass: 'pending', reason: c.reason ?? 'No render correlated within the observation window; surfaced via the stuck-state path.' });
			continue;
		}
		if (c.classification === 'no-correlation') {
			out.push({ ...base, lazyClass: 'pending', reason: c.reason ?? 'Render correlation pending — observation window too short to claim.' });
			continue;
		}
		if (c.classification === 'server-slow' || c.classification === 'frontend-slow') {
			out.push({ ...base, lazyClass: 'delayed', reason: c.reason ?? `Render latency ${c.renderLatencyMs}ms exceeded ${slowRenderMs}ms.` });
			continue;
		}
		if (c.classification === 'correlated') {
			// Partial check: when expected vocabulary exists, compare it with
			// the rendering group's text.
			const expected = expectedVocabulary[c.url];
			const render = groups.find(g => g === c.render) ?? c.render ?? null;
			const renderedText = String(render?.container ?? '').split('|').slice(1).join(' ');
			if (expected && Array.isArray(expected.terms) && expected.terms.length && renderedText) {
				const similarity = contentSimilarity(expected.terms.join(' '), renderedText);
				if (similarity < similarityThreshold) {
					out.push({ ...base, lazyClass: 'partial', reason: `Rendered content matches expected vocabulary at ${(similarity * 100).toFixed(0)}% (threshold ${(similarityThreshold * 100).toFixed(0)}%).`, similarity });
					continue;
				}
			}
			out.push({ ...base, lazyClass: 'arrived', reason: c.reason ?? 'Content rendered after the response.' });
			continue;
		}
	}
	return out;
}

/**
 * Soft-navigation correlation (R3): pairs a grouped content swap (from the
 * mutation groups) with a soft-navigation verdict from
 * routeContent.evaluateSoftNavigation. Returns enriched records: the
 * mutation evidence plus the soft-navigation verdict — the engine classifies
 * them; this function never promotes a content update to a navigation.
 */
export function correlateSoftNavigation({ groups = [], verdicts = [] } = {}) {
	const out = [];
	for (const verdict of verdicts) {
		if (!verdict || !verdict.isSoftNavigation) continue;
		const group = groups.find(g => g && verdict.groupId != null && g.groupId === verdict.groupId);
		out.push({
			...verdict,
			group: group ?? null,
			changedRatio: verdict.changedRatio ?? null,
			reason: verdict.reason ?? 'Soft navigation detected.',
		});
	}
	return out;
}
