/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S6 (#23505).
 *
 * Evidence capture and the 24-field bug report for Safari defects.
 * REUSES the spine's evidence machinery (qa/bugDetection/evidence.js —
 * manifests, capture policy, sensitive-region skip) and the Safari
 * screenshot adapter (safari/screenshotAdapter.js — W3C Take Screenshot
 * through the shared artifactStore, honest Safari identity).
 *
 * What this module adds:
 *   - live capture wiring: given a live Safari page facade + finding,
 *     capture a viewport screenshot as finding evidence (fail-closed: a
 *     capture failure is RECORDED on the manifest, the finding proceeds
 *     without the evidence claim, never fabricated)
 *   - the extended manifest kinds the prompt defines: safari-screenshot,
 *     dom, technical, metadata blocks
 *   - the 24-field bug report generation from a stamped finding + its
 *     manifest + review routing (priority UNSET — requires review; AI
 *     advisory fields labeled as such)
 */
import { buildEvidenceManifest, capturePolicy, attachEvidenceManifest } from '../../qa/bugDetection/evidence.js';
import { findingToBugInput } from '../../domIntelligence/bugDetection.js';
import { redactText } from '../../qa/redact.js';

export const SAFARI_EVIDENCE_VERSION = '1.0.0';

const MAX_BUG_REPORT_FIELDS = 24;
const MAX_REPORT_TEXT = 2000;

/**
 * Live Safari screenshot capture for a finding. The caller supplies the
 * Safari screenshot adapter (pageFacade-backed, W3C Take Screenshot) and
 * the session. Honest outcomes:
 *   - captured → { status: 'captured', artifactId }
 *   - capability/session unavailable → recorded limitation, finding proceeds
 *   - failure → recorded, never thrown, never faked
 */
export async function captureSafariFindingScreenshot({ finding, session, screenshotAdapter, policy = capturePolicy() } = {}) {
	if (!policy?.captures?.screenshot) {
		return { status: 'skipped', reason: 'Screenshot capture disabled by evidence policy.' };
	}
	if (!screenshotAdapter?.captureViewport || !session?.id) {
		return { status: 'unavailable', reason: 'No live Safari screenshot adapter or session — no evidence written, nothing fabricated.' };
	}
	const sensitive = isSensitiveFinding(finding);
	if (sensitive) {
		return { status: 'skipped', reason: `Sensitive region (${sensitive}) — element screenshot skipped by policy.` };
	}
	const captured = await screenshotAdapter.captureViewport(session, { label: `safari-defect:${String(finding?.id ?? 'x').slice(0, 24)}` });
	if (captured?.ok && captured?.data?.artifactId) {
		return { status: 'captured', artifactId: captured.data.artifactId, ts: captured.data?.savedAt ?? null };
	}
	return {
		status: 'failed',
		reason: String(captured?.reason ?? 'Safari screenshot capture failed').slice(0, 300),
		failedAt: new Date().toISOString(),
	};
}

function isSensitiveFinding(finding) {
	const inputType = String(finding?.data?.inputType ?? '').toLowerCase();
	if (/password|secret|token|api[-_]?key/.test(inputType)) return 'credential field';
	const selector = String(finding?.selector ?? '').toLowerCase();
	if (/password|token|secret|credit[-_]?card|card[-_]?number|cvv/.test(selector)) return 'sensitive selector';
	return null;
}

/**
 * Extended manifest with the prompt's Safari evidence kinds — additive on
 * the spine's manifest (which already covers screenshot/dom/runtime/
 * interaction). The kinds and their honest states:
 *   - safari-screenshot: captured | absent | failed (live-capture result)
 *   - dom: element context + selector + snapshot refs
 *   - technical: engine/browser/OS facts, session id, job id
 *   - metadata: defect category, outcome, workflow link, review state
 */
