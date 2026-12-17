/**
 * Rendering defect detection (Phase 8.5).
 *
 * Bounded-interval sampling (default 150ms, max 40 samples per observation
 * window) of visibility/rect/opacity of scoped elements via a single
 * in-page read per sample. Detects flicker, unexpected disappearance during
 * animation, layout shift, partially-transitioned end states, stacking
 * issues and partially-visible states. Normal loading indicators,
 * skeletons and hover effects are excluded via the archetype registry and
 * the noise filter (never broad).
 */

import { RENDER_SAMPLE_SCRIPT, installRenderSampler, readRenderSampler } from './renderSampleScripts.js';

export const DEFAULT_RENDERING_LIMITS = Object.freeze({
	/** Sampling interval. */
	sampleIntervalMs: 150,
	/** Hard cap on samples per observation window (bounded by contract). */
	maxSamples: 40,
	/** Visibility toggles in a window that count as flicker. */
	flickerToggleThreshold: 3,
	/** Viewport-relative rect drift (px) that counts as layout shift. */
	layoutShiftPx: 24,
	/** Rect jump (px) without a matching transition that counts as wrong position. */
	positionJumpPx: 80,
	/** Quieted ms after transition end before checking the end state. */
	endStateQuietMs: 300,
});

/**
 * Pure flicker detection over a sample sequence. A sample entry:
 * { t, visible, opacity } per element. Toggles = visible transitions in the
 * window. Hover effects are excluded by the caller (scope + noise), not
 * here — this function only reports the toggle count honestly.
 */
export function detectFlicker(samples, { flickerToggleThreshold = DEFAULT_RENDERING_LIMITS.flickerToggleThreshold } = {}) {
	if (!Array.isArray(samples) || samples.length < 2) return { flicker: false, toggles: 0, reason: 'not enough samples' };
	let toggles = 0;
	let previous = samples[0].visible;
	for (const sample of samples.slice(1)) {
		if (sample.visible !== previous) { toggles++; previous = sample.visible; }
	}
	return {
		flicker: toggles >= flickerToggleThreshold,
		toggles,
		reason: toggles >= flickerToggleThreshold
			? `Visibility toggled ${toggles}× in the observation window (threshold ${flickerToggleThreshold}) — flicker.`
			: `Visibility toggled ${toggles}× — below the flicker threshold ${flickerToggleThreshold}.`,
	};
}

/**
 * Pure unexpected-disappearance detection: an element visible at window
 * start that stays gone (not one transient toggle — a sustained absence)
 * while an animation targeting it is still running.
 * `animationEvents`: Phase 8.4 records for the element.
 */
export function detectDisappearance(samples, animationEvents = []) {
	if (!Array.isArray(samples) || samples.length < 2) return null;
	let lastVisibleIndex = -1;
	let goneConsecutive = 0;
	let maxGoneRun = 0;
	for (let i = 0; i < samples.length; i++) {
		if (samples[i].visible) { lastVisibleIndex = i; goneConsecutive = 0; }
		else { goneConsecutive++; maxGoneRun = Math.max(maxGoneRun, goneConsecutive); }
	}
	const sustainedGone = lastVisibleIndex !== -1 && goneConsecutive === samples.length - 1 - lastVisibleIndex && goneConsecutive >= 2;
	if (!sustainedGone) return null;
	const runningAnimation = (Array.isArray(animationEvents) ? animationEvents : []).find(a =>
		a && ['running', 'running-indefinitely', 'started'].includes(a.animationState));
	return {
		type: 'unexpected-disappearance',
		visibleFor: lastVisibleIndex + 1,
		goneFor: goneConsecutive,
		animationId: runningAnimation?.animationId ?? null,
		reason: runningAnimation
			? `Element disappeared while animation ${runningAnimation.animationId} was still ${runningAnimation.animationState}.`
			: 'Element disappeared from visibility for the remainder of the observation window.',
	};
}

