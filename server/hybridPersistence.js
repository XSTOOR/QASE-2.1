// JSON-only persistence for QA engine state (PostgreSQL column qa_runs.hybrid_qa,
// migration 043). No credentials or SDK objects belong here.
//
// Version 1 states come from the retired hybrid SDK runtime and are kept
// read-only so old runs still open. Version 2 is the current QA engine
// (server/qa/engine.js); adaptive runs add graph, plan and routing state. The finding child table predates engine metadata, so
// per-finding details (fix guidance, selector, viewports, screenshot) are
// stored here and re-attached on load.
const MAX_BYTES = 4_000_000;

export function hybridStorage(session) {
  if (session.qaExecutionMode !== 'hybrid') return null;
  if (session.mode !== 'qa') throw new TypeError('QA engine state is QA-only.');
  let state = session.hybrid || null;
  const envelope = {
    version: 1, executionMode: 'hybrid',
    ...(session.testCaseSnapshot?.generation ? {reviewedCase:session.testCaseSnapshot} : {}),
    ...(session.domCaseGeneration ? {domCaseGeneration:session.domCaseGeneration} : {})
  };
  // The normalized messages table stores text, kind and ID. Preserve QA
  // chat's typed links alongside the engine checkpoint on the same commit.
  const chatLinks = (session.messages ?? []).filter(m => m.kind === 'qa-step' && (m.qaScenarioId || m.qaLinkedRunId))
    .map(({id, qaScenarioId, qaLinkedRunId}) => ({id, qaScenarioId, qaLinkedRunId}));
  if (chatLinks.length) envelope.chatLinks = chatLinks;
  let serialized = JSON.stringify({ ...envelope, state });
  if (Buffer.byteLength(serialized) > MAX_BYTES && state?.version === 2) {
    // Candidates are working data; the published findings and report are durable elsewhere.
    state = {
      ...state, candidates: state.candidates.slice(0, 200), pages: undefined, links: undefined,
      // Adaptive engine: the graph keeps its pages and auth; transitions and per-scenario evidence are trimmed.
      graph: state.graph ? { ...state.graph, transitions: (state.graph.transitions ?? []).slice(0, 100), history: (state.graph.history ?? []).slice(-40) } : undefined,
      plan: state.plan ? { ...state.plan, scenarios: (state.plan.scenarios ?? []).map(item => ({ ...item, evidence: (item.evidence ?? []).slice(0, 3) })) } : undefined,
      routing: state.routing ? { ...state.routing, decisions: (state.routing.decisions ?? []).slice(-80) } : undefined
    };
    serialized = JSON.stringify({ ...envelope, state });
  }
  if (Buffer.byteLength(serialized) > MAX_BYTES) throw new TypeError('QA engine state exceeds its durable storage budget.');
  return serialized;
}

export function hydrateHybrid(session, stored) {
  if (!stored) return;
  if (session.mode !== 'qa' || stored.version !== 1 || stored.executionMode !== 'hybrid' || (stored.state && ![1, 2].includes(stored.state.version))) throw new TypeError('Unsupported QA engine state.');
  session.qaExecutionMode = 'hybrid';
  const links = new Map((stored.chatLinks ?? []).map(link => [link.id, link]));
  for (const message of session.messages ?? []) {
    const link = links.get(message.id);
    if (message.kind !== 'qa-step' || !link) continue;
    if (link.qaScenarioId) message.qaScenarioId = link.qaScenarioId;
    if (link.qaLinkedRunId) message.qaLinkedRunId = link.qaLinkedRunId;
  }
  if (stored.reviewedCase) session.testCaseSnapshot = structuredClone(stored.reviewedCase);
  if (stored.domCaseGeneration) session.domCaseGeneration = structuredClone(stored.domCaseGeneration);
  if (!stored.state) return;
  session.hybrid = structuredClone(stored.state);
  // The report table stores the common report fields. Restore the DOM evidence
  // from its existing checkpoint so a reloaded report uses the same inspection.
  if (session.report && (stored.state.domCaseEvidence || stored.state.domCaseExecution)) {
    session.report.qaEngine = { ...session.report.qaEngine, version:2,
      domCaseEvidence:session.hybrid.domCaseEvidence, domCaseExecution:session.hybrid.domCaseExecution,
      formOutcomes:(session.hybrid.plan?.scenarios ?? []).flatMap(s => s.formOutcomes ?? [])
    };
  }
  for (const finding of session.findings || []) {
    const details = stored.state.findingDetails?.[finding.id];
    if (details) Object.assign(finding, structuredClone(details));
    // Version 1 runs linked findings to host-attested evidence.
    const attestation = stored.state.confirmedFindings?.find(item => item.findingId === finding.id);
    if (attestation) finding.hybridEvidence = structuredClone(attestation.evidence);
  }
}