export function buildSafariEvidenceManifest({ finding, liveCaptureResult = null, policy = capturePolicy() } = {}) {
	const base = buildEvidenceManifest({ finding, policy });
	const entries = base?.entries ?? [];
	const safariDefect = finding?.safariDefect ?? null;

	// Safari-screenshot entry from the live-capture result (or an honest
	// absent state when live capture was never attempted).
	if (liveCaptureResult) {
		const { status, artifactId, reason, ts, failedAt } = liveCaptureResult;
		if (status === 'captured') {
			entries.push({ kind: 'safari-screenshot', status: 'captured', artifactId: String(artifactId).slice(0, 64), ts: ts ?? null, pageUrl: finding?.url ?? null });
		} else if (status === 'failed') {
			entries.push({ kind: 'safari-screenshot', status: 'failed', reason: String(reason).slice(0, 300), failedAt: failedAt ?? new Date().toISOString(), pageUrl: finding?.url ?? null });
		} else {
			entries.push({ kind: 'safari-screenshot', status: 'absent', reason: String(reason ?? 'Live Safari screenshot not captured').slice(0, 300), pageUrl: finding?.url ?? null });
		}
	} else if (policy?.captures?.screenshot && !finding?.artifactId) {
		entries.push({ kind: 'safari-screenshot', status: 'absent', reason: 'No live Safari session at manifest build time — no screenshot evidence claimed.' });
	}

	// Technical block: engine facts, honest nulls.
	const engine = safariDefect?.engine ?? {};
	entries.push({
		kind: 'technical',
		status: 'available',
		engine: engine.engine ?? null,
		browser: engine.browser ?? null,
		browserVersion: engine.browserVersion ?? null,
		operatingSystem: engine.operatingSystem ?? null,
		osVersion: engine.osVersion ?? null,
		userAgent: engine.userAgent ? redactText(String(engine.userAgent), 300) : null,
		viewport: engine.viewport ?? null,
		runId: engine.executionId ?? null,
	});

	// Metadata block: defect classification + review state.
	entries.push({
		kind: 'metadata',
		status: 'available',
		safariDefectCategory: safariDefect?.category ?? null,
		safariDefectStatus: safariDefect?.status ?? null,
		outcome: safariDefect?.outcome ?? null,
		needsManualReview: safariDefect?.needsManualReview ?? false,
		workflowId: finding?.correlation?.workflow?.workflowId ?? null,
		detector: finding?.detector ?? finding?.source ?? null,
	});

	return { ...base, version: SAFARI_EVIDENCE_VERSION, entries: entries.slice(0, 16) };
}

/**
 * 24-field Safari bug report from a stamped finding. Built from the
 * finding's own evidence + the spine's bugDraft — priority is deliberately
 * UNSET (requires review), AI advisory fields are labeled, sensitive text
 * is redacted, and every field that has no honest value is null (never
 * invented).
 */
export function buildSafariBugReport(finding, { runId = null, aiAdvisory = null } = {}) {
	const draft = findingToBugInput(finding, { runId });
	const safariDefect = finding?.safariDefect ?? {};
	const manifest = finding?.evidenceManifest ?? null;
	const fields = {
		// 1-6 identity + classification
		title: redactText(draft.title, MAX_REPORT_TEXT),
		description: redactText(draft.description, MAX_REPORT_TEXT * 2),
		severity: draft.severity,
		priority: null, // requires review — the engine never invents urgency
		category: safariDefect.category ?? draft.defectCategory ?? draft.category,
		status: 'detected', // safariDefectStatus at report time; QA review owns the ladder
		// 7-12 browser/environment
		engine: draft.engine ?? safariDefect.engine?.engine ?? null,
		browser: safariDefect.engine?.browser ?? draft.engineFacts?.browser ?? null,
		browserVersion: safariDefect.engine?.browserVersion ?? draft.engineFacts?.browserVersion ?? null,
		operatingSystem: safariDefect.engine?.operatingSystem ?? null,
		osVersion: safariDefect.engine?.osVersion ?? null,
		viewport: safariDefect.engine?.viewport ?? null,
		// 13-18 repro + evidence
		steps: draft.steps,
		expected: redactText(String(finding?.expected ?? 'Not recorded'), MAX_REPORT_TEXT),
		actual: redactText(String(finding?.actual ?? 'Not recorded'), MAX_REPORT_TEXT),
		url: finding?.url ?? null,
		selector: finding?.selector ?? null,
		evidenceRefs: manifest ? summarizeEvidenceRefs(manifest) : draft.evidence,
		// 19-24 provenance + review
		linkedRunId: draft.linkedRunId ?? runId ?? null,
		verificationStatus: draft.verificationStatus,
		confirmationStatus: finding?.reviewRouting?.verification?.canConfirm ? 'confirmable' : 'requires-investigation',
		fingerprint: draft.fingerprint,
		firstDetectedAt: draft.firstDetectedAt,
		aiAdvisory: aiAdvisory ? { ...aiAdvisory, advisory: true, disclaimer: 'AI-generated analysis is advisory only — root causes are suspected, never confirmed, and the reviewer must validate before reporting.' } : null,
	};
	const nulls = Object.values(fields).filter(v => v === null).length;
	return {
		version: SAFARI_EVIDENCE_VERSION,
		fieldCount: Object.keys(fields).length,
		fieldCountAsserted: Object.keys(fields).length === MAX_BUG_REPORT_FIELDS,
		nullFieldCount: nulls,
		fields,
		// The bugDraft (spine shape) for the review-confirm path.
		bugDraft: draft,
	};
}

function summarizeEvidenceRefs(manifest) {
	const refs = [];
	for (const entry of manifest?.entries ?? []) {
		if (entry?.artifactId) refs.push({ kind: entry.kind, id: entry.artifactId });
	}
	return refs;
}