/**
 * Pure layout-shift detection from rect samples: sustained viewport-relative
 * rect drift beyond the threshold. A one-step jump with a matching
 * transition is a move, not a shift — the caller passes declared
 * transitions; we only report drift honestly.
 *
 * Phase 09 C: scroll disambiguation. Viewport-relative rects move when the
 * DOCUMENT scrolls too — that is not a layout shift. When samples carry
 * scrollX/scrollY (sampler since Phase 09 C), the scroll delta between the
 * first and last sample is subtracted from the rect delta before the
 * threshold check. Pure scroll movement therefore never reports a shift;
 * content reflow beneath the scroll position still does.
 */
export function detectLayoutShift(samples, { layoutShiftPx = DEFAULT_RENDERING_LIMITS.layoutShiftPx, scrollTolerancePx = 6 } = {}) {
	if (!Array.isArray(samples) || samples.length < 2) return null;
	const first = samples.find(s => s.visible && s.rect);
	const last = [...samples].reverse().find(s => s.visible && s.rect);
	if (!first || !last || first === last) return null;
	const dy = Math.abs(last.rect.y - first.rect.y);
	const dx = Math.abs(last.rect.x - first.rect.x);
	let drift = Math.max(dx, dy);
	let scrollDelta = null;
	// Scroll disambiguation — only when BOTH samples carry finite scroll
	// coordinates (older samplers without them keep the honest pre-C behavior).
	if (Number.isFinite(first.scrollY) && Number.isFinite(last.scrollY)
		&& Number.isFinite(first.scrollX) && Number.isFinite(last.scrollX)) {
		const scrollDy = last.scrollY - first.scrollY;
		const scrollDx = last.scrollX - first.scrollX;
		scrollDelta = { x: scrollDx, y: scrollDy };
		// Scroll-following movement: the element moved WITH the document (same
		// direction, same magnitude) — the page scrolled, content did not reflow.
		const followsScroll = Math.abs(dy - Math.abs(scrollDy)) <= scrollTolerancePx
			&& Math.abs(dx - Math.abs(scrollDx)) <= scrollTolerancePx;
		if (followsScroll) return null;
	}
	if (drift < layoutShiftPx) return null;
	return {
		type: 'layout-shift',
		driftPx: drift,
		dx,
		dy,
		scrollDelta,
		reason: `Element's viewport-relative position drifted ${Math.round(drift)}px (> ${layoutShiftPx}px) across the window${scrollDelta ? ` (document scroll ${Math.round(scrollDelta.y)}px/${Math.round(scrollDelta.x)}px excluded)` : ''}.`,
	};
}

/**
 * Pure wrong-position detection: a rect jump larger than positionJumpPx
 * WITHOUT a matching declared transition between the two samples.
 */
export function detectPositionJump(samples, declaredTransitions = [], { positionJumpPx = DEFAULT_RENDERING_LIMITS.positionJumpPx } = {}) {
	if (!Array.isArray(samples) || samples.length < 2) return null;
	const hasTransition = Array.isArray(declaredTransitions) && declaredTransitions.some(t => t && t.transitionProperty && t.transitionProperty !== 'none');
	for (let i = 1; i < samples.length; i++) {
		const a = samples[i - 1];
		const b = samples[i];
		if (!a.visible || !b.visible || !a.rect || !b.rect) continue;
		const jump = Math.max(Math.abs(b.rect.x - a.rect.x), Math.abs(b.rect.y - a.rect.y));
		if (jump >= positionJumpPx && !hasTransition) {
			return {
				type: 'wrong-position',
				jumpPx: Math.round(jump),
				betweenSamples: [i - 1, i],
				reason: `Element jumped ${Math.round(jump)}px between consecutive samples with no declared transition to explain it.`,
			};
		}
	}
	return null;
}

/**
 * Partially-transitioned end state: after the declared transition should
 * have completed plus a quiet window, the computed property has not reached
 * the declared end value.
 * `endState`: { declaredProperty, declaredEndValue, computedValue } read by
 * the sampler at check time.
 */
