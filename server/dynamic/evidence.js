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
		stage,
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
						const saved = await artifactStore.save({ session, type: 'png', kind: 'dynamic-defect', label: `dynamic-${classification.details?.defectKind ?? 'defect'}`, data: buffer });
						record.screenshotArtifactId = saved?.id ?? saved ?? null;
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
	return {
		async collect({ classification, page, snapshotPair = null, stage = 'after' }) {
			if (!classification?.finding) return null;
			const key = `${classification.details?.defectKind ?? ''}|${classification.details?.elementFingerprint ?? classification.details?.selector ?? ''}`;
			if (seen.has(key)) return null;
			if (records.length >= effective.maxEvidenceRecords) return null;
			seen.add(key);
			const evidence = await collectDynamicEvidence({ classification, page, session, artifactStore, snapshotPair, stage, policy: effective });
			if (evidence) records.push(evidence.redacted ?? evidence.record);
			return evidence;
		},
		get records() { return records.slice(); },
		get count() { return records.length; },
	};
}
