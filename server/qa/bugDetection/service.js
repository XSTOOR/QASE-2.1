/**
 * Phase 12 · BugDetectionService — central coordinator (#22880).
 *
 * REUSES everything Phases 02–11 built; this service only ORCHESTRATES:
 *   - Collection + cross-phase correlation + merge: existing
 *     domIntelligence/bugDetection.js (collectPhaseCandidates,
 *     correlateCandidates, mergeCandidates, phaseOutputsFromSession) — the
 *     engine's own findings are NOT re-collected (double-publish guard).
 *   - Verification: qa/classify.js (6 outcomes) via bugDetection/verification.js.
 *   - Root cause: correlation hints via bugDetection/rootCause.js.
 *   - Evidence manifest: bugDetection/evidence.js over the artifact store.
 *   - Duplicates: qa/dedupe.js scoring via bugDetection/duplicates.js.
 *
 * OPTION A (user-approved): the engine NEVER auto-creates bugs. Where the
 * old gate called bugService.create directly, findings now land in the
 * review queue with:
 *   - verification record (canConfirm etc.)
 *   - root cause assessment
 *   - evidence manifest
 *   - duplicate label vs existing findings AND bugs
 *   - a PRE-FILLED bug draft (findingToBugInput reuse) the reviewer can
 *     confirm via the existing review endpoint (qa/findingReview.js) —
 *     which creates the bug through the only sanctioned path.
 *
 * Never invented: severity/priority stay as detected; no expectations, no
 * business rules, no auto-status changes on existing bugs.
 */
import {
	normalizePhaseFinding, collectPhaseCandidates, correlateCandidates,
	shouldCreateBug, findingToBugInput, evidenceRefsOf, phaseOutputsFromSession,
} from '../../domIntelligence/bugDetection.js';
import { mergeCandidates } from '../findings.js';
import { verifyFinding } from './verification.js';
import { detectDuplicates } from './duplicates.js';
import { assessRootCause } from './rootCause.js';
import { buildEvidenceManifest, attachEvidenceManifest, capturePolicy } from './evidence.js';
import { harvestEdgeChannels } from './edgeChannels.js';

export const BUG_DETECTION_SERVICE_VERSION = '1.0.0';

const MAX_FINDINGS = 200;
const MAX_ERRORS = 20;


/**
 * Phase 4.3 (#24902): Plan ↔ Results reconciliation. The bug-detection pass
 * publishes findings after the report was committed (it fires on the
 * 'report' event), so the report's finding counters must be recomputed from
 * the session rows — never left at the pre-publish value. Idempotent and
 * fail-soft: sessions without a report are skipped, and the recompute is
 * driven entirely by session.findings (no invented numbers).
 */
function reconcileReportFindingCounts(session) {
	const report = session?.report;
	const rows = session?.findings;
	if (!report || !Array.isArray(rows)) return;
	report.findings = rows.length;
	const severities = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
	for (const row of rows) {
		if (row && typeof row.severity === 'string' && row.severity in severities) severities[row.severity] += 1;
	}
	report.bySeverity = severities;
}

