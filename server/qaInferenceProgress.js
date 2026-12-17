import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Per inference, not per SDK segment. Repeated reads, timestamps, reasoning,
 * failed schema calls and rewrites of the same disposition do not buy tokens.
 * Store bounded fingerprints, never page copy or hidden model reasoning. */
export function recordInferenceProgress(state) {
  const prior = state.inferenceProgress ??= { turns: 0, stagnantTurns: 0, seen: [] };
  const keys = [
    ...state.scenarios.flatMap(s => s.assertions.map(a => hash(['assertion',s.id,a.name,a.expected,a.actual,a.outcome]))),
    ...state.scenarios.filter(s => ['passed','failed','blocked','inconclusive','not_executed'].includes(s.status)).map(s => hash(['outcome',s.id,s.status])),
    ...(state.discovery?.features || []).map(f => hash(['feature',f.id])),
    ...(state.exploration?.routes || []).map(r => hash(['route',r.id,r.status])),
    ...state.evidence.filter(e => e.toolName === 'browser_qa_check' && !['inspect','scroll'].includes(state.actions.find(a => a.id === e.actionId)?.input?.action)).map(e => {
      const action = state.actions.find(a => a.id === e.actionId);
      return hash(['check',action?.scenarioId,action?.input,e.success,e.result?.code,e.result?.inventory?.stateKey]);
    }),
    // #19388: browser_diagnostics receipts are real execution progress too —
    // console-health scenarios produce them, and without counting them a
    // diagnostics-heavy run looks stagnant even while evidence accumulates.
    ...state.evidence.filter(e => e.toolName === 'browser_diagnostics').map(e => hash(['diagnostics',e.id,e.success])),
    // #19388 (Phase 5): meeting capability execution is real progress. A
    // permission transition, a media probe verdict, or a meeting-control step
    // that changed call state is exactly the accountable outcome the meeting
    // plan demands — without counting them, an actively-executing meeting run
    // (join, mute, unmute, end call) reads as stagnant and is interrupted by
    // HYBRID_NO_PROGRESS mid-plan.
    ...state.evidence.filter(e => e.toolName === 'browser_media').map(e => {
      const result = e.result || {};
      const steps = (result.meeting?.steps || []).map(step => `${step.control}:${step.status}`).join(',');
      const verdict = result.verdict?.status || result.permission || '';
      // set_permission receipts differ only in observed runtime state —
      // each one is a distinct real browser-layer transition, keyed by id.
      return hash(['media', result.action === 'set_permission' ? e.id : result.action, verdict, steps, e.success]);
    }),
    // #19388 (Phase 5): successful guest-join / in-meeting control clicks
    // (page mutation through the real browser layer) count once per distinct
    // selector — driving the meeting UI is execution, not idle browsing.
    ...state.evidence.filter(e => ['browser_click', 'browser_fill'].includes(e.toolName) && e.success && state.guestJoinUsed !== undefined).map(e => hash(['control', e.toolName, e.result?.target, e.url]))
  ];
  const fresh = keys.some(key => !prior.seen.includes(key));
  prior.stagnantTurns = !prior.turns || fresh ? 0 : prior.stagnantTurns + 1;
  prior.seen = [...new Set([...prior.seen,...keys])].slice(-1600);
  prior.turns++;
  return { turns: prior.turns, stagnantTurns: prior.stagnantTurns, stalled: prior.stagnantTurns >= 8 };
}
