/**
 * PROMPT A O6 (#24975): EDGE-10 / EDGE-11 lifecycle integration over the
 * REAL services — never a second generation or detection pipeline.
 *
 * EDGE-10 (AI test generation): builds the domTestGen Edge context from the
 * orchestrated session's STORES (snapshots, a11y reports, dynamic reports,
 * networkRuntime cycles, findings) and drives
 * createEdgeDomTestGenerationService.generateEdgeForRun. Generated cases are
 * STAGED for QA review (Phase 11 pattern) — NEVER treated as executed.
 * The module result reports generated vs executed counts as SEPARATE fields
 * and executed is 0 unless a real execution record exists.
 *
 * EDGE-11 (bug detection): consumes validated findings + correlation groups
 * via qa/bugDetection service collect/correlate/publish — Option A contract
 * PRESERVED: no automatic bug creation; only the existing review route
 * (POST /api/sessions/:id/findings/:findingId/review) confirms. Findings the
 * spine publishes are surfaced as evidenceRefs-backed counts only.
 *
 * Both consume the shared evidence manager (SHA-256 dedupe, masked metadata)
 * when the caller provides one — real artifact-store ART- ids only.
 */
import { createEdgeDomTestGenerationService } from '../qa/domTestGen/edgeGeneration.js';
import { createBugDetectionService } from '../qa/bugDetection/service.js';
import { createEdgeCorrelation } from './edgeCorrelation.js';

export const EDGE_LIFECYCLE_SERVICES_VERSION = '1.0.0';

const EXECUTED_ZERO = Object.freeze({ executed: 0, note: 'generated cases are staged for QA review — execution happens only through the real QA run pipeline (generated ≠ executed)' });

/**
 * Build the domTestGen "session-shaped" view over the orchestrated
 * execution's stores. The context builder (edgeContext.js) reads exactly
 * these fields — this adapter maps the ORCHESTRATED outputs onto them,
 * never fabricating content: absent stores stay absent.
 */
function sessionViewFromExecution(input) {
	const deps = input?.dependencyOutputs ?? {};
	return {
		id: input?.runId ?? input?.executionId,
		// EDGE-02/03 inspection envelopes (findings + diagnostics);
		// EDGE-08 dynamic reports; EDGE-09 networkRuntime cycles — all the
		// stores the domTestGen Edge context builder and the bug-detection
		// phase-output collector read, mapped as-is, never fabricated.
		domIntelPhaseReports: {
			...(Array.isArray(deps['EDGE-08']?.dynamic?.reports) ? { edgeDynamic: deps['EDGE-08'].dynamic.reports } : {}),
			...(Array.isArray(deps['EDGE-09']?.cycles) ? { networkRuntime: deps['EDGE-09'].cycles } : {}),
			...(Array.isArray(deps['EDGE-02']?.reports) ? { edgeInspection: deps['EDGE-02'].reports } : {}),
		},
		// A11y report (EDGE-06).
		...(deps['EDGE-06']?.accessibility ? { accessibility: deps['EDGE-06'].accessibility } : {}),
		// Session findings rows (finding-linked elements in the context).
		...(Array.isArray(deps['EDGE-02']?.findings) ? { findings: deps['EDGE-02'].findings } : {}),
		// Engine identity: real Edge facts only (the orchestrated session).
		runtimeFacts: {
			launchedEngineId: input?.browser?.engineId === 'edge' ? 'edge' : null,
			engine: input?.browser?.engineId === 'edge' ? 'edge' : null,
			browserName: input?.browser?.engineId === 'edge' ? 'Microsoft Edge' : null,
		},
		// Elements inventory from the inspection output (already redacted by
		// the domIntelligence collectors upstream).
		elements: Array.isArray(deps['EDGE-02']?.elements) ? deps['EDGE-02'].elements : undefined,
	};
}

/**
 * Map the §11 correlation outcome onto the session view. The EDGE-09
 * networkRuntime cycles ride sessionView.domIntelPhaseReports.networkRuntime
 * directly (the spine's own edgeChannels harvest converts them — no second
 * conversion here).
 */


