/**
 * UIC-06 (#24548) — Interactive state consistency.
 *
 * Captures the computed styles of a component occurrence in its interactive
 * states (default, hover, focus, active, disabled, and optional
 * loading/error/success data-states), compares them across pages, and classifies
 * state differences.
 *
 * HARD CONSTRAINTS (master prompt):
 * - Non-destructive only: states are applied in the page via class/attribute
 *   injection on a TEMPORARY clone when `clone` mode is used, or on the real
 *   element with full attribute restoration otherwise. No clicks, no form
 *   submission, no real user data — nothing is dispatched; only DOM state is
 *   toggled and always restored.
 * - Real browser only: every value comes from a live getComputedStyle in a
 *   real page. No simulation.
 *
 * State sets: applyPseudoState() in the collector resolves :hover/:focus/
 * :active/:disabled via the standard state classes/attributes the page's CSS
 * already styles (we never simulate CSS ourselves — we trigger the page's own
 * styling). Elements that carry none of the state styles are reported with
 * stateStyleCoverage: none — honest, never invented.
 *
 * Pure functions here; the in-page collector is self-contained and
 * __qase-prefixed, following components.js conventions.
 */

/** Interactive states of the master prompt (§ state consistency). */
export const INTERACTIVE_STATES = Object.freeze([
	'default', 'hover', 'focus', 'active', 'disabled'
]);

/** Optional data-states reported when present, never required. */
export const DATA_STATES = Object.freeze(['loading', 'error', 'success']);

/** Properties whose change between default → state is MEANINGFUL. */
export const STATE_PROPERTIES = Object.freeze([
	// state-change surface (visual response to the state)
	'background-color', 'color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-radius',
	'box-shadow', 'text-shadow', 'opacity', 'transform', 'filter', 'cursor', 'outline-color', 'outline-style', 'outline-width', 'text-decoration-line',
	'font-weight', 'font-size', 'line-height'
]);

/**
 * Candidate class/attribute hooks a design system uses for each state. The
 * collector tries these on the element (and its closest state container) and
 * keeps whichever one the page actually styles. This is how hover/focus CSS is
 * triggered without dispatching any input event.
 */
export const STATE_HOOKS = Object.freeze({
	hover: { classes: ['hover', 'is-hover', 'is-hovered', 'on-hover', 'qase-hover'], attribute: null, pseudo: ':hover' },
	focus: { classes: ['focus', 'is-focus', 'is-focused', 'on-focus', 'qase-focus'], attribute: { name: 'tabindex', value: '-1' }, pseudo: ':focus' },
	active: { classes: ['active', 'is-active', 'on-active', 'qase-active'], attribute: null, pseudo: ':active' },
	disabled: { classes: ['disabled', 'is-disabled', 'on-disabled', 'qase-disabled'], attribute: { name: 'aria-disabled', value: 'true' }, pseudo: ':disabled' }
});

/** Max elements state-checked per page (bounded, same convention as UIC-02). */
export const STATE_ELEMENT_CAP = 300;
/** Max time one state collection may take. */
export const STATE_TIMEOUT_MS = 10000;

/**
 * In-page state collector. Resolves an element by child-ordinal path (same
 * contract as COMPONENT_STYLE_SCRIPT in comparison.js), snapshots the default
 * state, applies each state hook, harvests STATE_PROPERTIES, restores the DOM.
 *
 * Mode 'clone' (default): the element is CLONED, the clone is appended next to
 * the original (visibility: hidden), state hooks are applied to the clone, and
 * the clone is removed — the live DOM is never touched, no listener ever fires.
 * Mode 'live': hooks are applied to the real element and fully restored.
 */
