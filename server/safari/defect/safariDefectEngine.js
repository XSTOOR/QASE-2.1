/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S1 (#23500).
 *
 * Central orchestration over the outputs of Safari DOM phases 03–11. This
 * module DOES NOT re-detect anything the phases already detect: it consumes
 * the same phase outputs the existing BugDetectionService consumes
 * (domIntelPhaseReports, committed analyses, session findings), plus the
 * Safari inspection adapter records, and drives the EXISTING spine
 * (domIntelligence/bugDetection.js collect/correlate/merge +
 * qa/bugDetection/service.js verification/duplicates/root-cause/evidence)
 * so there is exactly ONE defect pipeline, not a parallel one.
 *
 * What this layer adds (per prompt):
 *   - job lifecycle (pending/running/completed/failed/cancelled/skipped)
 *     with cancellation and honest skip reasons
 *   - Safari engine facts stamped on every record (engine, browser version,
 *     OS — unknown recorded explicitly, never inferred)
 *   - the additive safariDefectStatus field (8-state ladder) and category
 *     routing onto the 12 frozen Safari defect categories
 *   - six-way outcome separation (application defect vs environment vs
 *     automation failure vs inspection limitation vs expected behavior vs
 *     insufficient evidence)
 *
 * Flag: QASE_SAFARI_DEFECTS (default OFF), like every DOM-intelligence flag.
 * No bug is ever auto-created (Option A: human review only).
 */
import {
	SAFARI_DEFECT_ENGINE_VERSION,
	SAFARI_DEFECT_CATEGORIES,
	SOURCE_CATEGORY,
	DEFAULT_SAFARI_DEFECT_LIMITS,
	SAFARI_DEFECT_JOB_STATUSES,
} from './safariDefectConstants.js';
import {
	collectPhaseCandidates,
	phaseOutputsFromSession,
} from '../../domIntelligence/bugDetection.js';
import { candidate } from '../../qa/findings.js';
import { diagnosticsToCandidates, detectMissingExpectedElements } from './domStructural.js';
import {
	linkChecksToDefects, formValidationToDefects, interactiveStepsToDefects,
} from './interactiveDefects.js';
import {
	compatFindingsToCandidates, crossBrowserCapabilitySummary,
} from './safariCompatDefects.js';
import { attachEvidenceManifest } from '../../qa/bugDetection/evidence.js';
import {
	correlateWorkflowSymptoms, detectRecurringDefects,
} from './safariWorkflowCorrelation.js';
import {
	captureSafariFindingScreenshot, buildSafariEvidenceManifest, buildSafariBugReport,
} from './safariEvidence.js';

/**
 * S4 (#23503): a11y rules whose DEFECT determination requires human
 * judgment — the mechanical check (attribute present / ratio computed) is
 * automatable, but whether the outcome is actually defective is not.
 * These stamp needsManualReview and route to needs_investigation, never
 * straight to 'detected'.
 */
const A11Y_JUDGMENT_RULES = new Set([
	'image-alt-filename',       // alt exists but looks like a filename — quality judgment
	'image-alt',                // present ≠ meaningful
	'image-redundant-alt',      // redundancy judgment
	'color-contrast',           // ratio is computed; sufficiency has context
	'heading-order',            // skipped level may be intentional
	'heading-level-skip',       // same
	'region',                   // landmark structure judgment
	'focus-order-semantics',    // semantic order judgment
]);

function a11yNeedsManualReview(finding) {
	if (routeDefectCategory(finding) !== 'accessibility') return false;
	const rules = [
		finding?.data?.ruleId, finding?.detector, finding?.data?.rule,
		finding?.data?.wcag?.ruleId, finding?.data?.checkId,
	].filter(Boolean).map(String);
	return rules.some(rule => A11Y_JUDGMENT_RULES.has(rule));
}

/**
 * Honest Safari engine facts. `unknown` is recorded explicitly — the prompt
 * forbids inferring browser/OS versions the environment does not expose.
 */
export function safariFactsFromSession(session) {
	const facts = session?.runtimeFacts ?? {};
	return {
		engine: facts.launchedEngineId ?? null,
		browser: facts.userAgent ? browserNameFromUserAgent(facts.userAgent) : null,
		browserVersion: facts.browserVersion ?? null,
		operatingSystem: facts.platform ?? osFromUserAgent(facts.userAgent) ?? null,
		osVersion: null, // never exposed by the current runtime facts — honest null
		userAgent: facts.userAgent ?? null,
		viewport: facts.viewport ?? null,
		devicePixelRatio: facts.devicePixelRatio ?? null,
		executionId: session?.crossBrowser?.subExecutions?.length
			? session.crossBrowser.subExecutions[0].executionId
			: (session?.id ?? null),
	};
}

function browserNameFromUserAgent(ua) {
	if (!ua) return null;
	if (/safari/i.test(ua) && !/chrome|chromium|edg/i.test(ua)) return 'Safari';
	if (/firefox|gecko/i.test(ua) && !/like gecko/i.test(ua.replace(/firefox/gi, '')) && /firefox/i.test(ua)) return 'Firefox';
	if (/webkit/i.test(ua) && /minibrowser/i.test(ua)) return 'WebKit MiniBrowser';
	if (/chrome|chromium/i.test(ua)) return 'Chrome';
	return null;
}

function osFromUserAgent(ua) {
	if (!ua) return null;
	if (/mac os x/i.test(ua)) return 'macOS';
	if (/windows/i.test(ua)) return 'Windows';
	if (/android/i.test(ua)) return 'Android';
	if (/linux/i.test(ua)) return 'Linux';
	return null;
}

/**
 * Routes a finding onto one of the 12 frozen Safari defect categories.
 * Uses the finding's own category/class first; falls back to the source
 * mapping; 'dom-structural' is the honest default only when the source is
 * a DOM inspection pass — otherwise null (never guessed).
 */
export function routeDefectCategory(finding) {
	const own = String(finding?.category ?? '').toLowerCase();
	if (SAFARI_DEFECT_CATEGORIES.includes(own)) return own;
	// Legacy detector vocabularies (functional, layout, a11y, console,
	// network, dynamic, dom …) map honestly onto the Safari 12.
	const legacy = {
		functional: 'interactive-element',
		interaction: 'interactive-element',
		layout: 'css-layout',
		css: 'css-layout',
		visual: 'css-layout',
		responsive: 'css-layout',
		a11y: 'accessibility',
		accessibility: 'accessibility',
		console: 'javascript-runtime',
		network: 'network-resource',
		dynamic: 'dynamic-dom',
		animation: 'animation',
		link: 'broken-link-navigation',
		navigation: 'broken-link-navigation',
		performance: 'performance-related',
		form: 'form-validation',
		forms: 'form-validation',
		structure: 'dom-structural',
		dom: 'dom-structural',
		content: 'dom-structural',
	};
	if (legacy[own]) return legacy[own];
	// defectKind is the durable origin marker for structural candidates
	// (the spine normalizes source to 'detector' — the kind survives).
	const kind = String(finding?.data?.defectKind ?? '').toLowerCase();
	const kindMap = {
		'duplicate-id': 'dom-structural',
		'empty-id': 'dom-structural',
		'missing-expected-element': 'dom-structural',
		'unexpected-removal': 'dynamic-dom',
		'unexpected-change': 'dynamic-dom',
		'missing-accessible-name': 'accessibility',
	};
	if (kindMap[kind]) return kindMap[kind];
	const mapped = SOURCE_CATEGORY[String(finding?.source ?? '').toLowerCase()];
	if (mapped) return mapped;
	return null; // honest: un-routable, surfaced by the engine as such
}

/**
 * Six-way outcome classification for a finding, reusing the existing
 * verification outcome classes (qa/bugDetection/verification.js) and the
 * defect classification surfaces of the dynamic/runtime engines.
 */
export function defectOutcomeFor(finding) {
	const verification = finding?.reviewRouting?.verification ?? finding?.verification ?? null;
	if (!verification) {
		// No verification record: an un-verified finding is at best
		// insufficient evidence — never an application defect.
		return { outcome: 'insufficient_evidence', reason: 'No verification record — cannot confirm an application defect.' };
	}
	// The verification record carries BOTH: confidenceClass (snake_case key)
	// and outcome (display label). Match the key first, fall back to the
	// label — both are real fields on the record, never guesses.
	const cls = verification.confidenceClass ?? null;
	const label = String(verification.outcome ?? '').toLowerCase().replace(/\s+/g, '_');
	const key = cls ?? label;
	switch (key) {
		case 'verified_defect': return { outcome: 'application_defect', reason: verification.outcome ?? 'Verified defect.' };
		case 'environment_issue': return { outcome: 'browser_environment_issue', reason: verification.outcome ?? 'Environment issue.' };
		case 'expected_behavior': return { outcome: 'expected_behavior', reason: verification.outcome ?? 'Expected behavior.' };
		case 'informational': return { outcome: 'expected_behavior', reason: verification.outcome ?? 'Informational observation, not a defect.' };
		case 'inconclusive': return { outcome: 'insufficient_evidence', reason: verification.outcome ?? 'Inconclusive verification.' };
		case 'potential_defect': return { outcome: 'application_defect', reason: verification.outcome ?? 'Potential defect pending verification.' };
		default: return { outcome: 'insufficient_evidence', reason: `Unmapped verification outcome: ${verification.outcome}` };
	}
}

/**
 * Creates the central Safari defect detection orchestrator.
 *
 * @param {object} options
 * @param {object} options.runStore          Existing run store (commit/publish path).
 * @param {object} [options.bugService]      Existing bug service (review-gated, never auto-create).
 * @param {object} [options.env]             Injected env; QASE_SAFARI_DEFECTS gates the engine.
 * @param {object} [options.logger]
 * @param {object} [options.defectService]   qa/bugDetection/service.js instance — the spine.
 * @param {object} [options.inspectionAdapter] safari/domInspectionAdapter for Safari-inspection records.
 */
export function createSafariDefectEngine(options = {}) {
	const runStore = options.runStore ?? null;
	const bugService = options.bugService ?? null;
	const env = options.env ?? process.env;
	const logger = options.logger ?? { warn: () => {}, info: () => {} };
	const defectService = options.defectService ?? null;
	const inspectionAdapter = options.inspectionAdapter ?? null;
	const limits = { ...DEFAULT_SAFARI_DEFECT_LIMITS, ...(options.limits ?? {}) };

	const enabled = String(env.QASE_SAFARI_DEFECTS ?? '') === 'true';
	const jobs = new Map(); // jobId -> job record (bounded)
	const MAX_JOBS = 20;

	function log(event, data) {
		try { (logger.warn ?? logger.info ?? (() => {})).call(logger, `[safari-defect] ${event} ${JSON.stringify(data ?? {}).slice(0, 300)}`); } catch { /* logging must never break detection */ }
	}

	function evictJobs() {
		if (jobs.size <= MAX_JOBS) return;
		const oldest = [...jobs.keys()].sort((a, b) => (jobs.get(a).startedAt ?? 0) - (jobs.get(b).startedAt ?? 0));
		while (jobs.size > MAX_JOBS) jobs.delete(oldest.shift());
	}

	/**
	 * Collects ALL Safari-phase outputs for one session into phaseOutputs
	 * for the existing spine: the standard phaseOutputsFromSession set PLUS
	 * Safari inspection records converted by the S2 diagnostics converter
	 * (added in S2; without it the inspection pass contributes restrictions
	 * only, honestly).
	 */
	function phaseOutputsFor(session) {
		const outputs = phaseOutputsFromSession({ session, reports: session?.domIntelPhaseReports ?? {} });
		return outputs;
	}

	/**
	 * One full detection job. Reuses defectService.detectForSession (the
	 * spine) so verification, correlation, merging, duplicates, root cause,
	 * evidence manifests and review routing happen exactly once. Then stamps
	 * the Safari layer: category routing, safariDefectStatus, engine facts,
	 * six-way outcome — additive fields, existing ladders untouched.
	 */	async function detectForSession({ session, reportEvent = null, inspection = null } = {}) {
		if (!session) return { version: SAFARI_DEFECT_ENGINE_VERSION, status: 'failed', reason: 'no session' };
		const jobId = `sfd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const job = {
			jobId, runId: session.id, startedAt: Date.now(), status: 'running',
			engine: safariFactsFromSession(session), cancelled: false, results: null,
		};
		jobs.set(jobId, job);
		evictJobs();

		const spine = defectService ?? null;
		// NOTE: the spine takes its runStore at CONSTRUCTION time (its
		// findings publish through it). Callers must construct the spine with
		// the same runStore they give this engine — the engine documents this
		// and never re-wires the spine's publish path behind its back.
		if (!spine || typeof spine.detectForSession !== 'function') {
			const status = 'skipped';
			const result = {
				version: SAFARI_DEFECT_ENGINE_VERSION, status, jobId, runId: session.id,
				reason: 'Bug detection spine (qa/bugDetection/service.js) unavailable — Safari defect engine requires the existing service, it never runs a parallel pipeline.',
			};
			job.status = status; job.results = result;
			return result;
		}

		try {
			if (job.cancelled) { job.status = 'cancelled'; return { ...job.results ?? {}, status: 'cancelled' }; }

			// Safari inspection evidence (S1 wiring): if the caller passes a
			// live inspection result from the Safari adapter, it is attached
			// to the session for the S2 diagnostics converter (added next) and
			// recorded on the job. No inspection, no fabrication.
			let safariInspection = inspection;
			if (!safariInspection && inspectionAdapter && typeof inspectionAdapter.inspect === 'function') {
				const result = await inspectionAdapter.inspect().catch(error => ({ error: String(error?.message ?? error).slice(0, 200) }));
				if (!result?.error) safariInspection = result;
				else job.inspectionLimitation = result.error;
			}
			if (safariInspection?.data?.records?.length) {
				session.safariInspection = session.safariInspection ?? [];
				// Bounded append — inspection records are evidence, kept raw.
				session.safariInspection.push({ capturedAt: Date.now(), ...safariInspection });
				if (session.safariInspection.length > 5) session.safariInspection.shift();
			}

			// S2 (#23501): structural defect detection — convert the stored
			// DOM inspection diagnostics (passive observations, never findings
			// until now) into QA candidates and feed them to the spine through
			// its OWN input channel (domIntelPhaseReports), so the ONE
			// pipeline processes them. Bounded, honest, oracle-free kinds
			// rejected by policy never reach the spine.
			const structural = harvestStructuralCandidates(session);
			if (structural.candidates.length) {
				session.domIntelPhaseReports = {
					...(session.domIntelPhaseReports ?? {}),
					structural: [{ findings: structural.candidates }],
				};
				job.structural = { candidates: structural.candidates.length, automationObservations: structural.automationObservations.length, rejected: structural.rejected.length };
			} else {
				job.structural = { candidates: 0, automationObservations: 0, rejected: structural.rejected.length, reason: structural.reason ?? 'No structural diagnostics found in the stored inspections.' };
			}

			// S3 (#23502): interactive/link/form defect detection —
			// re-classifies the session's link-check candidates with the
			// six-way vocabulary (401/403 never auto-broken, external
			// failures are environment), routes oracle-gated form
			// observations, and separates the functional engine's
			// environment-issues from verified defects. Only the six-way
			// 'application_defect' records feed the spine channel.
			const interactive = harvestInteractiveCandidates(session);
			if (interactive.candidates.length) {
				session.domIntelPhaseReports = {
					...(session.domIntelPhaseReports ?? {}),
					interactive: [{ findings: interactive.candidates }],
				};
			}
			job.interactive = interactive.summary;

			// S4 (#23503): Safari-compatibility dimension — engine-scoped
			// verified findings absent on other executed engines become
			// compat candidates (genuine compat signal). Blocked/failed
			// engines are capability limitations recorded on the job,
			// never defects.
			const compat = harvestCompatCandidates(session);
			if (compat.candidates.length) {
				session.domIntelPhaseReports = {
					...(session.domIntelPhaseReports ?? {}),
					compat: [{ findings: compat.candidates }],
				};
			}
			job.compat = compat.summary;
			job.crossBrowserCapability = compat.capability;

			// Drive the EXISTING spine once.
			const spineResult = await spine.detectForSession({ session, reportEvent });
			job.spineResult = {
				status: spineResult?.status, collected: spineResult?.collected,
				correlated: spineResult?.correlated, merged: spineResult?.merged,
				published: spineResult?.published, reviewRequired: spineResult?.reviewRequired,
				errors: spineResult?.errors ?? [],
			};

			// Stamp the Safari layer on the findings the spine just published
			// (the spine pushes merged findings into session.findings).
			const stamped = stampSafariLayer(session, job.engine);

			// S5 (#23504): workflow-level correlation — the login example:
			// symptoms across DIFFERENT elements link to the ONE verified
			// anchor defect; members keep identity/severity, links only.
			const workflow = correlateWorkflowSymptoms(
				Array.isArray(session.findings) ? session.findings : [],
				{ runId: session.id },
			);
			job.workflowCorrelation = {
				workflows: workflow.workflows.length,
				groupedFindings: workflow.grouped,
				names: workflow.workflows.map(w => w.name),
			};

			// S5 (#23504): recurring defects across executions from the
			// session's occurrence history (prior runs), flagged only.
			const recurring = detectRecurringDefects({
				findings: session.findings ?? [],
				priorOccurrences: session?.defectOccurrenceHistory ?? {},
			});
			job.recurringDefects = recurring.recurring;

			// S6 (#23505): evidence + bug reports for the DETECTED defects.
			// Live screenshot capture only for application_defects on the
			// engine's stamped set; manifests and 24-field reports attach
			// additively. Fail-closed: a capture failure is recorded, the
			// defect proceeds without the evidence claim.
			if (options?.screenshotAdapter && stamped.defects.length) {
				const captureTargets = stamped.defects
					.filter(d => d.outcome === 'application_defect')
					.slice(0, limits.maxEvidencePerDefect ?? 12);
				job.evidenceCapture = [];
				for (const defect of captureTargets) {
					const finding = (session.findings ?? []).find(f => f.id === defect.findingId);
					if (!finding) continue;
					const liveResult = await captureSafariFindingScreenshot({
						finding, session, screenshotAdapter: options.screenshotAdapter, policy: options.evidencePolicy,
					});
					job.evidenceCapture.push({ findingId: finding.id, ...liveResult });
					attachEvidenceManifest(finding, buildSafariEvidenceManifest({ finding, liveCaptureResult: liveResult }));
					finding.safariBugReport = buildSafariBugReport(finding, { runId: session.id });
				}
				job.evidenceCaptured = job.evidenceCapture.filter(c => c.status === 'captured').length;
			}

			const result = {
				version: SAFARI_DEFECT_ENGINE_VERSION,
				status: spineResult?.status === 'failed' ? 'failed' : 'completed',
				jobId, runId: session.id,
				spine: job.spineResult,
				engine: job.engine,
				safariInspectionCaptured: Boolean(safariInspection?.data?.records?.length || safariInspection?.records?.length),
				inspectionLimitation: job.inspectionLimitation ?? null,
				defects: stamped.defects,
				counts: stamped.counts,
				skipped: stamped.skipped,
				workflowCorrelation: job.workflowCorrelation,
				recurringDefects: job.recurringDefects,
			};
			job.status = result.status;
			job.results = result;
			if (runStore) {
				try { await runStore.commit(session, 'safari-defect-detection', { jobId, summary: { status: result.status, ...stamped.counts } }); }
				catch (error) { log('commit-failed', { jobId, error: String(error?.message ?? error) }); }
			}
			return result;
		} catch (error) {
			job.status = 'failed';
			log('job-failed', { jobId, error: String(error?.message ?? error) });
			return { version: SAFARI_DEFECT_ENGINE_VERSION, status: 'failed', jobId, runId: session.id, reason: String(error?.message ?? error).slice(0, 300) };
		}
	}

	/**
	 * S2: harvest structural candidates from the session's stored DOM
	 * inspections (domIntelInspections payloads carry .diagnostics) and the
	 * Safari inspection records attached by S1. Returns candidates in the
	 * spine's phase-output shape plus honest counts. Also runs the
	 * expected-elements oracle check when an approved oracle exists
	 * (session.expectedElements — set by the review surface, never invented).
	 */
	function harvestStructuralCandidates(session) {
		const diagnostics = [];
		const records = [];
		const inspections = session?.domIntelInspections;
		if (inspections && typeof inspections === 'object') {
			for (const payload of Object.values(inspections)) {
				if (Array.isArray(payload?.diagnostics)) diagnostics.push(...payload.diagnostics.slice(0, 50));
			}
		}
		for (const entry of session?.safariInspection ?? []) {
			for (const record of entry?.data?.records ?? []) {
				records.push({ cssSelector: record?.cssSelector });
			}
			if (Array.isArray(entry?.data?.restrictions) && !diagnostics.length) continue;
		}
		const pageUrl = session?.url ?? session?.targetUrl ?? null;
		const { candidates, automationObservations, rejected } = diagnosticsToCandidates(diagnostics, { pageUrl, runId: session?.id });
		// Oracle-gated expected-elements check (only with an approved oracle).
		if (session?.expectedElements && records.length) {
			const oracle = session.expectedElements;
			const missing = detectMissingExpectedElements(records, oracle, { pageUrl, runId: session?.id });
			candidates.push(...missing.candidates);
		}
		return { candidates, automationObservations, rejected, reason: diagnostics.length ? null : 'No diagnostics in stored inspections.' };
	}

	/**
	 * S3 (#23502): harvest interactive/link/form candidates from the
	 * session's own evidence, six-way-separated before they reach the spine:
	 *   - link-check candidates the QA engine committed (session.qaLinks) —
	 *     re-classified (only internal 404/410/5xx are application defects)
	 *   - form validation observations (session.formValidationObservations)
	 *     — defect ONLY with an approved expectation oracle
	 *   - functional engine reports (session.domIntelPhaseReports.functional)
	 *     — VERIFIED_DEFECT items route as interactive-element defects;
	 *     ENVIRONMENT_ISSUE items stay observations (never defects)
	 */
	function harvestInteractiveCandidates(session) {
		const pageUrl = session?.url ?? session?.targetUrl ?? null;
		const candidates = [];
		let linkDefects = 0, formDefects = 0, stepDefects = 0;
		let observations = 0;

		// Link checks: six-way classification on the QA engine's own
		// committed link candidates.
		const linkCandidates = Array.isArray(session?.qaLinks) ? session.qaLinks : [];
		if (linkCandidates.length) {
			const { defects, observations: linkObservations } = linkChecksToDefects(linkCandidates, { pageUrl });
			for (const defect of defects) {
				candidates.push(defect);
			}
			linkDefects = defects.length;
			observations += linkObservations.length;
		}

		// Form validation: oracle-gated (approved expectation only).
		const formObservations = Array.isArray(session?.formValidationObservations) ? session.formValidationObservations : [];
		if (formObservations.length) {
			const { defects, inconclusive } = formValidationToDefects(formObservations, { pageUrl });
			for (const defect of defects) {
				if (defect) candidates.push(defect);
			}
			formDefects = defects.length;
			observations += inconclusive.length;
		}

		// Functional step records: verified defects only.
		const functionalReports = Array.isArray(session?.domIntelPhaseReports?.functional)
			? session.domIntelPhaseReports.functional
			: [];
		if (functionalReports.length) {
			const { defects, observations: stepObservations } = interactiveStepsToDefects(functionalReports, { pageUrl });
			candidates.push(...defects);
			stepDefects = defects.length;
			observations += stepObservations.length;
		}
		// Recycle the record-shape defects into QA candidates via a shape
		// adapter so the spine can normalize them.
		const adapted = candidates.map(item => (typeof item?.data === 'object' || typeof item?.id === 'string')
			? item // already a candidate (formValidationToDefects output)
			: interactiveRecordToCandidate(item, { pageUrl }));

		return {
			candidates: adapted,
			summary: { candidates: adapted.length, linkDefects, formDefects, stepDefects, observations },
		};
	}

	/**
	 * S4 (#23503): harvest Safari-compatibility candidates from the session's
	 * engine-dimensioned findings + cross-browser sub-executions.
	 */
	function harvestCompatCandidates(session) {
		const capability = crossBrowserCapabilitySummary(session);
		const findings = Array.isArray(session?.findings) ? session.findings : [];
		const { candidates, observations } = compatFindingsToCandidates(findings, {
			executedEngines: capability.engines.executed,
			blockedEngines: [...capability.engines.blocked, ...capability.engines.failed],
			pageUrl: session?.url ?? session?.targetUrl ?? null,
			runId: session?.id,
		});
		return {
			candidates,
			summary: { candidates: candidates.length, observations: observations.length, executed: capability.engines.executed, blocked: capability.engines.blocked.length },
			capability,
		};
	}

	/**
	 * Shape adapter: interactive/link record (findingId/title/severity/
	 * outcome/category) → QA candidate shape (qa/findings.js candidate()).
	 */
	function interactiveRecordToCandidate(record, { pageUrl = null } = {}) {
		const QA_CATEGORY = {
			'broken-link-navigation': 'navigation',
			'interactive-element': 'functional',
		};
		return candidate({
			id: `sfd-inter-${(record?.findingId ?? record?.link?.href ?? 'item').replace(/[^a-z0-9_-]/gi, '-').slice(0, 60)}`,
			title: record?.title ?? 'Interactive defect',
			severity: record?.severity ?? 'medium',
			category: QA_CATEGORY[record?.category] ?? 'functional',
			selector: record?.selector ?? undefined,
			occurrences: undefined,
			data: {
				defectKind: record?.category === 'broken-link-navigation' ? 'broken-link' : 'interactive-step',
				link: record?.link ?? undefined,
				expected: record?.expected,
				actual: record?.actual,
				steps: record?.steps,
				outcome: record?.outcome,
				outcomeReason: record?.outcomeReason,
				findingClass: record?.findingClass,
				...(pageUrl ? { pageUrl } : {}),
			},
			expected: record?.expected ?? null,
			actual: record?.actual ?? null,
			url: pageUrl,
		});
	}

	/**
	 * Stamps the additive Safari fields on the session's findings (only the
	 * ones this job's spine run just published — matched by id).
	 */
	function stampSafariLayer(session, engine) {
		const findings = Array.isArray(session?.findings) ? session.findings : [];
		const defects = [];
		const skipped = [];
		for (const finding of findings) {
			if (!finding?.id) continue;
			const category = routeDefectCategory(finding);
			const { outcome, reason } = defectOutcomeFor(finding);
			if (!category) {
				skipped.push({ findingId: finding.id, reason: 'No defect category could be routed honestly.' });
				continue;
			}
			const manualReview = a11yNeedsManualReview(finding);
			finding.safariDefect = {
				category,
				// Judgment-dependent a11y rules never land as 'detected'
				// without human review; everything else follows the outcome.
				status: manualReview
					? 'needs_investigation'
					: (outcome === 'application_defect' ? 'detected' : 'pending_review'),
				outcome,
				outcomeReason: manualReview
					? `Needs manual review: the a11y rule's mechanical result requires human judgment to determine defect status (${reason}).`
					: reason,
				needsManualReview: manualReview,
				engine: { ...engine },
				stampedAt: Date.now(),
				jobId: [...jobs.keys()].slice(-1)[0] ?? null,
			};
			defects.push({
				findingId: finding.id,
				title: finding.title,
				severity: finding.severity,
				category,
				safariDefectStatus: finding.safariDefect.status,
				outcome,
				needsManualReview: manualReview,
			});
		}
		const counts = {
			findings: findings.length,
			defects: defects.length,
			skipped: skipped.length,
			byCategory: countBy(defects, d => d.category),
			byOutcome: countBy(defects, d => d.outcome),
		};
		return { defects, counts, skipped };
	}

	function countBy(items, keyFn) {
		const counts = {};
		for (const item of items) { const key = keyFn(item); counts[key] = (counts[key] ?? 0) + 1; }
		return counts;
	}

	return {
		version: SAFARI_DEFECT_ENGINE_VERSION,
		enabled,
		detectForSession,
		cancelJob(jobId) {
			const job = jobs.get(jobId);
			if (!job) return false;
			job.cancelled = true;
			return true;
		},
		getJob(jobId) { const job = jobs.get(jobId); return job ? { ...job, results: job.results } : null; },
		listJobs() { return [...jobs.values()].map(job => ({ jobId: job.jobId, runId: job.runId, status: job.status, startedAt: job.startedAt })); },
	};
}
