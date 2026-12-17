/**
 * In-page animation watch scripts (Phase 8.4).
 *
 * Two self-contained __qase-prefixed scripts:
 * - ANIMATION_SCRIPT: `__qaseAnimWatch` — on-demand document.getAnimations()
 *   poll + transitionend/animationend listeners; passive ONLY.
 * - CSS_DECLARED_SCRIPT: computed-style reads for CSS animation/transition
 *   declarations on scoped selectors.
 */

export const ANIMATION_SCRIPT = String.raw`
(() => {
  if (window.__qaseAnimWatch) return { installed: false, already: true };

  const MAX_TEXT = 120;
  const STATE = {
    completed: [],
    cap: 400,
    supported: typeof document.getAnimations === 'function',
    installedAt: Date.now(),
  };

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      const attrs = [];
      for (const attr of el.attributes || []) {
        if (/^(value|password|token|secret|apikey|authorization|cookie|session)$/i.test(attr.name)) continue;
        attrs.push([String(attr.name), String(attr.value).slice(0, MAX_TEXT)]);
      }
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return {
        tag: el.tagName ? String(el.tagName).toLowerCase() : null,
        id: el.id || null,
        classes: el.classList ? Array.from(el.classList).slice(0, 20) : [],
        attributes: attrs,
        role: el.getAttribute ? (el.getAttribute('role') || null) : null,
        text: text || null,
        fingerprint: (el.tagName ? String(el.tagName).toLowerCase() : '') + '|' + (el.id ? '#' + el.id : '') + '|' + text,
      };
    } catch { return null; }
  }

  function record(entry) {
    if (STATE.completed.length >= STATE.cap) return;
    STATE.completed.push({ ...entry, timestamp: entry.timestamp ?? Date.now() });
  }

  // Completion listeners (passive): capture transitionend + animationend.
  // #24955: transitionrun/transitionstart/animationstart are ALSO captured —
  // a transition that starts and then gets canceled (display:none mid-flight,
  // the classic deliberate-disappear pattern) never fires transitionend, so
  // a declared-never-started verdict from end-events alone flagged clean
  // disappearing UIs. Run/start events are the honest "observed running"
  // evidence; they arrive in STATE.completed (kind: transitionrun/.../).
  const onTransitionRun = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'transitionrun',
      propertyName: String(event.propertyName || ''),
      target: describeElement(event.target),
      pseudoElement: event.pseudoElement || null,
    });
  };
  const onTransitionStart = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'transitionstart',
      propertyName: String(event.propertyName || ''),
      target: describeElement(event.target),
      pseudoElement: event.pseudoElement || null,
    });
  };
  const onTransitionCancel = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'transitioncancel',
      propertyName: String(event.propertyName || ''),
      target: describeElement(event.target),
      pseudoElement: event.pseudoElement || null,
    });
  };
  const onAnimationStart = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'animationstart',
      animationName: String(event.animationName || ''),
      target: describeElement(event.target),
    });
  };
  const onTransitionEnd = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'transitionend',
      propertyName: String(event.propertyName || ''),
      target: describeElement(event.target),
      pseudoElement: event.pseudoElement || null,
    });
  };
  const onAnimationEnd = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'animationend',
      animationName: String(event.animationName || ''),
      target: describeElement(event.target),
    });
  };
  const onAnimationCancel = (event) => {
    if (!event.target || event.target.nodeType !== 1) return;
    record({
      kind: 'animationcancel',
      animationName: String(event.animationName || ''),
      target: describeElement(event.target),
    });
  };
  document.addEventListener('transitionrun', onTransitionRun, true);
  document.addEventListener('transitionstart', onTransitionStart, true);
  document.addEventListener('transitioncancel', onTransitionCancel, true);
  document.addEventListener('animationstart', onAnimationStart, true);
  document.addEventListener('transitionend', onTransitionEnd, true);
  document.addEventListener('animationend', onAnimationEnd, true);
  document.addEventListener('animationcancel', onAnimationCancel, true);

  window.__qaseAnimWatch = {
    // On-demand poll of document.getAnimations(): NOT per-frame.
    poll: () => {
      if (!STATE.supported) return { supported: false, animations: [] };
      try {
        const animations = document.getAnimations().map(anim => {
          let timing = null;
          let keyframeProperties = null;
          let type = 'waapi';
          try {
            const effect = anim.effect;
            if (effect) {
              timing = effect.getTiming ? effect.getTiming() : null;
              const computed = effect.getComputedTiming ? effect.getComputedTiming() : null;
              if (timing) timing = { ...timing, ...(computed ? { progress: computed.progress, currentIteration: computed.currentIteration } : {}) };
              if (effect.getKeyframes && anim.playState !== 'idle') {
                try { keyframeProperties = [...new Set(effect.getKeyframes().flatMap(kf => Object.keys(kf).filter(k => k !== 'offset' && k !== 'easing' && k !== 'composite' && k !== 'computedOffset')))]; }
                catch { keyframeProperties = null; }
              }
              // CSSAnimation/CSSTransition detection (spec: instanceof where available).
              if (typeof CSSAnimation !== 'undefined' && effect instanceof KeyframeEffect && anim instanceof CSSAnimation) type = 'css-animation';
              else if (typeof CSSTransition !== 'undefined' && anim instanceof CSSTransition) type = 'css-transition';
            }
          } catch {}
          return {
            type,
            id: anim.id || null,
            playState: anim.playState,
            currentTime: typeof anim.currentTime === 'number' ? anim.currentTime : null,
            startTime: typeof anim.startTime === 'number' ? anim.startTime : null,
            playbackRate: typeof anim.playbackRate === 'number' ? anim.playbackRate : null,
            target: describeElement(effectTarget(anim)),
            timing: timing ? {
              duration: timing.duration ?? null,
              delay: typeof timing.delay === 'number' ? timing.delay : null,
              iterations: timing.iterations ?? null,
              iterationStart: timing.iterationStart ?? null,
              easing: timing.easing ?? null,
              fill: timing.fill ?? null,
              direction: timing.direction ?? null,
              endTime: timing.endTime ?? null,
              progress: timing.progress ?? null,
              currentIteration: timing.currentIteration ?? null,
            } : null,
            keyframeProperties,
          };
        });
        return { supported: true, animations };
      } catch (error) {
        return { supported: true, error: String(error && error.message).slice(0, 120), animations: [] };
      }
    },
    read: () => {
      const out = { completed: STATE.completed.splice(0), supported: STATE.supported, cap: STATE.cap };
      return out;
    },
    state: () => ({ supported: STATE.supported, completedCount: STATE.completed.length, cap: STATE.cap, installedAt: STATE.installedAt }),
    disconnect: () => {
      // D5 fix: named handlers are actually removable now.
      try { document.removeEventListener('transitionend', onTransitionEnd, true); } catch {}
      try { document.removeEventListener('animationend', onAnimationEnd, true); } catch {}
      try { document.removeEventListener('animationcancel', onAnimationCancel, true); } catch {}
      try { document.removeEventListener('transitionrun', onTransitionRun, true); } catch {}
      try { document.removeEventListener('transitionstart', onTransitionStart, true); } catch {}
      try { document.removeEventListener('transitioncancel', onTransitionCancel, true); } catch {}
      try { document.removeEventListener('animationstart', onAnimationStart, true); } catch {}
    },
  };

  function effectTarget(anim) {
    try { return anim.effect && anim.effect.target ? anim.effect.target : null; }
    catch { return null; }
  }

  return { installed: true, already: false, supported: STATE.supported };
})();
`;