export function createBugDetectionService({ runStore = null, bugService = null, priorFindings = null, priorBugs = null, env = process.env, artifactStore = null, edgeInspections = null } = {}) {
	const policy = capturePolicy(env);

	/**
	 * Full Phase 12 detection pass for a session: collect → correlate →
	 * merge → publish (existing machinery) → per-finding Phase 12 records
	 * (verification, root cause, evidence manifest, duplicate label) →
	 * review-required routing instead of auto bug creation.
	 */
	async function detectForSession({ session, reportEvent = null } = {}) {
		const runId = session?.id ?? null;
		const startedAt = Date.now();
		const errors = [];
		const recordError = (stage, error) => {
			if (errors.length < MAX_ERRORS) errors.push(`[${stage}] ${String(error?.message ?? error).slice(0, 200)}`);
		};

		try {
			// Phase 12 #24962: harvest the Edge candidate channels FIRST so the
			// spine's own collector sees them — networkRuntime issue candidates
			// and (when the caller provides an Edge-inspection provider) Edge
			// DOM inspection diagnostics. Additive and fail-soft: a harvest
			// error never breaks the existing pipeline.
			try {
				if (session?.domIntelPhaseReports && (Array.isArray(session.domIntelPhaseReports.networkRuntime) && session.domIntelPhaseReports.networkRuntime.length || edgeInspections)) {
					const channels = harvestEdgeChannels(session, { edgeInspections, runId });
					if (Object.keys(channels).length) {
						session.domIntelPhaseReports = { ...session.domIntelPhaseReports, ...channels };
					}
				}
			} catch (error) {
				recordError('edge-channels', error);
			}

			const phaseOutputs = phaseOutputsFromSession({
				session,
				bridges: {},
				reports: session?.domIntelPhaseReports ?? {},
			});

			let candidates = [];
			try {
				candidates = collectPhaseCandidates(phaseOutputs);
			} catch (error) {
				recordError('collect', error);
			}
			if (!candidates.length) {
				return { version: BUG_DETECTION_SERVICE_VERSION, status: 'skipped', reason: 'No phase findings to analyze.', runId, findings: 0, errors, elapsedMs: Date.now() - startedAt };
			}

			// Correlation + merge: existing machinery (≥3 distinct source
			// classes on the same element merge into one escalated finding).
			const correlated = correlateCandidates(candidates);
			const merged = mergeCandidates(correlated);

			// Prior rows for duplicate detection (bounded, fail-soft).
			const [existingFindings, existingBugs] = await loadPriors();

			let published = 0;
			let reviewRequired = 0;
			const reviewQueue = [];

			for (const finding of merged.slice(0, MAX_FINDINGS)) {
				try {
				// Phase 4.3 (#24902): findings published through this pass are
				// real, reviewable rows — they need the same lifecycle fields
				// the engine's publish path stamps (status/statusTs/statusNote),
				// otherwise the Results UI shows them as status-less rows the
				// status endpoints cannot update (observed live: status null).
				if (!finding.status) {
					finding.status = 'open';
					finding.statusTs = Date.now();
					finding.statusNote = '';
				}
				// Phase 12 records — every step fail-soft: a failed record
				// leaves the finding WITHOUT it (never a fabricated one).
				const verification = safeRecord('verification', () => verifyFinding(finding, verificationContext(finding, session)), errors);
				const duplicates = safeRecord('duplicates', () => detectDuplicates({ finding, existingFindings, existingBugs }), errors);
				const rootCause = safeRecord('rootCause', () => assessRootCause({ finding, correlation: correlationShapeFrom(finding) }), errors);
				const manifest = safeRecord('evidence', () => attachEvidenceManifest(finding, buildEvidenceManifest({
					finding,
					signals: signalsFromFinding(finding),
					snapshotReferences: finding?.data?.snapshotReferences ?? [],
					videoArtifacts: [],
					policy,
				})), errors);

					// OPTION A routing: would the old gate have created a bug?
					// Then the finding MUST go through human review — with the
					// pre-filled draft attached. Nothing is auto-created.
					const draft = shouldCreateBug(finding)
						? { bugDraft: findingToBugInput(finding, { runId }), routedAt: Date.now(), reason: 'Verified-defect criteria met — bug creation requires human review (Option A).' }
						: null;
					if (draft) reviewRequired++;

					const review = {
						required: Boolean(draft),
						verification: verification ? { outcome: verification.outcome, canConfirm: verification.canConfirm, needsAdditionalVerification: verification.needsAdditionalVerification, blockers: verification.blockers } : null,
						duplicateLabel: duplicates?.label ?? null,
						rootCauseClass: rootCause?.rootCauseClass ?? null,
						...draft,
					};
					finding.reviewRouting = review;
					if (manifest && finding.evidenceCaptureIssues?.length) review.evidenceCaptureIssues = finding.evidenceCaptureIssues;

					// Persist through the existing finding commit path. A commit
					// failure marks the finding partially completed but KEEPS it
					// in the session (honesty contract — same as qa/engine.js).
					if (session && runStore) {
						try {
							await runStore.commit(session, 'finding', { finding });
						} catch (error) {
							recordError('publish', error);
							finding.processingStatus = 'partially_completed';
						}
						if (!session.findings?.includes(finding)) session.findings = [...(session.findings ?? []), finding];
						// Phase 4.3 (#24902): Plan ↔ Results reconciliation. This
						// pass runs AFTER the engine committed the report (it is
						// triggered by the 'report' event), so every finding
						// published here must ALSO be reflected in the stored
						// report's counters — otherwise Results says N findings
						// while the session holds N+M rows (observed on the live
						// drytis.com run: report 7, session 10). Recomputed from
						// the session rows themselves, so the count can never
						// drift again. Fail-soft: a reportless session is skipped.
						reconcileReportFindingCounts(session);
					}
					published++;
					if (review.required) reviewQueue.push({ findingId: finding.id, outcome: verification?.outcome ?? null, duplicateLabel: review.duplicateLabel, rootCauseClass: review.rootCauseClass, severity: finding.severity });
				} catch (error) {
					recordError('finding', error);
				}
			}

			const status = errors.length ? 'partially completed' : 'completed';
			return {
				version: BUG_DETECTION_SERVICE_VERSION, status, runId,
				collected: candidates.length, correlated: correlated.length, merged: merged.length,
				published, reviewRequired,
				reviewQueue,
				findings: published, errors, elapsedMs: Date.now() - startedAt,
				reportEvent: reportEvent ? { type: reportEvent } : null,
			};
		} catch (error) {
			recordError('pipeline', error);
			return { version: BUG_DETECTION_SERVICE_VERSION, status: 'failed', runId, findings: 0, errors, elapsedMs: Date.now() - startedAt };
		}
	}

	async function loadPriors() {
		let findings = [];
		let bugs = [];
		try {
			if (typeof priorFindings === 'function') findings = await priorFindings() ?? [];
		} catch { /* priors are best-effort */ }
		try {
			if (typeof priorBugs === 'function') bugs = await priorBugs() ?? [];
		} catch { /* priors are best-effort */ }
		return [findings, bugs];
	}

	function verificationContext(finding, session) {
		return {
			targetReachable: session?.loaded !== false,
			baseHttpStatus: session?.observation?.status ?? session?.mainResponse?.status,
			runCount: session?.runCount ?? 1,
		};
	}

	/**
	 * Signal list for the evidence manifest, typed from the finding's own
	 * evidence refs (qa/correlation.js signal-type vocabulary). The refs are
	 * id-only records — no content — so typing is derived from their KIND,
	 * never guessed: network-record → network, dom-snapshot → dom_snapshot,
	 * artifact → console-class unavailable so it is omitted (manifest
	 * honesty: an artifact is a screenshot, not a runtime signal).
	 */
	function signalsFromFinding(finding) {
		const refs = evidenceRefsOf(finding);
		const signals = [];
		for (const ref of Array.isArray(refs) ? refs : []) {
			const kind = ref?.kind;
			if (kind === 'network-record') {
				signals.push({ type: 'network', id: String(ref.id ?? ref.url ?? '').slice(0, 64), url: ref.url, status: ref.status ?? null, ts: finding.ts, correlated: true });
			} else if (kind === 'dom-snapshot') {
				signals.push({ type: 'dom_snapshot', id: String(ref.id ?? '').slice(0, 64), url: finding.url, ts: finding.ts, correlated: true });
			}
		}
		return signals;
	}

	/**
	 * Correlation record shaped for assessRootCause (#22879) from the merged
	 * finding's OWN data (domIntelligence's merged groups carry data.
	 * agreedSources + data.evidenceRefs — a different but overlapping
	 * vocabulary). The ladder needs distinct signal TYPES: the source
	 * classes (console/network/functional/layout/…) are mapped onto the
	 * correlation.js type vocabulary HONESTLY — only classes that
	 * correspond to a real signal type are emitted; sources with no signal
	 * analogue (functional/layout/a11y/dynamic) are not invented as
	 * signals. evidenceRefs mirror the group's refs (ids only).
	 */
	function correlationShapeFrom(finding) {
		const data = finding?.data;
		if (!data?.evidenceRefs) return finding?.correlation ?? null;
		const refs = data.evidenceRefs;
		const signals = [];
		const push = (type, id) => signals.push({ type, id: String(id).slice(0, 64), ts: finding.ts });
		for (const artifactId of refs.artifacts ?? []) push('interaction', artifactId);
		for (const snapshotId of refs.snapshots ?? []) push('dom_snapshot', snapshotId);
		for (const failure of refs.network ?? []) push('network', failure?.url ?? `net-${signals.length}`);
		if (!signals.length) return finding?.correlation ?? null;
		const sourceClasses = Array.isArray(data.agreedSources) ? data.agreedSources : [];
		const signalTypes = [...new Set(signals.map(s => s.type))];
		// The root-cause hint: derived from the source classes actually
		// agreeing (network+dom → api_failure; console+interaction →
		// js_exception …) — same family logic as qa/correlation.js's
		// rootCauseType, applied to this vocabulary.
		const hasConsole = sourceClasses.includes('console');
		const hasNetwork = signalTypes.includes('network');
		const hasDom = signalTypes.includes('dom_snapshot');
		const type = (hasNetwork && hasDom) ? 'api_failure'
			: (hasConsole && (signalTypes.includes('interaction') || hasDom)) ? 'js_exception'
			: (hasNetwork && signalTypes.includes('interaction')) ? 'dom_change_failure'
			: 'mixed';
		return {
			evidenceRefs: signals.map(s => ({ type: s.type, id: s.id, ref: s.id, ts: s.ts })),
			rootCause: {
				type,
				confidence: Math.min(0.9, 0.5 + 0.1 * signalTypes.length),
				hint: `Correlation hint (not verified): ${sourceClasses.length} source(s) agree (${sourceClasses.join(', ') || 'single source'}).`,
				evidenceRefIds: signals.map(s => s.id).slice(0, 20),
			},
		};
	}

	return {
		version: BUG_DETECTION_SERVICE_VERSION,
		detectForSession,
		// Direct access for the wiring layer / tests.
		policy,
	};
}

function safeRecord(stage, build, errors) {
	try {
		return build();
	} catch (error) {
		if (errors.length < MAX_ERRORS) errors.push(`[${stage}] ${String(error?.message ?? error).slice(0, 200)}`);
		return null;
	}
}
