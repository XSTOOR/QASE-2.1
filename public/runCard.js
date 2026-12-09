// Presentation only: never infer an unrecorded browser or runtime.
const clean = value => typeof value === 'string' && !['undefined', 'null'].includes(value.trim()) ? value.trim() : '';

export function runCardDetails(run, profiles = []) {
 const snapshot = run.environmentSnapshot ?? {};
 const profile = profiles.find(item => item.id === run.device);
 const device = clean(snapshot.device) || clean(profile?.label) || (run.device === 'desktop' ? 'Desktop' : clean(run.device));
 const browser = clean(snapshot.browser) || ({ chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }[run.engine] ?? clean(run.engine));
 const environment = [device, browser ? [browser, clean(snapshot.browserVersion)].filter(Boolean).join(' ') : ''].filter(Boolean).join(' · ');
 // QA engine runs record their phases as plan items, so one progress source serves every mode.
 const rawTotal = run.todoTotal, rawCompleted = run.todoCompleted;
 const total = Number.isFinite(rawTotal) ? Math.max(0, Math.floor(rawTotal)) : 0;
 const completed = Math.min(total, Math.max(0, Number.isFinite(rawCompleted) ? Math.floor(rawCompleted) : 0));
 return {
  environment: environment + (environment && run.deviceLandscape ? ' · Landscape' : ''),
  mode: run.mode === 'full' ? 'Full review' : run.mode === 'founder' ? 'Founder' : run.mode === 'sqa' ? 'Compliance' : 'Test',
  // A part of a Full review links back to it; the review itself counts its parts' findings in its report.
  ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
  findings: Number.isFinite(run.findingCount) ? Math.max(0, Math.floor(run.findingCount)) : 0,
  total, completed, percent: total ? Math.round(completed / total * 100) : 0
 };
}