export const CSS_DECLARED_SCRIPT = String.raw`
(() => {
  const scopeSelector = typeof __QASE_SCOPE__ === 'string' && __QASE_SCOPE__ ? __QASE_SCOPE__ : null;
  const root = scopeSelector ? (document.querySelector(scopeSelector) || document.body) : (document.body || document.documentElement);
  if (!root) return { nodes: [] };
  const PROP_NAMES = [
    'animation-name', 'animation-duration', 'animation-delay', 'animation-iteration-count',
    'animation-direction', 'animation-fill-mode', 'animation-play-state',
    'transition-property', 'transition-duration', 'transition-delay', 'transition-timing-function',
  ];
  const MAX = 400;
  const nodes = [];
  try {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walk.nextNode();
    while (node && nodes.length < MAX) {
      const style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (style) {
        const animationName = style.getPropertyValue('animation-name');
        const transitionProperty = style.getPropertyValue('transition-property');
        if ((animationName && animationName !== 'none') || (transitionProperty && transitionProperty !== 'none' && transitionProperty !== 'all')) {
          const declared = {};
          for (const prop of PROP_NAMES) {
            const value = style.getPropertyValue(prop);
            if (value) declared[prop] = value;
          }
          const attrs = [];
          for (const attr of node.attributes || []) {
            if (/^(value|password|token|secret|apikey|authorization|cookie|session)$/i.test(attr.name)) continue;
            attrs.push([String(attr.name), String(attr.value).slice(0, 120)]);
          }
          const text = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          nodes.push({
            tag: node.tagName ? String(node.tagName).toLowerCase() : null,
            id: node.id || null,
            classes: node.classList ? Array.from(node.classList).slice(0, 20) : [],
            attributes: attrs,
            text: text || null,
            fingerprint: (node.tagName ? String(node.tagName).toLowerCase() : '') + '|' + (node.id ? '#' + node.id : '') + '|' + text,
            declared,
            animationName: animationName || null,
            transitionProperty: transitionProperty || null,
          });
        }
      }
      node = walk.nextNode();
    }
  } catch {}
  return { nodes, truncated: nodes.length >= MAX };
})();
`;

/** Node-side install + poll + read helpers. */
export async function installAnimationWatch(page) {
	return page.evaluate(ANIMATION_SCRIPT);
}

export async function pollAnimations(page) {
	return page.evaluate(() => window.__qaseAnimWatch ? window.__qaseAnimWatch.poll() : { supported: false, animations: [] });
}

export async function readAnimationWatch(page) {
	return page.evaluate(() => window.__qaseAnimWatch ? window.__qaseAnimWatch.read() : null);
}

export async function animationWatchState(page) {
	return page.evaluate(() => window.__qaseAnimWatch ? window.__qaseAnimWatch.state() : null);
}

/**
 * Reads CSS-declared animation/transition properties for a scope.
 * Returns { nodes, truncated }.
 */
export function buildCssDeclaredScript({ scope = null } = {}) {
	return CSS_DECLARED_SCRIPT.replace(/__QASE_SCOPE__/g, scope ? JSON.stringify(scope) : '""');
}

export async function readCssDeclared(page, { scope = null } = {}) {
	const script = buildCssDeclaredScript({ scope });
	return page.evaluate(script);
}