export function createEdgeLifecycleServices(options = {}) {
	const env = options.environment ?? process.env;
	const log = options.log ?? (() => {});
	const generationService = options.generationService ?? createEdgeDomTestGenerationService({ environment: env, logger: log, config: options.config ?? null });
	const bugDetectionService = options.bugDetectionService ?? createBugDetectionService({
		env,
		runStore: options.runStore ?? null,
		bugService: options.bugService ?? null,
		artifactStore: options.artifactStore ?? null,
	});

	/**
	 * EDGE-10 run: generate staged test cases from the orchestrated stores.
	 */
	async function runGeneration(input) {
		const sessionView = sessionViewFromExecution(input);
		const redactor = options.redactor ?? null;
		let result;
		try {
			result = await generationService.generateEdgeForRun({
				session: sessionView,
				audits: [],
				categories: input?.moduleConfig?.categories ?? [],
				redactor,
			});
		} catch (error) {
			return {
				moduleId: 'EDGE-10',
				status: 'Errored',
				startedAt: input?._startedAt ?? new Date().toISOString(),
				completedAt: new Date().toISOString(),
				executionMode: input?.executionMode ?? 'sequential',
				errors: [String(error?.message ?? error).slice(0, 300)],
				summary: 'generation service threw',
			};
		}
		const generated = Array.isArray(result?.cases) ? result.cases.length : 0;
		const status = result?.status === 'completed' ? (generated ? 'Passed' : 'Skipped')
			: result?.status === 'partially completed' ? 'Partially Completed'
			: result?.status === 'failed' ? 'Failed' : 'Inconclusive';
		return {
			moduleId: 'EDGE-10',
			status,
			startedAt: input?._startedAt ?? new Date().toISOString(),
			completedAt: new Date().toISOString(),
			executionMode: input?.executionMode ?? 'sequential',
			findings: [],
			evidenceIds: [],
			counts: {
				generated,
				...EXECUTED_ZERO,
				validated: (result?.cases ?? []).filter(c => c?.edgeValidation?.status === 'valid').length,
				invalid: (result?.cases ?? []).filter(c => c?.edgeValidation?.status === 'invalid').length,
			},
			generatedCases: (result?.cases ?? []).slice(0, 50).map(c => ({
				id: c?.id ?? null,
				title: String(c?.title ?? '').slice(0, 200),
				category: c?.category ?? null,
				validation: c?.edgeValidation?.status ?? null,
			})),
			staging: { status: 'staged-for-review', reviewRequired: true },
			summary: `Generated ${generated} staged case(s) (executed: 0 — generated ≠ executed)${result?.issues?.length ? `; ${result.issues.length} issue(s)` : ''}`,
			path: result?.path ?? null,
			promptVersion: result?.promptVersion ?? null,
			issues: (result?.issues ?? []).slice(0, 10),
		};
	}

	/**
	 * EDGE-11 run: bug detection over the orchestrated session view +
	 * correlation groups. Option A: NOTHING auto-creates a bug; findings
	 * route to the existing human-review queue.
	 */
	async function runBugDetection(input) {
		const sessionView = sessionViewFromExecution(input);
		// Correlation groups from the orchestrator's §11 pass (O6 edgeCorrelation).
		// When the caller does not pass them, run the correlation over the
		// dependency outputs HERE (one §11 pass, §11 keys, shared fingerprint).
		// Note: the facade's report path also correlates the finished
		// execution's outputs for the consolidated report — same function,
		// same keys, so results stay consistent; this in-flight pass exists
		// because detection runs BEFORE the report exists (documented, not
		// deduplicated across the two lifecycles).
		let groups = Array.isArray(input?.correlationGroups) ? input.correlationGroups : null;
		let correlationResult = null;
		if (!groups) {
			const corr = createEdgeCorrelation();
			correlationResult = corr.correlate({
				executionId: input?.executionId ?? null,
				runId: input?.runId ?? null,
				moduleOutputs: input?.dependencyOutputs ?? {},
			});
			groups = correlationResult.groups;
		}
		// networkRuntime candidates the correlation harvested feed the spine
		// (§11 gap closure: nr- issues reach bugDetection). The EDGE-09 cycles
		// already ride sessionView.domIntelPhaseReports.networkRuntime when
		// present — candidates are additionally attached via the spine's
		// edgeInspection channel shape so the collector sees them.
		if (correlationResult?.networkRuntimeCandidates?.length) {
			sessionView.domIntelPhaseReports = {
				...sessionView.domIntelPhaseReports,
				edgeCorrelationCandidates: correlationResult.networkRuntimeCandidates,
			};
		}
		if (groups.length) {
			sessionView.domIntelPhaseReports = {
				...sessionView.domIntelPhaseReports,
				// Correlation groups are LINKS — attached read-only metadata,
				// never new finding rows the spine would re-publish.
				edgeCorrelation: groups.map(g => ({ class: g.class, claim: g.claim, memberIds: g.memberIds, originModules: g.originModules })),
			};
		}
		let result;
		try {
			result = await bugDetectionService.detectForSession({ session: sessionView });
		} catch (error) {
			return {
				moduleId: 'EDGE-11',
				status: 'Errored',
				startedAt: input?._startedAt ?? new Date().toISOString(),
				completedAt: new Date().toISOString(),
				executionMode: input?.executionMode ?? 'sequential',
				errors: [String(error?.message ?? error).slice(0, 300)],
				summary: 'bug detection service threw',
			};
		}
		const findings = Number(result?.findings ?? 0);
		const status = result?.status === 'skipped' ? 'Skipped' : findings ? 'Passed' : 'Inconclusive';
		return {
			moduleId: 'EDGE-11',
			status,
			startedAt: input?._startedAt ?? new Date().toISOString(),
			completedAt: new Date().toISOString(),
			executionMode: input?.executionMode ?? 'sequential',
			findings: [],
			evidenceIds: [],
			counts: {
				published: findings,
				reviewRequired: Number(result?.reviewRequired ?? 0),
				autoBugsCreated: 0,
				collected: Number(result?.collected ?? 0),
				merged: Number(result?.merged ?? 0),
				correlated: Number(result?.correlated ?? 0),
				correlationGroups: groups.length,
				correlationDirect: groups.filter(g => g.class === 'direct').length,
				correlationProbable: groups.filter(g => g.class === 'probable').length,
			},
			correlation: correlationResult ? { direct: correlationResult.direct, probable: correlationResult.probable, harvest: correlationResult.harvest } : null,
			optionA: { autoBugCreation: false, reviewRoute: '/api/sessions/:id/findings/:findingId/review' },
			errors: (result?.errors ?? []).slice(0, 10),
			summary: `Detection ${result?.status ?? 'unknown'}: ${findings} finding(s) published to review queue; 0 bugs auto-created (Option A).`,
		};
	}

	return {
		version: EDGE_LIFECYCLE_SERVICES_VERSION,
		generation: runGeneration,
		bugDetection: runBugDetection,
		/** Controller service map for edgeModuleAdapters. */
		toAdapterServices() {
			return { 'EDGE-10': runGeneration, 'EDGE-11': runBugDetection };
		},
	};
}