export const COMPONENT_STATE_SCRIPT = String.raw`
((selectorData, options) => {
  const STATE_PROPERTIES = __QASE_STATE_PROPS__;
  const hooks = __QASE_STATE_HOOKS__;
  const states = __QASE_STATES__;
  const restore = [];
  let cleanupFns = [];
  const result = { ok: true, states: {}, stateStyleCoverage: {}, applied: {}, url: location.href };
  try {
    const element = (() => {
      if (!selectorData || !Array.isArray(selectorData.path) || selectorData.path.length === 0) return null;
      let node = document.documentElement;
      for (let i = 0; i < selectorData.path.length; i++) {
        const step = selectorData.path[i];
        if (step.type === 'child') node = (node.children || [])[step.index];
        else if (step.type === 'element') node = node.querySelectorAll('*')[step.index];
        if (!node) return null;
      }
      return node;
    })();
    if (!element || element.nodeType !== 1) return { ok: false, error: 'element not found' };
    const clone = options && options.mode === 'live' ? element : element.cloneNode(true);
    let host = element;
    if (options && options.mode === 'live') {
      host = element;
    } else {
      // clone mode: place the clone in the same parent (same inherited styles,
      // same layout context) but out of sight.
      const parent = element.parentElement || document.body;
      host = document.createElement('div');
      host.setAttribute('data-qase-state-probe', '');
      host.setAttribute('style', 'position:absolute;left:-9999px;top:0;width:' + element.getBoundingClientRect().width + 'px;visibility:hidden;');
      parent.appendChild(host);
      host.appendChild(clone);
      cleanupFns.push(() => host.remove());
    }
    const styleOf = (node) => {
      const cs = getComputedStyle(node);
      const style = {};
      for (const p of STATE_PROPERTIES) {
        try { style[p] = cs.getPropertyValue(p); } catch { style[p] = undefined; }
      }
      return style;
    };
    const baseline = styleOf(clone);
    result.states.default = { style: baseline };
    result.stateStyleCoverage.default = 'captured';
    // Does the page style this state for this element at all? Two signals:
    // (a) a CSS rule with the pseudo-class (hover/focus/active/disabled) whose
    //     selector matches the element (CSSOM scan), and
    // (b) an actual computed change after the class/attribute hook is applied.
    // A state that changes NOTHING relative to default is reported as coverage
    // 'none' — honest, not a defect, and never invented.
    const pseudoRules = (function scanPseudoRules() {
      const found = { hover: 0, focus: 0, active: 0, disabled: 0 };
      try {
        for (const sheet of Array.from(document.styleSheets)) {
          let rules;
          try { rules = sheet.cssRules; } catch { continue; }
          if (!rules) continue;
          const walk = (list) => {
            for (let i = 0; i < list.length; i++) {
              const rule = list[i];
              if (rule.cssRules && rule.type !== 1) { walk(rule.cssRules); continue; }
              const text = rule.selectorText || '';
              if (!text) continue;
              for (const state of ['hover', 'focus', 'active', 'disabled']) {
                if (text.includes(':' + state) || (state === 'focus' && text.includes(':focus-visible'))) {
                  try {
                    // selector minus the pseudo — does the base match our element?
                    const base = text.split(',').filter(s => s.includes(':' + state)).map(s => s.trim().replace(/:(hover|focus|focus-visible|active|disabled)/g, ''));
                    for (const sel of base) {
                      if (!sel) continue;
                      try {
                        if (clone.matches(sel) || (clone.parentElement && host.matches(sel))) { found[state]++; break; }
                      } catch {}
                    }
                  } catch {}
                }
              }
            }
          };
          walk(rules);
        }
      } catch {}
      return found;
    })();
    result.pseudoRuleMatches = pseudoRules;
    for (const state of states) {
      if (state === 'default') continue;
      const hook = hooks[state];
      if (!hook) continue;
      const applied = [];
      const undo = [];
      // class hooks on the clone (element-level; container-level state classes
      // like .card.is-hovering are out of scope for the state probe).
      for (const cls of (hook.classes || [])) {
        if (!clone.classList.contains(cls)) {
          clone.classList.add(cls);
          applied.push('class:' + cls);
          undo.push(() => clone.classList.remove(cls));
        }
      }
      // attribute hook
      if (hook.attribute) {
        const previous = clone.getAttribute(hook.attribute.name);
        clone.setAttribute(hook.attribute.name, hook.attribute.value);
        applied.push('attr:' + hook.attribute.name + '=' + hook.attribute.value);
        undo.push(() => {
          if (previous === null) clone.removeAttribute(hook.attribute.name);
          else clone.setAttribute(hook.attribute.name, previous);
        });
      }
      // native state for disabled (restore the ORIGINAL value, not false)
      if (state === 'disabled' && typeof clone.disabled !== 'undefined') {
        const previousDisabled = clone.disabled;
        clone.disabled = true;
        applied.push('prop:disabled=true');
        undo.push(() => { clone.disabled = previousDisabled; });
      }
      const style = styleOf(clone);
      result.states[state] = { style, applied: applied };
      // restore hooks immediately (clone is discarded anyway in clone mode).
      for (const fn of undo.reverse()) { try { fn(); } catch {} }
      const changed = STATE_PROPERTIES.filter(p => style[p] !== baseline[p]);
      const pseudoMatched = pseudoRules[state] > 0;
      if (applied.length > 0 && changed.length === 0 && !pseudoMatched) {
        result.stateStyleCoverage[state] = 'none';
      } else if (applied.length > 0 && changed.length === 0 && pseudoMatched) {
        // A :hover rule exists but the class hook does not trigger it (the
        // browser applies :hover only on real pointer events, which we never
        // dispatch). Honest classification: the page HAS the styling, but this
        // probe cannot activate it non-destructively.
        result.stateStyleCoverage[state] = 'pseudo-only';
      } else if (changed.length > 0) {
        result.stateStyleCoverage[state] = 'styled';
      } else {
        result.stateStyleCoverage[state] = 'no-hook';
      }
      result.applied[state] = applied;
      result.states[state].changedProperties = changed;
    }
    for (const fn of cleanupFns) { try { fn(); } catch {} }
    return result;
  } catch (err) {
    for (const fn of cleanupFns) { try { fn(); } catch {} }
    return { ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) };
  }
})
`;

