# Phase 8.4 — Animation inspection: CSS animations, transitions, WAAPI, CDP Animation domain

## Goal
Passive inspection of animation lifecycle, timing and state across three
complementary sources (per the prompt's recommendation): DOM mutation
recorder (8.1), CDP Animation + WAAPI (this phase), Playwright + snapshots
(8.5/8.6). NEVER modify, pause, seek or cancel application animations.

## Files to create
- `server/dynamic/animation.js`: `createAnimationMonitor({page, session,
  cdp, limits})`:
  - CDP path: `withDomain(page, 'Animation', ...)`, subscribe
    animationStarted/animationUpdated/animationCanceled; map CDP animation
    ids → element fingerprint via the animation's target remote-object →
    in-page descriptor lookup (passive `DOM.describeNode`-free approach:
    resolve node → cssSelector via the in-page recorder's target registry).
    CDP gives: animation id, state, timings (from the Animation payload
    fields: source.duration/delay/iterations/easing/fillMode/playState,
    currentTime where the protocol provides it).
  - WAAPI path: in-page `ANIMATION_SCRIPT` polling `document.getAnimations()`
    on demand (NOT per frame): each poll records name, playState
    (running/paused/finished/idle/pending), currentTime, startTime, effect
    target descriptor, keyframe property names when accessible, playback
    rate. Graceful absence of getAnimations → honest 'skipped' reason.
  - CSS-declared path: computed style read (animation-name, -duration,
    -delay, -iteration-count, -direction, -fill-mode, -play-state,
    transition-property/-duration/-delay) for scoped relevant elements —
    reuse the pageAudit computed-style read idiom.
- `server/dynamic/animationLifecycle.js`: from the union of sources, derive
  lifecycle records: started → running → finished/canceled/running-
  indefinitely. Classify 'indefinite' when iteration-count infinite OR
  animation continuously re-registered — recorded as observation, NOT a
  defect (spinner/carousel are intended; noise rules correlate).
  Stuck/never-starting detection: an animation declared in CSS but never
  observed running within `QASE_DYNAMIC_ANIMATION_TIMEOUT_MS` (default
  10s) while its element is visible → 'never-started' observation for
  classification. Transition completion: transitionend listener via the
  in-page script (reuse interactions.js arm() idiom but independent,
  `__qaseAnimWatch`-prefixed, torn down on dispose).
- `server/dynamic/animationRecords.js`: record shape: Animation ID (CDP or
  WAAPI synthetic), Animation Type (css-animation|css-transition|waapi|cdp),
  Animation State, timings, target fingerprint, start/completion timestamps,
  source. In-page descriptors reconciled with Phase 3 element records.

## Acceptance criteria
- [ ] A fixture keyframes animation produces a started→finished lifecycle
      record with duration + target fingerprint
- [ ] An infinite spinner is recorded as running-indefinitely observation,
      never a defect
- [ ] A transition completes with transitionend + final computed value
- [ ] CDP Animation events map to element fingerprints, and the subscription
      is removed on dispose (Animation.disable issued)
- [ ] Where getAnimations is unavailable/empty, the record says skipped/
      unavailable honestly
- [ ] No animation is paused, seeked or canceled by the engine (passivity
      asserted in the browser test)

## Tests
- Unit: lifecycle derivation from source timelines, indefinite detection,
  record assembly (stubs).
- Browser-gated: fixtures with keyframes, infinite animation, transition,
  WAAPI script animation, animation-cancel (element removed mid-animation).

## Edge cases
- Animation canceled by the app (element removed) → 'canceled-by-app',
  correlated with the removal lifecycle event from 8.2.
- Multiple animations on one element → separate records, one target.
- CDP Animation unsupported (non-Chromium) → skipped with reason; WAAPI path
  still works.
