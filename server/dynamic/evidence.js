/**
 * Evidence collection for the Dynamic Engine (Phase 8.6).
 *
 * Failure-only, redacted, bounded: screenshots on SUSPECTED defects only
 * (before/during/after where the stage is known), DOM snapshot refs via the
 * Phase 4 snapshotEngine pair, a mid-animation capture ONLY when a defect is
 * suspected (configurable — never per frame). Video: capability probed and
 * reported honestly; absent capability is a recorded limitation, NEVER a
 * fabricated claim. Reuses Phase 7's redaction helpers.
 */
import { redactEvidenceRecord, isSensitiveEvidence } from '../functional/evidence.js';

export const DEFAULT_EVIDENCE_POLICY = Object.freeze({
	/** Screenshots only when a defect is suspected. */
	screenshotOnDefect: true,
	/** Screenshot timeout per attempt. */
	screenshotTimeoutMs: 2000,
	/** Max evidence records per dynamic cycle. */
	maxEvidenceRecords: 50,
	/** Mid-animation snapshot capture: only on suspected defect. */
	midAnimationCapture: 'defect-only',
});

/**
 * Phase 09 D: the honest stage vocabulary for dynamic evidence. Stages run
 * defect-adjacent only — never continuous recording. An engine cycle
 * captures (at most) a before-stage baseline for a suspected-defect scope,
 * an animation-start sample for animation-running observations, and a
 * completion sample after the observation window. A stage appears in
 * evidence_stages only when a capture actually ran at that stage.
 * Legacy engine call-sites pass the older 'during'/'after' strings; those
 * normalize to 'animation-start'/'completion' respectively so persisted
 * rows share one vocabulary.
 */
export const EVIDENCE_STAGES = Object.freeze({
	BEFORE: 'before',
	ANIMATION_START: 'animation-start',
	COMPLETION: 'completion',
});

/** Normalizes any legacy/unknown stage token to the Phase 09 D vocabulary. */
export function normalizeEvidenceStage(stage) {
	if (stage === EVIDENCE_STAGES.BEFORE) return EVIDENCE_STAGES.BEFORE;
	if (stage === EVIDENCE_STAGES.ANIMATION_START) return EVIDENCE_STAGES.ANIMATION_START;
	if (stage === EVIDENCE_STAGES.COMPLETION) return EVIDENCE_STAGES.COMPLETION;
	if (stage === 'during') return EVIDENCE_STAGES.ANIMATION_START;
	if (stage === 'after') return EVIDENCE_STAGES.COMPLETION;
	return EVIDENCE_STAGES.COMPLETION;
}

/**
 * Probes the video-recording capability honestly. The QA browser path does
 * not create contexts with recordVideo — when absent, the recorded
 * limitation string is returned and NO video evidence is ever claimed.
 */
export function probeVideoCapability({ context = null } = {}) {
	const options = safe(() => context?._recorderOptions ?? null);
	const enabled = Boolean(options || safe(() => context?.recording));
	return {
		supported: enabled === true,
		artifactKind: 'video',
		limitation: enabled ? null : 'video recording not supported in the QA browser path',
	};
}

const safe = fn => { try { return fn(); } catch { return null; } };

/**
 * collectDynamicEvidence({ classification, page, session, artifactStore,
 * snapshotPair, stage }) → { screenshotArtifactId, snapshotReferences,
 * domEvidence, redacted } or null when the classification is not a defect.
 * Never throws into the run loop.
 */