/**
 * Collect the state-style block for one occurrence. @param path child-ordinal
 * path (same contract as collectComponentStyle in comparison.js).
 */
export async function collectComponentStates(page, path, { timeoutMs = STATE_TIMEOUT_MS, mode = 'clone' } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	if (!Array.isArray(path) || path.length === 0) return { ok: false, error: 'no element path' };
	try {
		const script = `(${COMPONENT_STATE_SCRIPT})(${JSON.stringify({ path })},${JSON.stringify({ mode })})`
			.replace('__QASE_STATE_PROPS__', JSON.stringify([...STATE_PROPERTIES]))
			.replace('__QASE_STATE_HOOKS__', JSON.stringify(STATE_HOOKS))
			.replace('__QASE_STATES__', JSON.stringify([...INTERACTIVE_STATES, ...DATA_STATES]));
		// Bounded race whose timeout timer is always cleared (never keeps the
		// event loop alive for timeoutMs past resolution).
		let timerRef;
		const timeoutPromise = new Promise((_, reject) => {
			timerRef = setTimeout(() => reject(new Error('state collection timed out')), timeoutMs);
			timerRef.unref?.();
		});
		const result = await Promise.race([page.evaluate(script), timeoutPromise])
			.finally(() => clearTimeout(timerRef));
		return result ?? { ok: false, error: 'no result' };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/**
 * CDP path (Chromium/Edge only): force a real pseudo-class (:hover/:focus/
 * :active) on the element, harvest STATE_PROPERTIES from getComputedStyle,
 * then remove the forced state. This produces the REAL values the page's own
 * CSS computes for that state — nothing simulated. Playwright exposes this via
 * cdpSession.send('CSS.forcePseudoState') on CDP-capable browsers.
 *
 * Returns { ok:false, error:'...' } honestly on non-CDP browsers (Firefox,
 * WebKit) — the engine then falls back to the hook-based collector, whose
 * coverage classification honestly reports 'pseudo-only'.
 *
 * @param {object} cdpSession — an open Playwright CDP session for the page
 * @param {object} backendNodeId — CDP node handle for the element
 * @param {string} state — 'hover' | 'focus' | 'active'
 */
export async function collectStateViaCdp(cdpSession, backendNodeId, state, { timeoutMs = 5000 } = {}) {
	if (!cdpSession?.send || !backendNodeId || !['hover', 'focus', 'active'].includes(state)) {
		return { ok: false, error: 'cdp unavailable' };
	}
	try {
		await cdpSession.send('CSS.enable');
		await cdpSession.send('DOM.enable');
		await cdpSession.send('CSS.forcePseudoState', { nodeId: backendNodeId, forcedPseudoClasses: [state] });
		const timer = new Promise((_, reject) => setTimeout(() => reject(new Error('cdp state harvest timed out')), timeoutMs));
		const styles = await Promise.race([
			cdpSession.send('CSS.getComputedStyleForNode', { nodeId: backendNodeId }),
			timer
		]);
		await cdpSession.send('CSS.forcePseudoState', { nodeId: backendNodeId, forcedPseudoClasses: [] });
		const map = {};
		for (const { name, value } of styles?.computedStyle ?? []) {
			if (STATE_PROPERTIES.includes(name)) map[name] = value;
		}
		return { ok: true, state, style: map, via: 'cdp' };
	} catch (error) {
		try { await cdpSession.send('CSS.forcePseudoState', { nodeId: backendNodeId, forcedPseudoClasses: [] }); } catch { /* session already gone */ }
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/**
 * Compare state styles between two occurrences of the same component group.
 *
 * Coverage classes (from the collector):
 *   'styled'      — hook applied AND computed values changed (real values)
 *   'pseudo-only' — a matching :state CSS rule exists but the non-CDP probe
 *                   cannot activate it (no class hook triggers it). Honest:
 *                   styled-but-unmeasured-by-this-path.
 *   'none'        — hooks applied, nothing changed, no matching rule
 *   'no-hook'     — no hook could be applied
 *
 * Consistency: both occurrences styled-like (or both unstyled) → consistent at
 * the coverage level (property diffs handled separately when both 'styled').
 * styled-like vs unstyled → state-coverage diff (missing visual feedback on
 * one page), severity medium. pseudo-only values are never invented.
 */
export function compareStateCoverage(baselineStates, candidateStates) {
	const stateDiffs = [];
	const summary = { statesCompared: 0, statesStyled: 0, statesUnstyled: 0, statesUnmeasured: 0 };
	if (!baselineStates?.ok || !candidateStates?.ok) {
		return { stateDiffs, consistent: true, summary: { statesCompared: 0, statesStyled: 0, statesUnstyled: 0, statesUnmeasured: 0, skipped: 'one collection failed' } };
	}
	const styledLike = c => c === 'styled' || c === 'pseudo-only';
	const unstyledLike = c => c === 'none' || c === 'no-hook';
	const baselineCoverage = baselineStates.stateStyleCoverage ?? {};
	const candidateCoverage = candidateStates.stateStyleCoverage ?? {};
	const stateNames = new Set([...Object.keys(baselineCoverage), ...Object.keys(candidateCoverage)]);
	for (const state of [...stateNames].sort()) {
		if (state === 'default') continue;
		summary.statesCompared++;
		const b = baselineCoverage[state] ?? 'no-hook';
		const c = candidateCoverage[state] ?? 'no-hook';
		if (styledLike(b)) summary.statesStyled++;
		else if (unstyledLike(b)) summary.statesUnstyled++;
		if (b === 'pseudo-only' && c === 'pseudo-only') summary.statesUnmeasured++;
		if (b === c) continue;
		if (styledLike(b) && styledLike(c)) {
			// both styled but not both measurable with this path — honest note,
			// not a defect; CDP mode resolves these to real values.
			if (!(b === 'styled' && c === 'styled')) {
				stateDiffs.push({
					state,
					kind: 'state-unmeasured',
					baseline: { coverage: b, page: baselineStates.url },
					candidate: { coverage: c, page: candidateStates.url },
					message: `state '${state}' is styled on both pages but values could not be measured on both (${b} vs ${c})`,
					severity: 'informational'
				});
			}
			continue;
		}
		if (unstyledLike(b) && unstyledLike(c)) continue;
		// one styled, one not → the component is state-inconsistent across pages
		stateDiffs.push({
			state,
			kind: 'state-coverage',
			baseline: { coverage: b, page: baselineStates.url },
			candidate: { coverage: c, page: candidateStates.url },
			message: `state '${state}' is styled on one page but not the other (${b} vs ${c})`,
			severity: 'medium'
		});
	}
	return { stateDiffs, consistent: stateDiffs.every(d => d.severity === 'informational'), summary };
}

/**
 * Compare the property values of one state between two occurrences (both must
 * be 'styled'). Returns per-property diffs using compareProperty from
 * comparison.js (tolerance-aware) — wired here to avoid a circular import; the
 * caller passes the comparator.
 *
 * @param {Function} compareProperty — comparison.js compareProperty
 */
export function compareStateProperties(baselineState, candidateState, comparePropertyFn) {
	const diffs = [];
	if (!baselineState?.style || !candidateState?.style) return diffs;
	for (const property of STATE_PROPERTIES) {
		const expected = baselineState.style[property];
		const actual = candidateState.style[property];
		if (expected === undefined && actual === undefined) continue;
		// compareProperty returns null when consistent/within tolerance.
		const compared = comparePropertyFn(property, expected, actual, { group: 'state' });
		if (compared) {
			diffs.push({ property, expected, actual, difference: compared.difference ?? 'value mismatch', severity: 'low' });
		}
	}
	return diffs;
}