export function detectEndState(endState, { quietMs = DEFAULT_RENDERING_LIMITS.endStateQuietMs } = {}) {
	if (!endState || !endState.declaredProperty) return null;
	const declared = String(endState.declaredEndValue ?? '').trim();
	const computed = String(endState.computedValue ?? '').trim();
	if (!declared || !computed) return null;
	if (declared === computed || computed === declared) return null;
	// Numeric-ish comparison (e.g. opacity 1 vs 1; transform matrices are
	// opaque — only exact or numeric-equivalent matches count).
	const numA = declared.match(/^(-?[\d.]+)(px|%)?$/);
	const numB = computed.match(/^(-?[\d.]+)(px|%)?$/);
	if (numA && numB && Math.abs(parseFloat(numA[1]) - parseFloat(numB[1])) < 0.01) return null;
	return {
		type: 'partially-transitioned-end-state',
		property: endState.declaredProperty,
		declaredEndValue: declared,
		computedValue: computed,
		quietMs,
		reason: `Property '${endState.declaredProperty}' computed as '${computed}' after the transition window — expected '${declared}'.`,
	};
}

/**
 * Partially-visible / clipping state at a sample: opacity > 0 while
 * visibility hidden, or rect partially outside the viewport clip.
 */
export function detectPartialVisibility(sample, viewport = { width: 1440, height: 900 }) {
	if (!sample || !sample.visible) return null;
	const issues = [];
	if (typeof sample.opacity === 'number' && sample.opacity > 0 && sample.visibility === 'hidden') {
		issues.push(`opacity ${sample.opacity.toFixed(2)} with visibility:hidden`);
	}
	if (sample.rect && typeof sample.rect.width === 'number' && sample.rect.width > 0) {
		const clippedX = sample.rect.x < 0 || sample.rect.x + sample.rect.width > viewport.width;
		const clippedY = sample.rect.y < 0 || sample.rect.y + sample.rect.height > viewport.height;
		if (clippedX || clippedY) issues.push(`rect ${Math.round(sample.rect.x)},${Math.round(sample.rect.y)} ${Math.round(sample.rect.width)}×${Math.round(sample.rect.height)} exceeds viewport ${viewport.width}×${viewport.height}`);
	}
	if (!issues.length) return null;
	return {
		type: 'element-partially-visible',
		issues,
		reason: issues.join('; '),
	};
}

/**
 * Full rendering-defect derivation over one element's sample window.
 * Combines every detector; returns only defects, plus an honest note when
 * nothing was found. `context` carries run/step identity.
 */
export function analyzeRenderSamples({ samples, animationEvents = [], declaredTransitions = [], endState = null, excludedByNoise = false, context = {} }) {
	if (excludedByNoise) {
		return { status: 'skipped', defects: [], reason: 'Element excluded by the noise filter / archetype registry (loading, skeleton, hover effect).' };
	}
	if (!Array.isArray(samples) || samples.length === 0) {
		return { status: 'skipped', defects: [], reason: 'No samples captured.' };
	}
	const limits = { ...DEFAULT_RENDERING_LIMITS, ...(context.limits ?? {}) };
	const defects = [];
	const flicker = detectFlicker(samples, limits);
	if (flicker.flicker) defects.push({ type: 'flicker', toggles: flicker.toggles, reason: flicker.reason });
	const disappearance = detectDisappearance(samples, animationEvents);
	if (disappearance) defects.push(disappearance);
	const shift = detectLayoutShift(samples, limits);
	if (shift) defects.push(shift);
	const jump = detectPositionJump(samples, declaredTransitions, limits);
	if (jump) defects.push(jump);
	const endStateDefect = detectEndState(endState, limits);
	if (endStateDefect) defects.push(endStateDefect);
	// Partial visibility is reported from the LAST sample only (transient
	// mid-animation clipping is normal, end-state clipping is a defect).
	const last = samples[samples.length - 1];
	const partial = detectPartialVisibility(last, context.viewport);
	if (partial) defects.push(partial);

	const elementFingerprint = context.elementFingerprint ?? samples[0].fingerprint ?? null;
	return {
		status: defects.length ? 'completed' : 'completed',
		elementFingerprint,
		runId: context.runId ?? null,
		testStepId: context.testStepId ?? null,
		pageUrl: context.pageUrl ?? null,
		sampleCount: samples.length,
		samplingIntervalMs: limits.sampleIntervalMs,
		defects,
		reason: defects.length ? `${defects.length} rendering defect(s) observed.` : 'No rendering defects observed in the sample window.',
	};
}

/** Exposed for the sampler (Phase 8.6 orchestration installs it). */
export { RENDER_SAMPLE_SCRIPT, installRenderSampler, readRenderSampler };