export async function collectDynamicEvidence({ classification, page, session, artifactStore = null, snapshotPair = null, stage = 'after', policy = {} } = {}) {
	if (!classification?.finding) return null;
	const effective = { ...DEFAULT_EVIDENCE_POLICY, ...policy };
	const record = {
		collectedAt: new Date().toISOString(),
		runId: session?.runId ?? session?.id ?? null,
		testStepId: classification.details?.testStepId ?? null,
		dynamicClass: classification.dynamicClass,
		defectKind: classification.details?.defectKind ?? null,
		animationId: classification.details?.animationId ?? null,
		elementFingerprint: classification.details?.elementFingerprint ?? null,
		stage: normalizeEvidenceStage(stage),
		pageUrl: null,
		screenshotArtifactId: null,
		snapshotReferences: [],
		domEvidence: null,
		collectionError: null,
	};
	try {
		if (page && !page.isClosed?.()) {
			record.pageUrl = page.url?.() ?? classification.details?.pageUrl ?? null;
			// Element-scoped DOM evidence (read-only), redacted at the boundary.
			const selector = classification.details?.selector;
			if (selector) {
				record.domEvidence = await page.evaluate(sel => {
					const el = document.querySelector(sel);
					if (!el) return { found: false, selector: sel };
					const rect = el.getBoundingClientRect();
					return {
						found: true,
						selector: sel,
						tagName: el.tagName.toLowerCase(),
						role: el.getAttribute('role') || null,
						classes: Array.from(el.classList).slice(0, 20),
						visible: rect.width > 0 && rect.height > 0,
						rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
					};
				}, selector).catch(() => null);
			}
			// Screenshot on suspected defect only; element-scoped when a
			// selector exists, full page otherwise. Sensitive regions never
			// get element screenshots.
			const sensitive = isSensitiveEvidence({ inputType: classification.details?.inputType, elementType: classification.details?.elementType });
			if (effective.screenshotOnDefect && !sensitive && artifactStore && typeof artifactStore.save === 'function') {
				try {
					const buffer = await screenshotScoped(page, selector, effective.screenshotTimeoutMs);
					if (buffer) {
						// REAL contract: save(session, { type, fileName, bytes, label });
						// meta carries `.artifactId`. The capture type is recorded
						// honestly so the frontend can label Full Page vs Viewport.
						const fullPage = !selector;
						const saved = await artifactStore.save(session, {
							type: 'screenshot',
							fileName: `dynamic-${classification.details?.defectKind ?? 'defect'}-${fullPage ? 'fullpage' : 'element'}.png`,
							bytes: buffer,
							label: `dynamic-${classification.details?.defectKind ?? 'defect'}`,
						});
						record.screenshotArtifactId = saved?.artifactId ?? null;
						record.screenshotType = fullPage ? 'full-page' : 'element';
					}
				} catch { /* best effort; its absence is honest */ }
			}
		}
		// Phase 4 snapshot references (the pair around the observation).
		if (snapshotPair) {
			record.snapshotReferences = [snapshotPair].flat().filter(Boolean).map(s => s?.snapshotId ?? s).filter(Boolean);
		}
	} catch (error) {
		record.collectionError = String(error?.message ?? error).slice(0, 200);
	}
	return { record, redacted: redactEvidenceRecord(record) };
}

async function screenshotScoped(page, selector, timeoutMs) {
	if (selector) {
		try {
			const locator = page.locator(selector).first();
			return await locator.screenshot({ timeout: timeoutMs });
		} catch { /* fall through to full page */ }
	}
	try {
		return await page.screenshot({ timeout: timeoutMs });
	} catch {
		return null;
	}
}

/**
 * Bounded evidence collector for one dynamic cycle: at most
 * maxEvidenceRecords records, de-duplicated by defect kind + element.
 */
export function createEvidenceCollector({ artifactStore = null, session = null, policy = {} } = {}) {
	const effective = { ...DEFAULT_EVIDENCE_POLICY, ...policy };
	const records = [];
	const seen = new Set();
	// Phase 09 D: stage tracking per defect key — evidence_stages on the
	// persisted event lists ONLY stages where a capture actually ran.
	const stagesByDefectKey = new Map();
	return {
		async collect({ classification, page, snapshotPair = null, stage = 'after' }) {
			if (!classification?.finding) return null;
			const key = `${classification.details?.defectKind ?? ''}|${classification.details?.elementFingerprint ?? classification.details?.selector ?? ''}`;
			if (seen.has(key)) return null;
			if (records.length >= effective.maxEvidenceRecords) return null;
			seen.add(key);
			const evidence = await collectDynamicEvidence({ classification, page, session, artifactStore, snapshotPair, stage, policy: effective });
			if (evidence) {
				records.push(evidence.redacted ?? evidence.record);
				const normalized = normalizeEvidenceStage(stage);
				if (!stagesByDefectKey.has(key)) stagesByDefectKey.set(key, new Set());
				stagesByDefectKey.get(key).add(normalized);
			}
			return evidence;
		},
		get records() { return records.slice(); },
		get count() { return records.length; },
		/** Phase 09 D: honest stage list for a defect key (deduped, sorted). */
		stagesFor(classification) {
			const key = `${classification?.details?.defectKind ?? ''}|${classification?.details?.elementFingerprint ?? classification?.details?.selector ?? ''}`;
			const stages = stagesByDefectKey.get(key);
			return stages ? [...stages].sort() : [];
		},
	};
}
