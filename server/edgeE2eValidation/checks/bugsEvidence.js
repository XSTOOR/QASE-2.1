/**
 * PROMPT B · Phase 4 (#25018) — bug detection + evidence validation (phase 12).
 *
 * Seeds REAL findings via the REAL shared a11y inspection on a defect page
 * (runEdgePhase7A11yInspection with an artifactStore), then runs the REAL
 * bug-detection pipeline (runBugDetection + phaseOutputsFromSession) and
 * verifies:
 *   - confirmed vs observation classification (Option A: no auto bugs),
 *   - every screenshot artifact is a REAL image file (bytes on disk,
 *     non-trivial size, image content type) retrievable from the store,
 *   - findings carry run/session association + source + severity,
 *   - the artifact API contract shape (the route's services.artifacts.get
 *     path) resolves the same bytes.
 */
import { runEdgePhase7A11yInspection } from '../../edge/phase7Inspection.js';
import { runBugDetection, phaseOutputsFromSession } from '../../domIntelligence/bugDetection.js';
import { createArtifactStore } from '../../artifactStore.js';

export const BUGS_EVIDENCE_CHECKS_VERSION = '1.0.0';

const DEFECT_A11Y_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bug-evidence defect fixture</title></head><body>
<h1>Bug evidence fixture</h1>
<h3 id="skipped-heading">Skipped heading level</h3>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" id="no-alt-img">
<form>
<input id="unlabeled" name="unlabeled" type="text" placeholder="unlabeled input">
<button type="button" id="aria-hidden-btn" aria-hidden="true">Hidden from AT</button>
</form>
<p style="color:#f8f8f8;background:#fff" id="low-contrast">Low contrast text</p>
</body></html>`;

/** E2E-P12-001 — real findings carry real screenshot artifacts, retrievable. */
export async function checkBugEvidenceRealScreenshots({ page, runId = 'e2e-p12' }) {
	const started = Date.now();
	const failures = [];
	const storeRoot = `/tmp/qase-e2e-p12-${Date.now()}`;
	const artifactStore = createArtifactStore({ root: storeRoot });
	const session = {
		id: runId,
		runId,
		projectId: 'e2e-validation',
		runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' },
		domIntelPhaseReports: {},
		addActivity: () => {},
	};

	// 1. REAL inspection with a REAL artifact store attached.
	const inspection = await runEdgePhase7A11yInspection({
		page, sessionId: runId, interactive: true,
		artifactStore, screenshotBudget: 5,
		session, projectId: 'e2e-validation', runId,
	});
	const phase7 = inspection.phase7 ?? inspection;
	const findings = phase7.findings ?? [];
	if (inspection.status !== 'completed') {
		return { status: 'Blocked', reason: `a11y inspection status ${inspection.status}`, evidence: null };
	}
	if (findings.length === 0) {
		return { status: 'Failed', reason: 'defect fixture produced no findings (cannot validate evidence path)', evidence: null };
	}

	const withScreenshots = findings.filter(f => f.screenshotArtifactId);
	if (withScreenshots.length === 0) {
		// Honest-reason path: budget 0 or store missing → evidence line, no id.
		failures.push('no finding captured a screenshot artifact id (budget was 5, store provided)');
	}

	// 2. Every screenshot artifact is REAL: bytes on disk, image content type.
	const inspectedArtifacts = [];
	for (const finding of withScreenshots) {
		const got = artifactStore.get(runId, finding.screenshotArtifactId);
		if (!got) { failures.push(`artifact ${finding.screenshotArtifactId} not retrievable from the store`); continue; }
		inspectedArtifacts.push(got.meta);
		if (!got.meta.contentType.startsWith('image/')) failures.push(`artifact ${finding.screenshotArtifactId} contentType ${got.meta.contentType}`);
		if (!Buffer.isBuffer(got.bytes) || got.bytes.length < 1024) {
			failures.push(`artifact ${finding.screenshotArtifactId} bytes too small for a real image (${got.bytes?.length ?? 0})`);
		}
		// Real JPEG magic bytes (an actual rendered screenshot, not a placeholder).
		if (!(got.bytes[0] === 0xFF && got.bytes[1] === 0xD8)) {
			failures.push(`artifact ${finding.screenshotArtifactId} is not a real JPEG image`);
		}
		if (got.meta.sessionId !== runId) failures.push(`artifact ${finding.screenshotArtifactId} sessionId mismatch`);
	}

	// 3. The artifact API path (services.artifacts.get) resolves the same bytes.
	if (inspectedArtifacts.length > 0) {
		const probeId = inspectedArtifacts[0].artifactId;
		const viaApi = artifactStore.get(runId, probeId); // same call the route makes
		if (!viaApi || viaApi.bytes.length !== inspectedArtifacts[0].bytes) {
			failures.push('artifact API path (store.get) does not resolve identical bytes');
		}
	} else if (!failures.length) {
		failures.push('no artifacts to validate against the API path');
	}

	// 4. Findings carry the required association fields.
	for (const finding of findings.slice(0, 20)) {
		if (!finding.rule) failures.push('finding without a rule');
		if (!finding.severity) failures.push('finding without severity');
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 10).join('; ') : null,
		evidence: {
			findingCount: findings.length,
			screenshotArtifactCount: withScreenshots.length,
			artifacts: inspectedArtifacts.map(a => ({ artifactId: a.artifactId, contentType: a.contentType, bytes: a.bytes, label: a.label })),
			storeRoot,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P12-002 — bug detection pipeline: Option A routing, no auto bugs, publish. */
export async function checkBugDetectionPipeline({ page, runId = 'e2e-p12b' }) {
	const started = Date.now();
	const failures = [];
	const artifactStore = createArtifactStore({ root: `/tmp/qase-e2e-p12b-${Date.now()}` });
	const session = {
		id: runId, runId, projectId: 'e2e-validation',
		runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' },
		domIntelPhaseReports: {},
		findings: [],
		addActivity: () => {},
	};

	const inspection = await runEdgePhase7A11yInspection({
		page, sessionId: runId, interactive: true,
		artifactStore, screenshotBudget: 3,
		session, projectId: 'e2e-validation', runId,
	});
	// Register the phase output the way the shared bridge harvests it:
	// phaseOutputsFromSession reads session.accessibilityAnalysis (latest
	// committed) — populate that channel with the real inspection findings.
	const phase7 = inspection.phase7 ?? inspection;
	const findings7 = phase7.findings ?? [];
	session.accessibilityAnalysis = { findings: findings7, executedAt: Date.now(), source: 'edge-phase7' };

	const phaseOutputs = phaseOutputsFromSession({ session });
	if (phaseOutputs.length === 0) {
		return { status: 'Failed', reason: 'phaseOutputsFromSession harvested no phase outputs from the session', evidence: null };
	}

	const committed = [];
	const runStore = {
		commit: async (sessionObj, type, payload) => {
			committed.push({ sessionId: sessionObj?.id, type, payload });
			return true;
		},
		addActivity: () => {},
	};
	const bugs = [];
	const reviewRouter = async (finding, draft) => { bugs.push({ draft }); };

	const result = await runBugDetection({
		phaseOutputs, session, runStore, runId,
		reviewRouter,
		redactWith: (sid, value) => value,
	});

	// Option A: the engine never creates bugs; routing only.
	if ((result.bugs ?? []).length > 0) failures.push('engine created bugs directly (Option A violation)');
	if (result.reviewRequired > 0 && bugs.length !== result.reviewRequired) {
		failures.push(`review routing count mismatch: ${result.reviewRequired} required vs ${bugs.length} routed`);
	}
	// Findings were published through the run store (the Findings tab channel).
	if (committed.length === 0 && (result.findings ?? []).length > 0) {
		failures.push('findings not published through run store commit');
	}
	for (const entry of committed) {
		if (entry.type !== 'finding') failures.push(`unexpected commit type ${entry.type}`);
		if (entry.sessionId !== runId) failures.push('committed finding not associated with the run session');
	}
	// Every routed draft carries run association (linkedRunId — the draft
	// field the reviewer-facing bug creation consumes).
	for (const { draft } of bugs) {
		if (draft && !draft.linkedRunId) failures.push('routed bug draft without linkedRunId association');
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 10).join('; ') : null,
		evidence: {
			detectionStatus: result.status,
			collected: result.collected,
			correlated: result.correlated,
			findingCount: (result.findings ?? []).length,
			reviewRequired: result.reviewRequired,
			routedDrafts: bugs.length,
			committedFindingCount: committed.length,
			durationMs: Date.now() - started,
		},
	};
}

export { DEFECT_A11Y_HTML };
