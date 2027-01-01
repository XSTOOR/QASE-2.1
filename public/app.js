import { previewCollapsed } from './previewLayout.js';
import { renderProbeIds, hasInteractiveSurface } from './renderHealth.js';
import { renderMatrixPicker } from './matrixPicker.js';
import { normalizeSingleSelection, singleSelection, preferredConfiguration } from './singleRunSelection.js';
import { runCardDetails } from './runCard.js';
import { renderResultsOverview, resultsOverviewModel } from './resultsOverview.js';
import { renderRetestButton, renderRetestResult } from './retest.js';
import { isCredentialQuestion } from './questionPresentation.js';
import { buildFindingFixPrompt, buildAllFixPromptsMarkdown } from './fixPromptBuilder.js';
import { founderBadge, isFounderReviewRun, renderFounderReview, fillFounderA11yScans } from './founderReviewView.js';
import { createFounderActionController } from './founderActions.js';
import { followUpSuggestions, buildFollowUpMessage } from './followUp.js';
import { createBugsView } from './bugsView.js';
import { createDomPhasesView } from './domPhasesView.js';
import { createEdgeDomInspectionView } from './edgeDomInspectionView.js';
import { createEdgeLayoutView } from './edgeLayoutView.js';
import { createEdgeA11yView } from './edgeA11yView.js';
import { createOrchestrationHistoryView } from './orchestrationHistoryView.js';
import { createSafariConnectionView } from './safariConnectionView.js';
import { createFindingReviewView } from './findingReviewView.js';
import { screenshotEvidenceLink } from './screenshotEvidenceView.js';
import { QA_SCOPE_OPTIONS, buildQaKickoffMessage } from './qaKickoff.js';
import { normalizeCrossBrowserEngines as normalizeFanoutEngines } from './crossBrowserLaunch.js';
import { normalizeApiExpectationsInput } from './apiExpectations.js';
import {
	sanitizeSelection,
	isSelectable,
	isValidTargetUrl,
	fetchQaConfigurations,
	fetchConfigurationIndex,
	createSelectionState,
	computeExplicitSelection,
	createSelectionStore
} from './qaConfigMatrix.js';
import { createDeviceMatrixView } from './deviceMatrixView.js';
import { createTestCaseView } from './testCaseView.js';
import { createBulkRunView } from './bulkRunView.js';
import { createAnalyticsView } from './analyticsView.js';
import { createDeviceDrawer, chipLabel, RUNTIME_PROFILES } from './deviceDrawer.js';
import { createQaMatrixResultsView } from './qaMatrixResultsView.js';
import { firstMatrixSessionId } from './matrixLaunch.js';
import { createRunStartupView } from './runStartupView.js';
import { computeUnifiedExecutionList, appendUnifiedExecutionRow, createUnifiedExecutionsPanel } from './unifiedExecutionsView.js';
import { createBugView } from './bugView.js';
import { createActiveTestEnvironmentStore } from './activeTestEnvironment.js';
import { defaultReviewEnvironment } from './reviewDefaults.js';
import { createThemeStore, applyThemeToDocument } from './themePreference.js';
import { createDevicePicker, createDeviceChipList, executionTypeText } from './devicePicker.js';
import { createFavoritesStore, createRecentsStore, resolvePickerFocus, buildBrowserColumns, selectionDisplayString } from './deviceBrowserMatrix.js';
import { createMatrixSidebar } from './matrixSidebar.js';
import { createMatrixColumns } from './matrixColumns.js';
import { brandIcon } from './brandIcons.js';
import { channelFor as channelForClient } from './browserChannels.js';
import { fallbackOptionsFor, availabilityMeta, describeQueue } from './deviceRuntimeUi.js';
import { resolveActiveRuntimeEnvironment, viewForSelection, deviceKindFor } from './activeRuntimeEnvironment.js';
import { playerCompanionLayout } from './qaPlayerPlanView.js';
import { PLAYER_PILOT_CASES, playerPilotTag, playerPilotTags, selectsBusinessOutcomeCase } from './qaPlayerPilotCases.js';
import { appendToolBadge, appendJevStatusLine, appendActivityMeta, activityRunIdOf } from './activityToolView.js';
import { chromeViewModel } from './browserChrome.js';
import {
	lastRunByCase, caseStatus, platformsOf, caseEnvLines,
	filterCasesForWizard, resolveRunPairs, buildBugMarkdown
} from './qaWorkflows.js';
import {
	loadBatches, recordBatch, aggregateBatch,
	createBatchTracker, activeBatchRunId
} from './bulkProgress.js';
import { renderTokenMeter, bindTokenMeter } from './tokenMeter.js';
import { runCompletedAtOf, finishedRunMs } from './runTiming.js';
import { formatTokens, hostOf, list, markdown, miniSummaryText, paragraph, relativeTime, section, tokenSummaryText, truncate } from './uiPrimitives.js';
import { createPageRouter, routeHash } from './pageRouter.js';
import { blockedRunReason, preferredResultTab, runPresentationLabel, runPresentationStatus } from './runPresentation.js';
import { createQaJourney, createSignedJourneyEditor, normalizeWebsite, qaGoalSelection } from './qaJourney.js';
import { createQaEvidenceWorkspace, isQaEvidenceRun } from './qaEvidenceView.js';
import { isQaConversationMessage, renderQaMessageBody } from './qaConversation.js';
import { complianceBadge, isSqaComplianceRun, renderComplianceView, fillA11yScans } from './sqaComplianceView.js';
import { fullReviewBadge, isFullReviewRun, renderFullReview, renderFinalBrief, renderFullReviewPointer } from './fullReviewView.js';
import { workflowStatus } from './workflowStatus.js';
import { renderJevExecution } from './jevExecutionView.js';
import { planPresentation } from './planPresentation.js';
import { qaPlanProgress, qaExecutionModeLabel, qaLauncherModeLabel, qaLauncherSelectionProblem } from './qaExecutionView.js';
import { renderHybridQa, hybridLaunchOptions, hybridScenarioProgress, playerPlanProgress, hybridAvailabilityMessage, holdPrimaryPreview, viewportStatusText } from './hybridQaView.js';
import { renderModeReasoning } from './modeReasoningView.js';
import { focusedBrowserConfiguration, qaBrowserStatus, renderQaBrowserStatus } from './qaBrowserStatus.js';
// P13-2 (#24990): Edge release channel selection (installed-only, honest).
import { edgeChannelOptions, browserChannelForRun, edgeChannelSelectVisible, edgeChannelHint, EDGE_CHANNEL_LABELS } from './edgeChannelSelect.js';

/**
 * Qase dashboard.
 *
 * Three panels over one SSE stream. The server owns all state; this file
 * renders it and sends back the two things the user can contribute — an
 * instruction, and an answer to a blocking question.
 */

const $ = id => document.getElementById(id);
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const el = {
	runList: $('run-list'),
	// legacy device select removed (DX Phase 3 + Phase 5 audit) — no #device-select exists.
	deviceLandscape: $('device-landscape'),
	newRun: $('new-run'),
	newSqa: $('new-sqa'),
	newFounder: $('new-founder'),
	openBugs: $('open-bugs'),
	bugsView: $('bugs-view'),

	chatTitle: $('chat-title'),
	chatTarget: $('chat-target'),
	runSummary: $('run-summary'),
	tokenSummary: $('token-summary'),
	tokenText: $('token-text'),
	livePill: $('live-pill'),
	runSummaryToggle: $('run-summary-toggle'),
	runSummaryDetail: $('run-summary-detail'),
	runSummaryMini: $('run-summary-mini'),
	miniTokens: $('mini-tokens'),
	miniStatus: $('mini-status'),
	miniProgress: $('mini-progress'),
	miniFindings: $('mini-findings'),
	statusChip: $('status-chip'),
	timerChip: $('timer-chip'),
	tokenChip: $('token-chip'),
	resumeRun: $('resume-run'),
	progressSteps: $('progress-steps'),
	progressPct: $('progress-pct'),
	progressFindings: $('progress-findings'),
	progressBar: $('progress-bar'),
	currentActivity: $('current-activity'),
	currentActivityState: $('current-activity-state'),
	runTimer: $('run-timer'),
	runTimerLabel: $('run-timer-label'),
	runTimerClock: $('run-timer-clock'),
	feedbackModal: $('feedback-modal'),
	feedbackForm: $('feedback-form'),
	feedbackClose: $('feedback-close'),
	feedbackCancel: $('feedback-cancel'),
	feedbackSubmit: $('feedback-submit'),
	feedbackEdit: $('feedback-edit'),
	feedbackStars: $('feedback-star-row'),
	feedbackCategory: $('feedback-category'),
	feedbackComments: $('feedback-comments'),
	feedbackImprovement: $('feedback-improvement'),
	feedbackError: $('feedback-error'),
	feedbackSuccess: $('feedback-success'),
	feedbackRunMeta: $('feedback-run-meta'),
	stopRun: $('stop-run'),
	thinkingStrip: $('thinking-strip'),
	thinkingHead: $('thinking-head'),
	thinkingLabel: $('thinking-label'),
	thinkingPeek: $('thinking-peek'),
	thinkingCaret: $('thinking-caret'),
	thinkingBody: $('thinking-body'),
	transcript: $('transcript'),
	chatEmpty: $('chat-empty'),
	questionSlot: $('question-slot'),
	composer: $('composer'),
	composerInput: $('composer-input'),
	composerHint: $('composer-running-hint'),
	sendBtn: $('send-btn'),

	browserUrl: $('browser-url'),
	browserTitle: $('browser-title'),
	browserDot: $('browser-dot'),
	stage: $('stage'),
	stageToggle: $('stage-toggle'),
	stageNote: $('stage-note'),
	viewer: document.querySelector('.viewer'),
	frame: $('frame'),
	stageInner: $('stage-inner'),
	stageEmpty: $('stage-empty'),
	cursor: $('cursor'),
	cursorLabel: $('cursor-label'),
	ripple: $('ripple'),
	targetBox: $('target-box'),

	activityFeed: $('activity-feed'),
	planList: $('plan-list'),
	findingsList: $('findings-list'),
	bugsList: $('bugs-list'),
	countBugs: $('count-bugs'),
	bugViewHost: $('pane-bugs'),
	reportView: $('report-view'),
	reportTab: $('tab-report'),
	activityTab: $('tab-activity'),
	sqaTab: $('tab-sqa'),
	sqaView: $('sqa-view'),
	founderTab: $('tab-founder'),
	founderView: $('founder-view'),
	countPlan: $('count-plan'),
	countFindings: $('count-findings'),
	countSqa: $('count-sqa'),
	countFounder: $('count-founder'),
	toasts: $('toasts'),
	authGate: $('auth-gate'),
	authForm: $('auth-form'),
	authEmail: $('auth-email'),
	authPassword: $('auth-password'),
	authDisplay: $('auth-display'),
	authDisplayLabel: $('auth-display-label'),
	authTitle: $('auth-title'),
	authCopy: $('auth-copy'),
	authSubmit: $('auth-submit'),
	authSwitch: $('auth-switch'),
	authError: $('auth-error'),
	authNotice: $('auth-notice'),
	authForgotSwitch: $('auth-forgot-switch'),
	forgotPanel: $('forgot-panel'),
	forgotForm: $('forgot-form'),
	forgotEmail: $('forgot-email'),
	forgotError: $('forgot-error'),
	forgotNotice: $('forgot-notice'),
	forgotSubmit: $('forgot-submit'),
	forgotBack: $('forgot-back'),
	otpPanel: $('otp-panel'),
	otpForm: $('otp-form'),
	otpInput: $('otp-input'),
	otpError: $('otp-error'),
	otpNotice: $('otp-notice'),
	otpSubmit: $('otp-submit'),
	otpResend: $('otp-resend'),
	otpBack: $('otp-back'),
	resetPanel: $('reset-panel'),
	resetForm: $('reset-form'),
	resetPassword: $('reset-password'),
	resetConfirm: $('reset-confirm'),
	resetError: $('reset-error'),
	resetNotice: $('reset-notice'),
	resetSubmit: $('reset-submit'),
	resetBack: $('reset-back'),
	recoverPanel: $('recover-panel'),
	recoverForm: $('recover-form'),
	recoverEmail: $('recover-email'),
	recoverCode: $('recover-code'),
	recoverError: $('recover-error'),
	recoverNotice: $('recover-notice'),
	recoverSubmit: $('recover-submit'),
	recoverBack: $('recover-back'),
	forgotRecoverLink: $('forgot-recover-link')
};

const state = {
	sessionId: undefined,
	session: undefined,
	config: undefined,
	stream: undefined,
	streamConnection: undefined,
	connectionLostAt: undefined,
	/** Run IDs with a cancellation request in flight. */
	stopRequests: new Set(),
	openFindings: new Set(),
	openFixInstructions: new Set(),
	/** Run id -> selected and previously seen finding ids. */
	findingSelections: new Map(),
	bugsViewOpen: false,
	reviewQueueOpen: false,
	domPhasesViewOpen: false,
	/** Message id -> the nodes streamed text is appended to. */
	bubbles: new Map(),
	viewport: { width: 1440, height: 900 },
	cursorTimer: undefined,
	founderProjectState: null,
	founderHandoffPayload: null,
	qaTestCatalog: undefined,
	qaTestCatalogPromise: undefined,
	qaTestCatalogFailed: false,
	/** Live reasoning for the current turn. Never kept once the agent replies. */
	thinking: { text: '', action: '' },
	runTimer: { interval: undefined, startedAt: undefined, endedAt: undefined },
	/** Per-session expand preference after the post-run auto-collapse. */
	stageCollapsePreferences: new Map(),
	/** Run whose live Plan was revealed once without overriding later tab choices. */
	shownRunningPlan: undefined,
	/** Instance is in pilot mode (invite-only registration, beta notice). */
	pilotMode: false,
	user: undefined,
	/**
	 * Test Execution Timer state. Server-authoritative: elapsed time is always
	 * computed from server timestamps (startedAt/completedAt) corrected by the
	 * latest serverNow sample, never from a frontend start event — so browser
	 * refresh, tab switches and reconnects can never reset or skew it.
	 */
	timer: {
		interval: undefined,
		/** serverNow − clientNow (ms) from the latest snapshot/event. */
		skew: 0,
		/** run id -> live duration node in the runs list. */
		runLiveTimers: new Map()
	},
	/**
	 * Post-run feedback UI state. `existing` is the submitter's record for the
	 * current run (null = not submitted yet); `rating` mirrors the star row;
	 * `submitting` guards duplicate submissions while a request is in flight.
	 */
	feedback: { runId: undefined, existing: undefined, existingLoadedFor: undefined, rating: 0, submitting: false, editing: false, notified: '' },
	/** run id -> the current user's own feedback record (run-list badges). */
	runRatings: new Map(),
	/**
	 * Single source of truth for the live view: the currently executing
	 * device/browser context, resolved by activeRuntimeEnvironment.js.
	 * Every live-view component reads this — never its own fallback chain.
	 */
	activeRuntimeEnvironment: undefined
};

/* ── Helpers ─────────────────────────────────────────────────────── */

async function apiResponse(path, options = {}) {
	const method = String(options.method ?? 'GET').toUpperCase();
	const csrf = document.cookie.match(/(?:^|; )qase_csrf=([^;]+)/)?.[1];
	const headers = { 'Content-Type': 'application/json', ...(csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method) ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}), ...(options.headers ?? {}) };
	const response = await fetch(`/api${path}`, {
		...options,
		method,
		headers,
		credentials: 'same-origin'
	});
	// Optional Edge discovery has its own access checks, including on local installations.
	const edgeDiscovery = method === 'GET' && (path === '/edge/sessions' || path === '/edge/capabilities');
	if (response.status === 401 && state.user && !edgeDiscovery && !path.startsWith('/auth/')) { window.location.reload(); throw new Error('Your session has expired. Sign in again.'); }
	if (!response.ok) {
		const text = await response.text();
		let message;
		try {
			message = JSON.parse(text).error;
		} catch {
			message = text;
		}
		const error = new Error(message || `Request failed (${response.status})`);
		error.status = response.status;
		throw error;
	}
	return response;
}

async function api(path, options = {}) {
	const response = await apiResponse(path, options);
	return response.status === 204 ? undefined : response.json();
}

/**
 * Boot-critical fetch with a bounded deadline (#16228). A server that hangs
 * (not fails) must degrade the boot into the runs list rather than leaving a
 * permanently blank workspace behind the hidden auth gate.
 */
async function apiWithTimeout(path, timeoutMs, options = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new DOMException('Signal timed out.', 'TimeoutError')), timeoutMs);
	try {
		return await api(path, { ...options, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

async function apiText(path, options = {}) {
	return (await apiResponse(path, options)).text();
}

function toast(message, kind = '') {
	const node = document.createElement('div');
	node.className = `toast ${kind}`;
	node.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
	node.textContent = message;
	el.toasts.append(node);
	setTimeout(() => {
		node.classList.add('is-leaving');
		node.addEventListener('animationend', () => node.remove(), { once: true });
	}, kind === 'bad' ? 6000 : 3600);
}

const fail = error => toast(error instanceof Error ? error.message : String(error), 'bad');

/**
 * Friendly export failure: a 409 from a pending report means "not finalized
 * yet", which deserves a clear next step instead of the raw server message.
 */
function exportError(error, fallback) {
	if (error?.status === 409) {
		toast('The report is still being finalized — try again once the run completes.', 'bad');
		return;
	}
	fail(error ?? new Error(fallback ?? 'The export failed.'));
}

async function downloadReportPdf(filename) {
	const response = await apiResponse(`/sessions/${state.sessionId}/report.pdf`);
	const blob = await response.blob();
	const url = URL.createObjectURL(blob);
	const save = document.createElement('a');
	save.href = url;
	save.download = filename;
	document.body.append(save);
	save.click();
	save.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

const founderActions = createFounderActionController({
	api,
	getSession: () => state.session?.id === state.sessionId ? state.session : undefined,
	onChange: () => { state.founderProjectState = founderActions.snapshot().state; founderView.render(); },
	onExport: async (mode, payload, runId) => {
		if (!payload) throw new Error('No requirements returned.');
		const text = JSON.stringify(payload, null, 2);
		if (mode === 'copy') { await navigator.clipboard.writeText(text); return; }
		const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
		const save = document.createElement('a'); save.href = url; save.download = `founder-requirements-${runId}.json`;
		document.body.append(save); save.click(); save.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 0);
	}
});
const { update: updateQaEvidence } = createQaEvidenceWorkspace({
	api,
	plan: $('qa-plan-evidence'),
	report: $('qa-report-evidence'),
	onActivity: () => activateDetailTab($('tab-activity'), true),
	onFindings: () => activateDetailTab($('tab-findings'), true),
	onFinding: id => openFindingDetail(id),
	// PHASE 10N (#24430): network-runtime issue status lifecycle — PATCHes
	// the status API, folds the response into the local session state so
	// the panel re-renders immediately (the run poll would also catch it).
	onNetworkRuntimeIssueStatus: async (issueId, status) => {
		const sessionId = state.session?.id ?? state.sessionId;
		if (!sessionId) throw new Error('No run selected.');
		const result = await api(`/sessions/${encodeURIComponent(sessionId)}/network-runtime/issues/${encodeURIComponent(issueId)}/status`, {
			method: 'PATCH',
			body: JSON.stringify({ status })
		});
		if (state.session?.id === sessionId) {
			state.session.networkRuntimeIssueStatuses ??= {};
			state.session.networkRuntimeIssueStatuses[issueId] = result?.status ?? status;
			updateQaEvidence(state.session);
		}
		return result;
	},
	// PHASE 09 (#24368): Edge Dynamic DOM findings status lifecycle —
	// same contract as the networkRuntime hook above (PATCH, fold into
	// local session state, re-render the evidence workspace).
	onEdgeDynamicIssueStatus: async (findingId, status) => {
		const sessionId = state.session?.id ?? state.sessionId;
		if (!sessionId) throw new Error('No run selected.');
		const result = await api(`/sessions/${encodeURIComponent(sessionId)}/edge-dynamic/issues/${encodeURIComponent(findingId)}/status`, {
			method: 'PATCH',
			body: JSON.stringify({ status })
		});
		if (state.session?.id === sessionId) {
			state.session.edgeDynIssueStatuses ??= {};
			state.session.edgeDynIssueStatuses[findingId] = result?.status ?? status;
			updateQaEvidence(state.session);
		}
		return result;
	},
	// PHASE 09 (#24369): Edge Dynamic DOM rerun — revalidates ONE failed
	// subcategory test (the finding's route on its fixture) against a REAL
	// browser via POST /api/sessions/:id/edge-dynamic/rerun. The new cycle
	// lands on session.domIntelPhaseReports.edgeDynamic as a rerun copy
	// (rerunOf set) — the panel merges its findings into the original row
	// as revalidation evidence.
	onEdgeDynamicRerun: async finding => {
		const sessionId = state.session?.id ?? state.sessionId;
		if (!sessionId) throw new Error('No run selected.');
		const result = await api(`/sessions/${encodeURIComponent(sessionId)}/edge-dynamic/rerun`, {
			method: 'POST',
			body: JSON.stringify({
				findingId: finding?.fingerprint ?? finding?.id ?? null,
				subcategoryId: finding?.subcategoryId ?? null,
				routePath: finding?.routePath ?? null
			})
		});
		if (state.session?.id === sessionId && result?.session) {
			// The API returns the refreshed session (new rerun cycle + any
			// status transitions). Fold it in and re-render.
			state.session = result.session;
			updateQaEvidence(result.session);
		}
		return result;
	},
	// PHASE 10N (#24927): Network & Runtime individual test rerun —
	// revalidates ONE issue via POST /api/sessions/:id/network-runtime/rerun
	// (mode subcategory, or request for GET/HEAD request-shaped issues).
	// The response carries { rerun, report } (not a refreshed session): the
	// rerun cycle is ALREADY committed server-side, so we fold the report
	// locally the same way the SSE 'network-runtime-report' case does and
	// re-render — collectNetworkRuntimeIssues merges the rerun copy into the
	// original issue row as revalidation evidence (revalidatedAt/rerunId).
	onNetworkRuntimeRerun: async issue => {
		const sessionId = state.session?.id ?? state.sessionId;
		if (!sessionId) throw new Error('No run selected.');
		const subcategory = typeof issue?.subcategory === 'string' && /^[a-z0-9-]+$/.test(issue.subcategory.trim()) ? issue.subcategory.trim() : null;
		const method = String(issue?.method ?? 'GET').toUpperCase();
		const targetUrl = state.session?.targetUrl ?? null;
		// The server's normalizeRerunRequest REQUIRES a valid absolute
		// targetUrl for subcategory reruns (the "session's recorded target
		// URL" fallback is not implemented server-side) — send it from the
		// run's own record and refuse honestly when absent.
		const body = subcategory
			? (targetUrl ? { mode: 'subcategory', subcategory, targetUrl } : null)
			: (issue?.requestUrl && (method === 'GET' || method === 'HEAD')
				? { mode: 'request', method, requestUrl: issue.requestUrl }
				: null);
		if (!body) throw new Error(subcategory && !targetUrl
			? 'This issue cannot be revalidated (the run has no recorded target URL).'
			: 'This issue cannot be revalidated (no subcategory or GET/HEAD request).');
		const result = await api(`/sessions/${encodeURIComponent(sessionId)}/network-runtime/rerun`, {
			method: 'POST',
			body: JSON.stringify(body)
		});
		if (state.session?.id === sessionId && result?.rerun) {
			// Re-fetch the session: the rerun cycle was committed server-side
			// into domIntelPhaseReports.networkRuntime; the local fold may
			// have raced a concurrent poll. The refreshed session is the
			// honest source.
			try {
				const refreshed = await api(`/sessions/${encodeURIComponent(sessionId)}`);
				if (refreshed?.session) {
					state.session = refreshed.session;
					updateQaEvidence(refreshed.session);
					return result;
				}
			} catch { /* fall through to the local fold */ }
			if (result.report?.steps?.length) {
				state.session.domIntelPhaseReports ??= {};
				state.session.domIntelPhaseReports.networkRuntime = state.session.domIntelPhaseReports.networkRuntime ?? [];
				state.session.domIntelPhaseReports.networkRuntime.push(result.report);
				updateQaEvidence(state.session);
			}
		}
		return result;
	}
});
function getFeedbackRating(runId) {
	return state.runRatings.get(runId) ?? (state.feedback.existingLoadedFor === runId ? state.feedback.existing : undefined);
}

function founderViewActions() {
	const session = state.session;
	const status = founderActions.snapshot();
	return {
		// Feedback: same flow as QA and SQA (getFeedbackRating reads the submitted record).
		onProvideFeedback: () => openFeedbackModal(),
		feedbackRated: Boolean(getFeedbackRating(session.id)),
		artifactUrl: id => `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(id)}`,
		onDownloadPdf: async () => { try { await downloadReportPdf('qase-founder-review.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } },
		onDownloadMarkdown: async () => {
			try {
				const markdownText = await apiText(`/sessions/${session.id}/report.md`);
				const url = URL.createObjectURL(new Blob([markdownText], { type: 'text/markdown;charset=utf-8' }));
				const save = document.createElement('a');
				save.href = url; save.download = 'qase-founder-review.md';
				document.body.append(save); save.click(); save.remove();
				setTimeout(() => URL.revokeObjectURL(url), 0);
			} catch (error) { exportError(error, 'The Markdown export failed.'); }
		},
		onCopyFixes: async (_event, target) => {
			try { await navigator.clipboard.writeText(buildAllFixPromptsMarkdown(session)); target.textContent = 'Copied ✓'; toast('Do-now prompts copied.', 'good'); }
			catch { target.textContent = 'Copy failed'; }
			setTimeout(() => { target.textContent = 'Copy do-now prompts'; }, 1800);
		},
		handoff: session.founder?.report && session.founder?.finalizedAt ? {
			status,
			onToggle: founderToggleSelection,
			onSelect: ids => founderSaveSelections(ids),
			onSend: founderSendToStudio,
			onExport: founderExportHandoff
		} : undefined
	};
}

/** The Founder tab: live progress while reviewing, the full review once finished. */
const founderView = {
	render() {
		const session = state.session;
		if (session?.mode !== 'founder') {
			el.founderView.replaceChildren();
			el.countFounder.textContent = '';
			return;
		}
		const open = new Set([...el.founderView.querySelectorAll('details[open]')].map(item => item.dataset.lens ?? item.querySelector('summary')?.textContent));
		const founderRoot = renderFounderReview(session, founderViewActions());
		el.founderView.replaceChildren(founderRoot);
		for (const item of el.founderView.querySelectorAll('details')) if (open.has(item.dataset.lens ?? item.querySelector('summary')?.textContent)) item.open = true;
		// Phase 6 (#25220): async-fill the a11y scans section (no scans → no-op).
		void fillFounderA11yScans(founderRoot);
		el.countFounder.textContent = founderBadge(session);
		if (el.reportTab.classList.contains('is-active')) renderReport();
	},
	renderReportTab() {
		const session = state.session;
		if (isFounderReviewRun(session) && !session.founder.report) {
			const pending = document.createElement('div');
			pending.className = 'feed-empty';
			pending.textContent = ['running', 'awaiting_input'].includes(session.status) ? 'The review appears here when it finishes. Follow progress in the Founder tab.' : 'This review has no report yet.';
			el.reportView.append(pending);
			return;
		}
		const founderRoot = renderFounderReview(session, founderViewActions());
		el.reportView.append(founderRoot);
		// Phase 6 (#25220): async-fill the a11y scans section on the report tab too.
		void fillFounderA11yScans(founderRoot);
		renderReportFeedbackSection(state.runRatings.get(session.id) ?? (state.feedback.existingLoadedFor === session.id ? state.feedback.existing : undefined));
	},
	clearReport() { el.reportView.replaceChildren(); }
};

// Action responses stay scoped to their published report across navigation.
async function founderLoadProjectState() { return founderActions.load({ force: true }); }
function founderToggleSelection(id, checked) {
	const current = new Set(founderActions.snapshot().state?.selections ?? []);
	if (checked) current.add(id); else current.delete(id);
	return founderActions.select([...current]);
}
function founderSaveSelections(ids) { return founderActions.select(ids); }
function founderSendToStudio() { return founderActions.send(); }
function founderExportHandoff(mode) { return founderActions.export(mode); }
const renderFounder = founderView.render;


/* ── Bug tracker (standalone view) ───────────────────────────────── */

const bugsView = createBugsView({
	elements: {
		sourceFilter: $('bugs-source-filter'),
		statusFilter: $('bugs-status-filter'),
		severityFilter: $('bugs-severity-filter'),
		runSelect: $('bugs-run-filter-select'),
		searchInput: $('bugs-search-input'),
		summary: $('bugs-summary'),
		tableWrap: $('bugs-table-wrap'),
		tbody: $('bugs-tbody'),
		empty: $('bugs-empty'),
		refresh: $('bugs-refresh')
	},
	api,
	toast,
	fail,
	openRun: runId => {
		setBugsViewOpen(false);
		void selectSession(runId);
	}
});
bugsView.bind();

el.bugsClose = $('bugs-close');
el.bugsClose.onclick = () => pageRouter.leave({ name: 'runs' });

/* ── DOM Phases (Phase Execution Controller, #23203) ──────────────── */

const domPhasesView = createDomPhasesView({
	elements: {
		notice: $('dom-phases-notice'),
		summary: $('dom-phases-summary'),
		trackTabs: $('dom-phases-track-tabs'),
		table: $('dom-phases-table'),
		tbody: $('dom-phases-tbody'),
		empty: $('dom-phases-empty'),
		refresh: $('dom-phases-refresh'),
		drawer: $('dom-phases-drawer'),
		drawerBody: $('dom-phases-drawer-body'),
		drawerClose: $('dom-phases-drawer-close')
	},
	api,
	toast,
	fail,
	role: () => state.user?.role,
	// Edge track (#24340): the Safari connection card is Safari-specific —
	// it stays visible ONLY on the Safari tab. Switching is a pure view
	// change; nothing auto-executes. The Edge DOM Inspection viewer (Phase
	// 03 · #24450) is the Edge-track counterpart: visible only on Edge.
	// Phase 06 (#24484): the Edge CSS & Layout view is likewise Edge-only.
	onTrackChange: trackId => {
		const card = document.getElementById('safari-connection-card');
		if (card) card.hidden = trackId !== 'safari';
		const edgeInspection = document.getElementById('edge-dom-inspection-view');
		if (edgeInspection) edgeInspection.hidden = trackId !== 'edge';
		const edgeLayout = document.getElementById('edge-layout-view');
		if (edgeLayout) edgeLayout.hidden = trackId !== 'edge';
		const edgeA11y = document.getElementById('edge-a11y-view');
		if (edgeA11y) edgeA11y.hidden = trackId !== 'edge';
	}
});
domPhasesView.bind();

/* ── Edge DOM Inspection viewer (Phase 03 · #24450) ───────────────── */

function initializeEdgeViews() {
	const edgeDomInspectionView = createEdgeDomInspectionView({
		elements: {
			root: $('edge-dom-inspection-view'),
			sessionSelect: $('edi-session-select'),
			refresh: $('edi-refresh'),
			run: $('edi-run'),
			urlInput: $('edi-url-input'),
			notice: $('edi-notice'),
			listBody: $('edi-list-tbody'),
			listEmpty: $('edi-list-empty'),
			detail: $('edi-detail'),
			detailTitle: $('edi-detail-title'),
			detailMeta: $('edi-detail-meta'),
			detailBody: $('edi-detail-body'),
			elementsTable: $('edi-elements-table'),
			elementsTbody: $('edi-elements-tbody'),
			elementsEmpty: $('edi-elements-empty'),
			pager: document.querySelector('.edi-pager'),
			pagerPrev: $('edi-pager-prev'),
			pagerNext: $('edi-pager-next'),
			pagerInfo: $('edi-pager-info'),
			evidence: $('edi-evidence'),
			evidenceNote: $('edi-evidence-note')
		},
		api,
		toast,
		role: () => state.user?.role
	});
	edgeDomInspectionView.bind();

	/* ── Edge CSS & Layout view (Phase 06 · #24484) ────────────────────── */

	const edgeLayoutView = createEdgeLayoutView({
		elements: {
			root: $('edge-layout-view'),
			sessionSelect: $('elv-session-select'),
			refresh: $('elv-refresh'),
			run: $('elv-run'),
			notice: $('elv-notice'),
			listBody: $('elv-list-tbody'),
			listEmpty: $('elv-list-empty'),
			detail: $('elv-detail'),
			detailTitle: $('elv-detail-title'),
			detailMeta: $('elv-detail-meta'),
			detailBody: $('elv-detail-body'),
			findingsBody: $('elv-findings-body'),
			findingsEmpty: $('elv-findings-empty'),
			filterCategory: $('elv-filter-category'),
			filterStatus: $('elv-filter-status'),
			pager: document.querySelector('.elv-pager'),
			pagerPrev: $('elv-pager-prev'),
			pagerNext: $('elv-pager-next'),
			pagerInfo: $('elv-pager-info')
		},
		api,
		toast,
		role: () => state.user?.role
	});

	/* ── Edge Accessibility view (Phase 07 · #24487) ───────────────────── */

	const edgeA11yView = createEdgeA11yView({
		elements: {
			root: $('edge-a11y-view'),
			sessionSelect: $('eav-session-select'),
			refresh: $('eav-refresh'),
			scan: $('eav-scan'),
			notice: $('eav-notice'),
			listBody: $('eav-list-tbody'),
			listEmpty: $('eav-list-empty'),
			detail: $('eav-detail'),
			detailTitle: $('eav-detail-title'),
			detailMeta: $('eav-detail-meta'),
			detailBody: $('eav-detail-body'),
			findingsBody: $('eav-findings-body'),
			findingsEmpty: $('eav-findings-empty'),
			filterSeverity: $('eav-filter-severity'),
			filterWcagVersion: $('eav-filter-wcag-version'),
			filterWcagLevel: $('eav-filter-wcag-level'),
			filterCategory: $('eav-filter-category'),
			filterStatus: $('eav-filter-status'),
			filterUrl: null,
			filterMethod: $('eav-filter-method'),
			pager: document.querySelector('.eav-pager'),
			pagerPrev: $('eav-pager-prev'),
			pagerNext: $('eav-pager-next'),
			pagerInfo: $('eav-pager-info')
		},
		api,
		toast,
		role: () => state.user?.role
	});
}

// Orchestration executions (Prompt A §15, O6 #23626): execution history of
// the central orchestrator's runtime module runs, inside the DOM Phases
// view. Real /api/dom-orchestration data only — honest empty state until a
// run actually executes DOM Intelligence modules.
const orchestrationHistoryView = createOrchestrationHistoryView({
	elements: {
		notice: $('oeh-notice'),
		summary: $('oeh-summary'),
		table: $('oeh-table'),
		tbody: $('oeh-tbody'),
		empty: $('oeh-empty'),
		refresh: null,
		drawer: $('oeh-drawer'),
		drawerBody: $('oeh-drawer-body'),
		drawerClose: $('oeh-drawer-close')
	},
	api,
	toast,
	fail
});
orchestrationHistoryView.bind();

// Safari connection card (Phase 02 #23529): lives in the DOM Phases view
// (the Safari surface). Real /api/safari data only — honest Host Unavailable
// on this Linux host; Connect/Disconnect gated server-side by role.
const safariConnectionView = createSafariConnectionView({
	elements: {
		badge: $('safari-connection-badge'),
		title: $('safari-connection-title'),
		detail: $('safari-connection-detail'),
		health: $('safari-connection-health'),
		sessions: $('safari-connection-sessions'),
		connect: $('safari-connection-connect'),
		disconnect: $('safari-connection-disconnect'),
		refresh: $('safari-connection-refresh')
	},
	api,
	toast,
	fail,
	role: () => state.user?.role
});
safariConnectionView.bind();

el.domPhasesClose = $('dom-phases-close');
el.domPhasesClose.onclick = () => pageRouter.leave({ name: 'runs' });

function setDomPhasesViewOpen(open) {
	state.domPhasesViewOpen = open;
	const view = $('dom-phases-view');
	if (view) view.hidden = !open;
	// The three-panel workspace and this full-screen view are exclusive.
	document.querySelector('.app')?.classList.toggle('is-hidden', open);
	if (open) {
		domPhasesView.load().catch(fail);
		orchestrationHistoryView.load().catch(fail);
		safariConnectionView.load().catch(() => { /* status load failure is non-fatal for the view */ });
		void ensureEdgeOrchestrationView().then(v => v?.load()).catch(() => { /* honest notice shown inside the view */ });
		void ensureEdgeInvestigationView().then(v => v?.load()).catch(() => { /* honest empty state shown inside the view */ });
		void ensureEdgeE2eValidationView().then(v => v?.load()).catch(() => { /* honest empty state shown inside the view */ });
	}
}

$('sidebar-open-dom-phases')?.addEventListener('click', () => {
	if (!state.domPhasesViewOpen) void pageRouter.navigate({ name: 'dom-phases' });
});

// The SSE stream is per-run, so findings filed by agents in OTHER runs never
// reach the open backlog view. While it is open, poll on a slow cadence via
// the view's own coalesced scheduleRefresh (max one refetch per 4s window).
let bugsViewLiveTimer;
function setBugsViewOpen(open) {
	state.bugsViewOpen = open;
	el.bugsView.hidden = !open;
	el.openBugs.setAttribute('aria-pressed', String(open));
	syncSidebarNav();
	if (open) void refreshBugCounts();
	// The three-panel workspace and the bugs view are exclusive regions.
	document.querySelector('.app')?.classList.toggle('is-hidden', open);
	if (open) {
		// Coming back to the view: filters may be stale after runs finished.
		bugsView.load().catch(fail);
		if (bugsViewLiveTimer === undefined) {
			bugsViewLiveTimer = setInterval(() => bugsView.scheduleRefresh(), 10_000);
		}
	} else {
		clearInterval(bugsViewLiveTimer);
		bugsViewLiveTimer = undefined;
	}
}

el.openBugs.onclick = () => {
	if (state.bugsViewOpen) pageRouter.leave({ name: 'runs' });
	else void pageRouter.navigate({ name: 'bugs' });
};

/* ── Finding review queue (Phase 11 D, #21823) ───────────────────── */

const findingReviewView = createFindingReviewView({
	elements: {
		list: $('review-queue-list'),
		empty: $('review-queue-empty'),
		count: $('review-queue-count'),
		refresh: $('review-queue-refresh'),
		categoryFilter: $('review-queue-category-filter'),
		severityFilter: $('review-queue-severity-filter'),
		confidenceFilter: $('review-queue-confidence-filter'),
		runFilter: $('review-queue-run-filter'),
		detailDialog: $('review-detail-dialog'),
		detailBody: $('review-detail-body'),
		detailActions: $('review-detail-actions'),
		confirmDialog: $('review-confirm-dialog'),
		confirmForm: $('review-confirm-form'),
		confirmTitle: $('review-confirm-title'),
		confirmMeta: $('review-confirm-meta'),
		confirmInputTitle: $('review-confirm-input-title'),
		confirmInputSeverity: $('review-confirm-input-severity'),
		confirmInputPriority: $('review-confirm-input-priority'),
		confirmInputDefectCategory: $('review-confirm-input-defect-category'),
		confirmInputReason: $('review-confirm-input-reason'),
		confirmError: $('review-confirm-error'),
		confirmCancel: $('review-confirm-cancel'),
		analyzeAction: true, // Phase 12 (#22883): AI analysis button capability marker
		role: () => state.user?.role
	},
	api,
	toast,
	fail,
	openRun: runId => {
		setReviewQueueOpen(false);
		void selectSession(runId);
	},
	onQueueCount: count => {
		const chip = $('review-queue-nav-count');
		if (chip) {
			chip.textContent = count > 99 ? '99+' : (count ? String(count) : '');
			chip.hidden = !count;
		}
	}
});
findingReviewView.bind();

function setReviewQueueOpen(open) {
	state.reviewQueueOpen = open;
	const view = $('review-queue-view');
	if (view) view.hidden = !open;
	if (open) {
		findingReviewView.refresh();
	} else {
		// No polling loop — the SSE 'finding' case refreshes while open.
	}
}

$('review-queue-close')?.addEventListener('click', () => pageRouter.leave({ name: 'runs' }));
$('sidebar-open-review-queue')?.addEventListener('click', () => {
	if (!state.reviewQueueOpen) void pageRouter.navigate({ name: 'review-queue' });
});

// Sidebar footer navigation: Runs and Bugs sit beside Settings and the account.
$('sidebar-open-runs')?.addEventListener('click', () => {
	if (state.bugsViewOpen) pageRouter.leave({ name: 'runs' });
	else void pageRouter.navigate(state.sessionId ? { name: 'run', runId: state.sessionId } : { name: 'runs' });
});
$('sidebar-open-bugs')?.addEventListener('click', () => { if (!state.bugsViewOpen) void pageRouter.navigate({ name: 'bugs' }); });
function syncSidebarNav() {
	const page = document.body.dataset.page;
	const bugs = Boolean(state.bugsViewOpen) || page === 'bugs';
	const runs = !bugs && ['run', 'runs', 'results', 'matrix-run'].includes(page);
	$('sidebar-open-bugs')?.setAttribute('aria-current', bugs ? 'page' : 'false');
	$('sidebar-open-runs')?.setAttribute('aria-current', runs ? 'page' : 'false');
	$('sidebar-open-review-queue')?.setAttribute('aria-current', page === 'review-queue' ? 'page' : 'false');
	$('sidebar-open-dom-phases')?.setAttribute('aria-current', page === 'dom-phases' ? 'page' : 'false');
}
/** Open bugs across every run: the sidebar count and the toolbar badge. */
let bugCountTimer;
async function refreshBugCounts() {
	try {
		const { findings = [] } = await api('/findings?status=open&limit=500');
		const count = findings.length;
		const label = count >= 500 ? '500+' : String(count);
		const sidebar = $('sidebar-bugs-count');
		if (sidebar) { sidebar.textContent = count ? label : ''; sidebar.classList.toggle('is-alert', count > 0); }
		const badge = $('feature-bugs-badge');
		if (badge) { badge.hidden = !count; badge.textContent = count > 99 ? '99+' : label; }
		el.openBugs.setAttribute('aria-label', count ? `Open the bug tracker, ${label} open` : 'Open the bug tracker');
	} catch { /* Counts are a convenience; the tracker itself reports errors. */ }
}
function scheduleBugCountRefresh() {
	if (bugCountTimer) return;
	bugCountTimer = setTimeout(() => { bugCountTimer = undefined; void refreshBugCounts(); }, 3000);
}
function renderSidebarAccount(user) {
	if (!user) return;
	const name = user.displayName || user.email || 'Account';
	const nameNode = $('sidebar-account-name'); if (nameNode) nameNode.textContent = name;
	const emailNode = $('sidebar-account-email'); if (emailNode) emailNode.textContent = user.email ?? '';
	const avatar = $('sidebar-avatar'); if (avatar) avatar.textContent = (name.trim()[0] || 'Q').toUpperCase();
}
/* ── Bugs tab (Phase 6) ──────────────────────────────────────────── */

const bugView = createBugView({
	api,
	toast,
	openRun: (runId) => void selectSession(runId).catch(fail)
});

/** Refresh the Bugs tab from /api/bugs and repaint it (safe to fire-and-forget). */
async function refreshBugs() {
	if (!el.bugsList || !el.countBugs) return;
	await bugView.refresh();
	bugView.render(el.bugsList, el.countBugs);
	paintBugFilterValues();
}

function paintBugFilterValues() {
	const filters = bugView.filters;
	const search = $('bug-search');
	if (search) search.value = filters.search;
	const status = $('bug-filter-status');
	if (status) status.value = filters.status;
	const severity = $('bug-filter-severity');
	if (severity) severity.value = filters.severity;
	const origin = $('bug-filter-origin');
	if (origin) origin.value = filters.origin;
}

function initBugFilters() {
	const host = el.bugViewHost;
	if (!host || host.dataset.bugFilters === 'on') return;
	host.dataset.bugFilters = 'on';
	const bar = document.createElement('div');
	bar.className = 'bug-filter-bar';
	const search = document.createElement('input');
	search.id = 'bug-search';
	search.type = 'search';
	search.placeholder = 'Search bugs…';
	search.setAttribute('aria-label', 'Search bugs');
	const status = document.createElement('select');
	status.id = 'bug-filter-status';
	status.setAttribute('aria-label', 'Filter bugs by status');
	status.append(new Option('Any status', ''));
	for (const value of ['open', 'in_progress', 'resolved', 'wont_fix', 'reopened']) {
		status.append(new Option(value.replace(/_/g, ' '), value));
	}
	const severity = document.createElement('select');
	severity.id = 'bug-filter-severity';
	severity.setAttribute('aria-label', 'Filter bugs by severity');
	severity.append(new Option('Any severity', ''));
	for (const value of ['critical', 'high', 'medium', 'low']) {
		severity.append(new Option(value, value));
	}
	// Phase 11 D: origin filter — bugs promoted from reviewed findings vs
	// hand-filed bugs. Real distinction from the /api/bugs rows themselves.
	const origin = document.createElement('select');
	origin.id = 'bug-filter-origin';
	origin.setAttribute('aria-label', 'Filter bugs by origin');
	origin.append(new Option('Any origin', ''), new Option('From findings', 'finding'), new Option('Manually filed', 'manual'));
	const rerender = () => {
		bugView.setFilter({
			search: search.value.trim(),
			status: status.value,
			severity: severity.value,
			origin: origin.value
		});
		bugView.render(el.bugsList, el.countBugs);
	};
	search.oninput = rerender;
	status.onchange = rerender;
	severity.onchange = rerender;
	origin.onchange = rerender;
	bar.append(search, status, severity, origin);
	const listHost = el.bugsList;
	listHost.before(bar);
}

initBugFilters();


/* ── Runs (left panel) ───────────────────────────────────────────── */

function renderRunsEmptyState() {
	el.runList.replaceChildren();
	const empty = document.createElement('div');
	empty.className = 'feed-empty';
	const line = document.createElement('p');
	line.textContent = 'No runs yet';
	empty.append(line);
	el.runList.append(empty);
}

let unifiedExecutionsAvailable = false;

async function refreshRuns() {
	const [runs, matrices, executions] = await Promise.all([
		api('/sessions').catch(() => []),
		api('/matrix-runs').catch(() => ({ runs: [] })),
		unifiedExecutionsAvailable ? api('/executions').catch(() => null) : null
	]);
	// DAE F14 (#24694): unified parent executions join the Recent list —
	// an empty array renders nothing extra (rows), null (501 local mode /
	// fetch failure) skips the surface entirely, never a fabricated row.
	// Keep accepted work discoverable before its first child session exists.
	const queued = (matrices.runs ?? []).filter(run => ['pending', 'running'].includes(run.status)
		&& (run.statusCounts?.QUEUED || run.statusCounts?.PENDING)
		&& !runs.some(session => session.matrixRunId === run.id));
	// Empty state honesty: with no sessions, no queued matrix work AND no
	// unified executions to show, the panel renders the canonical empty
	// state (byte-identical to pre-F14); otherwise the runs list renders.
	if (runs.length === 0 && queued.length === 0 && !(Array.isArray(executions) && executions.length)) {
		renderRunsEmptyState();
		state.timer.runLiveTimers.clear();
		return;
	}
	// Rating badges: the current user's own feedback for the visible runs.
	// One request, matched client-side; failures just skip the badges.
	void loadRunRatingBadges(runs);
	state.fullReviewParents = new Map(runs.filter(run => run.mode === 'full').flatMap(run => (run.fullReview?.children ?? []).map(child => [child.sessionId, { parentId: run.id, mode: child.mode, phase: child.phase }])));
	if (state.session && state.fullReviewParents.has(state.session.id)) renderFullReviewPartOf(state.session);
	el.runList.replaceChildren(...queued.map(renderQueuedRun), ...groupFullReviewRows(runs));
	if (Array.isArray(executions) && unifiedExecutionsPanel && executions.length) {
		const model = computeUnifiedExecutionList(executions);
		if (model) {
			const section = document.createElement('div');
			section.className = 'qe-card';
			const heading = document.createElement('h3');
			heading.textContent = 'Unified executions';
			section.append(heading);
			const list = document.createElement('ul');
			list.className = 'qe-run-list';
			for (const row of model.rows) {
				// Open navigates the exec-detail ROUTE (full-page detail),
				// never rendering into the hidden overlay container.
				appendUnifiedExecutionRow(list, undefined, row, {
					onOpen: id => void pageRouter.navigate({ name: 'exec-detail', executionId: id }).catch(fail)
				});
			}
			section.append(list);
			el.runList.append(section);
		}
	}
	filterRunHistory();
}

/**
 * A Full review and its three parts read as one group: the review first, its
 * parts indented under it (QA, Compliance, Founder), never scattered through
 * the list as unrelated runs. A part whose review is not in the list shows on
 * its own, still marked as a part.
 */
function groupFullReviewRows(runs) {
	const partOf = new Map();
	for (const run of runs) {
		if (run.mode !== 'full') continue;
		for (const child of run.fullReview?.children ?? []) partOf.set(child.sessionId, { parentId: run.id, mode: child.mode });
	}
	for (const run of runs) if (run.parentRunId && !partOf.has(run.id)) partOf.set(run.id, { parentId: run.parentRunId, mode: run.mode });
	const byId = new Map(runs.map(run => [run.id, run]));
	const rows = [];
	for (const run of runs) {
		const part = partOf.get(run.id);
		if (part && byId.has(part.parentId)) continue; // shown under its review
		rows.push(renderRun(run, part ? { part } : {}));
		if (run.mode !== 'full') continue;
		for (const child of run.fullReview?.children ?? []) {
			const childRun = byId.get(child.sessionId);
			if (childRun) rows.push(renderRun(childRun, { part: { parentId: run.id, mode: child.mode, phase: child.phase }, nested: true }));
		}
	}
	return rows;
}

function renderQueuedRun(run) {
	const row = document.createElement('div');
	row.className = 'run-row';
	row.setAttribute('role', 'listitem');
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'run';
	button.setAttribute('aria-label', `${run.targetUrl || run.title} · Queued`);
	button.onclick = () => void pageRouter.navigate({ name: 'matrix-run', runId: run.id });
	const title = document.createElement('div');
	title.className = 'run-title';
	title.textContent = run.targetUrl ? hostOf(run.targetUrl) : run.title;
	const status = document.createElement('div');
	status.className = 'run-meta';
	status.textContent = 'Queued · Waiting for a browser';
	button.append(title, status);
	row.append(button);
	return row;
}

function filterRunHistory() {
	const search = $('journey-run-search');
	const term = search?.value.trim().toLowerCase() ?? '';
	const rows = [...el.runList.querySelectorAll('.run-row')];
	let matches = 0;
	for (const row of rows) {
		const button = row.querySelector('.run');
		row.hidden = Boolean(term && !`${row.textContent} ${button?.getAttribute('aria-label') ?? ''}`.toLowerCase().includes(term));
		if (!row.hidden) matches++;
	}
	$('journey-no-matches').hidden = !term || !rows.length || matches > 0;
}
$('journey-run-search')?.addEventListener('input', filterRunHistory);

// Live token commits arrive up to once a second; refreshing the whole run
// list for each is wasteful. Coalesce to at most one refetch per 5s.
let runBadgeRefreshTimer;
function scheduleRunBadgeRefresh() {
	if (runBadgeRefreshTimer) return;
	runBadgeRefreshTimer = setTimeout(() => {
		runBadgeRefreshTimer = undefined;
		void refreshRuns();
	}, 5000);
	runBadgeRefreshTimer.unref?.();
}

async function loadRunRatingBadges(runs) {
	const ids = runs.map(run => run.id).join(',');
	try {
		const list = await api(`/feedback/mine?runs=${ids}`);
		state.runRatings = new Map((list ?? []).map(record => [record.runId, record]));
	} catch {
		state.runRatings = new Map();
	}
	if (runs.some(run => state.runRatings.has(run.id))) {
		for (const node of el.runList.querySelectorAll('.run')) {
			const rating = state.runRatings.get(node.dataset.runId);
			if (rating === undefined) continue;
			const badge = document.createElement('span');
			badge.className = 'run-rating-badge';
			badge.textContent = `⭐${rating.rating}`;
			badge.title = `Your feedback: ${rating.rating} of 5${rating.comments ? ` — “${rating.comments}”` : ''}`;
			node.querySelector('.run-meta')?.append(badge);
		}
	}
	// The report's View/Provide button and USER FEEDBACK section follow the
	// freshly loaded records too (e.g. first paint raced the badge fetch).
	if (state.sessionId && state.runRatings.has(state.sessionId)) renderReport();
}

const PART_NAME = { qa: 'QA testing', sqa: 'Compliance', founder: 'Founder review' };

function renderRun(run, { part, nested = false } = {}) {
	const displayStatus = runPresentationStatus(run);
	const details = runCardDetails(run, deviceState.list);
	if (part) details.mode = nested ? PART_NAME[part.mode] ?? details.mode : `Full review · ${PART_NAME[part.mode] ?? details.mode}`;
	// A part the review has not started yet is waiting for its turn, not idle.
	const waitingTurn = part?.phase === 'waiting';
	const row = document.createElement('div');
	row.className = `run-row${run.mode === 'full' ? ' run-row--full-review' : ''}${nested ? ' run-row--part' : ''}`;
	row.setAttribute('role', 'listitem');

	const node = document.createElement('button');
	node.className = `run${run.id === state.sessionId ? ' is-active' : ''}`;
	node.type = 'button';
	node.setAttribute('aria-current', run.id === state.sessionId ? 'true' : 'false');
	node.onclick = () => selectSession(run.id);
	node.dataset.runId = run.id;

	const title = document.createElement('div');
	title.className = 'run-title';
	title.textContent = run.targetUrl ? hostOf(run.targetUrl) : run.title;
	const accessibleTitle = title.textContent || 'Untitled test';
	const accessibleStatus = waitingTurn ? 'Waiting to start' : runPresentationLabel(run);
	const accessibleDetails = [accessibleTitle, accessibleStatus, details.mode, details.environment].filter(Boolean).join(' · ');
	node.title = accessibleDetails;
	node.setAttribute('aria-label', accessibleDetails);
	node.dataset.status = displayStatus;
	// Collapsed rail: each run is a key with its site's initial and a status dot.
	node.dataset.mode = run.mode ?? 'qa';
	const host = accessibleTitle.replace(/^www\./i, '');
	node.dataset.initial = /^(\d{1,3}\.){3}\d{1,3}|^localhost/i.test(host) ? 'L' : (host.match(/[a-z0-9]/i)?.[0] ?? '•').toUpperCase();

	const meta = document.createElement('div');
	meta.className = 'run-meta';
	const dot = document.createElement('span');
	dot.className = `dot${displayStatus === 'running' ? ' is-busy' : displayStatus === 'done' ? ' is-live' : displayStatus === 'blocked' ? ' is-warning' : ''}`;
	dot.setAttribute('aria-hidden', 'true');
	const age = document.createElement('span');
	age.className = 'run-age';
	age.textContent = relativeTime(run.updatedAt);
	const status = document.createElement('span');
	status.className = 'run-status-label';
	status.textContent = accessibleStatus;
	meta.append(dot, status);
	// Per-run timer: live elapsed for running runs (frozen while paused),
	// stored active duration for finished ones. Each row computes
	// independently — never a shared clock.
	if (Number.isFinite(run.startedAt)) {
		const pausedRow = Number.isFinite(run.pausedAt) && !Number.isFinite(run.completedAt);
		const duration = Number.isFinite(run.completedAt) || pausedRow
			? formatDurationShort(run.durationSeconds ?? elapsedSecondsOf(run))
			: formatDurationShort(elapsedSecondsOf(run));
		if (duration) {
			const timer = document.createElement('span');
			timer.className = `run-duration${run.status === 'running' && !pausedRow ? ' run-duration--live' : ''}${pausedRow ? ' run-duration--paused' : ''}`;
			timer.dataset.runId = run.id;
			timer.textContent = duration;
			timer.title = pausedRow
				? `Paused at ${formatTimeOfDay(run.pausedAt)} — resumes from ${duration} on continue`
				: run.status === 'running'
					? `Elapsed time — started ${formatTimeOfDay(run.startedAt)}`
					: `Total duration — completed ${formatTimeOfDay(run.completedAt)}`;
			meta.append(timer);
			if (run.status === 'running' && !pausedRow) {
				state.timer.runLiveTimers.set(run.id, timer);
			} else {
				state.timer.runLiveTimers.delete(run.id);
			}
		}
	}
	const context = document.createElement('div');
	context.className = 'run-context';
	const mode = document.createElement('span');
	mode.className = 'run-mode-badge';
	mode.textContent = details.mode;
	context.append(mode);
	if (details.environment) {
		const environment = document.createElement('span');
		environment.className = 'run-device-pill';
		environment.textContent = details.environment;
		environment.title = details.environment;
		context.append(environment);
	}
	const footer = document.createElement('div');
	footer.className = 'run-footer';
	footer.append(age);
	if (details.findings) {
		const findings = document.createElement('span');
		findings.className = 'run-finding-count';
		findings.textContent = `${details.findings} ${details.findings === 1 ? 'finding' : 'findings'}`;
		footer.append(findings);
	}
	// Mini progress row: step count + slim bar, only when a plan exists.
	let progress = null;
	if (details.total > 0) {
		progress = document.createElement('div');
		progress.className = 'run-progress';
		const steps = document.createElement('span');
		steps.className = 'run-progress-steps';
		steps.textContent = `${details.completed} of ${details.total} steps`;
		const bar = document.createElement('span');
		bar.className = 'run-progress-bar';
		const fill = document.createElement('i');
		fill.style.width = `${details.percent}%`;
		bar.setAttribute('role', 'progressbar');
		bar.setAttribute('aria-valuemin', '0');
		bar.setAttribute('aria-valuemax', '100');
		bar.setAttribute('aria-valuenow', String(details.percent));
		bar.setAttribute('aria-label', `Plan progress ${details.completed} of ${details.total} steps`);
		bar.append(fill);
		progress.append(steps, bar);
	}

	const remove = document.createElement('button');
	remove.className = 'run-del';
	remove.type = 'button';
	remove.textContent = '×';
	remove.title = 'Delete this run';
	remove.setAttribute('aria-label', `Delete run ${title.textContent}`);
	remove.onclick = async event => {
		event.stopPropagation();
		await api(`/sessions/${run.id}`, { method: 'DELETE' }).catch(fail);
		localStorage.removeItem('qase.session');
		if (run.id === state.sessionId) {
			const remaining = await api('/sessions');
			if (remaining[0]) {
				await selectSession(remaining[0].id);
			} else {
				el.runList.replaceChildren();
				state.sessionId = undefined;
				state.session = undefined;
				el.chatTitle.textContent = 'Qase';
				el.chatTarget.textContent = 'Send a URL to begin';
				el.transcript.replaceChildren();
			}
		}
		await refreshRuns();
	};

	node.append(title, meta, context);
	if (progress) node.append(progress);
	node.append(footer);
	row.append(node, remove);
	return row;
}

/* ── Session loading ─────────────────────────────────────────────── */

// ── Device emulation ─────────────────────────────────────────────
// We keep a single, persisted "device for the next run" preference. It flows
// into the QA quick-start, SQA modal, and Founder modal payloads, and the live
// preview picks up the current session's device from session.device so it can
// paint a phone/tablet bezel over the JPEG stream. No stream/DOM of the site
// under test is ever touched by this — the real emulation lives in
// server/deviceProfiles.js via Playwright newContext options.
const DEVICE_PREF_KEY = 'qase.device';
const deviceState = { list: [], defaultId: 'desktop' };

async function loadDevices() {
	try {
		const catalog = await api('/devices');
		deviceState.list = Array.isArray(catalog?.devices) ? catalog.devices : [];
		deviceState.defaultId = catalog?.default ?? 'desktop';
	} catch {
		deviceState.list = [{ id: 'desktop', label: 'Desktop', kind: 'desktop' }];
		deviceState.defaultId = 'desktop';
	}
	// Phase 5 audit: the legacy #device-select element no longer exists in
	// HTML — only the localStorage preference + deviceState.list remain live
	// (labels + defaults). The null-guarded select plumbing was removed.
	if (el.deviceLandscape) {
		el.deviceLandscape.checked = localStorage.getItem(DEVICE_LANDSCAPE_KEY) === '1';
		el.deviceLandscape.addEventListener('change', () => {
			localStorage.setItem(DEVICE_LANDSCAPE_KEY, el.deviceLandscape.checked ? '1' : '0');
		});
	}
}

function pendingDeviceId() {
	return localStorage.getItem(DEVICE_PREF_KEY) || deviceState.defaultId;
}

function populateDeviceSelect(select, initialId) {
	if (!select) return;
	select.innerHTML = '';
	for (const profile of deviceState.list) {
		const option = document.createElement('option');
		option.value = profile.id;
		option.textContent = profile.label;
		select.append(option);
	}
	if (initialId && deviceState.list.some(p => p.id === initialId)) select.value = initialId;
}

/* ── Cross-platform environments ──────────────────────────────── */

const ENV_PREF_KEY = 'qase.environmentId';
const envState = { list: [], loaded: false };

function populateEnvironmentSelect(select) {
	if (!select) return;
	select.replaceChildren(new Option('Emulate locally (no remote environment)', ''));
	const saved = pendingEnvironmentId();
	for (const group of envOptionGroups(envState.list)) {
		const optgroup = document.createElement('optgroup');
		optgroup.label = group.platform;
		for (const { device, envs } of group.devices) {
			for (const env of envs) {
				optgroup.append(new Option(`${device} · ${env.osVersion} — ${env.browser} ${env.browserVersion}`, env.envId));
			}
		}
		select.append(optgroup);
	}
	select.value = envState.list.some(env => env.envId === saved) ? saved : '';
	// Dialogs are reopened repeatedly; keep one preference handler per select.
	select.onchange = () => {
		if (select.value) localStorage.setItem(ENV_PREF_KEY, select.value);
		else localStorage.removeItem(ENV_PREF_KEY);
	};
}

function envLabel(env) {
	return `${env.device} · ${env.os} ${env.osVersion} — ${env.browser} ${env.browserVersion}`;
}

/** Grouped optgroups: Platform → Device → OS version → browser + version. */
function envOptionGroups(list) {
	const groups = new Map();
	for (const env of list) {
		const platformKey = env.platformLabel;
		if (!groups.has(platformKey)) groups.set(platformKey, new Map());
		const byDevice = groups.get(platformKey);
		if (!byDevice.has(env.device)) byDevice.set(env.device, []);
		byDevice.get(env.device).push(env);
	}
	return [...groups.entries()].map(([platform, byDevice]) => ({
		platform,
		devices: [...byDevice.entries()].map(([device, envs]) => ({
			device,
			envs: envs.sort((a, b) => b.osVersion.localeCompare(a.osVersion, undefined, { numeric: true })
				|| a.browser.localeCompare(b.browser)
				|| Number(b.browserVersion) - Number(a.browserVersion))
		}))
	}));
}

async function loadEnvironments() {
	if (envState.loaded) return envState.list;
	try {
		const payload = await api('/environments?active=true&limit=80000');
		envState.list = Array.isArray(payload?.environments) ? payload.environments : [];
		envState.loaded = true;
	} catch {
		envState.list = [];
		envState.loaded = true;
	}
	return envState.list;
}

function pendingEnvironmentId() {
	return localStorage.getItem(ENV_PREF_KEY) || '';
}

/* ── TEST ON block (DX Phase 3): the ONE selection shown in every start
 * dialog. Reads the store — no per-dialog device/environment state. */
function renderTestOn(containerId) {
	const box = document.getElementById(containerId);
	if (!box) return;
	// #15164: the Start-QA TEST ON block mirrors the in-modal matrix
	// selection (device scope or full-matrix counts) — never a separate
	// picker state. Other containers (SQA/Founder) keep picker semantics.
	if (containerId === 'qa-test-on') {
		box.textContent = '';
		const summaryCount = qaMatrixState.selectedEnvIds.length;
		// Pipeline Phase 1: the block always reports the GLOBAL selection —
		// a device scope is a view and never changes what a run submits.
		if (summaryCount > 0) {
			delete box.dataset.empty;
			const name = document.createElement('strong');
			name.className = 'test-on-device';
			name.textContent = 'Full device matrix';
			const line = document.createElement('span');
			line.className = 'test-on-line';
			line.textContent = `${summaryCount.toLocaleString()} selected configurations · browsers run one at a time`;
			box.append(name, line);
			return;
		}
	}
	const sel = activeTestEnvStore?.get?.();
	box.textContent = '';
	if (!sel) {
		box.dataset.empty = 'true';
		const prompt = document.createElement('span');
		prompt.className = 'test-on-prompt';
		prompt.textContent = 'Choose a device';
		box.append(prompt);
		return;
	}
	delete box.dataset.empty;
	const name = document.createElement('strong');
	name.className = 'test-on-device';
	name.textContent = sel.device;
	const line = document.createElement('span');
	line.className = 'test-on-line';
	line.textContent = [sel.os, sel.osVersion, '·', sel.browser, sel.browserVersion].filter(Boolean).join(' ');
	const meta = document.createElement('span');
	meta.className = 'test-on-meta';
	meta.textContent = `● ${executionTypeText(sel)} · ${sel.resolution ?? ''} ${sel.orientation ?? ''}`.replace(/\s+/g, ' ').trim();
	box.append(name, line, meta);
}

function renderAllTestOnBlocks() {
	renderTestOn('qa-test-on');
	renderTestOn('sqa-test-on');
	renderTestOn('founder-test-on');
}


/** Submit-time source of truth (AC14): the store's envId, read at submit. */
function selectedEnvironmentForRun() {
	const sel = activeTestEnvStore?.get?.();
	return sel?.envId || '';
}

async function ensureReviewEnvironment() {
	if (selectedEnvironmentForRun()) return;
	await refreshDevicePickerData();
	// A manual pick or boot hydration may have completed during the request.
	if (selectedEnvironmentForRun()) return;
	const env = defaultReviewEnvironment(matrixPickerData.environments, matrixPickerData.boardByEnvId);
	if (!env) return;
	activeTestEnvStore.setSelection(env);
	devicePicker.hydrate(env);
	renderAllTestOnBlocks();
	renderLiveDeviceViewHeader(state.session ?? null, state.activeRuntimeEnvironment);
}

const DEVICE_LANDSCAPE_KEY = 'qase.deviceLandscape';
function pendingLandscape() {
	if (el.deviceLandscape) return Boolean(el.deviceLandscape.checked);
	return localStorage.getItem(DEVICE_LANDSCAPE_KEY) === '1';
}

function applyStageDevice(session) {
	if (!el.stage) return;
	const id = session?.device ?? 'desktop';
	const profile = deviceState.list.find(p => p.id === id);
	const kind = profile?.kind ?? 'desktop';
	if (kind === 'desktop') {
		el.stage.removeAttribute('data-device-kind');
		el.stage.removeAttribute('data-device-label');
	} else {
		el.stage.setAttribute('data-device-kind', kind);
		el.stage.setAttribute('data-device-label', profile?.label ?? id);
	}
}


// #16228: boot-time session selection with a hard deadline. A hung server
// during boot (not a failed request — a request that never answers) must fall
// back to the runs list instead of leaving a blank workspace.
function selectSessionWithTimeout(id, options, timeoutMs) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Timed out opening run ${id}.`)), timeoutMs);
		selectSession(id, options).then(
			value => { clearTimeout(timer); resolve(value); },
			error => { clearTimeout(timer); reject(error); }
		);
	});
}

async function selectSession(id, { updateRoute = true } = {}) {
	if (document.body.dataset.workspaceView === 'runs') setWorkspaceView('agent');
	state.shownFounderReport = undefined;
	state.shownRunningPlan = undefined;
	state.sessionId = id;
	state.bubbles.clear();
	// Feedback submitted-state is per run: drop any cached record when the
	// selected run changes so the next modal open re-fetches it.
	if (state.feedback.existingLoadedFor !== id) {
		state.feedback.existing = undefined;
		state.feedback.existingLoadedFor = undefined;
	}
	localStorage.setItem('qase.session', id);

	const session = await api(`/sessions/${id}`);
	if (state.sessionId !== id) return;
	// Commit the selected run's URL before rendering it. SSE subscription can
	// take time; a refresh in that interval must reload this run, not the old
	// workspace or launcher. Route rendering still finishes after connection.
	if (updateRoute && pageRouter.started) {
		await pageRouter.navigate({ name: 'run', runId: id }, { applyRoute: false });
	}
	applySessionSnapshot(session);
	if (session.mode === 'founder') {
		void founderLoadProjectState().then(() => renderFounder());
	} else {
		state.founderProjectState = null;
		founderActions.pause();
	}	await connect(id);
	await refreshRuns();
	if (updateRoute && pageRouter.started && state.sessionId === id) {
		await pageRouter.navigate({ name: 'run', runId: id });
	}
}

let _runEnvHook = null;
function setRunEnvHook(fn) { _runEnvHook = fn; }

// Right-panel "LIVE DEVICE VIEW" header: every value comes from the single
// activeRuntimeEnvironment view-model — never from local fallback chains.
function renderLiveDeviceViewHeader(session, are = null) {
	const ldv = document.getElementById('live-device-view-head');
	if (!ldv) return;
	const dev = ldv.querySelector('#ldv-device');
	const exec = ldv.querySelector('#ldv-exec');
	const live = ldv.querySelector('#ldv-live');
	if (!dev || !exec || !live) return;
	live.dataset.status = runPresentationStatus(session) || 'idle';
	const completed = session?.status === 'done';
	const hasSavedPreview = completed && Boolean(session?.frame);

	const view = are ?? resolveActiveRuntimeEnvironment({ session, environments: deviceState.list });
	if (!view) {
		dev.textContent = hasSavedPreview ? 'Saved' : (activeTestEnvStore?.get?.()?.device ?? '—');
		exec.textContent = 'No device';
		exec.dataset.exec = 'none';
		live.hidden = !session;
		live.textContent = completed ? 'Complete' : 'Idle';
		live.dataset.live = 'false';
		ldv.title = hasSavedPreview ? 'Saved preview from the completed run' : 'Preview — no active browser';
		renderUnavailableState(null);
		return;
	}

	state.activeRuntimeEnvironment = view;
	// A saved frame keeps the browser identity of the run that captured it.
	const activeRun = ['running', 'connected', 'connecting', 'reserving'].includes(view.runtimeStatus);
	const headerView = activeRun || hasSavedPreview ? view : viewForSelection(activeTestEnvStore?.get?.());
	if (!headerView) {
		// Idle with NO store selection (e.g. after Clear): empty state — never
		// resurrect the stale session device on the header/frame.
		dev.textContent = hasSavedPreview ? 'Saved' : '—';
		exec.textContent = 'No device';
		exec.dataset.exec = 'none';
		live.hidden = !session;
		live.textContent = completed ? 'Complete' : 'Idle';
		live.dataset.live = 'false';
		ldv.title = hasSavedPreview ? 'Saved preview from the completed run' : 'Preview — no browser selected';
		renderBrowserChrome(null);
		applyDeviceFrame(null);
		renderUnavailableState(null);
		return;
	}
	const deviceLabel = headerView.device;
	const execMap = {
		real_device: headerView.executionTypeAttested ? 'REAL DEVICE' : 'REAL (UNVERIFIED)',
		virtual_device: 'VIRTUAL DEVICE',
		simulated: 'SIMULATED',
		none: 'NO DEVICE'
	};
	const execLabel = execMap[headerView.executionType] ?? headerView.executionType.toUpperCase();
	const statusMap = {
		queued: 'Queued',
		reserving: 'Preparing…',
		connecting: 'Connecting…',
		connected: 'Connected',
		running: 'Running',
		blocked: 'Needs attention',
		completed: 'Complete',
		failed: 'Failed',
		device_unavailable: 'Unavailable',
		released: 'Released'
	};
	const liveLabel = statusMap[view.runtimeStatus] ?? String(view.runtimeStatus).replaceAll('_', ' ');

	exec.dataset.exec = headerView.executionType;
	exec.textContent = execLabel;
	live.hidden = false;
	live.textContent = liveLabel;
	live.dataset.live = String(['running', 'connected'].includes(view.runtimeStatus));
	dev.textContent = deviceLabel;
	ldv.title = `Preview — ${headerView.device} · ${[headerView.os, headerView.osVersion].filter(Boolean).join(' ') || 'unknown OS'} · ${[headerView.browser, headerView.browserVersion].filter(Boolean).join(' ') || 'unknown browser'} · ${execLabel}`;

	renderBrowserChrome(headerView);
	applyDeviceFrame(headerView);
	renderUnavailableState(hasSavedPreview ? null : headerView);
}


/* Browser chrome above the live screen — identity of the EXECUTING browser. */
function renderBrowserChrome(view) {
	const bar = document.getElementById('browser-chrome');
	if (!bar) return;
	if (!view || view.source === 'none' || view.executionType === 'none') { bar.hidden = true; return; }
	const vm = chromeViewModel({ browserKey: view.browserKey, url: el.browserUrl?.textContent, title: el.browserTitle?.textContent });
	bar.hidden = false;
	const dot = document.getElementById('chrome-brand-dot');
	if (dot) dot.style.background = vm.brand.color;
	const brand = document.getElementById('chrome-brand');
	if (brand) { brand.textContent = vm.brand.name; brand.style.color = vm.brand.color; }
	const lock = document.getElementById('chrome-lock');
	if (lock) lock.textContent = vm.secure ? '🔒' : '⚠';
	const url = document.getElementById('chrome-url');
	if (url) { url.textContent = vm.url || 'about:blank'; url.title = vm.fullUrl || ''; }
}

/* Device frame category: phone / tablet / desktop on #stage. */
function applyDeviceFrame(view) {
	if (!el.stage) return;
	if (!view || view.source === 'none') {
		el.stage.removeAttribute('data-device-kind');
		el.stage.removeAttribute('data-device-label');
		el.stage.removeAttribute('data-device-orientation');
		return;
	}
	el.stage.setAttribute('data-device-kind', view.deviceType);
	el.stage.setAttribute('data-device-label', view.device);
	el.stage.setAttribute('data-device-orientation', view.orientation);
	el.stage.setAttribute('data-browser-key', view.browserKey);
	if (view.resolution) {
		el.stage.style.setProperty('--ldv-res-w', String(view.resolution.width));
		el.stage.style.setProperty('--ldv-res-h', String(view.resolution.height));
		const ratio = view.orientation === 'landscape'
			? view.resolution.width / view.resolution.height
			: view.resolution.height / view.resolution.width;
		el.stage.style.setProperty('--ldv-aspect', String(Math.min(Math.max(ratio, 0.4), 3.2)));
	} else {
		el.stage.style.removeProperty('--ldv-aspect');
	}
}

/**
 * Execution log targeting: a pinned block at the top of the transcript that
 * names the EXACT environment under test (from the single view-model), the
 * honest execution level, the runtime id, and the final result on completion.
 */
function renderExecutionTargeting(session) {
	const host = document.getElementById('execution-target-block');
	if (!host) return;
	const view = state.activeRuntimeEnvironment;
	if (!view || view.source === 'none') { host.hidden = true; host.replaceChildren(); return; }
	host.hidden = false;
	host.replaceChildren();

	const block = document.createElement('div');
	block.className = `exec-target exec-target--${view.runtimeStatus}`;

	const head = document.createElement('div');
	head.className = 'exec-target-head';
	head.textContent = 'TARGET';
	block.append(head);

	const envLine = document.createElement('div');
	envLine.className = 'exec-target-env';
	envLine.textContent = [
		view.device,
		[view.os, view.osVersion].filter(Boolean).join(' '),
		[view.browser, view.browserVersion].filter(Boolean).join(' ')
	].filter(Boolean).join(' · ');
	block.append(envLine);

	const metaLine = document.createElement('div');
	metaLine.className = 'exec-target-meta';
	const execLabelMap = { real_device: 'REAL DEVICE', virtual_device: 'VIRTUAL DEVICE', simulated: 'SIMULATED', none: 'NO DEVICE' };
	metaLine.textContent = ['EXECUTION', execLabelMap[view.executionType] ?? view.executionType.toUpperCase(), 'RUNTIME', view.runtimeSessionId ?? '—'].join('  ');
	block.append(metaLine);

	const status = view.runtimeStatus;
	if (['running', 'connected'].includes(status)) {
		const testing = document.createElement('div');
		testing.className = 'exec-target-testing';
		testing.textContent = `TESTING — ${view.device} · ${[view.browser, view.browserVersion].filter(Boolean).join(' ')}`;
		block.append(testing);
	} else if (status === 'completed') {
		const done = document.createElement('div');
		done.className = 'exec-target-done';
		const verdict = String(session?.report?.verdict ?? session?.verdict ?? '').toUpperCase();
		done.textContent = `TEST COMPLETED — ${view.device} · ${[view.os, view.osVersion].filter(Boolean).join(' ')} · ${[view.browser, view.browserVersion].filter(Boolean).join(' ')}` + (verdict ? ` — Result: ${verdict}` : '');
		block.append(done);
	} else if (status === 'failed') {
		const failed = document.createElement('div');
		failed.className = 'exec-target-failed';
		failed.textContent = 'TEST FAILED — runtime reported an error for this environment.';
		block.append(failed);
	}

	host.append(block);
}

/* Unavailable state: honest error panel, never a fake preview. */
function renderUnavailableState(view) {
	const panel = document.getElementById('ldv-unavailable');
	if (!panel) return;
	if (view?.runtimeStatus !== 'device_unavailable') { panel.hidden = true; return; }
	panel.hidden = false;
	const env = document.getElementById('ldv-unavailable-env');
	if (env) env.textContent = [view.device, [view.os, view.osVersion].filter(Boolean).join(' '), [view.browser, view.browserVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
	const reason = document.getElementById('ldv-unavailable-reason');
	if (reason) reason.textContent = `Reason: ${view.unavailableReason ?? 'Runtime unavailable for this device/browser combination.'}`;
	const retry = document.getElementById('ldv-retry');
	if (retry) retry.onclick = () => { panel.hidden = true; if (state.sessionId) void startRun(); };
	const change = document.getElementById('ldv-change-env');
	if (change) change.onclick = () => { panel.hidden = true; devicePicker?.open?.(); };
}

function applySessionSnapshot(session) {
	const changedSession = state.session?.id !== session.id;
	state.bubbles.clear();
	state.session = session;
	// QA runs use the conversation layout: the agent's messages, findings and report
	// cards on the left, the live browser and the evidence tabs beside them.
	document.body.dataset.qaWorkspace = 'false';
	document.body.dataset.qaConversation = String(session.mode === 'qa' || isSqaComplianceRun(session) || isFounderReviewRun(session) || isFullReviewRun(session));
	// Full review pages hide the browser preview and engine tabs they do not have.
	document.body.dataset.runMode = session.mode ?? 'qa';
	const reportTab = $('tab-report');
	if (reportTab && !reportTab.querySelector('*')) reportTab.textContent = session.mode === 'full' ? 'Full review' : 'Report';
	// A Full review lives on its Report tab: the three parts while running, the combined report after.
	if (changedSession && isFullReviewRun(session) && document.body.dataset.page === 'run') activateDetailTab($('tab-report'));
	if (changedSession && isQaEvidenceRun(session) && document.body.dataset.page === 'run') {
		// A finished run opens on its results summary; a live one on the plan.
		activateDetailTab(session.report && !['running', 'awaiting_input'].includes(session.status) ? $('tab-report') : $('tab-plan'));
		setWorkspaceView('agent');
	}
	updateQaEvidence(session, true);
	// Refresh the clock-skew sample on every snapshot (load, resync, refresh).
	noteServerNow(session.serverNow);
	applyStageDevice(session);
	resetRunMeta(session);

	renderHeader();
	// The collapse preference is UI state — reapply it on every run switch so
	// navigating between runs never unexpectedly expands/collapses the panel.
	setRunSummaryCollapsed(state.runSummaryCollapsed);
	renderTranscript();
	renderExecutionTargeting(session);
	resetThinking();
	renderQuestion();
	renderActivities();
	renderTodos();
	renderFindings();
	renderReport();
	syncSqaDetailMode(changedSession);
	renderSqa();
	renderFounder();
	showCompletedFounderReport();
	showRunningQaPlan();
	renderStageCollapse();
	updateRunTimer();
	if (_runEnvHook) _runEnvHook(session);
	// Recompute the single source of truth BEFORE anything renders from it.
	state.activeRuntimeEnvironment = resolveActiveRuntimeEnvironment({
		session,
		environments: deviceState.list
	});
	renderLiveDeviceViewHeader(session, state.activeRuntimeEnvironment);
	renderExecutionTargeting(session);

	if (session.frame) {
		applyFrame(session.frame);
	} else if (
		// Completion persistence (AC8): a run that finished with frames keeps
		// its final captured view + environment until a NEW run starts. Only a
		// genuinely frameless run shows the empty state.
		['done', 'error', 'interrupted', 'cancelled'].includes(String(session.status)) &&
		el.frame.getAttribute('src') &&
		state.sessionId === session.id
	) {
		// Keep the last frame on screen — badge already reads COMPLETED/FAILED.
	} else {
		el.frame.removeAttribute('src');
		el.stageInner.hidden = true;
		el.stageEmpty.hidden = false;
		el.browserUrl.textContent = session.targetUrl ?? 'about:blank';
		el.browserTitle.textContent = '';
		renderStageCollapse();
	}

}

async function startRun() { openQaStart(); }

async function createQaRun({
	targetUrl, device, deviceLandscape, selectedTests, securityAuthorization,
	kickoffText, engine = 'chromium', coreFlowsOnly = false, environmentId, scopeSelection, domModuleSelection, networkRuntimeSelection, edgeDynSelection, edgeDynRunOptions, networkRuntimeRunOptions, backendDbSelection, apiExpectations, qaExecutionMode, testCaseId, allowTestWrites = false, testAccount, crossBrowserEngines, browserChannel, qaSignedInJourney, qaViews, qaPlayerProfile
}) {
	void markOnboarded();
	const session = await api('/sessions', {
		method: 'POST',
		body: JSON.stringify({
			device,
			deviceLandscape,
			engine,
			selectedTests,
			...(qaPlayerProfile ? { qaPlayerProfile } : {}),
			...(qaExecutionMode ? { qaExecutionMode } : {}),
			...(qaSignedInJourney ? { targetUrl, qaSignedInJourney, qaViews } : {}),
			...(allowTestWrites ? { allowTestWrites: true } : {}),
			...(testAccount ? { testAccount } : {}),
			...(testCaseId ? { testCaseId } : {}),
			...(securityAuthorization ? { securityAuthorization } : {}),
			...(environmentId ? { environmentId } : {}),
			...(scopeSelection ? { scopeSelection } : {}),
			...(domModuleSelection ? { domModuleSelection } : {}),
			...(networkRuntimeSelection ? { networkRuntimeSelection } : {}),
			...(edgeDynSelection ? { edgeDynSelection } : {}),
			...(backendDbSelection ? { backendDbSelection } : {}),
			...(Array.isArray(apiExpectations) && apiExpectations.length ? { apiExpectations } : {}),
			...(edgeDynRunOptions ? { edgeDynRunOptions } : {}),
			...(networkRuntimeRunOptions ? { networkRuntimeRunOptions } : {}),
			...(Array.isArray(crossBrowserEngines) && crossBrowserEngines.length ? { crossBrowserEngines } : {}),
			// P13-2 (#24990): Edge channel pin (absent = env default).
			...(browserChannel ? { browserChannel } : {})
		})
	});
	await selectSession(session.id);
	if (targetUrl) {
		const text = coreFlowsOnly && engine !== 'chromium'
			? `${targetUrl}\nFocus: core flows and cross-browser comparison on ${engine}; full sweep runs separately on Chromium.`
			: (kickoffText ?? targetUrl);
		await api(`/sessions/${session.id}/message`, { method: 'POST', body: JSON.stringify({ text }) }).catch(fail);
	}
	if (isQaEvidenceRun(state.session) && document.body.dataset.workspaceView === 'results') focusPageHeading(el.chatTitle);
	else el.composerInput.focus();
	return session;
}

/** Compact token count: 820, 15.3k, 2.01M, 3.4B. Re-exported for callers importing from app.js. */
export { formatTokens };

/* ── One-click environment runs with honest fallbacks (Phase 23) ─── */
const runtimeBoardCache = { devices: [], at: 0 };
const RUNTIME_BOARD_TTL = 5000;

async function fetchRuntimeBoard(force = false) {
	if (!force && Date.now() - runtimeBoardCache.at < RUNTIME_BOARD_TTL) return runtimeBoardCache.devices;
	const payload = await api('/device-runtime/devices').catch(() => null);
	runtimeBoardCache.devices = payload?.devices ?? [];
	runtimeBoardCache.at = Date.now();
	return runtimeBoardCache.devices;
}

/**
 * Start a run on an environment. The UI never pre-creates a device session
 * for the direct path — the run engine (agent runTurn → deviceRuntime
 * .selectForRun) creates, labels and releases the session itself, linked to
 * the run. The UI's job is honest routing:
 *   - requested level attainable + device free → start the run directly;
 *   - otherwise → explicit fallback dialog (queue / virtualized / simulated),
 *     never a silent downgrade.
 */
async function startEnvironmentRun(env, { targetUrl = '' } = {}) {
	const devices = await fetchRuntimeBoard(true);
	const boardEntry = devices.find((d) => d.envId === env.envId) ?? null;
	const requestedLevel = boardEntry?.maximumLevel === 'REAL_DEVICE' ? 'REAL_DEVICE' : 'SIMULATED';
	const resolution = fallbackOptionsFor(boardEntry, requestedLevel);
	if (resolution.available) {
		// Guard against double-clicks: reuse an existing idle run on this
		// environment instead of piling up duplicates.
		const existing = await api('/sessions?limit=20').catch(() => []);
		const recent = (Array.isArray(existing) ? existing : [])
			.find((run) => run.environmentId === env.envId && run.status === 'idle');
		if (recent) {
			await selectSession(recent.id);
			toast(`${env.device} run is already waiting — send a URL to start testing.`);
			return;
		}
		await createQaRun({ targetUrl, environmentId: env.envId });
		toast(targetUrl
			? `Testing on ${env.device}…`
			: `${env.device} is ready — send a URL to start testing.`);
		return;
	}
	openExecFallback(env, boardEntry, requestedLevel, targetUrl);
}

/* Fallback dialog: REAL DEVICE UNAVAILABLE + honest reason; the user must
 * explicitly pick a fallback (queue / virtual / simulated) — never a silent
 * downgrade. Retry re-checks availability; "Choose another device" opens the
 * Device & Environment Matrix. */
let fallbackCtx = null;
function openExecFallback(env, boardEntry, requestedLevel, targetUrl) {
	const dialog = $('exec-fallback');
	if (!dialog) { fail(new Error('No runtime provider available for this environment.')); return; }
	fallbackCtx = { env, targetUrl, requestedLevel };
	const resolution = fallbackOptionsFor(boardEntry, requestedLevel);
	// Busy devices get a dedicated DEVICE BUSY modal — never an auto-switch.
	if (resolution.busy) {
		openDeviceBusyModal(env, resolution, requestedLevel);
		return;
	}
	$('exec-fallback-reason').textContent = `${resolution.reason} Choose how to proceed — every result is labeled with the execution type actually used.`;
	const list = $('exec-fallback-options');
	list.innerHTML = '';
	for (const option of resolution.options) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'exec-fallback-option';
		btn.innerHTML = `<strong></strong><small></small>`;
		btn.querySelector('strong').textContent = option.label;
		btn.querySelector('small').textContent = option.description;
		btn.onclick = () => { void applyFallback(option); };
		list.append(btn);
	}
	const retry = $('exec-fallback-retry');
	if (retry) {
		retry.onclick = async () => {
			retry.disabled = true;
			retry.textContent = 'Checking…';
			const devices = await fetchRuntimeBoard(true).catch(() => []);
			const fresh = devices.find((d) => d.envId === env.envId) ?? null;
			retry.disabled = false;
			retry.textContent = 'Retry';
			const again = fallbackOptionsFor(fresh, requestedLevel);
			if (again.available) {
				dialog.close();
				fallbackCtx = null;
				await startEnvironmentRun(env, { targetUrl });
			} else {
				$('exec-fallback-reason').textContent = `${again.reason} Choose how to proceed — every result is labeled with the execution type actually used.`;
			}
		};
	}
	const change = $('exec-fallback-change');
	if (change) {
		change.onclick = () => {
			dialog.close();
			fallbackCtx = null;
			deviceMatrix?.open();
		};
	}
	dialog.showModal();
}

/* DEVICE BUSY modal: shows the current runtime session and offers Queue /
 * Choose another device. Never moves the test automatically. */
function openDeviceBusyModal(env, resolution, requestedLevel) {
	const dialog = $('device-busy');
	if (!dialog) { openExecFallbackPlain(env, resolution, requestedLevel); return; }
	$('device-busy-detail').textContent = `${env.device ?? env.envId} — current session: ${resolution.busySessionId ?? 'unknown'}. New runs wait in queue.`;
	const list = $('device-busy-options');
	list.innerHTML = '';
	for (const option of resolution.options) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'exec-fallback-option';
		btn.innerHTML = `<strong></strong><small></small>`;
		btn.querySelector('strong').textContent = option.label;
		btn.querySelector('small').textContent = option.description;
		btn.onclick = () => { dialog.close(); void applyFallback(option); };
		list.append(btn);
	}
	const change = document.createElement('button');
	change.type = 'button';
	change.className = 'exec-fallback-option';
	change.innerHTML = `<strong>Choose another device</strong><small>Open the Device &amp; Environment Matrix and pick a free device.</small>`;
	change.onclick = () => { dialog.close(); deviceMatrix?.open(); };
	list.append(change);
	dialog.showModal();
}

/* Rare path: no busy dialog element — reuse the generic fallback dialog. */
function openExecFallbackPlain(env, resolution, requestedLevel) {
	$('exec-fallback-reason').textContent = `${resolution.reason} Choose how to proceed — every result is labeled with the execution type actually used.`;
	$('exec-fallback').showModal();
}

async function applyFallback(option) {
	$('exec-fallback')?.close();
	const ctx = fallbackCtx;
	fallbackCtx = null;
	if (!ctx) return;
	const { env, targetUrl } = ctx;
	if (option.action === 'queue') {
		// Explicit user choice to wait: reserve a queued slot now; when the
		// device frees up, the queued session auto-starts and we launch the
		// run against it (the engine creates its own labeled session).
		const result = await api('/device-runtime/sessions', { method: 'POST', body: JSON.stringify({
			environmentId: env.envId, requestedLevel: option.level, allowQueue: true
		}) }).catch(fail);
		if (result?.session) {
			trackQueuePanel(result.session, { env, targetUrl });
			toast('Queued — the run starts automatically when the device frees up.');
		}
		return;
	}
	// Explicit downgrade chosen by the user — recorded on the environment so
	// the run reports the level it actually runs at (env service validates).
	await api(`/environments/${encodeURIComponent(env.envId)}`, {
		method: 'PATCH',
		body: JSON.stringify({ executionLevelRequested: option.level })
	}).catch(() => { /* runTurn falls back to honest default labeling */ });
	await createQaRun({ targetUrl, environmentId: env.envId });
	toast(`Running ${option.label.toLowerCase()} — results will be labeled accordingly.`);
}

/* Queue panel: live position while a device session is queued. */
const queuePanelState = { sessionId: null, timer: null, launched: false };
function trackQueuePanel(session, runCtx = null) {
	if (!session?.sessionId) return;
	queuePanelState.sessionId = session.sessionId;
	queuePanelState.launchCtx = runCtx;
	queuePanelState.launched = false;
	const panel = $('run-queue-panel');
	if (!panel) return;
	panel.hidden = false;
	$('run-summary').hidden = false;
	$('run-queue-detail').textContent = session.environment?.device ? `on ${session.environment.device}` : session.envId ?? '';
	pollQueuePanel();
	clearInterval(queuePanelState.timer);
	queuePanelState.timer = setInterval(pollQueuePanel, 4000);
}

async function pollQueuePanel() {
	if (!queuePanelState.sessionId) return hideQueuePanel();
	const session = await api(`/device-runtime/sessions/${encodeURIComponent(queuePanelState.sessionId)}`).catch(() => null);
	if (!session || ['done', 'failed', 'cancelled'].includes(session.status)) return hideQueuePanel();
	const label = $('run-queue-label');
	if (label) label.textContent = describeQueue(session) ?? 'Queued for device';
	// Promoted from queued → running: the device is ours now — launch the run.
	if (session.status === 'running' && !queuePanelState.launched) {
		queuePanelState.launched = true;
		const ctx = queuePanelState.launchCtx;
		hideQueuePanel();
		if (ctx?.env) {
			await createQaRun({ targetUrl: ctx.targetUrl ?? '', environmentId: ctx.env.envId });
			toast(`Device free — testing on ${ctx.env.device}.`);
		}
	}
}

function hideQueuePanel() {
	clearInterval(queuePanelState.timer);
	queuePanelState.timer = null;
	queuePanelState.sessionId = null;
	$('run-queue-panel').hidden = true;
}

$('run-queue-cancel')?.addEventListener('click', async () => {
	if (!queuePanelState.sessionId) return hideQueuePanel();
	const result = await api(`/device-runtime/sessions/${encodeURIComponent(queuePanelState.sessionId)}/cancel`, { method: 'POST' }).catch(fail);
	hideQueuePanel();
	toast(result?.cancelled ? 'Queued session cancelled.' : 'Cancel not possible — the run already started.');
});



/** A run with no counted usage yet: show a pending state, never a fake 0. */
function usageIsPending(session) {
	const usage = session.tokenUsage;
	const hasUsage = usage && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0;
	return !hasUsage && session.status === 'running';
}

/**
 * Collapsed/expanded state for the run-summary section. UI preference, not run
 * state: survives run navigation and the RUNNING→DONE transition, stored in the
 * same localStorage the other UI prefs (device, session) already use.
 */
const RUN_SUMMARY_COLLAPSED_KEY = 'qase.runSummaryCollapsed';
state.runSummaryCollapsed = localStorage.getItem(RUN_SUMMARY_COLLAPSED_KEY) === '1';

function setRunSummaryCollapsed(collapsed) {
	state.runSummaryCollapsed = collapsed;
	localStorage.setItem(RUN_SUMMARY_COLLAPSED_KEY, collapsed ? '1' : '0');
	el.runSummary.classList.toggle('is-collapsed', collapsed);
	el.runSummaryMini.hidden = !collapsed;
	el.runSummaryToggle.setAttribute('aria-expanded', String(!collapsed));
	el.runSummaryToggle.setAttribute('aria-label', collapsed ? 'Expand run summary' : 'Collapse run summary');
	el.runSummaryToggle.textContent = collapsed ? '⌄' : '⌃';
	el.runSummaryToggle.title = collapsed ? 'Expand run summary' : 'Collapse run summary';
}

/**
 * Compact mirror of the run summary for the collapsed state. Reads the exact
 * same session state the expanded card reads (no extra fetching, no
 * recalculation) so live updates keep flowing while minimized.
 */
function renderMiniSummary() {
	const session = state.session;
	const usage = session?.tokenUsage;
	const displayStatus = runPresentationStatus(session);
	const mini = miniSummaryText({
		usage,
		status: displayStatus,
		progress: runProgress(),
		findings: session?.findings?.length ?? 0,
	});
	el.miniTokens.textContent = mini.tokens;
	el.miniStatus.textContent = mini.status;
	el.miniStatus.dataset.status = displayStatus;
	el.miniProgress.textContent = mini.progress;
	el.miniFindings.textContent = mini.findings;
}

/** A part of a Full review says so in its header and links back to the review. */
function renderFullReviewPartOf(session) {
	const slot = $('full-review-part-of');
	if (!slot) return;
	const part = session && (state.fullReviewParents?.get(session.id) ?? (session.parentRunId ? { parentId: session.parentRunId, mode: session.mode } : undefined));
	slot.hidden = !part;
	if (!part) { slot.replaceChildren(); return; }
	const label = document.createElement('span');
	label.textContent = `Part of a Full review · ${PART_NAME[part.mode] ?? part.mode}${part.phase === 'waiting' ? ' · waiting to start: it begins when another part finishes' : ''}`;
	const back = document.createElement('button');
	back.type = 'button';
	back.className = 'fr-back';
	back.textContent = 'Back to Full review';
	back.onclick = () => { void selectSession(part.parentId).catch(fail); };
	slot.replaceChildren(label, back);
}

function renderHeader() {
	const session = state.session;
	renderFullReviewPartOf(session);
	$('qa-workspace-switch').hidden = true;
	const resumeBlock = workflowStatus(session).resumeBlocked;
	el.resumeRun.disabled = Boolean(resumeBlock);
	el.resumeRun.title = resumeBlock || '';
	el.resumeRun.textContent = resumeBlock ? 'Review required' : 'Resume';
	const executionLabel = $('qa-agent-mode');
	if (executionLabel) { executionLabel.textContent = isQaEvidenceRun(session) ? '' : qaExecutionModeLabel(session); executionLabel.hidden = !executionLabel.textContent; }
	const guide = $('journey-run-guide');
	guide.hidden = !state.sessionId || Boolean(workflowStatus(session, state.streamConnection).hidden);
	if (state.sessionId) {
		const guidance = workflowStatus(session, state.streamConnection);
		guide.dataset.tone = guidance.tone;
		$('journey-run-title').textContent = guidance.title;
		$('journey-run-description').textContent = guidance.description;
		const action = $('journey-run-action');
		action.textContent = guidance.action;
		const freshTest = $('journey-run-fresh-test');
		freshTest.hidden = guidance.freshTest !== true;
		freshTest.onclick = () => { void (async () => {
			// Setup only: no POST, runtime replay, inherited credentials, or old
			// results. Review & Launch remains the sole run creation boundary.
			const target = session.targetUrl;
			await openQaStart();
			qaUi.targetUrl.value = isValidTargetUrl(target) ? target : '';
			$('qa-goal').value = '';
			syncQaSubmitState();
		})().catch(fail); };
		action.onclick = () => {
			if (guidance.destination === 'results') void pageRouter.navigate({ name: 'results', runId: state.sessionId });
			else if(guidance.destination==='founder'){activateDetailTab($('tab-founder'));setWorkspaceView('results');}
			else if (guidance.destination === 'progress') { activateDetailTab($('tab-plan')); setWorkspaceView('results'); }
			else if (guidance.destination === 'question') { setWorkspaceView('agent'); el.questionSlot.scrollIntoView({ block: 'nearest' }); el.questionSlot.querySelector('input, textarea, button')?.focus(); }
			else if (guidance.destination === 'conversation') { setWorkspaceView('agent'); el.transcript.scrollTop = el.transcript.scrollHeight; el.composerInput.focus(); }
			else el.composerInput.focus();
		};
	}
	// #17934: the header chip carries the LIVE token usage for every mode
	// (Founder, QA, QA Run, SQA) — restored after the UI rebuild dropped it.
	// session.tokenUsage is server-authoritative (SSE 'usage' events, fed by
	// the gateway's own usage reports); nothing here fabricates values: no
	// usage events yet → explicit pending/absent state, never a fake 0.
	const hasRun = Boolean(state.sessionId && (session.targetUrl || session.title));
	document.body.dataset.hasRun = String(hasRun);
	el.statusChip.hidden = !hasRun;
	el.runSummary.hidden = !hasRun;
	const tokenMeter = document.getElementById('token-meter');
	bindTokenMeter(tokenMeter);
	if (hasRun) renderTokenMeter(tokenMeter, session); else if (tokenMeter) tokenMeter.hidden = true;
	const usageSummary = tokenSummaryText(session?.tokenUsage);
	el.tokenText.hidden = isQaEvidenceRun(session);
	if (usageSummary) {
		// Authoritative counts exist — show them.
		el.tokenText.classList.remove('is-pending');
		el.tokenText.textContent = usageSummary;
		el.tokenText.title = session?.tokenUsage?.estimated === true
			? 'Estimated from the model gateway (authoritative billing usage not yet reported).'
			: 'Token usage reported by the model gateway.';
	} else if (session?.status === 'running') {
		// Run in flight, no usage event yet — pending, not zero.
		el.tokenText.classList.add('is-pending');
		el.tokenText.textContent = 'Tokens: awaiting usage report…';
		el.tokenText.title = 'The model gateway has not reported usage for this run yet.';
	} else {
		el.tokenText.classList.remove('is-pending');
		el.tokenText.textContent = 'Token usage unavailable';
		el.tokenText.title = 'No token usage was reported for this run.';
	}
	// #17934: per-model attribution in the tooltip (e.g. primary agent vs
	// JEV classification) — the breakdown comes from authoritative usage
	// events carrying the model that spent them.
	const perModel = session?.tokenUsage?.byModel;
	if (usageSummary && perModel && Object.keys(perModel).length > 0) {
		const modelLines = Object.entries(perModel)
			.sort((a, b) => (b[1].inputTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].outputTokens))
			.map(([model, u]) => `${model}: ${formatTokens(u.inputTokens ?? 0)} in · ${formatTokens(u.outputTokens ?? 0)} out`)
			.join('\n');
		el.tokenText.title = `${el.tokenText.title}\n${modelLines}`;
	}
	// LIVE pill: only while the run is actively working.
	el.livePill.hidden = session.status !== 'running';
	renderMiniSummary();
	renderProgressCard();
	if (session.mode === 'founder') {
		const name = session.founder?.business?.name ?? session.founder?.scope?.target?.name;
		const host = session.targetUrl ? hostOf(session.targetUrl) : '';
		const report = session.founder?.report;
		// Product first; the mode sits above it as a short label.
		el.chatTitle.textContent = isFounderReviewRun(session) ? (name || host || 'Founder review') : session.founder?.scope?.target?.name ?? session.title ?? 'Founder review';
		el.chatTarget.textContent = isFounderReviewRun(session)
			? ['Founder review', Number.isFinite(report?.readiness) ? `readiness ${report.readiness}/100` : ''].filter(Boolean).join(' · ')
			: 'Earlier Founder review';
		setStatus(session.status);
		return;
	}
	if (session.mode === 'full') {
		const host = session.targetUrl ? hostOf(session.targetUrl) : '';
		el.chatTitle.textContent = host || 'Full review';
		el.chatTarget.textContent = ['Full review · QA testing, Compliance and Founder review', session.fullReview?.report?.overallLabel ?? ''].filter(Boolean).join(' · ');
		setStatus(session.status);
		return;
	}
	if (session.mode === 'sqa') {
		const host = session.targetUrl ? hostOf(session.targetUrl) : '';
		const product = session.sqa?.product?.name;
		el.chatTitle.textContent = isSqaComplianceRun(session)
			? (product || host || 'Compliance test')
			: session.sqa?.scope?.target?.name ?? session.title ?? 'Quality review';
		el.chatTarget.textContent = isSqaComplianceRun(session)
			? ['Compliance test', session.sqa?.frameworks?.length ? session.sqa.frameworks.map(item => item.name).slice(0, 2).join(', ') : ''].filter(Boolean).join(' · ')
			: 'Earlier quality review';
		setStatus(session.status);
		return;
	}
	const targetName = (session.targetUrl ? hostOf(session.targetUrl) : session.title) || 'this website';
	const displayStatus = runPresentationStatus(session);
	el.chatTitle.textContent = session.status === 'running'
		? `Testing ${targetName}`
		: isQaEvidenceRun(session) ? targetName
		: displayStatus === 'blocked' ? 'Testing blocked'
			: displayStatus === 'partial' ? 'Testing completed with gaps'
			: session.status === 'done' ? 'Testing complete' : targetName;
	// Keep the engine visible in the header for non-chromium runs (the run
	// list already carries an engine pill in its meta row).
	if (session.engine && session.engine !== 'chromium') {
		const chip = document.createElement('span');
		chip.className = 'run-engine-pill';
		chip.textContent = session.engine;
		chip.title = `Run executed on ${session.engine}`;
		el.chatTitle.append(' ', chip);
	}
	el.chatTarget.textContent = session.targetUrl ? `QA test · ${hostOf(session.targetUrl)}` : 'Send a URL to begin';
	setStatus(session.status);
}

/**
 * Step counts for the progress card. Same computation renderTodos() feeds the
 * right-hand Plan tab, kept here once so the two can never disagree.
 */
function runProgress() {
	const hybrid = hybridScenarioProgress(state.session); if (hybrid) return hybrid;
	const qa = qaPlanProgress(state.session); if (qa) return qa;
	const todos = state.session?.todos ?? [];
	const total = todos.length;
	const done = todos.filter(todo => todo.status === 'completed').length;
	const percent = total > 0 ? Math.round((done / total) * 100) : undefined;
	return { total, done, percent };
}

/**
 * The RUNNING/DONE card: status + step count + percent + findings on the top
 * row, the progress bar on its own row, and the current activity below it —
 * all normal flow, no absolute positioning.
 */
function renderProgressCard() {
	const session = state.session;
	const { total, done, percent } = runProgress();
	el.progressSteps.textContent = total > 0 ? `${done}/${total}` : '';
	el.progressPct.textContent = session.mode==='founder'&&total>0?'plan steps':percent !== undefined ? `${percent}%` : '';
	el.progressBar.setAttribute('aria-label',session.mode==='founder'?'Review plan steps':'Run progress');
	if (percent !== undefined) {
		el.progressBar.setAttribute('aria-valuenow', String(percent));
		el.progressBar.firstElementChild.style.width = `${percent}%`;
	} else {
		el.progressBar.setAttribute('aria-valuenow', '0');
		el.progressBar.firstElementChild.style.width = '0%';
	}
	const findings = session?.findings ?? [];
	el.progressFindings.textContent = findings.length > 0 ? `Findings ${findings.length}` : '';
	el.progressFindings.hidden = findings.length === 0;
	el.progressFindings.setAttribute('aria-label', findings.length > 0
		? `Open ${findings.length} finding${findings.length === 1 ? '' : 's'}`
		: 'No findings yet');
	renderMiniSummary();
	renderCurrentActivity();
}

function renderCurrentActivity() {
	const session = state.session;
	if (session?.status === 'running') {
		const { text, action } = state.thinking;
		const runningActivity = [...(session.activities ?? [])].reverse()
			.find(activity => activity.status === 'running');
		const activePlanItem = (session.todos ?? [])
			.find(todo => todo.status === 'in_progress');
		const savedAction = [runningActivity?.label || runningActivity?.title, runningActivity?.detail].filter(Boolean).join(' — ')
			|| activePlanItem?.text || activePlanItem?.title || '';
		const label = savedAction || action || (text ? tailOf(text) : '');
		el.currentActivityState.textContent = label || 'Working…';
		el.currentActivity.hidden = false;
	} else if (session?.status === 'done') {
		const outcome = runPresentationStatus(session);
		if (outcome === 'blocked') {
			const summary = session.mode === 'sqa' ? 'Compliance test finished with gaps' : 'Testing could not proceed';
			el.currentActivityState.textContent = `${summary} — ${truncate(blockedRunReason(session), 160)}`;
		} else {
			el.currentActivityState.textContent = outcome === 'partial' ? 'QA scenarios completed — review executed evidence and remaining workflows.' : 'Testing complete';
		}
		el.currentActivity.hidden = false;
	} else {
		el.currentActivityState.textContent = '';
		el.currentActivity.hidden = true;
	}
}

function setStatus(status) {
	const previousStatus = document.body.dataset.runStatus;
	const justStarted = status === 'running' && previousStatus !== 'running';
	if (state.session) state.session.status = status;
	document.body.dataset.runStatus = status;
	if (justStarted && matchMedia('(max-width: 720px)').matches) setWorkspaceView('browser');
	const stopping = status === 'running' && state.stopRequests.has(state.sessionId);
	const stoppedByUser = status === 'interrupted' && state.session?.statusDetail === 'Stopped by user.';
	const displayStatus = runPresentationStatus(state.session);
	el.statusChip.dataset.status = displayStatus;
	// Presentational hook only (#16650 follow-up): lets the dark-theme CSS
	// style the user-stopped state (red) distinctly from a paused run
	// (amber) — both share data-status="interrupted". No behavior change.
	el.statusChip.dataset.stopped = stoppedByUser ? 'true' : 'false';
	el.statusChip.textContent = stopping ? 'Stopping…' : status === 'awaiting_input'
		? 'waiting for you'
		: status === 'running' ? (['reconnecting', 'syncing'].includes(state.streamConnection) ? 'Reconnecting…' : 'Running')
			: status === 'done' && isQaEvidenceRun(state.session) ? runPresentationLabel(state.session)
			: displayStatus === 'blocked' ? 'Blocked'
				: displayStatus === 'failed' ? 'Failed'
				: displayStatus === 'partial' ? 'Completed with gaps'
				: status === 'done' ? 'Complete'
				: stoppedByUser ? 'Stopped'
					: status === 'interrupted' ? 'Paused'
						: status === 'error' ? 'Needs attention'
							: status;
	renderMiniSummary();
	const running = status === 'running';
	// The QA engine keeps its browser open while it waits for a sign-in answer; it can still be stopped.
	const qaWaiting = status === 'awaiting_input' && ['qa', 'sqa', 'founder'].includes(state.session?.mode) && state.session?.pendingQuestion?.kind === 'qa_credentials';
	el.stopRun.hidden = !(running || qaWaiting);
	el.stopRun.disabled = stopping;
	el.stopRun.textContent = stopping ? 'Stopping…' : 'Stop';
	el.resumeRun.hidden = !((status === 'interrupted' || status === 'error') && state.sessionId);
	const resumeBlock = workflowStatus(state.session).resumeBlocked;
	el.resumeRun.disabled = Boolean(resumeBlock);
	el.resumeRun.title = resumeBlock || '';
	el.resumeRun.textContent = resumeBlock ? 'Review required' : 'Resume';
	el.sendBtn.disabled = running;
	el.composerInput.disabled = running;
	el.composerHint.hidden = !running;
	if (state.session?.mode === 'qa' || isSqaComplianceRun(state.session) || isFounderReviewRun(state.session)) {
		el.composerHint.textContent = state.session?.mode === 'founder' ? 'Reviewing… Stop ends it early and still gives you the review.' : 'Testing… Stop ends it early and still gives you the report.';
		if (qaWaiting) el.composerInput.placeholder = 'Use the sign-in card above, or reply "skip" to test public pages only';
		else if (el.composerInput.placeholder.startsWith('Use the sign-in card')) el.composerInput.placeholder = 'Paste a URL or tell Qase what to test…';
	} else el.composerHint.textContent = 'Agent is working. You can reply when it pauses.';
	// A Full review takes no instructions: the composer only answers a relayed question,
	// and Stop ends all three parts (each still publishes what it found).
	const FULL_REVIEW_PLACEHOLDER = /^(The Full review |Answer the Founder review question|Use the sign-in card above, or reply "skip"\. Your answer applies)/;
	if (state.session?.mode !== 'full' && FULL_REVIEW_PLACEHOLDER.test(el.composerInput.placeholder)) el.composerInput.placeholder = 'Paste a URL or tell Qase what to test…';
	if (state.session?.mode === 'full') {
		const question = state.session.pendingQuestion?.kind;
		const finished = status === 'done' || status === 'error';
		el.stopRun.hidden = finished;
		el.composerHint.hidden = true;
		el.composerInput.disabled = !question;
		el.sendBtn.disabled = !question;
		el.composerInput.placeholder = question === 'qa_credentials'
			? 'Use the sign-in card above, or reply "skip". Your answer applies to all three parts.'
			: question === 'founder_brief'
				? 'Answer the Founder review question above, or reply "skip"'
				: finished ? 'This Full review is finished. The final report is above.' : 'The Full review runs on its own. Follow each part on the right.';
	}
	el.livePill.hidden = !running;
	el.browserDot.className = `dot${running ? ' is-busy' : state.session?.targetUrl ? ' is-live' : ''}`;
	el.browserDot.dataset.status = displayStatus;
	syncRunTimer(status);
	syncStageCollapse(status);
	// A question raised while the tab is in the background should be noticeable.
	document.title = status === 'awaiting_input'
		? 'Qase — waiting for you'
		: 'Qase — autonomous QA agent';
	updateRunTimer();
	updateThinkingStrip();
}

/* ── Run meta: elapsed timer + context-window usage ──────────────── */

function formatElapsed(ms) {
	const total = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	if (minutes >= 60) {
		const hours = Math.floor(minutes / 60);
		return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
	}
	return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function runElapsedMs() {
	const timer = state.runTimer;
	const finished = finishedRunMs(state.session);
	if (finished !== undefined) return finished;
	const measured = state.session?.qaExecutionMode === 'hybrid' ? state.session.hybrid?.telemetry?.elapsedMs : undefined;
	if (Number.isFinite(measured) && measured >= 0) {
		if (timer.measuredMs !== measured || timer.measuredStatus !== state.session.status) {
			timer.measuredMs = measured; timer.measuredStatus = state.session.status; timer.measuredAt = Date.now();
		}
		const now = state.connectionLostAt || Date.now();
		return measured + (state.session.status === 'running' ? Math.max(0, now - timer.measuredAt) : 0);
	}
	if (typeof timer.startedAt !== 'number') return undefined;
	return (typeof timer.endedAt === 'number' ? timer.endedAt : Date.now()) - timer.startedAt;
}

function renderTimerChip() {
	const ms = runElapsedMs();
	if (ms === undefined) {
		el.timerChip.hidden = true;
		return;
	}
	el.timerChip.hidden = false;
	el.timerChip.textContent = formatElapsed(ms);
}

function renderTokenChip() {
	const usage = state.session?.contextUsage;
	if (!usage || typeof usage.percentage !== 'number') {
		el.tokenChip.hidden = true;
		return;
	}
	el.tokenChip.hidden = false;
	const percent = Math.max(0, Math.min(100, Math.round(usage.percentage)));
	el.tokenChip.textContent = `${percent}%`;
	const used = typeof usage.used === 'number' ? usage.used.toLocaleString() : '?';
	const windowSize = typeof usage.window === 'number' ? usage.window.toLocaleString() : '?';
	el.tokenChip.title = `Context window: ${used} / ${windowSize} tokens (${percent}%)`;
}

function syncRunTimer(status) {
	const timer = state.runTimer;
	if (status === 'running') {
		timer.endedAt = undefined;
		if (typeof timer.startedAt !== 'number') {
			timer.startedAt = state.session?.runStartedAt ?? Date.now();
		}
		if (!timer.interval) {
			renderTimerChip();
			timer.interval = setInterval(renderTimerChip, 1000);
		}
		return;
	}
	if (timer.interval) {
		clearInterval(timer.interval);
		timer.interval = undefined;
	}
	if (typeof timer.startedAt === 'number' && typeof timer.endedAt !== 'number') {
		timer.endedAt = runCompletedAtOf(state.session) ?? Date.now();
	}
	renderTimerChip();
}

function resetRunMeta(session) {
	const timer = state.runTimer;
	delete timer.measuredMs; delete timer.measuredStatus; delete timer.measuredAt;
	if (timer.interval) {
		clearInterval(timer.interval);
		timer.interval = undefined;
	}
	timer.startedAt = typeof session?.runStartedAt === 'number' ? session.runStartedAt : undefined;
	timer.endedAt = typeof session?.runStartedAt === 'number' && session.status !== 'running' && session.status !== 'awaiting_input'
		? runCompletedAtOf(session) ?? session.updatedAt ?? Date.now()
		: undefined;
	renderTimerChip();
	renderTokenChip();
}

function handleContextEvent(context) {
	if (state.session && context) {
		state.session.contextUsage = context;
	}
	renderTokenChip();
}

/* ── Post-run layout: collapse the live browser, expand the findings ── */

function stageHasContent() {
	return Boolean(state.session?.frame) || !el.stageInner.hidden;
}

function renderStageCollapse() {
	const previewAvailable = stageHasContent();
	const status = state.session?.status;
	// Default ended runs to results, but honor explicit preview preferences.
	// Without a frame, keep the compact strip without a fake preview action.
	const collapsed = previewCollapsed({ available: previewAvailable, status,
		hasSession: Boolean(state.session?.id), preference: state.stageCollapsePreferences.get(state.sessionId) });
	el.viewer.classList.toggle('stage-collapsed', collapsed);
	el.stageToggle.hidden = !previewAvailable;
	const toggleLabel = collapsed ? 'Show live preview' : 'Minimize live preview';
	el.stageToggle.textContent = collapsed ? '⤢' : '⤡';
	el.stageToggle.title = toggleLabel;
	el.stageToggle.setAttribute('aria-label', toggleLabel);
	el.stageToggle.setAttribute('aria-expanded', String(!collapsed));
	el.stageToggle.setAttribute('aria-controls', 'stage');
	el.stageNote.hidden = !collapsed;
	if (collapsed) {
		if (previewAvailable) {
			const count = state.session?.findings?.length ?? 0;
			const result = count === 1 ? '1 finding' : `${count} findings`;
			const blocked = runPresentationStatus(state.session) === 'blocked';
			el.stageNote.textContent = blocked
				? (state.session?.mode === 'sqa' && status === 'done' ? 'Compliance test finished · Gaps found · Open preview' : 'Run blocked · Review report · Open preview')
				: state.session?.status === 'done'
					? `Run complete · ${result} · Open preview`
					: ['running', 'awaiting_input'].includes(status)
						? 'Live preview minimized · Open preview'
						: 'Run ended · Open saved preview';
			el.stage.setAttribute('role', 'button');
			el.stage.setAttribute('tabindex', '0');
			el.stage.setAttribute('aria-label', 'Show live preview');
		} else {
			el.stageNote.textContent = 'No preview was saved for this run';
			el.stage.removeAttribute('role');
			el.stage.removeAttribute('tabindex');
			el.stage.removeAttribute('aria-label');
		}
	} else {
		el.stage.removeAttribute('role');
		el.stage.removeAttribute('tabindex');
		el.stage.removeAttribute('aria-label');
	}
	fitStageFrame();
}

function showRunningQaPlan() {
	const session = state.session;
	if (!session || session.mode === 'sqa' || session.mode === 'founder' || session.mode === 'full' || session.status !== 'running') return;
	if (state.shownRunningPlan === session.id) return;
	state.shownRunningPlan = session.id;
	activateDetailTab($('tab-plan'));
}


function syncStageCollapse(status) {
	// Status events must not undo an explicit user choice during a live run.
	renderStageCollapse();
}

function toggleStageCollapse() {
	if (matchMedia('(max-width: 720px)').matches && document.body.dataset.workspaceView === 'results') {
		setWorkspaceView('browser');
		return;
	}
	state.stageCollapsePreferences.set(state.sessionId, !el.viewer.classList.contains('stage-collapsed'));
	renderStageCollapse();
}

/* ── Test Execution Timer ────────────────────────────────────────── */

function formatClock(totalSeconds) {
	if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00:00';
	const seconds = Math.floor(totalSeconds);
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	return [h, m, s].map(part => String(part).padStart(2, '0')).join(':');
}

/** Human short form, e.g. "12m 18s" — used in run lists. */
function formatDurationShort(totalSeconds) {
	if (!Number.isFinite(totalSeconds)) return '';
	const seconds = Math.max(0, Math.floor(totalSeconds));
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

function formatTimeOfDay(epochMs) {
	if (!Number.isFinite(epochMs)) return '';
	return new Date(epochMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

/** Record a server clock sample so elapsed math corrects local clock skew. */
function noteServerNow(serverNow) {
	if (Number.isFinite(serverNow) && serverNow > 0) {
		state.timer.skew = serverNow - Date.now();
	}
}

function serverNowNow() {
	return Date.now() + state.timer.skew;
}

/** Live elapsed ACTIVE seconds (server-authoritative, pause time excluded). */
function elapsedSecondsOf(session, now = serverNowNow()) {
	if (!Number.isFinite(session?.startedAt)) return undefined;
	const pausedSeconds = Number.isFinite(session.pausedSeconds) ? session.pausedSeconds : 0;
	// Currently paused: the clock is frozen at the pause point.
	if (Number.isFinite(session.pausedAt)) {
		return Math.max(0, Math.floor((session.pausedAt - session.startedAt) / 1000 - pausedSeconds));
	}
	const end = Number.isFinite(session.completedAt) ? session.completedAt : now;
	return Math.max(0, Math.floor((end - session.startedAt) / 1000 - pausedSeconds));
}

	const TIMER_LABELS = {
		running: 'Elapsed',
		awaiting_input: 'Elapsed (paused for input)',
		done: 'Total Duration',
		error: 'Duration Until Failure',
		idle: 'Duration'
	};

/**
 * Render the header timer for the current session and keep it ticking.
 * Stamps come only from the server (snapshot fields or SSE status timing);
 * the interval merely re-renders elapsed time between updates.
 */
function updateRunTimer() {
	const session = state.session;
	if (!session || !Number.isFinite(session.startedAt)) {
		el.runTimer.hidden = true;
		return;
	}
	el.runTimer.hidden = false;
	const terminal = ['done', 'error'].includes(session.status)
		|| Number.isFinite(session.completedAt);
	const paused = Number.isFinite(session.pausedAt) && !terminal;
	const label = paused ? 'Paused' : (TIMER_LABELS[session.status] ?? 'Elapsed');
	el.runTimerLabel.textContent = session.cancelledAt ? 'Duration (cancelled)' : label;
	el.runTimerLabel.dataset.state = session.status;
	if (runPresentationStatus(session) === 'blocked') {
		el.runTimer.dataset.state = 'blocked';
		el.runTimerLabel.dataset.state = 'blocked';
		el.runTimerLabel.textContent = '⚠ Testing Blocked';
	} else if (runPresentationStatus(session) === 'partial') {
		el.runTimer.dataset.state = 'completed';
		el.runTimerLabel.textContent = 'Completed with gaps';
	} else if (session.status === 'done') {
		el.runTimer.dataset.state = 'completed';
		el.runTimerLabel.textContent = '✓ Test Completed';
	} else if (session.status === 'error') {
		el.runTimer.dataset.state = 'failed';
		el.runTimerLabel.textContent = '⚠ Test Execution Failed';
	} else if (session.cancelledAt) {
		el.runTimer.dataset.state = 'cancelled';
		el.runTimerLabel.textContent = 'Test Cancelled';
	} else if (paused) {
		// User stop or system interruption = paused, not cancelled: elapsed
		// frozen at the pause point, resuming from exactly this value.
		el.runTimer.dataset.state = 'paused';
		el.runTimerLabel.textContent = '⏸ Paused';
	} else if (session.status === 'running') {
		el.runTimer.dataset.state = 'running';
		el.runTimerLabel.textContent = '● Testing';
	} else if (session.status === 'awaiting_input') {
		el.runTimer.dataset.state = 'paused';
		el.runTimerLabel.textContent = '⏸ Paused (awaiting input)';
	}
	const seconds = elapsedSecondsOf(session);
	el.runTimerClock.textContent = formatClock(seconds);
	// Tick the live clock only while the run can actually advance it.
	const live = session.status === 'running' && !terminal && !paused;
	el.runTimer.dataset.live = live ? 'true' : 'false';
	if (terminal || paused) {
		// Terminal or paused states don't need a second hand; show the stamps.
		el.runTimer.title = paused
			? `Paused: ${formatTimeOfDay(session.pausedAt)} — resumes from ${formatClock(seconds)} on continue`
			: Number.isFinite(session.completedAt)
				? `Test Completed: ${formatTimeOfDay(session.completedAt)}`
				: Number.isFinite(session.startedAt)
					? `Test Started: ${formatTimeOfDay(session.startedAt)}`
					: '';
	} else {
		el.runTimer.title = `Test Started: ${formatTimeOfDay(session.startedAt)}`;
	}
}

function startTimerInterval() {
	if (state.timer.interval !== undefined) return;
	state.timer.interval = setInterval(() => {
		const session = state.session;
		if (!session || el.runTimer.hidden) return;
		// Re-render only while a live run can advance the clock — paused and
		// terminal states stay frozen at their server-recorded values.
		const live = session.status === 'running'
			&& !Number.isFinite(session.completedAt)
			&& !Number.isFinite(session.pausedAt);
		if (live) {
			el.runTimerClock.textContent = formatClock(elapsedSecondsOf(session));
		}
		// Keep the runs list's live per-row elapsed times ticking too.
		if (state.timer.runLiveTimers?.size) {
			for (const [runId, node] of state.timer.runLiveTimers) {
				const run = runId === session?.id ? session : undefined;
				if (run && run.status === 'running' && !Number.isFinite(run.pausedAt)) {
					node.textContent = formatDurationShort(elapsedSecondsOf(run));
				}
			}
		}
	}, 1000);
}

/* ── Performance analytics & run-time comparison ─────────────────── */
/* The Performance sidebar panel was removed from the UI; the analytics
 * API remains available for reports. */

/* ── Post-run feedback ──────────────────────────────────────────── */

/**
 * Category values match the server contract (server/feedbackStore.js
 * FEEDBACK_CATEGORIES). Labels are display-only.
 */
const FEEDBACK_CATEGORIES = [
	{ value: 'test_accuracy', label: 'Test Accuracy' },
	{ value: 'test_coverage', label: 'Test Coverage' },
	{ value: 'execution_speed', label: 'Test Execution Speed' },
	{ value: 'results', label: 'Test Results' },
	{ value: 'ui_ux', label: 'UI/UX Experience' },
	{ value: 'automation_quality', label: 'Automation Quality' },
	{ value: 'error_handling', label: 'Error Handling' },
	{ value: 'ease_of_use', label: 'Ease of Use' },
	{ value: 'overall', label: 'Overall Experience' },
	{ value: 'other', label: 'Other' }
];

/** A run accepts feedback only once it has reached a terminal state. */
const FEEDBACK_TERMINAL_STATUSES = new Set(['done', 'error']);
let feedbackLoadGeneration = 0;

/**
 * #16655 — Run ids already auto-prompted for feedback this browser session.
 * Module-level: a full page reload clears it (a refresh never re-nags),
 * while SPA navigation keeps it — one run prompts at most once per browser
 * session, and the Provide Feedback button remains available afterwards.
 */
const feedbackAutoPrompted = new Set();

/** Spec rating semantics for the star tooltips. */
const FEEDBACK_STAR_LABELS = {
	1: '1 — Very Poor',
	2: '2 — Poor',
	3: '3 — Average',
	4: '4 — Good',
	5: '5 — Excellent'
};

function feedbackEligible(session) {
	// Feedback applies to QA runs, SQA assessments, and Founder reviews
	// once they finish — every mode shares one feedback flow (#16653).
	return Boolean(session?.id) && FEEDBACK_TERMINAL_STATUSES.has(session.status);
}

/**
 * Loads the submitter's existing feedback for a run so the modal can open in
 * "already submitted" mode instead of inviting a duplicate. Called when a run
 * completes and when the modal opens; failures keep the modal usable.
 */
async function syncFeedbackForSession(session) {
	if (!session?.id) return;
	const runId = session.id;
	const generation = ++feedbackLoadGeneration;
	let record;
	try {
		record = await api(`/sessions/${runId}/feedback`);
	} catch {
		return; // An unavailable read is not proof that feedback does not exist.
	}
	if (generation !== feedbackLoadGeneration || state.sessionId !== runId) return;
	state.feedback.existing = record;
	state.feedback.existingLoadedFor = runId;
	if (state.feedback.runId === runId) applyFeedbackSubmittedState();
	// Report section (and View/Provide button) follow the synced record.
	if (state.sessionId === runId) renderReport();
	// Feedback is an explicit report action. Background synchronization must
	// never interrupt result review or cover a new-run/account destination.
}

/**
 * #16655 — Auto pop-up after completion (all modes). Fires once per run per
 * browser session, only on the terminal event itself, only for the run the
 * user is actually viewing, and only when the completion view was rendered
 * here (this handler runs in the SSE status branch that just called
 * renderReport / showCompletedFounderReport / renderSqa). Runs that
 * complete while the user is elsewhere keep the Provide Feedback button as
 * the entry point — no interrupting unrelated work. `openFeedbackModal`
 * re-checks the server's existing record, so an already-submitted run (or a
 * submit racing on another tab) lands in View mode rather than a duplicate.
 */
async function maybeAutoPromptFeedback(session) {
	if (!session?.id || !feedbackEligible(session)) return;
	if (feedbackAutoPrompted.has(session.id)) return;
	if (state.sessionId !== session.id) return;
	if (el.feedbackModal.open || state.feedback.submitting) return;
	feedbackAutoPrompted.add(session.id);
	try {
		if (!state.feedback.existing && state.feedback.existingLoadedFor !== session.id) {
			try {
				state.feedback.existing = await api(`/sessions/${session.id}/feedback`);
			} catch {
				state.feedback.existing = null;
			}
			state.feedback.existingLoadedFor = session.id;
		}
		// Submitted (possibly while we were waiting) → show state, no prompt.
		if (state.feedback.existing) {
			applyFeedbackSubmittedState();
			return;
		}
		await openFeedbackModal();
	} catch {
		// Never block the completion view on the prompt.
	}
}

/**
 * Opens the feedback modal for the run in `state.session`. Run metadata
 * (Test Run ID, target URL, execution status, duration) is display-only —
 * the server attaches it from the run record, never from this form.
 */
async function openFeedbackModal() {
	const session = state.session;
	if (!feedbackEligible(session)) return;
	const generation = ++feedbackLoadGeneration;
	state.feedback.runId = session.id;
	state.feedback.rating = 0;
	state.feedback.editing = false;
	// Existing submission for THIS run (and user) is server-owned truth: it
	// decides submitted-vs-blank mode. Cached while the modal stays on the
	// same run, re-fetched whenever a new run opens the modal.
	if (state.feedback.existingLoadedFor !== session.id) {
		state.feedback.existing = undefined;
		try {
			const record = await api(`/sessions/${session.id}/feedback`);
			if (generation !== feedbackLoadGeneration || state.sessionId !== session.id) return;
			state.feedback.existing = record;
		} catch {
			state.feedback.existingLoadedFor = undefined;
			toast('Could not load feedback for this run. Please try again.', 'bad');
			return;
		}
		state.feedback.existingLoadedFor = session.id;
	}
	if (state.sessionId !== session.id) return;
	el.feedbackError.textContent = '';
	el.feedbackSuccess.textContent = '';
	const failed = session.status === 'error';
	el.feedbackSubmit.disabled = true;
	el.feedbackSubmit.textContent = 'Submit feedback';
	// Optional category: blank option = Overall Experience (server default).
	el.feedbackCategory.innerHTML = '<option value="" selected>Overall Experience</option>';
	for (const { value, label } of FEEDBACK_CATEGORIES) {
		if (value === 'overall') continue;
		const option = document.createElement('option');
		option.value = value;
		option.textContent = label;
		el.feedbackCategory.append(option);
	}
	el.feedbackCategory.value = '';
	el.feedbackComments.value = '';
	el.feedbackImprovement.value = '';
	renderFeedbackStars();
	const duration = Number.isFinite(session.completedAt) && Number.isFinite(session.startedAt)
		? formatClock((session.completedAt - session.startedAt - (Number.isFinite(session.pausedSeconds) ? session.pausedSeconds * 1000 : 0)) / 1000)
		: null;
	const modeLabel = session.mode === 'sqa' ? 'Compliance Test' : session.mode === 'founder' ? 'Founder Review' : session.mode === 'full' ? 'Full Review' : 'Test Run';
	const bits = [`${modeLabel}: ${session.id.slice(0, 8)}`];
	if (session.targetUrl) bits.push(String(session.targetUrl));
	bits.push(failed ? 'Status: Failed' : 'Status: Completed');
	if (duration) bits.push(`Duration: ${duration}`);
	el.feedbackRunMeta.textContent = bits.join(' · ');
	state.feedback.notified = '';
	el.feedbackModal.showModal();
	applyFeedbackSubmittedState();
	renderFeedbackStars();
	el.feedbackStars.querySelector('input[type="radio"]')?.focus();
}

/** Star row: five radios whose labels light up up-to the checked value. */
function renderFeedbackStars() {
	if (el.feedbackStars.childElementCount === 0) {
		for (let value = 1; value <= 5; value += 1) {
			const radio = document.createElement('input');
			radio.type = 'radio';
			radio.name = 'feedback-rating';
			radio.id = `feedback-star-${value}`;
			radio.value = String(value);
			radio.addEventListener('change', () => {
				state.feedback.rating = value;
				el.feedbackError.textContent = '';
				paintFeedbackStars(value);
				updateFeedbackSubmitEnabled();
			});
			const label = document.createElement('label');
			label.htmlFor = radio.id;
			label.className = 'feedback-star';
			label.title = FEEDBACK_STAR_LABELS[value];
			label.textContent = '★';
			label.append(radio);
			el.feedbackStars.append(label);
		}
	}
	paintFeedbackStars(state.feedback.rating);
	updateFeedbackSubmitEnabled();
}

function paintFeedbackStars(value) {
	[...el.feedbackStars.querySelectorAll('.feedback-star')].forEach((label, index) => {
		label.classList.toggle('is-on', index < value);
	});
}

function updateFeedbackSubmitEnabled() {
	// Only the rating is required — description and category are optional.
	const ready = state.feedback.rating > 0;
	el.feedbackSubmit.disabled = !ready || state.feedback.submitting || (Boolean(state.feedback.existing) && !state.feedback.editing);
}

/**
 * Submitted mode: fields go read-only with a confirmation, plus an "Edit
 * feedback" button that unlocks the submitter's OWN record for changes (PUT
 * re-uses the record id — never a duplicate). Cancel becomes "Done".
 */
function applyFeedbackSubmittedState() {
	const existing = state.feedback.existing;
	const submitted = Boolean(existing);
	const locked = submitted && !state.feedback.editing;
	for (const input of [el.feedbackCategory, el.feedbackComments, el.feedbackImprovement]) {
		input.readOnly = locked;
		input.disabled = locked;
	}
	el.feedbackStars.querySelectorAll('input').forEach(radio => {
		radio.disabled = locked;
		if (locked) radio.checked = false; // submitted view never shows an unsaved selection
	});
	if (submitted) {
		if (locked) {
			state.feedback.rating = existing.rating;
			el.feedbackCategory.value = existing.category === 'overall'
				? ''
				: FEEDBACK_CATEGORIES.some(c => c.value === existing.category) ? existing.category : '';
			el.feedbackComments.value = existing.comments ?? '';
			el.feedbackImprovement.value = existing.improvement ?? '';
		}
		paintFeedbackStars(state.feedback.rating);
		if (state.feedback.editing) {
			el.feedbackSubmit.textContent = 'Save changes';
			el.feedbackCancel.textContent = 'Cancel editing';
			el.feedbackSuccess.textContent = '';
			el.feedbackEdit.hidden = false;
		} else {
			el.feedbackSubmit.textContent = 'Feedback submitted ✓';
			el.feedbackCancel.textContent = 'Done';
			el.feedbackSuccess.textContent = state.feedback.notified
				? `Sent to the Qase team’s Feedback Inbox for human review. ${state.feedback.notified}`
				: 'Sent to the Qase team’s Feedback Inbox for human review.';
			el.feedbackEdit.hidden = false;
		}
	} else {
		el.feedbackSubmit.textContent = 'Submit feedback';
		el.feedbackCancel.textContent = 'Cancel';
		el.feedbackSuccess.textContent = '';
		el.feedbackEdit.hidden = true;
	}
	updateFeedbackSubmitEnabled();
}

/** Unlock the submitted record for editing (PUT on the same id). */
function startEditFeedback() {
	if (!state.feedback.existing) return;
	state.feedback.editing = true;
	el.feedbackError.textContent = '';
	applyFeedbackSubmittedState();
	el.feedbackStars.querySelector('input:not(:disabled)')?.focus();
}

async function cancelEditFeedback() {
	// If the user was editing, dropping back to the submitted view discards
	// any unsaved edits (the saved record is re-applied).
	if (state.feedback.editing) {
		state.feedback.editing = false;
		applyFeedbackSubmittedState();
		return;
	}
	closeFeedbackModal();
}

function clearFeedbackRating() {
	state.feedback.rating = 0;
	paintFeedbackStars(0);
}

function closeFeedbackModal() {
	// While a submission is in flight the modal stays open — closing it
	// mid-request would lose the result line (and could double-submit on
	// reopen). The request completes in the background regardless.
	if (state.feedback.submitting) return;
	state.feedback.editing = false;
	state.feedback.notified = '';
	el.feedbackModal.close();
}

async function submitFeedback(event) {
	event.preventDefault();
	if (state.feedback.submitting) return;
	const feedbackRunId = state.feedback.runId;
	if (feedbackRunId !== state.session?.id || !feedbackEligible(state.session)) {
		el.feedbackError.textContent = 'Open feedback from the test you want to review. Your draft has not been submitted.';
		return;
	}
	if (state.feedback.existing?.runId && state.feedback.existing.runId !== feedbackRunId) {
		el.feedbackError.textContent = 'Reload feedback for the selected test before saving.';
		return;
	}
	if (state.feedback.existing && !state.feedback.editing) return;
	const rating = state.feedback.rating;
	if (!rating) {
		el.feedbackError.textContent = 'Please choose a rating first.';
		return;
	}
	const category = el.feedbackCategory.value || undefined;
	const comments = el.feedbackComments.value.trim();
	const improvement = el.feedbackImprovement.value.trim() || undefined;
	state.feedback.submitting = true;
	el.feedbackSubmit.disabled = true;
	el.feedbackSubmit.textContent = state.feedback.editing ? 'Saving…' : 'Submitting…';
	el.feedbackError.textContent = '';
	try {
		if (state.feedback.editing && state.feedback.existing) {
			const record = await api(`/feedback/${state.feedback.existing.id}`, {
				method: 'PUT',
				body: JSON.stringify({ rating, category, comments, improvement })
			});
			if (state.sessionId !== feedbackRunId || state.feedback.runId !== feedbackRunId) return;
			feedbackLoadGeneration++;
			state.feedback.existingLoadedFor = feedbackRunId;
			state.feedback.existing = record;
			state.feedback.editing = false;
			applyFeedbackSubmittedState();
			toast('Feedback updated in the Qase team’s Feedback Inbox.', 'good');
			void refreshRuns();
			renderReport();
		} else {
			const record = await api('/feedback', {
				method: 'POST',
				body: JSON.stringify({ runId: feedbackRunId, rating, category, comments, improvement })
			});
			if (state.sessionId !== feedbackRunId || state.feedback.runId !== feedbackRunId) return;
			feedbackLoadGeneration++;
			state.feedback.existingLoadedFor = feedbackRunId;
			state.feedback.existing = record;
			state.feedback.editing = false;
			// Truthful outcome line: the server now reports whether the
			// Telegram notification was actually dispatched. Feedback is
			// ALWAYS saved first — a notification failure is never presented
			// as a submission failure (record exists → 201, never 5xx).
			const sent = record?.telegramSent === true;
			const pending = record?.telegram?.status === 'PENDING' || record?.telegram?.status === 'SENDING';
			const failed = record?.telegram?.status === 'FAILED';
			if (sent) {
				toast('Thank you! Your feedback has been submitted successfully.', 'good');
				state.feedback.notified = 'Telegram notification sent ✓';
			} else if (pending) {
				toast('Feedback saved. Telegram notification is still being delivered.', 'info');
				state.feedback.notified = 'Telegram notification pending — feedback saved.';
			} else if (failed) {
				toast('Feedback saved. Telegram notification could not be delivered.', 'info');
				state.feedback.notified = 'Telegram notification failed — feedback saved.';
			} else {
				toast('Thank you! Your feedback has been submitted successfully.', 'good');
				state.feedback.notified = '';
			}
			applyFeedbackSubmittedState();
			toast('Feedback sent to the Qase team’s Feedback Inbox.', 'good');
			void refreshRuns();
			renderReport();
		}
	} catch (error) {
		// Retry keeps every entered field — only the button returns to idle.
		el.feedbackError.textContent = `${error.message} Your feedback was kept — please try again.`;
		el.feedbackSubmit.textContent = state.feedback.editing ? 'Retry save' : 'Retry submit';
		if (error.status === 409 && !state.feedback.editing) {
			try {
				const existing = await api(`/sessions/${feedbackRunId}/feedback`);
				if (existing && state.feedback.runId === feedbackRunId) {
					state.feedback.existing = existing;
					state.feedback.editing = true;
					applyFeedbackSubmittedState();
					el.feedbackError.textContent = 'Feedback was already saved. Your current draft is preserved; choose Save changes to update it.';
				}
			} catch { /* retain the draft and the original retry message */ }
		}
	} finally {
		state.feedback.submitting = false;
		updateFeedbackSubmitEnabled();
	}
}

/* ── Transcript ──────────────────────────────────────────────────── */

function renderTranscript() {
	// Keep the execution-target host alive across renders — only messages
	// are replaced. (replaceChildren would destroy the pinned block.)
	const targetHost = document.getElementById('execution-target-block');
	const children = targetHost ? [targetHost] : [];
	el.transcript.replaceChildren(...children);
	const messages = state.session.messages ?? [];
	if (messages.length === 0) {
		el.transcript.append(el.chatEmpty);
		el.chatEmpty.hidden = false;
		return;
	}
	el.chatEmpty.hidden = true;
	// Reasoning is live-only; anything stored by an earlier version is dropped.
	for (const message of messages.filter(entry => entry.role !== 'thinking')) {
		el.transcript.append(renderMessage(message));
	}
	requestAnimationFrame(() => {
		el.transcript.scrollTop = el.transcript.scrollHeight;
	});
}

/** Opens one finding in the Findings tab (used by the evidence view and the conversation cards). */
function openFindingDetail(id) {
	activateDetailTab($('tab-findings'), true);
	const finding = [...el.findingsList.querySelectorAll('[data-finding-id]')].find(node => node.dataset.findingId === id);
	const heading = finding?.querySelector('.finding-head');
	if (!heading) return;
	if (heading.getAttribute('aria-expanded') === 'false') heading.click();
	heading.focus({ preventScroll: true });
	finding.scrollIntoView({ block: 'start' });
}

/** QA engine messages: step notes, finding cards and the report card, all in the conversation. */
function renderQaMessage(message) {
	const node = document.createElement('div');
	node.className = `msg agent qa-msg ${message.kind}`;
	node.dataset.id = message.id;
	const role = document.createElement('div');
	role.className = 'msg-role';
	role.textContent = 'Qase';
	const body = renderQaMessageBody(message, state.session, {
		onOpen: openFindingDetail,
		onOpenReport: () => activateDetailTab(state.session?.mode === 'founder' ? el.founderTab : $('tab-report'), true),
		onDownloadPdf: async () => { try { await downloadReportPdf(state.session?.mode === 'founder' ? 'qase-founder-review.pdf' : 'qase-qa-report.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } },
		onCopyAll: async (target, label) => {
			try { await navigator.clipboard.writeText(buildAllFixPromptsMarkdown(state.session)); target.textContent = 'Copied ✓'; toast('All fix prompts copied.', 'good'); }
			catch { target.textContent = 'Copy failed'; }
			setTimeout(() => { target.textContent = label; }, 1800);
		}
	}, { markdown });
	if (!body.classList.contains('msg-body')) {
		const wrap = document.createElement('div');
		wrap.className = 'msg-body qa-card-wrap';
		wrap.append(body);
		node.append(role, wrap);
	} else node.append(role, body);
	state.bubbles.set(message.id, { node, body, text: message.text });
	return node;
}

/**
 * Full review messages: the final report card in the review's own chat, and the
 * note each part shows once its review has finished. Undefined for anything else.
 */
function renderFullReviewMessage(message) {
	const session = state.session;
	let body;
	if (['full-review-report', 'full-review-done'].includes(message.kind) && session?.mode === 'full' && session.fullReview?.report?.brief) {
		const actions = fullReviewActions();
		body = renderFinalBrief(session.fullReview.report.brief, {
			openReport: () => activateDetailTab($('tab-report'), true),
			downloadPdf: actions.downloadPdf,
			downloadMarkdown: actions.downloadMarkdown
		}, { variant: 'chat', overall: session.fullReview.report.overall });
	} else if (message.kind === 'full-review-pointer') {
		const parentId = message.parentRunId ?? state.fullReviewParents?.get(session?.id)?.parentId ?? session?.parentRunId;
		body = renderFullReviewPointer(message, { openParent: parentId ? () => { void selectSession(parentId).catch(fail); } : undefined });
	}
	if (!body) return undefined;
	const node = document.createElement('div');
	node.className = `msg agent qa-msg ${message.kind}`;
	node.dataset.id = message.id;
	const role = document.createElement('div');
	role.className = 'msg-role';
	role.textContent = 'Qase';
	const wrap = document.createElement('div');
	wrap.className = 'msg-body qa-card-wrap';
	wrap.append(body);
	node.append(role, wrap);
	state.bubbles.set(message.id, { node, body: wrap, text: message.text });
	return node;
}

function renderMessage(message) {
	// Older runs posted the technical completion-gate line in the conversation; it now lives in Results.
	if (String(message.id ?? '').startsWith('qa-gate-')) {
		const hidden = document.createElement('div');
		hidden.hidden = true;
		hidden.dataset.id = message.id;
		state.bubbles.set(message.id, { node: hidden, body: hidden, text: message.text });
		return hidden;
	}
	const fullReviewCard = renderFullReviewMessage(message);
	if (fullReviewCard) return fullReviewCard;
	if (isQaConversationMessage(message, state.session)) return renderQaMessage(message);
	const node = document.createElement('div');
	const agent = message.role === 'agent' || message.role === 'assistant';
	node.className = `msg ${agent ? 'agent' : message.role}${message.kind ? ` ${message.kind}` : ''}`;
	node.dataset.id = message.id;

	const role = document.createElement('div');
	role.className = 'msg-role';
	role.textContent = agent ? 'Qase' : message.role === 'user' ? 'You' : 'System';

	const body = document.createElement('div');
	body.className = agent ? 'msg-body md' : 'msg-body';
	if (agent) {
		body.innerHTML = markdown(message.text);
	} else {
		body.textContent = message.text;
	}

	node.append(role, body);
	state.bubbles.set(message.id, { node, body, text: message.text });
	return node;
}

/* ── Thinking strip ──────────────────────────────────────────────── */

/**
 * Shows what the agent is doing right now, directly above the composer, and
 * gets out of the way as soon as it has something to say. Reasoning text is
 * shown when the provider streams any; otherwise the current action stands in,
 * so the strip is never a spinner with nothing behind it.
 */
function updateThinkingStrip() {
	const running = state.session?.status === 'running';
	const { text, action } = state.thinking;

	if (!running) {
		el.thinkingStrip.hidden = true;
		el.thinkingStrip.classList.remove('is-open', 'has-detail');
		el.thinkingHead.setAttribute('aria-expanded', 'false');
		return;
	}

	el.thinkingStrip.hidden = false;
	if (['reconnecting', 'syncing'].includes(state.streamConnection)) {
		el.thinkingLabel.textContent = 'Reconnecting'; el.thinkingPeek.textContent = 'Checking the server connection; showing last saved progress.';
		el.thinkingStrip.classList.remove('has-detail', 'is-open'); el.thinkingCaret.hidden = true; el.thinkingHead.setAttribute('aria-expanded', 'false');
		const badge = $('ldv-live'); if (badge) { badge.textContent = 'Reconnecting'; badge.dataset.live = 'false'; }
		return;
	}
	el.thinkingLabel.textContent = text ? 'Thinking' : 'Working';
	el.thinkingPeek.textContent = text ? tailOf(text) : action;

	// Only reasoning is worth expanding; a one-line action is already complete.
	const hasDetail = Boolean(text);
	el.thinkingStrip.classList.toggle('has-detail', hasDetail);
	el.thinkingCaret.hidden = !hasDetail;
	if (hasDetail) {
		el.thinkingBody.textContent = text;
		if (el.thinkingStrip.classList.contains('is-open')) {
			el.thinkingBody.scrollTop = el.thinkingBody.scrollHeight;
		}
	} else {
		el.thinkingStrip.classList.remove('is-open');
	}
	el.thinkingHead.setAttribute('aria-expanded', String(el.thinkingStrip.classList.contains('is-open')));
}

/** Clears the live reasoning — called when the agent speaks or the turn ends. */
function resetThinking() {
	state.thinking = { text: '', action: '' };
	updateThinkingStrip();
}

/** The last readable fragment of a thought, for the collapsed one-line peek. */
function tailOf(text) {
	const clean = text.replace(/\s+/g, ' ').trim();
	return clean.length > 110 ? `…${clean.slice(-110)}` : clean;
}

/**
 * Routes a streamed chunk. Reasoning feeds the strip above the composer;
 * anything the agent actually says goes into its bubble and retires the strip.
 */
function appendDelta(id, content, role) {
	if (role === 'thinking') {
		state.thinking.text += content;
		updateThinkingStrip();
		renderCurrentActivity();
		return;
	}

	let bubble = state.bubbles.get(id);
	if (!bubble) {
		// The delta arrived before the message event; build the shell now.
		el.chatEmpty.hidden = true;
		el.transcript.append(renderMessage({ id, role: 'agent', text: '' }));
		bubble = state.bubbles.get(id);
	}

	bubble.text += content;
	bubble.body.innerHTML = markdown(bubble.text);
	resetThinking();
	scrollTranscript();
}

function scrollTranscript() {
	const nearBottom = el.transcript.scrollHeight - el.transcript.scrollTop - el.transcript.clientHeight < 160;
	if (nearBottom) {
		el.transcript.scrollTop = el.transcript.scrollHeight;
	}
}

/* ── Blocking question ───────────────────────────────────────────── */

function renderQuestion() {
	const question = state.session?.pendingQuestion;
	const questionKey = question ? JSON.stringify([state.sessionId, question.toolCallId, question.kind, question.question]) : '';
	// A reconnect or duplicate question must not erase an in-progress vault form.
	// Values remain only in its DOM inputs; a different question/run replaces it.
	if (question && isCredentialQuestion(question) && el.questionSlot.querySelector('.cred-form')
		&& el.questionSlot.firstElementChild?.dataset.questionKey === questionKey) return;
	el.questionSlot.replaceChildren();
	if (!question) {
		return;
	}

	const card = document.createElement('div');
	card.className = 'question';
	card.dataset.questionKey = questionKey;

	const tag = document.createElement('span');
	tag.className = 'question-tag';
	const credentialLike = isCredentialQuestion(question);
	tag.textContent = question.kind === 'qa_credentials' ? 'Sign-in needed' : credentialLike ? 'Credentials needed' : 'Decision needed';
	if (question.kind === 'qa_credentials') card.classList.add('qa-signin-card');

	const text = document.createElement('div');
	text.className = 'question-text';
	text.textContent = question.question;

	card.append(tag, text);

	if (question.summary) {
		const summary = document.createElement('div');
		summary.className = 'question-summary';
		summary.textContent = question.summary;
		card.append(summary);
	}

	card.append(question.kind === 'qa_credentials' ? qaSignInForm() : credentialLike ? credentialForm() : optionForm(question));
	el.questionSlot.append(card);
	if (question.kind === 'qa_credentials') scrollTranscript();
	card.querySelector('input')?.focus();
}

function optionForm(question) {
	const wrap = document.createDocumentFragment();

	if (question.options.length > 0) {
		const options = document.createElement('div');
		options.className = 'question-options';
		for (const option of question.options) {
			const button = document.createElement('button');
			button.className = 'opt';
			button.type = 'button';
			button.textContent = option.label;
			if (option.description) {
				const small = document.createElement('small');
				small.textContent = option.description;
				button.append(small);
			}
			button.onclick = () => sendAnswer(option.label);
			options.append(button);
		}
		wrap.append(options);
	}

	if (question.allowCustom) {
		const form = document.createElement('form');
		form.className = 'cred-row';
			const input = document.createElement('input');
			input.placeholder = question.placeholder ?? 'Type your own answer';
			input.setAttribute('aria-label', question.placeholder ?? 'Type your own answer');
		const submit = document.createElement('button');
		submit.className = 'btn btn-primary btn-sm';
		submit.textContent = question.customLabel ?? 'Reply';
		form.append(input, submit);
		form.onsubmit = event => {
			event.preventDefault();
			if (input.value.trim()) {
				sendAnswer(input.value.trim());
			}
		};
		wrap.append(form);
	}

	return wrap;
}

/**
 * Credentials go straight to the vault, not into the answer text. The model is
 * told the placeholder names; the values never enter its context.
 */
function credentialForm() {
	const form = document.createElement('form');
	form.className = 'cred-form';
	const hybrid = state.session?.qaExecutionMode === 'hybrid';

	const row = document.createElement('div');
	row.className = 'cred-row';
	const username = document.createElement('input');
	username.placeholder = 'Username or email';
	username.setAttribute('aria-label', 'Username or email');
	username.autocomplete = 'off';
	const password = document.createElement('input');
	password.type = 'password';
	password.placeholder = 'Password';
	password.setAttribute('aria-label', 'Password');
	password.autocomplete = 'off';
	row.append(username, password);

	const extra = document.createElement('input');
	extra.placeholder = 'One-time code or extra field (optional)';
	extra.setAttribute('aria-label', 'One-time code or extra field');
	extra.autocomplete = 'off';

	const note = document.createElement('div');
	note.className = 'cred-note';
	note.innerHTML = 'Encrypted locally for this run and deleted when the run ends — never sent to the model. ' +
		'The agent fills the form with <code>{{QA_USERNAME}}</code> and <code>{{QA_PASSWORD}}</code>; the real values are swapped in at the keyboard.';
	const consent = document.createElement('label');
	consent.className = 'cred-note';
	const authorize = document.createElement('input');
	authorize.type = 'checkbox';
	authorize.required = hybrid;
	consent.append(authorize, ' I am authorized to use this test account and approve one sign-in attempt on this website. Continue with read-only testing afterward.');
	const expectedUrl = document.createElement('input');
	expectedUrl.type = 'url';
	expectedUrl.placeholder = 'Expected signed-in page URL (optional)';
	expectedUrl.setAttribute('aria-label', 'Expected signed-in page URL');
	const loginEndpoint = document.createElement('input');
	loginEndpoint.type = 'url';
	loginEndpoint.placeholder = 'Sign-in API URL (optional; approve only a service you trust)';
	loginEndpoint.setAttribute('aria-label', 'Approved sign-in API URL');
	if (hybrid) consent.append(' If a sign-in API URL is supplied below, I also approve sending this test account to that exact endpoint once.');
	if (hybrid) note.textContent = 'Use a test account. Credentials are encrypted in this run’s vault; the model receives placeholders only. One sign-in is allowed on this website or the exact API URL you approve. Account creation and SSO/MFA are not automated. You can skip login and continue public-only.';

	const actions = document.createElement('div');
	actions.className = 'cred-actions';
	const skip = document.createElement('button');
	skip.type = 'button';
	skip.className = 'btn btn-ghost btn-sm';
	skip.textContent = 'Skip login';
	skip.onclick = () => sendAnswer('Continue with a public-only review. No credentials are available. Treat authenticated surfaces as not observed, do not attempt login, and do not ask for credentials again during this review.');
	const submit = document.createElement('button');
	submit.type = 'submit';
	submit.className = 'btn btn-primary btn-sm';
	submit.textContent = 'Store and continue';
	actions.append(skip, submit);

	form.append(row, ...(hybrid ? [expectedUrl, loginEndpoint, consent] : [extra]), note, actions);
	form.onsubmit = async event => {
		event.preventDefault();
		const fields = {};
		if (username.value) fields.QA_USERNAME = username.value;
		if (password.value) fields.QA_PASSWORD = password.value;
		if (!hybrid && extra.value) fields.QA_OTP = extra.value;
		if (hybrid && (!username.value || !password.value || !authorize.checked)) {
			toast('Enter both test-account fields and approve one sign-in, or choose Skip login.', 'bad');
			return;
		}
		if (Object.keys(fields).length === 0) {
			toast('Enter a username or password first.', 'bad');
			return;
		}
		submit.disabled = true;
		try {
			await api(`/sessions/${state.sessionId}/credentials`, { method: 'POST', body: JSON.stringify({ fields, ...(hybrid ? { authorizeLogin: authorize.checked } : {}), ...(hybrid ? { expectedUrl: expectedUrl.value.trim(), loginEndpoint: loginEndpoint.value.trim() } : {}) }) });
			el.questionSlot.replaceChildren();
			state.session.pendingQuestion = undefined;
			password.value = ''; username.value = ''; extra.value = '';
			toast('Credentials stored locally. The model only sees placeholders.', 'good');
		} catch (error) {
			fail(error);
		} finally { submit.disabled = false; }
	};

	return form;
}

/**
 * QA engine sign-in card. The account goes to the run's encrypted vault; the
 * engine types it into the site's sign-in form itself, so no model sees it.
 */
function qaSignInForm() {
	const form = document.createElement('form');
	form.className = 'cred-form qa-signin-form';
	const host = (() => { try { return new URL(state.session?.targetUrl).host; } catch { return 'this site'; } })();
	const field = (label, input) => { const wrap = document.createElement('label'); wrap.className = 'qa-field'; const text = document.createElement('span'); text.textContent = label; wrap.append(text, input); return wrap; };
	const username = document.createElement('input');
	username.autocomplete = 'off'; username.spellcheck = false; username.required = true; username.placeholder = 'qa@example.com';
	const password = document.createElement('input');
	password.type = 'password'; password.autocomplete = 'new-password'; password.required = true; password.placeholder = '••••••••';
	const loginUrl = document.createElement('input');
	loginUrl.type = 'url'; loginUrl.placeholder = `https://${host}/login`; loginUrl.spellcheck = false;
	const row = document.createElement('div');
	row.className = 'qa-field-row';
	row.append(field('Username or email', username), field('Password', password));
	const advanced = document.createElement('details');
	advanced.className = 'qa-advanced';
	const summary = document.createElement('summary');
	summary.textContent = 'Sign-in page (optional)';
	advanced.append(summary, field('Sign-in page URL, if Qase should not find it itself', loginUrl));
	const consent = document.createElement('label');
	consent.className = 'qa-consent';
	const authorize = document.createElement('input');
	authorize.type = 'checkbox'; authorize.required = true;
	consent.append(authorize, document.createTextNode(` This is a test account I'm allowed to use on ${host}.`));
	const note = document.createElement('p');
	note.className = 'cred-note';
	note.textContent = 'Encrypted for this run and deleted when it ends. The AI models never see it: Qase types it into the sign-in form itself, signs in once and then tests read-only.';
	const actions = document.createElement('div');
	actions.className = 'cred-actions';
	const skip = document.createElement('button');
	skip.type = 'button'; skip.className = 'btn btn-ghost btn-sm'; skip.textContent = 'Continue without signing in';
	skip.onclick = () => sendAnswer('Continue with the public pages only.');
	const submit = document.createElement('button');
	submit.type = 'submit'; submit.className = 'btn btn-primary btn-sm'; submit.textContent = 'Sign in and continue';
	actions.append(skip, submit);
	form.append(row, advanced, consent, note, actions);
	form.onsubmit = async event => {
		event.preventDefault();
		if (!username.value.trim() || !password.value || !authorize.checked) {
			toast('Enter the username and password and confirm you may use this account, or continue without signing in.', 'bad');
			return;
		}
		submit.disabled = true; skip.disabled = true;
		submit.textContent = 'Signing in…';
		try {
			await api(`/sessions/${state.sessionId}/credentials`, { method: 'POST', body: JSON.stringify({ fields: { QA_USERNAME: username.value.trim(), QA_PASSWORD: password.value }, authorizeLogin: true, ...(loginUrl.value.trim() ? { loginUrl: loginUrl.value.trim() } : {}) }) });
			el.questionSlot.replaceChildren();
			state.session.pendingQuestion = undefined;
			password.value = ''; username.value = '';
		} catch (error) {
			fail(error);
			submit.textContent = 'Sign in and continue';
		} finally { submit.disabled = false; skip.disabled = false; }
	};
	return form;
}

async function sendAnswer(answer) {
	try { await api(`/sessions/${state.sessionId}/answer`, {
		method: 'POST',
		body: JSON.stringify({ answer })
	});
	el.questionSlot.replaceChildren();
	state.session.pendingQuestion = undefined;
	} catch (error) { fail(error); }
}

/* ── Live browser view ───────────────────────────────────────────── */

/** Keeps the screenshot and its cursor overlay on the exact same aspect box. */
function fitStageFrame() {
	const { width, height } = state.viewport;
	if (!width || !height || !el.stage.clientWidth || !el.stage.clientHeight) return;

	const styles = getComputedStyle(el.stage);
	const availableWidth = el.stage.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
	const chromeBar = document.getElementById('browser-chrome');
	const chromeHeight = chromeBar && !chromeBar.hidden ? chromeBar.offsetHeight : 0;
	const availableHeight = el.stage.clientHeight - parseFloat(styles.paddingTop) - parseFloat(styles.paddingBottom) - chromeHeight;
	const ratio = width / height;
	let frameWidth = availableWidth;
	let frameHeight = frameWidth / ratio;
	if (frameHeight > availableHeight) {
		frameHeight = availableHeight;
		frameWidth = frameHeight * ratio;
	}

	el.stageInner.style.width = `${Math.max(1, frameWidth)}px`;
	el.stageInner.style.height = `${Math.max(1, frameHeight)}px`;
}

function renderViewportStatus() {
	const node = $('viewport-test-status');
	if (!node) return;
	node.textContent = viewportStatusText(state.session?.hybrid?.viewport);
	node.hidden = !node.textContent;
}

function applyFrame(frame) {
	if (frame.viewportTesting && state.session?.hybrid) state.session.hybrid.viewport = frame.viewportTesting;
	renderViewportStatus();
	if (holdPrimaryPreview(frame, state.session)) return;
	el.frame.src = `data:${frame.mimeType};base64,${frame.base64}`;
	el.stageEmpty.hidden = true;
	el.stageInner.hidden = false;
	renderStageCollapse();
	if (frame.viewport) {
		state.viewport = frame.viewport;
	}
	if (frame.url) {
		el.browserUrl.textContent = frame.url;
	}
	el.browserTitle.textContent = truncate(frame.title ?? '', 40);
	if (state.activeRuntimeEnvironment) renderBrowserChrome(state.activeRuntimeEnvironment);
	requestAnimationFrame(fitStageFrame);
}

/**
 * Places the cursor over the frame. Coordinates arrive in the page's viewport
 * space, so they are scaled to however large the image is actually drawn.
 */
function applyCursor(cursor) {
	if (state.session?.hybrid?.viewport?.phase === 'responsive_sample') return;
	if (cursor.viewport) {
		state.viewport = cursor.viewport;
	}
	const rect = el.frame.getBoundingClientRect();
	if (!rect.width || cursor.x === undefined) {
		return;
	}
	const scale = rect.width / state.viewport.width;

	el.cursor.style.left = `${cursor.x * scale}px`;
	el.cursor.style.top = `${cursor.y * scale}px`;
	el.cursor.classList.add('is-visible');
	el.cursorLabel.textContent = cursor.label ? truncate(String(cursor.label), 34) : '';

	if (cursor.box) {
		el.targetBox.style.left = `${cursor.box.x * scale}px`;
		el.targetBox.style.top = `${cursor.box.y * scale}px`;
		el.targetBox.style.width = `${cursor.box.width * scale}px`;
		el.targetBox.style.height = `${cursor.box.height * scale}px`;
		el.targetBox.classList.add('is-visible');
	} else {
		el.targetBox.classList.remove('is-visible');
	}

	// A completed pointer action flashes, then everything fades out.
	if (cursor.verb.endsWith(':done')) {
		el.ripple.classList.remove('is-firing');
		void el.ripple.offsetWidth;
		el.ripple.classList.add('is-firing');
		clearTimeout(state.cursorTimer);
		state.cursorTimer = setTimeout(() => {
			el.cursor.classList.remove('is-visible');
			el.targetBox.classList.remove('is-visible');
		}, 1500);
	}
}

/* ── Activity, plan, findings, report ────────────────────────────── */

function renderActivities() {
	const activities = state.session.activities ?? [];
	el.activityFeed.replaceChildren();
	// Dec-15 (#24837): the run's recorded JEV routing summary, once at the
	// top of the feed — only when the run recorded routing at all.
	const jevNode = document.createElement('div');
	const jevRendered = appendJevStatusLine(jevNode, (tag, cls) => { const n = document.createElement(tag); n.className = cls; return n; }, state.session);
	if (activities.length === 0 && !jevRendered) {
		el.activityFeed.innerHTML = '<div class="feed-empty">No activity yet — start a QA run to see the agent execution log.</div>';
		return;
	}
	if (jevRendered) el.activityFeed.append(jevNode.firstChild);
	if (activities.length === 0) return;
	for (const activity of activities) {
		el.activityFeed.append(renderActivity(activity));
	}
	scrollFeed(el.activityFeed);
}

function renderActivity(activity) {
	const node = document.createElement('div');
	node.className = `act ${activity.status}`;
	node.setAttribute('role', 'listitem');
	node.dataset.id = activity.id;
	if (activity.type) node.dataset.type = activity.type;

	const icon = document.createElement('span');
	icon.className = 'act-icon';
	icon.setAttribute('aria-hidden', 'true');
	icon.textContent = activity.status === 'running' ? '◉' : activity.status === 'failed' ? '✕' : activity.status === 'blocked' ? '◐' : activity.status === 'cancelled' ? '○' : '●';

	const main = document.createElement('div');
	main.className = 'act-main';
	const label = document.createElement('div');
	label.className = 'act-label';
	label.textContent = activity.label;
	main.append(label);

	// Dec-15 (#24837): the tool that actually ran (recorded toolName /
	// meta.model) — JEV, reasoner or the named QA tool. Nothing recorded
	// → no chip, layout unchanged.
	const toolNode = document.createElement('span');
	const toolRendered = appendToolBadge(toolNode, (tag, cls) => { const n = document.createElement(tag); n.className = cls; return n; }, activity);
	if (toolRendered) main.append(toolNode.firstChild);

	// Phase 2.3 (#24825): structured meta line — scope/page section/current
	// URL/check id/expected→actual/execution status, rendered only when the
	// activity record actually carries those fields (QA engine navigation
	// checks, run-selection and routing records). Legacy activities render
	// exactly as before.
	const metaNode = document.createElement('div');
	const metaRendered = appendActivityMeta(metaNode, (tag, cls) => { const n = document.createElement(tag); n.className = cls; return n; }, activity);
	if (metaRendered) main.append(metaNode.firstChild);

	// Phase 2.3 (#24825): the run-id traceability chip, top-right of the
	// activity row (same traceability spine as Plan/Results).
	const runId = activityRunIdOf(activity);
	if (runId) {
		const runChip = document.createElement('span');
		runChip.className = 'act-runid';
		runChip.textContent = runId;
		runChip.title = `Run ${runId} (recorded by the run)`;
		node.append(runChip);
	}

	const detail = activity.error ?? activity.summary ?? activity.detail;
	if (detail) {
		const line = document.createElement('div');
		line.className = 'act-detail';
		line.textContent = detail;
		line.title = detail;
		main.append(line);
	}

	const time = document.createElement('span');
	time.className = 'act-time';
	time.textContent = new Date(activity.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

	node.append(icon, main, time);
	return node;
}

/* Activity feed always keeps the latest output visible (#14124: the
 * ON/OFF toggle was removed — auto-scroll is now unconditional). */
function scrollFeed(feed) {
	const pane = feed.parentElement;
	requestAnimationFrame(() => {
		pane.scrollTop = pane.scrollHeight;
	});
}

function upsertActivity(activity) {
	const existing = el.activityFeed.querySelector(`[data-id="${activity.id}"]`);
	const node = renderActivity(activity);
	if (existing) {
		existing.replaceWith(node);
		return;
	}
	if (el.activityFeed.querySelector('.feed-empty')) {
		el.activityFeed.replaceChildren();
	}
	el.activityFeed.append(node);
	scrollFeed(el.activityFeed);
}

function renderTodos() {
	const todos = state.session.todos || [];
	const progress = playerPlanProgress(state.session) || hybridScenarioProgress(state.session) || qaPlanProgress(state.session);
	const total = progress?.total ?? todos.length;
	const done = progress?.done ?? todos.filter(todo => todo.status === 'completed').length;
	el.countPlan.textContent = total > 0 ? `${done}/${total}` : '';
	el.planList.hidden = isQaEvidenceRun(state.session);
	el.planList.replaceChildren();
	if (el.planList.hidden) return;
	if (todos.length === 0) {
		el.planList.innerHTML = '<div class="feed-empty">No test plan generated yet — the agent writes one at the start of each run.</div>';
		return;
	}
	const strip = document.createElement('div');
	strip.className = 'plan-strip';
	const cells = document.createElement('div');
	cells.className = 'plan-strip-cells';
	cells.setAttribute('role', 'img');
	cells.setAttribute('aria-label', `${done} of ${total} plan steps done`);
	for (const todo of todos) {
		const cell = document.createElement('span');
		cell.dataset.state = planPresentation(todo).key;
		cells.append(cell);
	}
	const stripLabel = document.createElement('span');
	stripLabel.className = 'plan-strip-label';
	stripLabel.textContent = `${done} / ${total}`;
	strip.append(cells, stripLabel);
	el.planList.append(strip);
	for (const todo of todos) {
		const presentation = planPresentation(todo);
		const node = document.createElement('div');
		node.className = `todo ${presentation.key}`;
		node.setAttribute('role', 'listitem');
		const mark = document.createElement('span');
		mark.className = 'todo-mark';
		mark.textContent = presentation.mark;
		/* Status chip (UI Fix Phase 1): text label, not color-only — maps the
		 * raw todo status onto the run vocabulary. */
		const chip = document.createElement('span');
		chip.className = `todo-chip todo-chip-${presentation.key}`;
		chip.textContent = presentation.label;
		const text = document.createElement('span');
		text.className = 'todo-text';
		text.textContent = todo.text;
		node.append(mark, chip, text);
		el.planList.append(node);
	}
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
let findingDisclosureSerial = 0;

function renderFindings() {
	const findings = state.session.findings ?? [];
	findingDisclosureSerial = 0;
	el.countFindings.textContent = findings.length > 0 ? `${findings.length}` : '';
	el.countFindings.classList.toggle('is-alert', findings.some(finding => finding.severity === 'critical'));

	el.findingsList.replaceChildren();
	if (findings.length === 0) {
		const empty = document.createElement('div');
		empty.className = 'feed-empty';
		empty.textContent = state.session.status === 'done'
			? 'No findings recorded for this run. Open Report to review completed checks and coverage limits.'
			: 'No findings yet. They appear here as the agent tests your website.';
		el.findingsList.append(empty);
		return;
	}
	const sorted = [...findings].sort(
		(a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
	);
	const selection = findingSelectionFor(sorted);
	el.findingsList.append(renderSeveritySummary(sorted));
	const selectionBar = document.createElement('div');
	selectionBar.className = 'findings-selection';

	const selectAll = document.createElement('label');
	selectAll.className = 'check findings-selection-all';
	const selectAllBox = document.createElement('input');
	selectAllBox.type = 'checkbox';
	const selectAllLabel = document.createElement('span');
	selectAllLabel.textContent = 'Select all';
	selectAll.append(selectAllBox, selectAllLabel);

	const count = document.createElement('span');
	count.className = 'findings-selection-count';
	count.setAttribute('role', 'status');
	count.setAttribute('aria-live', 'polite');

	const copySelected = document.createElement('button');
	copySelected.className = 'btn btn-primary btn-sm';
	copySelected.type = 'button';
	copySelected.textContent = 'Copy fixes';
	copySelected.onclick = async () => {
		const selected = sorted.filter(finding => selection.selected.has(finding.id));
		const markdown = buildAllFixPromptsMarkdown({ ...state.session, findings: selected });
		if (!markdown) { toast('Select at least one finding to copy.', 'bad'); return; }
		try { await navigator.clipboard.writeText(markdown); toast(`${selected.length} selected fix${selected.length === 1 ? '' : 'es'} copied.`, 'good'); }
		catch { toast('Clipboard is blocked in this browser.', 'bad'); }
	};
	selectionBar.append(selectAll, count, copySelected);
	el.findingsList.append(selectionBar);

	const boxes = [];
	const syncSelection = () => {
		const selectedCount = boxes.filter(({ box }) => box.checked).length;
		selectAllBox.checked = selectedCount === boxes.length;
		selectAllBox.indeterminate = selectedCount > 0 && selectedCount < boxes.length;
		count.textContent = `${selectedCount} of ${boxes.length} selected`;
		copySelected.disabled = selectedCount === 0;
		for (const { box, node } of boxes) node.classList.toggle('is-selected', box.checked);
	};
	for (const finding of sorted) {
		const node = renderFinding(finding, selection, syncSelection);
		boxes.push({ box: node.querySelector('.finding-select-input'), node });
		el.findingsList.append(node);
	}
	selectAllBox.onchange = () => {
		for (const { box } of boxes) {
			box.checked = selectAllBox.checked;
			if (box.checked) selection.selected.add(box.value);
			else selection.selected.delete(box.value);
		}
		syncSelection();
	};
	syncSelection();
}

/** A stacked bar of findings by severity, with a count per level. */
function renderSeveritySummary(findings) {
	const wrap = document.createElement('div');
	wrap.className = 'sev-summary';
	const bar = document.createElement('div');
	bar.className = 'sev-summary-bar';
	bar.setAttribute('role', 'img');
	const legend = document.createElement('div');
	legend.className = 'sev-summary-legend';
	const parts = [];
	for (const level of SEVERITY_ORDER) {
		const count = findings.filter(finding => finding.severity === level).length;
		if (!count) continue;
		parts.push(`${count} ${level}`);
		const segment = document.createElement('span');
		segment.dataset.sev = level;
		segment.style.flexGrow = String(count);
		bar.append(segment);
		const key = document.createElement('span');
		key.className = 'sev-summary-key';
		key.dataset.sev = level;
		const value = document.createElement('strong');
		value.textContent = String(count);
		key.append(value, ` ${level}`);
		legend.append(key);
	}
	bar.setAttribute('aria-label', `Findings by severity: ${parts.join(', ')}`);
	wrap.append(bar, legend);
	return wrap;
}

/** "Do now: X" / "Avoid: X" titles carry their kind as a tag. */
function splitFindingTitle(text) {
	const match = /^(Do now|Avoid|Gap|Fail):\s+/i.exec(String(text ?? ''));
	return match ? { tag: match[1].toLowerCase(), title: text.slice(match[0].length) } : { tag: '', title: text };
}

function findingSelectionFor(findings) {
	let selection = state.findingSelections.get(state.sessionId);
	if (!selection) {
		selection = { selected: new Set(), known: new Set() };
		state.findingSelections.set(state.sessionId, selection);
	}
	const current = new Set(findings.map(finding => finding.id));
	for (const finding of findings) {
		if (!selection.known.has(finding.id)) selection.selected.add(finding.id);
		selection.known.add(finding.id);
	}
	for (const id of selection.known) {
		if (current.has(id)) continue;
		selection.known.delete(id);
		selection.selected.delete(id);
	}
	return selection;
}

function renderFinding(finding, selection, syncSelection) {
	const findingKey = `${state.sessionId}:${finding.id}`;
	const node = document.createElement('article');
	node.className = 'finding';
	node.dataset.findingId = finding.id;
	node.classList.toggle('is-open', state.openFindings.has(findingKey));
	node.dataset.sev = finding.severity;
	node.setAttribute('role', 'listitem');

	const selector = document.createElement('label');
	selector.className = 'finding-select';
	const selectBox = document.createElement('input');
	selectBox.className = 'finding-select-input';
	selectBox.type = 'checkbox';
	selectBox.value = finding.id;
	selectBox.checked = selection.selected.has(finding.id);
	selectBox.setAttribute('aria-label', `Select finding: ${finding.title}`);
	selectBox.onchange = () => {
		if (selectBox.checked) selection.selected.add(finding.id);
		else selection.selected.delete(finding.id);
		syncSelection();
	};
	selector.append(selectBox);

	const head = document.createElement('button');
	head.className = 'finding-head';
	head.type = 'button';
	head.setAttribute('aria-expanded', String(state.openFindings.has(findingKey)));
	const disclosureId = `finding-body-${++findingDisclosureSerial}`;
	head.setAttribute('aria-controls', disclosureId);
	const title = document.createElement('span');
	title.className = 'finding-title';
	const split = splitFindingTitle(finding.title);
	if (split.tag) {
		const tag = document.createElement('span');
		tag.className = 'finding-kind';
		tag.dataset.kind = split.tag;
		tag.textContent = split.tag;
		title.append(tag, ' ');
	}
	title.append(split.title);
	const sev = document.createElement('span');
	sev.className = 'sev';
	sev.textContent = finding.severity;
	const chevron = document.createElement('span');
	chevron.className = 'finding-chevron';
	chevron.setAttribute('aria-hidden', 'true');
	chevron.textContent = '›';
	head.append(title, sev, chevron);
	head.onclick = () => {
		const open = node.classList.toggle('is-open');
		if (open) state.openFindings.add(findingKey);
		else state.openFindings.delete(findingKey);
		head.setAttribute('aria-expanded', String(open));
	};

	const body = document.createElement('div');
	body.className = 'finding-body';
	body.id = disclosureId;

	const meta = document.createElement('div');
	meta.className = 'finding-meta';
	meta.textContent = [finding.category, finding.url].filter(Boolean).join(' · ');
	if (finding.engine) {
		const chip = document.createElement('span');
		chip.className = 'engine-chip';
		chip.textContent = finding.engine;
		meta.append(' ', chip);
	}
	body.append(meta);

	// Navigation Testing Engine (#24510): destination-mismatch findings carry
	// a Check ID chip (NAV-XXX) plus the destination diagnostics — expected
	// destination, actual destination, observed heading and the failure type.
	// Rendered only for navigation findings, so legacy findings are unchanged.
	if (finding.detector === 'navigation.destination_mismatch' && finding.data?.checkId) {
		const navChip = document.createElement('span');
		navChip.className = 'nav-check-id';
		navChip.title = finding.data.failureType ?? 'Incorrect Navigation';
		navChip.textContent = finding.data.checkId;
		meta.append(' ', navChip);
		const navDl = document.createElement('dl');
		navDl.className = 'nav-destination-diagnostics';
		for (const [label, value] of [
			['Expected destination', finding.data.expectedDestination],
			['Actual destination', finding.data.actualDestination],
			['Observed heading', finding.data.observedHeading],
			['Failure type', finding.data.failureType]
		]) {
			if (value === undefined || value === null || value === '') continue;
			const dt = document.createElement('dt');
			dt.textContent = label;
			const dd = document.createElement('dd');
			dd.textContent = String(value);
			navDl.append(dt, dd);
		}
		body.append(navDl);
	}

	// RT5 (#14757): the EXACT environment this finding occurred on —
	// runtime-detected identity (profile, device, OS, browser+version, the
	// engine that actually launched, execution level/provider) plus its
	// session linkage. Structure unchanged; one compact env line added.
	let environmentLine;
	if (finding.environment) {
		const env = finding.environment;
		const parts = [
			env.profileId,
			[env.device, env.os, env.osVersion].filter(Boolean).join(' · '),
			[env.browser, env.browserVersion].filter(Boolean).join(' '),
			env.launchedEngine ? `engine: ${env.launchedEngine}` : null,
			env.brandedBinary?.detectedVersion ? `binary ${env.brandedBinary.detectedVersion}` : null,
			env.executionLevel ? `${env.executionLevel}${env.executionProvider ? ` · ${env.executionProvider}` : ''}` : null,
			env.sessionId ? `session ${String(env.sessionId).slice(0, 8)}` : null
		].filter(Boolean);
		if (parts.length) {
			environmentLine = document.createElement('div');
			environmentLine.className = 'finding-env';
			environmentLine.textContent = parts.join(' — ');
		}
	}

	if (finding.steps?.length) {
		const stepsTitle = document.createElement('h4');
		stepsTitle.textContent = 'Reproduction';
		const steps = document.createElement('ol');
		for (const step of finding.steps) {
			const item = document.createElement('li');
			item.textContent = step;
			steps.append(item);
		}
		body.append(stepsTitle, steps);
	}

	const list = document.createElement('dl');
	for (const [term, value] of [['Expected', finding.expected], ['Actual', finding.actual]]) {
		const dt = document.createElement('dt');
		dt.textContent = term;
		const dd = document.createElement('dd');
		dd.textContent = value;
		list.append(dt, dd);
	}
	body.append(list);

	if (finding.evidence) {
		const evidenceTitle = document.createElement('h4');
		evidenceTitle.textContent = 'Evidence';
		const pre = document.createElement('pre');
		pre.textContent = finding.evidence;
		body.append(evidenceTitle, pre);
	}

	/* Phase 11 D (#21823): additive detail sections — rendered only when the
	 * Phase 11 fields are present, so legacy findings render exactly as
	 * before. Data comes from the run's finding record itself. */
	if (finding.element && typeof finding.element === 'object') {
		const elementEl = finding.element;
		const elementTitle = document.createElement('h4');
		elementTitle.textContent = 'Affected element';
		const elementDl = document.createElement('dl');
		for (const [label, value] of [
			['Tag', elementEl.tag], ['ID', elementEl.id], ['Role', elementEl.role],
			['Name', elementEl.accessibleName], ['Selector', elementEl.selector ?? elementEl.cssSelector],
			['Rect', elementEl.rect ? `${elementEl.rect.x},${elementEl.rect.y} ${elementEl.rect.width}×${elementEl.rect.height}` : null]
		]) {
			if (value === undefined || value === null || value === '') continue;
			const dt = document.createElement('dt');
			dt.textContent = label;
			const dd = document.createElement('dd');
			dd.textContent = String(value);
			elementDl.append(dt, dd);
		}
		if (elementDl.childNodes.length) body.append(elementTitle, elementDl);
	}
	if (Array.isArray(finding.evidenceRefs) && finding.evidenceRefs.length) {
		const refsTitle = document.createElement('h4');
		refsTitle.textContent = 'Evidence references';
		const refsList = document.createElement('ul');
		refsList.className = 'finding-evidence-refs';
		for (const ref of finding.evidenceRefs.slice(0, 40)) {
			const item = document.createElement('li');
			const screenshot = screenshotEvidenceLink(state.sessionId, ref);
			if (screenshot) {
				item.append(screenshot);
				refsList.append(item);
				continue;
			}
			const kind = document.createElement('strong');
			kind.textContent = String(ref.type ?? 'ref').replaceAll('_', ' ');
			item.append(kind, ` ${ref.id ?? ref.ref ?? ''}`);
			refsList.append(item);
		}
		body.append(refsTitle, refsList);
	}
	if (finding.correlation?.rootCause) {
		const rc = finding.correlation.rootCause;
		const rcTitle = document.createElement('h4');
		rcTitle.textContent = 'Root-cause hint';
		const rcPara = document.createElement('p');
		rcPara.className = 'finding-env';
		rcPara.textContent = `${rc.hint ?? ''} (type: ${rc.type ?? 'unknown'} · ${String(Math.round((rc.confidence ?? 0) * 100))}% — correlated hint, not a confirmed cause)`;
		body.append(rcTitle, rcPara);
	}
	if (Array.isArray(finding.occurrences) && finding.occurrences.length) {
		const occTitle = document.createElement('h4');
		occTitle.textContent = `Occurrences (${finding.occurrences.length})`;
		const occList = document.createElement('ul');
		occList.className = 'finding-evidence-refs';
		for (const occurrence of finding.occurrences.slice(0, 20)) {
			const item = document.createElement('li');
			item.textContent = `${occurrence.ts ? new Date(occurrence.ts).toLocaleString() : 'earlier'}${occurrence.runId ? ` · run ${String(occurrence.runId).slice(0, 8)}` : ''}${Array.isArray(occurrence.matchedOn) ? ` · ${occurrence.matchedOn.join('+')}` : ''}`;
			occList.append(item);
		}
		body.append(occTitle, occList);
	}
	if (finding.review?.history?.length) {
		const historyTitle = document.createElement('h4');
		historyTitle.textContent = 'Review history';
		const historyList = document.createElement('ul');
		historyList.className = 'finding-evidence-refs';
		for (const entry of finding.review.history.slice(-20)) {
			const item = document.createElement('li');
			item.textContent = `${entry.action ?? '?'} — ${entry.actorRole ?? entry.actorUserId ?? 'system'} · ${entry.at ? new Date(entry.at).toLocaleString() : ''}${entry.bugNumber ? ` · ${entry.bugNumber}` : ''}${entry.reason ? ` · “${entry.reason}”` : ''}`;
			historyList.append(item);
		}
		body.append(historyTitle, historyList);
	}
	if (finding.linkedBugNumber) {
		const bugBadge = document.createElement('p');
		bugBadge.className = 'finding-env';
		bugBadge.textContent = `Linked bug: ${finding.linkedBugNumber}`;
		body.append(bugBadge);
	}
	if (environmentLine) body.append(environmentLine);

	const fixPrompt = buildFindingFixPrompt(finding, {
		targetUrl: state.session?.targetUrl,
		mode: state.session?.mode
	});
	const fixWrap = document.createElement('details');
	fixWrap.className = 'finding-fix-prompt';
	fixWrap.open = state.openFixInstructions.has(findingKey);
	fixWrap.ontoggle = () => {
		if (!fixWrap.isConnected) return;
		if (fixWrap.open) state.openFixInstructions.add(findingKey);
		else state.openFixInstructions.delete(findingKey);
	};
	const fixHead = document.createElement('summary');
	fixHead.className = 'finding-fix-prompt-head';
	const fixTitle = document.createElement('span');
	fixTitle.textContent = 'View fix instructions';
	const fixHint = document.createElement('span');
	fixHint.className = 'finding-fix-prompt-hint';
	fixHint.textContent = 'For your coding agent';
	fixHead.append(fixTitle, fixHint);
	const fixText = document.createElement('pre');
	fixText.className = 'finding-fix-prompt-body';
	fixText.textContent = fixPrompt;
	fixWrap.append(fixHead, fixText);
	body.append(fixWrap);

	const actions = document.createElement('div');
	actions.className = 'finding-actions';
	const copy = document.createElement('button');
	copy.className = 'btn btn-ghost btn-sm';
	copy.type = 'button';
	copy.textContent = 'Copy as ticket';
	copy.onclick = async () => {
		try { await navigator.clipboard.writeText(findingAsTicket(finding)); toast('Finding copied to the clipboard.', 'good'); }
		catch { toast('Clipboard is blocked in this browser.', 'bad'); }
	};
	const copyPrompt = document.createElement('button');
	copyPrompt.className = 'btn btn-primary btn-sm finding-fix';
	copyPrompt.type = 'button';
	copyPrompt.textContent = 'Copy fix instructions';
	copyPrompt.title = 'Copy instructions for your coding agent to diagnose and fix this finding.';
	copyPrompt.onclick = async () => {
		try { await navigator.clipboard.writeText(fixPrompt); toast('Fix instructions copied.', 'good'); }
		catch { toast('Clipboard is blocked in this browser.', 'bad'); }
	};
	actions.append(copy, copyPrompt);
	// One-click retest (QA runs): check the bug again now and show Fixed / Still broken.
	if (state.session?.mode === 'qa' && state.session?.findings?.some(item => item.id === finding.id)) {
		const session = state.session;
		let resultBox = renderRetestResult(session, finding, document);
		const place = () => { if (resultBox) body.insertBefore(resultBox, actions); };
		actions.append(renderRetestButton(session, finding, {
			api, notify: toast,
			onDone: () => { resultBox?.remove(); resultBox = renderRetestResult(session, finding, document); place(); }
		}));
		body.append(actions);
		place();
	} else body.append(actions);

	node.append(selector, head, body);
	return node;
}

function findingAsTicket(finding) {
	return [
		`[${finding.severity.toUpperCase()}] ${finding.title}`,
		'',
		finding.url && `URL: ${finding.url}`,
		finding.category && `Area: ${finding.category}`,
		'',
		finding.steps?.length && `Steps to reproduce:\n${finding.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}`,
		'',
		`Expected: ${finding.expected}`,
		`Actual: ${finding.actual}`,
		finding.evidence && `\nEvidence:\n${finding.evidence}`
	].filter(Boolean).join('\n');
}

const VERDICTS = {
	pass: { mark: '✓', label: 'Pass', tone: 'ok' },
	pass_with_issues: { mark: '!', label: 'Pass with issues', tone: 'warn' },
	partial: { mark: '…', label: 'Completed with gaps', tone: 'warn' },
	fail: { mark: '✕', label: 'Fail', tone: 'bad' },
	blocked: { mark: '—', label: 'Blocked', tone: 'dim' }
};

/** "Test these next": pre-checked follow-ups that start a scoped follow-up run. */
function renderFollowUps(targetUrl, suggestions) {
	const wrap = document.createElement('div');
	wrap.className = 'follow-ups';

	const head = document.createElement('div');
	head.className = 'follow-ups-head';
	const title = document.createElement('strong');
	title.textContent = 'Test these next';
	const hint = document.createElement('small');
	hint.textContent = 'Left untested or recommended by this run — start a focused follow-up';
	const selectAll = document.createElement('label');
	selectAll.className = 'check follow-ups-all';
	const selectAllBox = document.createElement('input');
	selectAllBox.type = 'checkbox';
	selectAllBox.checked = true;
	const selectAllText = document.createElement('span');
	selectAllText.textContent = 'Select all';
	selectAll.append(selectAllBox, selectAllText);
	head.append(title, hint, selectAll);
	wrap.append(head);

	const boxes = [];
	const listNode = document.createElement('div');
	listNode.className = 'follow-ups-list';
	for (const suggestion of suggestions) {
		const row = document.createElement('label');
		row.className = 'check';
		const box = document.createElement('input');
		box.type = 'checkbox';
		box.checked = true;
		box.dataset.suggestion = suggestion;
		boxes.push(box);
		const label = document.createElement('span');
		label.textContent = suggestion;
		row.append(box, label);
		listNode.append(row);
	}
	wrap.append(listNode);

	const syncSelectAll = () => {
		selectAllBox.checked = boxes.length > 0 && boxes.every(box => box.checked);
		selectAllBox.indeterminate = !selectAllBox.checked && boxes.some(box => box.checked);
	};
	selectAllBox.addEventListener('change', () => {
		for (const box of boxes) box.checked = selectAllBox.checked;
		syncSelectAll();
	});
	for (const box of boxes) box.addEventListener('change', syncSelectAll);

	const run = document.createElement('button');
	run.className = 'btn btn-primary btn-sm';
	run.type = 'button';
	run.textContent = 'Run selected follow-ups';
	run.onclick = async () => {
		const selected = boxes.filter(box => box.checked).map(box => box.dataset.suggestion);
		const message = buildFollowUpMessage(targetUrl, selected);
		if (!message) {
			toast('Check at least one item to run a follow-up.', 'bad');
			return;
		}
		run.disabled = true;
		run.textContent = 'Starting…';
		try {
			const device = state.session?.device;
			const deviceLandscape = state.session?.deviceLandscape === true;
			await createQaRun({ targetUrl, device, deviceLandscape, kickoffText: message });
			toast('Follow-up run started.', 'good');
		} catch (error) {
			fail(error);
		} finally {
			run.disabled = false;
			run.textContent = 'Run selected follow-ups';
		}
	};
	wrap.append(run);
	return wrap;
}

/* ── Drytis board push (findings → tickets) ─────────────────────── */

/** True when the current run has a Drytis review attached. */
function drytisBoardAvailable() {
	return Boolean(state.session?.drytisIntegration);
}

/** Render the findings→board panel: accept checkboxes + push button. */
function renderDrytisBoard() {
	const wrap = document.createElement('div');
	wrap.className = 'drytis-board';
	wrap.id = 'drytis-board';

	const integration = state.session.drytisIntegration;
	const findings = state.session.findings ?? [];
	const pushed = integration.tickets;
	const pushState = pushed?.status;

	const title = document.createElement('h3');
	title.className = 'drytis-board-title';
	title.textContent = 'Push findings to the Drytis board';
	wrap.append(title);

	if (pushState === 'delivered') {
		const done = document.createElement('p');
		done.className = 'drytis-board-done';
		done.textContent = `${pushed.ticketCount} ticket${pushed.ticketCount === 1 ? '' : 's'} delivered to the board${pushed.deliveredAt ? ` · ${new Date(pushed.deliveredAt).toLocaleString()}` : ''}.`;
		wrap.append(done);
		return wrap;
	}
	if (pushState === 'delivering') {
		const busy = document.createElement('p');
		busy.className = 'drytis-board-busy';
		busy.textContent = 'Delivering tickets to the Drytis board…';
		wrap.append(busy);
		return wrap;
	}
	if (findings.length === 0) {
		const empty = document.createElement('p');
		empty.className = 'drytis-board-empty';
		empty.textContent = 'No findings to push yet — the board panel fills in once findings are filed.';
		wrap.append(empty);
		return wrap;
	}

	if (pushState === 'failed') {
		const failed = document.createElement('p');
		failed.className = 'drytis-board-failed';
		failed.textContent = 'The last push did not complete. You can retry below.';
		wrap.append(failed);
	}

	// Per-finding accept checkboxes — all checked by default ("accept-all first").
	const rows = document.createElement('div');
	rows.className = 'drytis-board-rows';
	const boxes = [];
	for (const finding of findings) {
		const row = document.createElement('label');
		row.className = 'drytis-board-row check';
		const box = document.createElement('input');
		box.type = 'checkbox';
		box.checked = true;
		box.dataset.drytisFinding = finding.id;
		const label = document.createElement('span');
		label.textContent = finding.title;
		const sev = document.createElement('em');
		sev.textContent = finding.severity;
		row.append(box, label, sev);
		rows.append(row);
		boxes.push({ box, finding });
	}
	wrap.append(rows);

	const all = document.createElement('label');
	all.className = 'drytis-board-acceptall check';
	const allBox = document.createElement('input');
	allBox.type = 'checkbox';
	allBox.checked = true;
	allBox.id = 'drytis-accept-all';
	const allLabel = document.createElement('span');
	allLabel.textContent = `Accept all (${findings.length})`;
	all.append(allBox, allLabel);
	const syncAll = () => {
		for (const { box } of boxes) box.checked = allBox.checked;
	};
	allBox.onchange = syncAll;
	// Any single change re-derives the master state.
	rows.addEventListener('change', () => {
		allBox.checked = boxes.every(({ box }) => box.checked);
	});
	wrap.append(all);

	const error = document.createElement('p');
	error.className = 'test-result bad drytis-board-error';
	error.id = 'drytis-board-error';
	error.hidden = true;
	wrap.append(error);

	const push = document.createElement('button');
	push.className = 'btn btn-primary';
	push.type = 'button';
	push.id = 'drytis-push-btn';
	push.textContent = 'Push accepted findings to Drytis';
	push.onclick = async () => {
		const accepted = boxes.filter(({ box }) => box.checked).map(({ finding }) => finding.id);
		if (accepted.length === 0) {
			error.textContent = 'Check at least one finding to push.';
			error.hidden = false;
			return;
		}
		push.disabled = true;
		push.textContent = 'Pushing…';
		error.hidden = true;
		try {
			const result = await api(`/sessions/${state.session.id}/drytis/push`, {
				method: 'POST',
				body: JSON.stringify({ acceptedFindingIds: accepted })
			});
			toast(`Pushed ${result.tickets.ticketCount} ticket${result.tickets.ticketCount === 1 ? '' : 's'} to the Drytis board.`, 'good');
			renderDrytisBoardRefresh();
		} catch (err) {
			error.textContent = err instanceof Error ? err.message : String(err);
			error.hidden = false;
		} finally {
			push.disabled = false;
			push.textContent = 'Push accepted findings to Drytis';
		}
	};
	wrap.append(push);
	return wrap;
}

/** Re-render the board panel in place after a push (keeps report layout). */
function renderDrytisBoardRefresh() {
	const host = document.getElementById('drytis-board');
	if (!host) return;
	host.replaceWith(renderDrytisBoard());
}

/**
 * Evidence provenance (Phase 4): every artifact the run captured already
 * carries device/OS/browser/orientation/execution-level/runtime metadata in
 * its sidecar (server/artifactStore.js). Render that metadata alongside the
 * evidence so it is immediately clear which environment produced it.
 */
async function renderEvidenceSection(sessionId) {
	try {
		const payload = await api(`/sessions/${sessionId}/artifacts`);
		const artifacts = Array.isArray(payload?.artifacts) ? payload.artifacts : [];
		if (!artifacts.length || state.sessionId !== sessionId) return;
		const host = document.createElement('div');
		host.className = 'evidence-section';
		host.dataset.forSession = sessionId;
		const title = document.createElement('h3');
		title.textContent = `Evidence (${artifacts.length})`;
		host.append(title);
		for (const [index, artifact] of artifacts.entries()) {
			const card = document.createElement('div');
			card.className = 'evidence-card';
			const head = document.createElement('div');
			head.className = 'evidence-head';
			head.textContent = `Evidence #${index + 1} — ${artifact.kind ?? artifact.type ?? 'artifact'}`;
			card.append(head);
			const meta = artifact.meta ?? artifact;
			const provParts = [
				meta.evidenceHeader,
				meta.orientation ? String(meta.orientation).toUpperCase() : null,
				meta.capturedAt ? new Date(meta.capturedAt).toLocaleString() : null
			].filter(Boolean);
			const prov = document.createElement('div');
			prov.className = 'evidence-prov';
			prov.textContent = provParts.join(' · ') || 'No environment metadata recorded';
			card.append(prov);
			host.append(card);
		}
		// The report tab may have re-rendered while artifacts loaded.
		if (state.sessionId !== sessionId) return;
		el.reportView.append(host);
	} catch {
		// Artifacts endpoint unavailable — evidence section is additive; skip.
	}
}

/**
 * "What was tested" block: selected coverage (✓/✗ per option, from the
 * persisted scopeSelection) rendered above the agent-executed Covered /
 * Not covered sections so selected vs executed stay visually distinct.
 * Legacy runs without scopeSelection render nothing.
 */
function renderCoverageSelection(session) {
	const selected = Array.isArray(session?.scopeSelection) ? session.scopeSelection : null;
	if (!selected || selected.length === 0) return document.createComment('no scope selection');
	const wrap = document.createElement('div');
	wrap.className = 'report-section coverage-selection';
	const title = document.createElement('h3');
	title.textContent = 'What was tested — selected coverage';
	const sub = document.createElement('p');
	sub.className = 'muted';
	sub.textContent = 'Coverage selected for this run. “Covered” below lists what the agent executed.';
	wrap.append(title, sub);
	for (const group of [{ key: 'uiux', label: 'UI & User Experience' }, { key: 'other', label: 'Other supported coverage' }]) {
		const options = QA_SCOPE_OPTIONS.filter(option => option.group === group.key);
		if (options.length === 0) continue;
		const inGroup = options.some(option => selected.includes(option.value));
		if (!inGroup) continue;
		const heading = document.createElement('h4');
		heading.textContent = group.label;
		const ul = document.createElement('ul');
		ul.className = 'coverage-selection-list';
		for (const option of options) {
			const li = document.createElement('li');
			const mark = document.createElement('span');
			mark.className = `coverage-mark ${selected.includes(option.value) ? 'is-on' : 'is-off'}`;
			mark.textContent = selected.includes(option.value) ? '✓' : '✗';
			const name = document.createElement('span');
			name.textContent = option.friendly;
			li.append(mark, name);
			ul.append(li);
		}
		wrap.append(heading, ul);
	}
	return wrap;
}

/** Actions of the Full review view: open a part, download the combined report. */
function fullReviewActions() {
	return {
		openRun: id => { void selectSession(id).catch(fail); },
		downloadPdf: async () => { try { await downloadReportPdf('qase-full-review.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } },
		downloadMarkdown: async () => {
			try {
				const markdownText = await apiText(`/sessions/${state.sessionId}/report.md`);
				const url = URL.createObjectURL(new Blob([markdownText], { type: 'text/markdown;charset=utf-8' }));
				const save = document.createElement('a');
				save.href = url;
				save.download = 'qase-full-review.md';
				document.body.append(save);
				save.click();
				save.remove();
				window.setTimeout(() => URL.revokeObjectURL(url), 0);
			} catch (error) {
				exportError(error, 'The report download failed.');
			}
		}
	};
}

function renderReport() {
	if (state.session?.mode === 'full') {
		const open = new Set([...el.reportView.querySelectorAll('details[open] summary')].map(item => item.closest('.fr-issue')?.querySelector('.fr-issue-title')?.textContent));
		el.reportView.replaceChildren(renderFullReview(state.session, fullReviewActions()));
		for (const details of el.reportView.querySelectorAll('.fr-issue details')) if (open.has(details.closest('.fr-issue')?.querySelector('.fr-issue-title')?.textContent)) details.open = true;
		return;
	}
	if (state.session?.mode === 'founder') {
		el.reportView.replaceChildren();
		founderView.renderReportTab();
		return;
	}
	const previousDetails = el.reportView.querySelector('.qe-technical');
	const sameReport = previousDetails && previousDetails.dataset.runId === state.sessionId;
	const keepDetailsOpen = sameReport && previousDetails.open;
	const restoreSummaryFocus = sameReport && previousDetails.querySelector('summary') === document.activeElement;
	founderView.clearReport();
	if (state.session?.mode === 'sqa') {
		renderSqaReportTab();
		return;
	}

	const session = state.session;
	const report = session.report;
	const hybrid = renderHybridQa(session, document);
	let details;
	if (hybrid) {
		details = document.createElement('details');
		details.className = 'qe-technical';
		details.dataset.runId = session.id;
		details.open = Boolean(keepDetailsOpen);
		const title = document.createElement('summary');
		title.textContent = report ? 'Full report and execution details' : 'Execution details';
		details.append(title, hybrid);
		el.reportView.append(details);
		if (restoreSummaryFocus) title.focus({ preventScroll: true });
	}
	if (!report) {
		if (!hybrid) el.reportView.innerHTML = '<div class="feed-empty">No report available — it is published when a run finishes.</div>';
		return;
	}
	const reportContent = details || el.reportView;
	if (!hybrid) el.reportView.append(renderResultsOverview(state.session, {
		document,
		onFindings: () => activateDetailTab($('tab-findings'), true),
		onWorkspace: () => { void pageRouter.navigate({ name: 'run', runId: state.sessionId }); }
	}));
	// #17934: final token consumption on the completed report — the run's
	// authoritative accumulated usage, per model where reported.
	const finalUsage = tokenSummaryText(state.session.tokenUsage);
	if (finalUsage) {
		const usageRow = document.createElement('div');
		usageRow.className = 'sqa-tokens';
		usageRow.textContent = `Total model usage for this run: ${finalUsage}`;
		usageRow.title = state.session.tokenUsage.estimated === true
			? 'Includes estimates for model calls with incomplete usage reporting.'
			: 'Token usage reported by the model gateway.';
		const perModel = state.session.tokenUsage.byModel;
		if (perModel && Object.keys(perModel).length > 0) {
			usageRow.title += '\n' + Object.entries(perModel)
				.sort((a, b) => (b[1].inputTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].outputTokens))
				.map(([model, u]) => `${model}: ${formatTokens(u.inputTokens ?? 0)} in · ${formatTokens(u.outputTokens ?? 0)} out`)
				.join('\n');
		}
		reportContent.append(usageRow);
	}

	/* Export report (UI Fix Phase 1): JSON download of the finished report —
	 * presented once, inside the Report tab workspace. */
	const exportBar = document.createElement('div');
	exportBar.className = 'report-export-bar';
	const exportBtn = document.createElement('button');
	exportBtn.type = 'button';
	exportBtn.className = 'btn btn-ghost btn-sm';
	exportBtn.textContent = 'Export report';
	exportBtn.onclick = () => {
		const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `qase-report-${state.sessionId ?? 'run'}.json`;
		a.click();
		URL.revokeObjectURL(url);
	};
	exportBar.append(exportBtn);

	const verdict = VERDICTS[report.verdict] ?? { mark: '•', label: report.verdict, tone: 'dim' };
	const banner = document.createElement('div');
	banner.className = 'verdict';
	const mark = document.createElement('span');
	mark.className = `verdict-mark is-${verdict.tone}`;
	mark.textContent = verdict.mark;
	const text = document.createElement('div');
	const label = document.createElement('div');
	label.className = 'verdict-label';
	label.textContent = verdict.label;
	const sub = document.createElement('div');
	sub.className = 'verdict-sub';
	const reportFindingCount = Number.isFinite(report.findings) ? report.findings : state.session?.findings?.length ?? 0;
	const reportTime = report.ts ?? state.session?.completedAt ?? state.session?.updatedAt;
	sub.textContent = `${reportFindingCount} finding${reportFindingCount === 1 ? '' : 's'}`
		+ (reportTime ? ` · ${new Date(reportTime).toLocaleString()}` : '');
	text.append(label, sub);
	banner.append(mark, text);
	reportContent.append(banner);

	const stats = document.createElement('div');
	stats.className = 'sev-grid';
	for (const severity of SEVERITY_ORDER) {
		const count = resultsOverviewModel(state.session).severity[severity] ?? 0;
		const stat = document.createElement('div');
		stat.className = `sev-stat${count === 0 ? ' is-zero' : ''}`;
		const value = document.createElement('b');
		value.textContent = count;
		const name = document.createElement('span');
		name.textContent = severity;
		stat.append(value, name);
		stats.append(stat);
	}
	const summarySection = section('Summary', paragraph(report.summary));
	summarySection.classList.add('report-summary-detail');
	reportContent.append(summarySection);
	const executionView = renderJevExecution(report.executionEvidence, document);
	if (executionView) reportContent.append(executionView);
	if (report.recommendations?.length) {
		const nextSection = section('Recommended next action', list(report.recommendations));
		nextSection.classList.add('report-next-detail');
		reportContent.append(nextSection);
	}
	reportContent.append(stats, renderCoverageSelection(state.session));
	if (report.covered?.length) reportContent.append(section('Covered', list(report.covered)));
	// The QA evidence workspace already presents these in Blockers and Limitations.
	if (!isQaEvidenceRun(session) && report.notCovered?.length) reportContent.append(section('Not covered', list(report.notCovered)));
	el.reportView.append(exportBar);
	void renderEvidenceSection(state.sessionId);

	const suggestions = followUpSuggestions(report);
	if (suggestions.length > 0 && state.session?.targetUrl) {
		el.reportView.append(renderFollowUps(state.session.targetUrl, suggestions));
	}

	// Drytis board panel — only for sessions a Drytis review was attached to.
	if (state.session?.drytisIntegration) {
		el.reportView.append(renderDrytisBoard());
	}

	const actions = document.createElement('div');
	actions.className = 'report-actions';
	const download = document.createElement('button');
	download.className = 'btn btn-ghost btn-sm';
	download.type = 'button';
	download.textContent = 'Download .md';
	download.onclick = async () => {
		try {
			const markdownText = await apiText(`/sessions/${state.sessionId}/report.md`);
			const url = URL.createObjectURL(new Blob([markdownText], { type: 'text/markdown;charset=utf-8' }));
			const save = document.createElement('a');
			save.href = url;
			save.download = 'qase-report.md';
			document.body.append(save);
			save.click();
			save.remove();
			window.setTimeout(() => URL.revokeObjectURL(url), 0);
		} catch (error) {
			exportError(error, 'The report download failed.');
		}
	};
	const copy = document.createElement('button');
	copy.className = 'btn btn-ghost btn-sm';
	copy.type = 'button';
	copy.textContent = 'Copy report';
	copy.onclick = async () => {
		try {
			const markdownText = await apiText(`/sessions/${state.sessionId}/report.md`);
			await navigator.clipboard.writeText(markdownText);
			toast('Report copied to the clipboard.', 'good');
		} catch (error) {
			exportError(error, 'The report copy failed.');
		}
	};
	const pdf = document.createElement('button');
	pdf.className = 'btn btn-primary btn-sm';
	pdf.type = 'button';
	pdf.textContent = 'Download PDF';
	pdf.onclick = async () => { try { await downloadReportPdf('qase-qa-report.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } };

	const findings = Array.isArray(state.session?.findings) ? state.session.findings : [];
	const copyFixes = document.createElement('button');
	copyFixes.className = 'btn btn-ghost btn-sm';
	copyFixes.type = 'button';
	copyFixes.textContent = 'Copy all fix prompts';
	copyFixes.disabled = findings.length === 0;
	copyFixes.title = findings.length === 0
		? 'No findings to generate fix prompts for.'
		: 'Copies one long markdown block containing a fix prompt for every finding.';
	copyFixes.onclick = async () => {
		const markdown = buildAllFixPromptsMarkdown(state.session);
		if (!markdown) { toast('No findings to build fix prompts from.', 'bad'); return; }
		try { await navigator.clipboard.writeText(markdown); toast('All fix prompts copied.', 'good'); }
		catch { toast('Clipboard is blocked in this browser.', 'bad'); }
	};
	const downloadFixes = document.createElement('button');
	downloadFixes.className = 'btn btn-ghost btn-sm';
	downloadFixes.type = 'button';
	downloadFixes.textContent = 'Download fix prompts (.md)';
	downloadFixes.disabled = findings.length === 0;
	downloadFixes.onclick = () => {
		const markdown = buildAllFixPromptsMarkdown(state.session);
		if (!markdown) { toast('No findings to build fix prompts from.', 'bad'); return; }
		const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
		const save = document.createElement('a');
		save.href = url;
		save.download = 'qase-fix-prompts.md';
		document.body.append(save);
		save.click();
		save.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 0);
	};

	const rated = state.runRatings.get(state.session.id)
		?? (state.feedback.existingLoadedFor === state.session.id ? state.feedback.existing : undefined);
	const provideFeedback = document.createElement('button');
	provideFeedback.className = 'btn btn-ghost btn-sm';
	provideFeedback.type = 'button';
	provideFeedback.textContent = rated ? 'View feedback' : 'Give feedback';
	provideFeedback.title = rated
		? 'View your submitted feedback for this run.'
		: 'Rate this QASE testing run and tell us how it went.';
	provideFeedback.onclick = () => openFeedbackModal();

	actions.append(pdf, provideFeedback);
	const developerActions = document.createElement('details');
	developerActions.className = 'report-developer-actions';
	const developerSummary = document.createElement('summary');
	developerSummary.textContent = 'Advanced / developer tools';
	const developerButtons = document.createElement('div');
	developerButtons.className = 'report-developer-buttons';
	developerButtons.append(download, copy, copyFixes, downloadFixes);
	developerActions.append(developerSummary, developerButtons);
	// The re-run control only applies to runs launched from a saved environment
	// snapshot (environmentSnapshot carries envId for createQaRun); runs without
	// one keep the standard download/copy actions only.
	const snapshot = state.session?.environmentSnapshot;
	if (snapshot) {
		const rerun = document.createElement('button');
		rerun.className = 'btn btn-ghost btn-sm';
		rerun.type = 'button';
		rerun.textContent = 'Re-run with same environment';
		rerun.title = `Starts a fresh run against ${snapshot.device ?? snapshot.deviceLabel} · ${snapshot.osVersion} · ${snapshot.browser} ${snapshot.browserVersion}`;
		rerun.onclick = async () => {
			const target = state.session?.targetUrl;
			if (!target) { toast('This run has no target URL to reproduce.', 'bad'); return; }
			try {
				await createQaRun({ targetUrl: target, environmentId: snapshot.envId });
				toast(`New run started on ${snapshot.envId}.`, 'good');
			} catch (error) {
				toast(error?.message ?? 'Could not start the re-run.', 'bad');
			}
		};
		actions.append(rerun);
	}

	// Agent generation on demand: derive test cases from this completed run.
	// Idempotent — a second click never duplicates the same cases.
	if (state.sessionId && state.session.report) {
		const generate = document.createElement('button');
		generate.className = 'btn btn-ghost btn-sm';
		generate.type = 'button';
		generate.textContent = 'Generate test cases';
		generate.title = 'Ask the agent to turn this run into reusable test cases';
		generate.onclick = async () => {
			generate.disabled = true;
			generate.textContent = 'Generating…';
			try {
				const result = await api('/test-cases/generate', {
					method: 'POST',
					body: JSON.stringify({ runId: state.sessionId })
				});
				const count = Number(result?.count ?? 0);
				if (result.status === 'Failed' || result.status === 'Partially Completed') {
					toast(count + ' cases created · ' + (result.issues?.[0] || result.status));
					if (count) testCaseView?.refresh?.();
				} else if (result.skipped === 'no-supported-dom-evidence') {
					toast('No supported DOM evidence for test generation.');
				} else if (count > 0) {
					toast(`${count} test case${count === 1 ? '' : 's'} generated from this run.`, 'good');
					testCaseView?.refresh?.();
				} else if (result?.skipped === 'already-generated') {
					toast('Test cases were already generated from this run.', 'good');
				} else if (result?.skipped === 'from-test-case') {
					toast('This run came from a test case, so nothing new was generated.', 'good');
				} else if (result?.skipped === 'disabled') {
					toast('Nothing to generate from this run.', 'good');
				}
			} catch (error) {
				fail(error);
			} finally {
				generate.disabled = false;
				generate.textContent = 'Generate test cases';
			}
		};
		developerButtons.append(generate);

		// Phase 11 (#22677): DOM AI test-case generation from this run's
		// evidence — scope selection + progress via the test-case dialog.
		if (state.sessionId && state.session.report && testCaseView?.generateDomCases) {
			const domGen = document.createElement('button');
			domGen.className = 'btn btn-ghost btn-sm';
			domGen.type = 'button';
			domGen.textContent = 'Generate DOM test cases';
			domGen.title = 'AI-generate reviewable test cases from this run\u2019s DOM, a11y and interaction evidence';
			domGen.onclick = () => { void testCaseView.generateDomCases({ runId: state.sessionId }); };
			developerButtons.append(domGen);
		}
	}

	el.reportView.append(actions, developerActions);
	el.reportView.append(renderFeedback());
	renderReportFeedbackSection(rated);
	el.reportView.append(renderFilesSection(findings));
}

/**
 * Files section — the run's downloadable artifacts, grouped in one place at
 * the end of the report. Only real exports the run actually supports are
 * listed; runs without artifacts get an empty state, never fabricated rows.
 */
function renderFilesSection(findings = []) {
	const wrap = document.createElement('section');
	wrap.className = 'files-section';
	wrap.setAttribute('aria-label', 'Files');

	const title = document.createElement('h3');
	title.className = 'files-title';
	title.textContent = 'FILES';
	wrap.append(title);

	const runId = state.sessionId;
	const rows = [];
	const addRow = (icon, name, description, enabled, handler, disabledTitle) => {
		const row = document.createElement('div');
		row.className = 'file-row';
		const glyph = document.createElement('span');
		glyph.className = 'file-icon';
		glyph.textContent = icon;
		glyph.setAttribute('aria-hidden', 'true');
		const info = document.createElement('div');
		info.className = 'file-info';
		const label = document.createElement('span');
		label.className = 'file-name';
		label.textContent = name;
		const desc = document.createElement('span');
		desc.className = 'file-desc';
		desc.textContent = description;
		info.append(label, desc);
		const get = document.createElement('button');
		get.type = 'button';
		get.className = 'btn btn-ghost btn-sm';
		get.textContent = 'Download';
		get.disabled = !enabled;
		if (!enabled) get.title = disabledTitle ?? 'Not available for this run.';
		else get.onclick = handler;
		row.append(glyph, info, get);
		rows.push(row);
	};

	addRow(
		'🗎', 'QA report (PDF)', 'Full test report as a printable PDF.',
		true,
		async () => { try { await downloadReportPdf('qase-qa-report.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } }
	);
	addRow(
		'▤', 'QA report (Markdown)', 'Plain-text report for notes and diffs.',
		true,
		async () => {
			try {
				const markdownText = await apiText(`/sessions/${runId}/report.md`);
				const url = URL.createObjectURL(new Blob([markdownText], { type: 'text/markdown;charset=utf-8' }));
				const save = document.createElement('a');
				save.href = url;
				save.download = 'qase-report.md';
				document.body.append(save);
				save.click();
				save.remove();
				window.setTimeout(() => URL.revokeObjectURL(url), 0);
			} catch (error) { exportError(error, 'The report download failed.'); }
		}
	);
	addRow(
		'🛠', 'Fix prompts (Markdown)', 'One fix prompt per finding for your engineers.',
		findings.length > 0,
		() => {
			const markdown = buildAllFixPromptsMarkdown(state.session);
			if (!markdown) { toast('No findings to build fix prompts from.', 'bad'); return; }
			const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
			const save = document.createElement('a');
			save.href = url;
			save.download = 'qase-fix-prompts.md';
			document.body.append(save);
			save.click();
			save.remove();
			window.setTimeout(() => URL.revokeObjectURL(url), 0);
		},
		'No findings to generate fix prompts for.'
	);

	if (rows.length === 0) {
		const empty = document.createElement('p');
		empty.className = 'files-empty';
		empty.textContent = 'No files available for this run yet.';
		wrap.append(empty);
	} else {
		wrap.append(...rows);
	}
	return wrap;
}

/** Thumbs up/down feedback on the finished run; last vote wins. */
function renderFeedback() {
	const wrap = document.createElement('div');
	wrap.className = 'run-feedback';

	const label = document.createElement('span');
	label.className = 'run-feedback-label';
	label.textContent = 'How was this run?';
	wrap.append(label);

	const current = state.session?.feedback?.rating;
	for (const rating of ['up', 'down']) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = `btn btn-ghost btn-sm run-feedback-btn is-${rating}`;
		button.textContent = rating === 'up' ? '👍' : '👎';
		button.title = rating === 'up' ? 'This run was useful' : 'This run missed the mark';
		button.setAttribute('aria-pressed', String(current === rating));
		if (current === rating) button.classList.add('is-selected');
		button.onclick = async () => {
			button.disabled = true;
			try {
				const result = await api(`/sessions/${state.sessionId}/feedback`, {
					method: 'POST',
					body: JSON.stringify({ rating })
				});
				if (state.session) state.session.feedback = result?.feedback ?? { rating };
				renderReport();
				toast('Thanks for the feedback.', 'good');
			} catch (error) {
				fail(error);
				button.disabled = false;
			}
		};
		wrap.append(button);
	}
	if (current) {
		const thanks = document.createElement('span');
		thanks.className = 'run-feedback-thanks';
		thanks.textContent = 'Thanks — noted.';
		wrap.append(thanks);
	}
	return wrap;
}

/**
 * USER FEEDBACK section in the QA Run Report: the submitter's exact rating
 * and description for THIS run. Scoped by run id — another run's feedback can
 * never render here. Rendered with textContent only (XSS-safe).
 */
function renderReportFeedbackSection(record, container = el.reportView) {
	if (!record) return;
	const section = document.createElement('section');
	section.className = 'report-feedback';
	section.setAttribute('aria-label', 'User feedback');

	const heading = document.createElement('h3');
	heading.className = 'report-feedback-title';
	heading.textContent = 'USER FEEDBACK';

	const stars = document.createElement('div');
	stars.className = 'report-feedback-stars';
	stars.textContent = '★'.repeat(record.rating) + '☆'.repeat(5 - record.rating);
	const score = document.createElement('span');
	score.className = 'report-feedback-score';
	score.textContent = ` ${record.rating}/5`;
	stars.append(score);

	const description = document.createElement('p');
	description.className = 'report-feedback-description';
	description.textContent = record.comments?.trim()
		? record.comments
		: 'No description provided.';

	const improvement = document.createElement('p');
	improvement.className = 'report-feedback-improvement';
	if (record.improvement?.trim()) {
		const label = document.createElement('strong');
		label.textContent = 'What should we improve? ';
		improvement.append(label, document.createTextNode(record.improvement));
	}

	const meta = document.createElement('p');
	meta.className = 'report-feedback-meta';
	const submittedBy = state.user?.displayName ?? state.user?.email ?? 'You';
	// Server-rendered, system-timezone string (submittedAtFormatted) — the
	// EXACT string the Telegram notification and md/PDF reports show. Only
	// fall back to the browser locale string for legacy records served by an
	// older API shape, so QASE and Telegram can never disagree.
	const submittedOn = typeof record.submittedAtFormatted === 'string' && record.submittedAtFormatted !== ''
		? record.submittedAtFormatted
		: (Number.isFinite(record.submittedAt) ? new Date(record.submittedAt).toLocaleString() : '');
	meta.textContent = `Submitted By: ${submittedBy}${submittedOn ? ` · Submitted On: ${submittedOn}` : ''}`;

	section.append(heading, stars, description, ...(improvement.childNodes.length ? [improvement] : []), meta);
	container.append(section);
}

function sqaViewActions() {
	const session = state.session;
	return {
		artifactUrl: id => `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(id)}`,
		findingFor: requirementId => session.findings?.find(item => item.requirementId === requirementId || item.requirementIds?.includes(requirementId)),
		onOpenFinding: finding => openFindingDetail(finding.id),
		onDownloadPdf: async () => { try { await downloadReportPdf('qase-compliance-report.pdf'); } catch (error) { exportError(error, 'The PDF export failed.'); } },
		onDownloadMarkdown: async () => {
			try {
				const markdownText = await apiText(`/sessions/${session.id}/report.md`);
				const url = URL.createObjectURL(new Blob([markdownText], { type: 'text/markdown;charset=utf-8' }));
				const save = document.createElement('a');
				save.href = url; save.download = 'qase-compliance-report.md';
				document.body.append(save); save.click(); save.remove();
				setTimeout(() => URL.revokeObjectURL(url), 0);
			} catch (error) { exportError(error, 'The Markdown export failed.'); }
		},
		onCopyFixes: async (_event, target) => {
			try { await navigator.clipboard.writeText(buildAllFixPromptsMarkdown(session)); target.textContent = 'Copied ✓'; toast('All fix prompts copied.', 'good'); }
			catch { target.textContent = 'Copy failed'; }
			setTimeout(() => { target.textContent = 'Copy all fix prompts'; }, 1800);
		}
	};
}

/** Report tab for a compliance run: the same view, with the submitter's feedback below. */
function renderSqaReportTab() {
	const session = state.session;
	if (isSqaComplianceRun(session) && !session.report) {
		const pending = document.createElement('div');
		pending.className = 'feed-empty';
		pending.textContent = session.status === 'running' || session.status === 'awaiting_input'
			? 'The compliance report appears here when the test finishes. Follow progress in the Compliance tab.'
			: 'This compliance test has no report yet.';
		el.reportView.append(pending);
		return;
	}
	const sqaRoot = renderComplianceView(session, sqaViewActions());
	el.reportView.append(sqaRoot);
	// Phase 6 (#25220): async-fill the a11y scans section (no scans → no-op).
	void fillA11yScans(sqaRoot);
	renderReportFeedbackSection(state.runRatings.get(session.id)
		?? (state.feedback.existingLoadedFor === session.id ? state.feedback.existing : undefined));
}

/* ── Compliance testing (SQA) ───────────────────────────────────────── */

function humanizeSqaId(value) {
	return String(value ?? '')
		.replaceAll('_', ' ')
		.replace(/\b\w/g, character => character.toUpperCase());
}

function showCompletedFounderReport() {
	const session = state.session;
	if (session?.mode !== 'founder' || session.status !== 'done'
		|| !session.founder?.report || !session.founder.finalizedAt) return;
	const reportKey = `${session.id}:${session.founder.finalizedAt}`;
	if (state.shownFounderReport === reportKey) return;
	state.shownFounderReport = reportKey;
	activateDetailTab(el.reportTab);
}

function syncSqaDetailMode(selectDefault = false) {
	const isSqa = state.session?.mode === 'sqa';
	const isFounder = state.session?.mode === 'founder';
	const enteringFounder = isFounder && (el.founderTab.hidden || selectDefault);
	const enteringSqa = isSqa && (el.sqaTab.hidden || selectDefault);
	el.sqaTab.hidden = !isSqa;
	el.founderTab.hidden = !isFounder;
	if (enteringSqa) {
		activateDetailTab(el.sqaTab);
	} else if (enteringFounder) {
		activateDetailTab(el.founderTab);
	} else if ((!isSqa && el.sqaTab.classList.contains('is-active'))
		|| (!isFounder && el.founderTab.classList.contains('is-active'))) {
		activateDetailTab(el.activityTab);
	}
	syncFeatureDock();
}

function syncFeatureDock() {
	const activeMode = state.session?.mode === 'sqa' || state.session?.mode === 'founder'
		? state.session.mode
		: 'qa';
	for (const action of document.querySelectorAll('.feature-action')) {
		const active = action.dataset.feature === activeMode;
		action.classList.toggle('is-active', active);
		if (active) action.setAttribute('aria-current', 'page');
		else action.removeAttribute('aria-current');
	}
}

/** The Compliance tab: live progress while testing, the full assessment once finished. */
function renderSqa() {
	if (state.session?.mode !== 'sqa') {
		el.sqaView.replaceChildren();
		el.countSqa.textContent = '';
		return;
	}
	// Keep open disclosures (requirements, sources) open across live updates.
	const open = new Set([...el.sqaView.querySelectorAll('details[open]')].map(item => item.dataset.requirement ?? item.querySelector('summary')?.textContent));
	const sqaRoot = renderComplianceView(state.session, sqaViewActions());
	el.sqaView.replaceChildren(sqaRoot);
	for (const item of el.sqaView.querySelectorAll('details')) {
		if (open.has(item.dataset.requirement ?? item.querySelector('summary')?.textContent)) item.open = true;
	}
	// Phase 6 (#25220): async-fill the a11y scans section (no scans → no-op).
	void fillA11yScans(sqaRoot);
	el.countSqa.textContent = complianceBadge(state.session);
}

function connect(id) {
	state.stream?.close();
	const stream = new EventSource(`/api/sessions/${id}/events`);
	state.stream = stream;
	state.streamConnection = 'connecting'; state.connectionLostAt = undefined;
	const connection = next => {
		if (state.stream !== stream || state.sessionId !== id) return;
		state.streamConnection = next;
		const reconnected = next === 'live' && state.connectionLostAt !== undefined;
		if (next === 'live') state.connectionLostAt = undefined; else state.connectionLostAt ??= Date.now();
		if (state.session) renderHeader();
		// A reconnect usually means the server restarted, possibly with a newer UI:
		// re-run the stale-tab check so an open tab picks up the new version.
		if (reconnected && !el.questionSlot.querySelector('input:not([type=checkbox])')?.value) {
			void api('/config').then(ensureUiVersionFresh).catch(() => {});
		}
	};
	let finishReady;
	const ready = new Promise(resolve => { finishReady = resolve; });
	// An unavailable stream must not lock the workspace; EventSource will keep
	// reconnecting. Healthy launchers wait for subscription before starting work.
	const timer = setTimeout(finishReady, 5000);
	const connected = () => { clearTimeout(timer); finishReady(); };
	let eventRevision = 0;
	let resyncTimer;
	const resync = async () => {
		if (state.stream !== stream || state.sessionId !== id) return;
		const revision = eventRevision;
		try {
			const snapshot = await api(`/sessions/${id}`);
			if (state.stream !== stream || state.sessionId !== id) return;
			// Never overwrite events that arrived while the snapshot was in flight.
			// Retry after a quiet interval; EventSource keeps applying live updates.
			if (revision !== eventRevision) {
				resyncTimer = setTimeout(resync, 250);
				return;
			}
			connection('live');
			applySessionSnapshot(snapshot);
		} catch {
			if (state.stream === stream) resyncTimer = setTimeout(resync, 1000);
		} finally {
			connected();
		}
	};

	stream.onopen = () => {
		if (state.stream !== stream) return;
		clearTimeout(resyncTimer);
		if (state.connectionLostAt) connection('syncing');
		void resync();
	};
	stream.onerror = () => {
		if (state.stream !== stream) return;
		connection('reconnecting');
		connected();
		clearTimeout(resyncTimer);
	};
	stream.onmessage = event => {
		if (state.stream !== stream) return;
		const data = JSON.parse(event.data);
		if (data.sessionId === state.sessionId) {
			eventRevision += 1;
			handleEvent(data);
		}
	};
	return ready;
}

function handleEvent(event) {
	const session = state.session;
	switch (event.type) {
		case 'frame':
			applyFrame(event.frame);
			break;

		case 'cursor':
			applyCursor(event.cursor);
			break;

		case 'message':
			// Thinking is live state, not transcript: it never becomes a bubble.
			if (event.message.role === 'thinking') {
				break;
			}
			session.messages.push(event.message);
			el.chatEmpty.hidden = true;
			el.transcript.append(renderMessage(event.message));
			if (event.message.role === 'agent') {
				resetThinking();
			}
			scrollTranscript();
			break;

		case 'message_delta':
			appendDelta(event.id, event.content, event.role);
			break;

		case 'message_done':
			if (event.message) {
				const index = session.messages.findIndex(message => message.id === event.message.id);
				if (index < 0) session.messages.push(event.message);
				else session.messages[index] = event.message;
				renderTranscript();
			}
			break;

		case 'activity': {
			const index = session.activities.findIndex(item => item.id === event.activity.id);
			if (index === -1) {
				session.activities.push(event.activity);
			} else {
				session.activities[index] = event.activity;
			}
			upsertActivity(event.activity);
			// The action doubles as the strip's caption when no reasoning streams.
			{
				const current = [...session.activities].reverse().find(item => item.status === 'running');
				state.thinking.action = [current?.label, current?.detail]
					.filter(Boolean).join(' — ');
				updateThinkingStrip();
				renderCurrentActivity();
			}
			if (session.mode === 'founder') renderFounder();
			break;
		}

		case 'todos':
			session.todos = event.todos;
			renderTodos();
			renderProgressCard();
			break;

		case 'hybrid.state':
			if (event.hybrid) session.hybrid = event.hybrid;
			if (isQaEvidenceRun(session)) el.reportView.querySelector('.hybrid-qa-status')?.replaceWith(renderHybridQa(session, document));
			updateQaEvidence(session, true);
			renderHeader();
			renderTimerChip();
			renderViewportStatus();
			renderTodos();
			renderProgressCard();
			// The evidence view refreshes separately so open report controls keep focus.
			break;

		case 'execution_facts':
			session.executionLevel = event.executionLevel;
			session.runtimeFacts = event.runtimeFacts;
			_runEnvHook?.(session);
			updateQaEvidence(session);
			break;

		case 'qa.viewport':
			if (session.hybrid) session.hybrid.viewport = event.viewport;
			renderViewportStatus();
			updateQaEvidence(session);
			break;

		case 'context':
			session.contextUsage = event.context;
			renderHeader();
			break;

		case 'usage':
			session.tokenUsage = event.usage;
			renderHeader();
			// Keep the sidebar's token badge in step without a full refetch;
			// throttled so a fast series of commits stays cheap.
			scheduleRunBadgeRefresh();
			break;

		case 'finding':
			session.findings.push(event.finding);
			renderFindings();
			updateQaEvidence(session, true);
			renderProgressCard();
			// The backlog view is server-sourced; a new finding anywhere in
			// this account's stream coalesces to one throttled refetch.
			if (state.bugsViewOpen) bugsView.scheduleRefresh();
			if (state.reviewQueueOpen) findingReviewView.refresh();
			scheduleBugCountRefresh();
			// Founder do-now items are already posted in the conversation; no toast per item.
			if (session.mode !== 'founder' && (event.finding.severity === 'critical' || event.finding.severity === 'high')) {
				toast(`${event.finding.severity.toUpperCase()}: ${event.finding.title}`, 'bad');
			}
			break;

		case 'report':
			session.report = event.report;
			updateQaEvidence(session, true);
			if (session.mode === 'sqa') renderSqa();
			renderReport();
			renderHeader();
			if (document.body.dataset.page === 'results') renderResultsPageHeader();
			updateRunTimer();
			toast('Report published.', 'good');
			break;

		// Phase 10N (#24415): a network-runtime cycle committed during a live
		// run — refresh the evidence workspace so the dashboard card picks up
		// the new cycle without waiting for the 1.5s poll.
		case 'network-runtime-report': {
			if (event.sessionId && event.sessionId !== session.id) break;
			// Fold the committed cycle into the session the workspace renders
			// from, then refresh — same as the poll would, without the wait.
			if (event.report && event.report.steps?.length) {
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.networkRuntime = session.domIntelPhaseReports.networkRuntime ?? [];
				session.domIntelPhaseReports.networkRuntime.push(event.report);
			}
			updateQaEvidence(session, true);
			break;
		}

		// PHASE 10N (#24430): a network-runtime issue status change (this tab
		// or another) — fold the new status into the local session so the
		// findings panel re-renders immediately instead of waiting for the poll.
		case 'network-runtime-issue-status': {
			if (event.sessionId && event.sessionId !== session.id) break;
			if (event.issueId) {
				session.networkRuntimeIssueStatuses ??= {};
				session.networkRuntimeIssueStatuses[event.issueId] = event.status;
				updateQaEvidence(session, true);
			}
			break;
		}

		// PROMPT A · O7 (#24976): Edge DOM central orchestration progress
		// events riding the EXISTING per-run SSE stream (created / state /
		// progress / finished / module). Events are signals — the dashboard
		// refreshes from the state route, never from the event payload.
		case 'edge-orchestration-created':
		case 'edge-orchestration-state':
		case 'edge-orchestration-progress':
		case 'edge-orchestration-finished':
		case 'edge-orchestration-module': {
			if (event.sessionId && event.sessionId !== session.id) break;
			edgeOrchestrationView?.onStreamEvent?.(event);
			break;
		}

		case 'sqa.created':
		case 'sqa.state':
			session.mode = 'sqa';
			if (event.sqa) session.sqa = event.sqa;
			syncSqaDetailMode();
			renderHeader();
			renderSqa();
			if (event.type === 'sqa.created') void refreshRuns();
			break;

		case 'full_review.state':
			session.mode = 'full';
			if (event.fullReview) session.fullReview = event.fullReview;
			renderHeader();
			renderReport();
			if (event.fullReview?.finalizedAt) void refreshRuns();
			break;

		case 'founder.created':
		case 'founder.state':
			session.mode = 'founder';
			if (event.founder) session.founder = { ...event.founder, report: event.founder.report ?? session.founder?.report };
			syncSqaDetailMode();
			renderHeader();
			renderFounder();
			if (event.type === 'founder.created') void refreshRuns();
			break;

		case 'founder.target_bound':
			session.mode = 'founder';
			session.targetUrl = event.targetUrl;
			session.title = event.title;
			syncSqaDetailMode();
			renderHeader();
			renderFounder();
			void refreshRuns();
			break;

		case 'founder.finalized':
			session.mode = 'founder';
			session.founder ??= {};
			session.founder.report = event.report;
			session.founder.finalizedAt = event.finalizedAt ?? new Date(event.ts ?? Date.now()).toISOString();
			void founderActions.load();
			syncSqaDetailMode();
			renderHeader();
			renderFounder();
			renderReport();
			showCompletedFounderReport();
			void refreshRuns();
			toast('Founder review published.', 'good');
			break;
		case 'founder.handoff':
			void founderActions.load({ force: true });
			break;

		case 'context':
			handleContextEvent(event.context);
			break;

		case 'question':
			session.pendingQuestion = event.question;
			renderQuestion();
			// The composer and Stop follow the question, not only the status: a Full review can
			// move from one question to the next while it stays "waiting for you".
			if (session.mode === 'full') setStatus(session.status);
			if (event.question && isQaEvidenceRun(session) && document.body.dataset.page === 'run') setWorkspaceView('agent');
			break;

		case 'status': {
			const previousStatus = session.status;
			session.statusDetail = event.detail || undefined;
			setStatus(event.status);
			if (event.status === 'running' && typeof session.runStartedAt !== 'number') {
				session.runStartedAt = event.ts ?? Date.now();
			}
			renderCurrentActivity();
			// Server-authoritative timing arrives with every status event.
			if (event.timing) {
				noteServerNow(event.timing.serverNow);
				Object.assign(session, {
					startedAt: event.timing.startedAt,
					completedAt: event.timing.completedAt,
					cancelledAt: event.timing.cancelledAt,
					pausedAt: event.timing.pausedAt,
					pausedSeconds: event.timing.pausedSeconds ?? session.pausedSeconds ?? 0,
					failureReason: event.timing.failureReason
				});
			}
			renderHeader();
			updateQaEvidence(session, true);
			updateRunTimer();
			if (session.mode === 'sqa') {
				renderSqa();
				renderReport();
			}
			if (session.mode === 'founder') {
				renderFounder();
				renderReport();
				showCompletedFounderReport();
				if (FEEDBACK_TERMINAL_STATUSES.has(session.status)) {
					void syncFeedbackForSession(session);
					if (previousStatus !== event.status) void maybeAutoPromptFeedback(session);
				}
			}
		if (event.status !== 'running') {
			void refreshRuns();
			if (session.mode !== 'founder' && FEEDBACK_TERMINAL_STATUSES.has(event.status) && feedbackEligible(session)) {
				renderReport();
				// Completion refreshes results without changing the user-selected tab.
				void syncFeedbackForSession(session);
				// #16655: auto pop-up once per run per browser session, after
				// the completion view renders (QA + SQA share this branch).
				if (previousStatus !== event.status) void maybeAutoPromptFeedback(session);
			}
		}
			if (event.detail && event.status === 'error') {
				toast(event.detail, 'bad');
			}
			// Status changes move the runtime through the lifecycle — refresh the
			// single source of truth so every live-view element follows.
			if (session) {
				state.activeRuntimeEnvironment = resolveActiveRuntimeEnvironment({ session, environments: deviceState.list });
				renderLiveDeviceViewHeader(session, state.activeRuntimeEnvironment);
			}
			break;

		}

		case 'browser':
			if (event.browser?.url) {
				el.browserUrl.textContent = event.browser.url;
			}
			if (state.activeRuntimeEnvironment) renderBrowserChrome(state.activeRuntimeEnvironment);
			break;

		case 'session':
			if (event.targetUrl) {
				session.targetUrl = event.targetUrl;
				session.title = event.title;
				if (session.mode === 'founder' && session.founder?.scope?.target) {
					session.founder.scope.target.url = event.targetUrl;
				}
				renderHeader();
				if (session.mode === 'founder') renderFounder();
				void refreshRuns();
			}
			break;

		default:
			break;
	}
}

/* ── QA start dialog ─────────────────────────────────────────────── */

const qaUi = {
	dialog: $('qa-start'),
	form: $('qa-form'),
	close: $('qa-close'),
	cancel: $('qa-cancel'),
	submit: $('qa-submit'),
	targetUrl: $('qa-target-url'),
	executionMode: $('qa-execution-mode'),
	testOn: $('qa-test-on'),
	testOnChange: document.querySelector('#qa-start [data-test-on-change]'),
	deviceLandscape: $('qa-device-landscape'),
	testsFieldset: $('qa-tests-fieldset'),
	testsState: $('qa-tests-state'),
	testsCount: $('qa-tests-count'),
	testOptions: $('qa-test-options'),
	securityOptions: $('qa-security-options'),
	securityCategory: $('qa-category-security'),
	standardCategoryToggle: $('qa-category-standard-toggle'),
	securityCategoryToggle: $('qa-category-security-toggle'),
	securityAuth: $('qa-security-auth'),
	securityAuthorized: $('qa-security-authorized'),
	securityNotes: $('qa-security-notes'),
	selectAll: $('qa-select-all'),
	deselectAll: $('qa-deselect-all'),
	scopeAll: $('qa-scope-all'),
	scopeSelectAll: $('qa-scope-select-all'),
	scopeDeselectAll: $('qa-scope-deselect-all'),
	scopeOptions: $('qa-scope-options'),
	founderMode: $('qa-founder-mode'),
	compliance: $('qa-compliance'),
	// Phase 5 audit: dead #qa-environment-select removed (never populated or
	// read; QA submit uses matrix configurationEnvIds exclusively).
	error: $('qa-form-error'),
	// QA matrix (Phase 2 #15013): device & browser configuration matrix.
	matrix: {
		fieldset: $('qa-matrix-fieldset'),
		state: $('qa-matrix-state'),
		root: $('qa-matrix-root'),
		error: $('qa-matrix-error'),
		errorText: $('qa-matrix-error-text'),
		retry: $('qa-matrix-retry'),
		search: $('qa-matrix-search'),
		filterPlatform: $('qa-matrix-filter-platform'),
		filterManufacturer: $('qa-matrix-filter-manufacturer'),
		filterOs: $('qa-matrix-filter-os'),
		filterOrientation: $('qa-matrix-filter-orientation'),
		browsers: $('qa-matrix-browsers'),
		devices: $('qa-matrix-devices'),
		summary: $('qa-matrix-summary')
	}
};

let qaJourney;
let qaJourneySelectionMode = (() => {
	try { return sessionStorage.getItem('qase.launcher.coverage') === 'custom' ? 'custom' : 'quick'; }
	catch { return 'quick'; }
})();
let qaJourneyCustomSelection;

function qaFocusedSelection() {
	const hybrid = qaUi.executionMode?.value === 'hybrid';
	if (hybrid) {
		const available = qaMatrixState.index.filter(isSelectable);
		const row = focusedBrowserConfiguration(available, true);
		if (!row) return createSelectionState();
		return singleSelection(qaMatrixState.index, row);
	}
	return singleSelection(qaMatrixState.index, preferredConfiguration(qaMatrixState.index.filter(item =>
		isSelectable(item) && item.browserCode === 'chrome' && item.deviceType === 'desktop')));
}

function syncJourneyPreset() {
	try { sessionStorage.setItem('qase.launcher.coverage', qaJourneySelectionMode); } catch { /* private browsing can disable storage */ }
	$('journey-focused')?.setAttribute('aria-pressed', String(qaJourneySelectionMode === 'quick'));
	$('journey-custom')?.setAttribute('aria-pressed', String(qaJourneySelectionMode !== 'quick'));
}

function selectedQaScopeValues() {
	if (!qaUi.scopeOptions) return undefined;
	const values = [...qaUi.scopeOptions.querySelectorAll('.qa-scope')]
		.filter(box => box.checked)
		.map(box => box.value);
	return values;
}

/** UCB-05 (#24464): cross-browser fan-out engine selection. [] when nothing
 *  is checked (the server-side env default then applies — single-engine runs
 *  are byte-identical to before). Normalized via the pure public module. */
function selectedFanoutEngines() {
	return normalizeFanoutEngines([...document.getElementById('qa-cross-browser-engines')?.querySelectorAll('.qa-fanout-engine') ?? []]
		.filter(box => box.checked)
		.map(box => box.value));
}

/** DOM Intelligence per-module selection (PROMPT A §11). Sent only when the
 *  dom-intelligence scope itself is checked AND at least one module is
 *  picked; otherwise the payload omits it (flags remain authoritative). */
function selectedDomModules() {
	const scopeOn = [...qaUi.scopeOptions?.querySelectorAll('.qa-scope') ?? []]
		.some(box => box.value === 'dom-intelligence' && box.checked);
	if (!scopeOn) return undefined;
	const modules = [...document.getElementById('qa-dom-modules')?.querySelectorAll('.qa-dom-module') ?? []]
		.filter(box => box.checked)
		.map(box => box.value);
	return modules.length ? modules : undefined;
}

/** PHASE 10N (#24353): Network & Runtime subcategory selection. Sent only
 *  when the network-runtime scope is checked AND between 1 and 19
 *  subcategories are picked (all 20 checked or none checked = full scan →
 *  undefined, matching the server normalizer's semantics). */
function selectedNetworkRuntimeSubcategories() {
	const scopeOn = [...qaUi.scopeOptions?.querySelectorAll('.qa-scope') ?? []]
		.some(box => box.value === 'network-runtime' && box.checked);
	if (!scopeOn) return undefined;
	const subcategories = [...document.getElementById('qa-network-runtime-modules')?.querySelectorAll('.qa-network-subcategory') ?? []]
		.filter(box => box.checked)
		.map(box => box.value);
	// Full scan (all 20) or no narrowing (none) both omit the field.
	if (subcategories.length === 0 || subcategories.length === 20) return undefined;
	return subcategories;
}

/** UCB-08 (#24467): Backend & Database Validation subcategory selection.
 *  Sent only when the backend-db scope is checked AND between 1 and 3
 *  subcategories are picked (all 4 checked or none checked = full scan →
 *  undefined, matching the server normalizer's semantics). */
function selectedBackendDbSubcategories() {
	const scopeOn = [...qaUi.scopeOptions?.querySelectorAll('.qa-scope') ?? []]
		.some(box => box.value === 'backend-db' && box.checked);
	if (!scopeOn) return undefined;
	const subcategories = [...document.getElementById('qa-backend-db-modules')?.querySelectorAll('.qa-backend-db-subcategory') ?? []]
		.filter(box => box.checked)
		.map(box => box.value);
	// Full scan (all 4) or no narrowing (none) both omit the field.
	if (subcategories.length === 0 || subcategories.length === 4) return undefined;
	return subcategories;
}

/** UCB-10 (#24469): explicit API expectations from the launcher textarea.
 *  Returns {error} on malformed JSON/shape (shown, run refused), undefined
 *  when empty (derived baseline), or the validated array. Client-side
 *  validation is UX only — the server re-validates (422) and the engine
 *  re-validates again. */
function selectedApiExpectations() {
	const field = document.getElementById('qa-api-expectations');
	const raw = (field?.value ?? '').trim();
	if (!raw) return undefined;
	let parsed;
	try { parsed = JSON.parse(raw); } catch { return { error: 'API expectations: invalid JSON.' }; }
	const { valid, error } = normalizeApiExpectationsInput(parsed);
	if (!valid) return { error: `API expectations: ${error}` };
	return { expectations: valid ? parsed : undefined, parsed };
}

/** PHASE 09 (#24368): Edge Dynamic DOM & Animation subcategory selection.
 *  Sent only when the edge-dynamic scope is checked AND between 1 and 19
 *  subcategories are picked (all 20 checked or none checked = full scan →
 *  undefined, matching the server normalizer's semantics). */
function selectedEdgeDynamicSubcategories() {
	const scopeOn = [...qaUi.scopeOptions?.querySelectorAll('.qa-scope') ?? []]
		.some(box => box.value === 'edge-dynamic' && box.checked);
	if (!scopeOn) return undefined;
	const subcategories = [...document.getElementById('qa-edge-dynamic-modules')?.querySelectorAll('.qa-edge-dynamic-subcategory') ?? []]
		.filter(box => box.checked)
		.map(box => box.value);
	// Full scan (all 20) or no narrowing (none) both omit the field.
	if (subcategories.length === 0 || subcategories.length === 20) return undefined;
	return subcategories;
}

/** PHASE 09 (#24368): per-run Dynamic DOM monitoring options from the
 *  launcher inputs. Empty/invalid inputs are omitted (server defaults +
 *  clamps apply); only numeric values inside the input's own bounds are
 *  forwarded — the server clamps again (defense in depth). The seconds
 *  inputs convert to ms. */
function edgeDynamicRunOptions() {
	const readNumber = (id, { min, max }) => {
		const raw = document.getElementById(id)?.value;
		if (raw == null || String(raw).trim() === '') return undefined;
		const value = Number(raw);
		if (!Number.isFinite(value)) return undefined;
		// Clamp to the input's own bounds before sending.
		return Math.min(Math.max(Math.round(value), min), max);
	};
	const monitoringDurationSec = readNumber('qa-edge-dynamic-duration', { min: 1, max: 120 });
	const animationTimeoutSec = readNumber('qa-edge-dynamic-timeout', { min: 1, max: 60 });
	const renderThresholdMs = readNumber('qa-edge-dynamic-threshold', { min: 100, max: 10000 });
	const viewportWidth = readNumber('qa-edge-dynamic-viewport-width', { min: 320, max: 3840 });
	const viewportHeight = readNumber('qa-edge-dynamic-viewport-height', { min: 240, max: 2160 });
	const options = {};
	if (monitoringDurationSec !== undefined) options.monitoringDurationMs = monitoringDurationSec * 1000;
	if (animationTimeoutSec !== undefined) options.animationTimeoutMs = animationTimeoutSec * 1000;
	if (renderThresholdMs !== undefined) options.renderThresholdMs = renderThresholdMs;
	if (viewportWidth !== undefined) options.viewportWidth = viewportWidth;
	if (viewportHeight !== undefined) options.viewportHeight = viewportHeight;
	return Object.keys(options).length ? options : undefined;
}

/**
 * #24925: per-run Network & Runtime options from the launcher. Mirrors
 * edgeDynamicRunOptions: empty fields fall through (engine env defaults),
 * numbers are clamped to the input bounds before sending (the store clamps
 * again server-side), and the mode gates its companion fields (requestUrl
 * for individual-request, baselineRunId for regression). Returns undefined
 * when nothing is set — the POST body stays lean exactly like the Edge
 * Dynamic options.
 */
function networkRuntimeRunOptions() {
	const readNumber = (id, { min, max }) => {
		const raw = document.getElementById(id)?.value;
		if (raw == null || String(raw).trim() === '') return undefined;
		const value = Number(raw);
		if (!Number.isFinite(value)) return undefined;
		return Math.min(Math.max(Math.round(value), min), max);
	};
	const mode = String(document.getElementById('qa-network-runtime-mode')?.value ?? '').trim() || undefined;
	const options = {};
	if (mode) options.mode = mode;
	if (mode === 'individual-request') {
		const url = String(document.getElementById('qa-network-runtime-request-url')?.value ?? '').trim();
		if (url) options.requestUrl = url.slice(0, 500);
	}
	if (mode === 'regression') {
		const baseline = String(document.getElementById('qa-network-runtime-baseline')?.value ?? '').trim();
		if (baseline) options.baselineRunId = baseline.slice(0, 100);
	}
	const monitoringDurationSec = readNumber('qa-network-runtime-duration', { min: 1, max: 300 });
	const requestTimeoutSec = readNumber('qa-network-runtime-timeout', { min: 1, max: 600 });
	const slowResponseMs = readNumber('qa-network-runtime-slow-response', { min: 100, max: 600000 });
	const slowResourceMs = readNumber('qa-network-runtime-slow-resource', { min: 100, max: 600000 });
	const largeResourceMb = readNumber('qa-network-runtime-large-resource', { min: 1, max: 500 });
	if (monitoringDurationSec !== undefined) options.monitoringDurationMs = monitoringDurationSec * 1000;
	if (requestTimeoutSec !== undefined) options.requestTimeoutMs = requestTimeoutSec * 1000;
	if (slowResponseMs !== undefined) options.slowResponseMs = slowResponseMs;
	if (slowResourceMs !== undefined) options.slowResourceMs = slowResourceMs;
	if (largeResourceMb !== undefined) options.largeResourceBytes = largeResourceMb * 1024 * 1024;
	return Object.keys(options).length ? options : undefined;
}

/* ── QA configuration matrix (Phase 2 #15013) ────────────────────── */

/** P13-2 (#24990): Edge channel select state — populated from the Edge
 *  capabilities channel discovery (installed-only), cached per dialog open. */
const qaEdgeChannelState = { capabilities: null, fetchFailed: false, options: { options: [], unavailable: [] } };

/** P13-2: fetch Edge channel discovery (best-effort, honest failure). */
async function loadEdgeChannelCapabilities() {
	try {
		const payload = await api('/edge/capabilities');
		qaEdgeChannelState.capabilities = payload ?? null;
		qaEdgeChannelState.fetchFailed = false;
	} catch {
		qaEdgeChannelState.capabilities = null;
		qaEdgeChannelState.fetchFailed = true;
	}
	qaEdgeChannelState.options = edgeChannelOptions(qaEdgeChannelState.capabilities);
	syncQaEdgeChannelSelect();
}

/** P13-2: the engine this run will actually execute on (selection-aware). */
function qaRunEngine() {
	try {
		const options = hybridLaunchOptions({ config: state.config, mode: qaUi.executionMode?.value, envIds: qaMatrixEffectiveSelection(), configurations: qaMatrixState.index });
		return options?.engine ?? null;
	} catch { return null; }
}

/** P13-2: render the Edge channel select (visible for Edge runs only). */
function syncQaEdgeChannelSelect() {
	const field = $('qa-edge-channel-field');
	const select = $('qa-edge-channel');
	const hint = $('qa-edge-channel-hint');
	if (!field || !select) return;
	const engine = qaRunEngine();
	const visible = edgeChannelSelectVisible({ engine, options: qaEdgeChannelState.options, fetchFailed: qaEdgeChannelState.fetchFailed });
	field.hidden = !visible;
	if (!visible) { select.replaceChildren(); return; }
	// Rebuild options only when the set changed (cheap either way).
	const names = qaEdgeChannelState.options.options;
	const current = [...select.options].map(option => option.value);
	if (current.join(',') !== names.join(',')) {
		select.replaceChildren();
		for (const name of names) {
			const option = document.createElement('option');
			option.value = name;
			option.textContent = EDGE_CHANNEL_LABELS[name] ?? name;
			select.appendChild(option);
		}
		if (names.length) select.value = 'stable';
	}
	if (hint) hint.textContent = edgeChannelHint({ options: qaEdgeChannelState.options, fetchFailed: qaEdgeChannelState.fetchFailed });
}

const qaMatrixState = {
	fetchState: 'loading', // loading | ready | empty | error
	index: [], // compact full-catalog rows: selection/facets/summary math
	windowRows: [], // heavy rows currently rendered in the device tree
	windowTotal: 0,
	windowDeviceOffset: 0, // #15439: device-grouped pagination offsets
	windowDeviceTotal: 0,
	windowLoading: false,
	browserFamilies: [],
	providers: [],
	selectedEnvIds: [],
	// Pipeline Phase 1: EXPLICIT selection state — which devices and which
	// browser families are selected, plus granular envId-level deselection
	// overrides. Replaces the derived-and-capped model (#14276/#15323):
	// selection is NEVER truncated; the 2,000 limit is a per-batch execution
	selection: createSelectionState(),
	// #16043: per-browser mode UI state — which selected family the device
	// list is picking a device for. Lives OUTSIDE the persisted selection
	// (session-scoped convenience, like activeTab).
	activeFamily: null,
	filters: { search: '', platform: '', manufacturer: '', osVersion: '', orientation: '', deviceType: '' },
	// #15969: remembered platform tab so re-renders keep the user's tab.
	activeTab: 'all'
};

const qaSelectionStore = createSelectionStore(window.localStorage, () => qaMatrixState.index);


function qaMatrixSetState(fetchState, message) {
	qaMatrixState.fetchState = fetchState;
	const matrix = qaUi.matrix;
	if (!matrix.state) return;
	matrix.state.hidden = fetchState === 'ready' || fetchState === 'error';
	matrix.state.textContent = message ?? '';
	matrix.state.dataset.state = fetchState;
	if (matrix.root) matrix.root.hidden = fetchState !== 'ready';
	if (matrix.error) {
		const hasError = fetchState === 'error';
		matrix.error.hidden = !hasError;
		if (hasError && matrix.errorText) matrix.errorText.textContent = message ?? 'The device catalog could not be loaded.';
	}
}

/** Reload the launcher catalog with honest loading/empty/error states. */
async function loadQaMatrixCatalog() {
	const controller = new AbortController();
	if (qaMatrixState.abort) qaMatrixState.abort.abort();
	qaMatrixState.abort = controller;
	qaMatrixSetState('loading', 'Loading device & browser catalog…');
	try {
		const payload = await fetchQaConfigurations({ signal: controller.signal });
		if (controller.signal.aborted) return;
		qaMatrixState.browserFamilies = payload.browserFamilies ?? [];
		qaMatrixState.providers = payload.providers ?? [];
		const index = await fetchConfigurationIndex({ signal: controller.signal });
		if (controller.signal.aborted) return;
		qaMatrixState.index = index;
		// Pipeline Phase 1: the explicit selection store initializes against
		// the fresh index (first load migrates legacy deselections).
		qaMatrixState.selection = normalizeSingleSelection(index, qaSelectionStore.get());
		if (qaJourneySelectionMode === 'quick') {
			qaJourneyCustomSelection ??= qaFocusedSelection();
			qaMatrixState.selection = qaFocusedSelection();
		}
		qaMatrixState.selectedEnvIds = qaMatrixEffectiveSelection();
		qaMatrixRender();
		qaMatrixSetState(qaMatrixState.index.length === 0 ? 'empty' : 'ready', '');
		// P13-2 (#24990): Edge channel discovery rides the same dialog-open
		// load — best-effort, honest failure; the select itself only appears
		// once the engine resolves to Edge.
		void loadEdgeChannelCapabilities();
		if (qaMatrixState.index.length === 0) {
			qaMatrixSetState('empty', 'No device or browser configurations are available. Connect an execution provider or check the catalog.');
		}
	} catch (error) {
		if (controller.signal.aborted || error?.name === 'AbortError') return;
		qaMatrixState.index = [];
		qaMatrixState.windowRows = [];
		qaMatrixState.windowDeviceOffset = 0;
		qaMatrixState.windowDeviceTotal = 0;
		// Pipeline Phase 1: a failed catalog load clears the DERIVED selection
		// (nothing is provably available) but keeps the explicit selection
		// state — a retry reloads the catalog and re-derives without the user
		// losing their device/family choices.
		qaMatrixState.selectedEnvIds = [];
		qaMatrixSetState('error', error instanceof Error ? error.message : String(error));
	} finally {
		syncQaSubmitState();
	}
}


/**
 * Pipeline Phase 1: effective selection = explicit device keys × explicit
 * browser families minus granular deselections, over the full catalog index.
 * UNCAPPED — the 2,000 limit is a per-batch execution limit (Phase 2
 * batches on submit), never a selection limit. The device scope (a VIEW)
 * does not participate: scoping narrows what is rendered, never what runs.
 */
function qaMatrixEffectiveSelection() {
	return computeExplicitSelection(qaMatrixState.index, normalizeSingleSelection(qaMatrixState.index, qaMatrixState.selection));
}

/** Apply a selection-state change, re-derive, persist, re-render. */
function qaMatrixApplySelection(nextState, fromPreset = false) {
	setQaFormError();
	nextState = normalizeSingleSelection(qaMatrixState.index, nextState);
	if (!fromPreset) { qaJourneySelectionMode = 'custom'; qaJourneyCustomSelection = nextState; }
	syncJourneyPreset();
	qaMatrixState.selection = nextState;
	qaSelectionStore.save(nextState);
	qaMatrixState.selectedEnvIds = qaMatrixEffectiveSelection();
	qaMatrixRender();
	syncQaSubmitState();
}

// #15969: the device-scope VIEW functions (qaMatrixSetDeviceScope /
// qaMatrixScopeLabel) were removed with the scoped-view UI — selection is
// direct on device rows now.

function qaMatrixRender() {
	const matrix = qaUi.matrix;
	if (!matrix.browsers || !matrix.devices || !matrix.summary) return;
	if (matrix.fieldset) matrix.fieldset.hidden = qaJourneySelectionMode === 'quick';
	qaMatrixState.picker ??= { category: '', platform: '', selectedOnly: false, limit: 10, reviewOpen: false };
	renderMatrixPicker({ document, hosts: matrix, index: qaMatrixState.index,
		families: qaMatrixState.browserFamilies, selection: qaMatrixState.selection,
		search: qaMatrixState.filters.search, view: qaMatrixState.picker,
		apply: qaMatrixApplySelection, render: qaMatrixRender, brandIcon });
	renderTestOn('qa-test-on');
}

function qaMatrixWiring() {
	const matrix = qaUi.matrix;
	if (!matrix.fieldset) return;
	matrix.retry?.addEventListener('click', () => { void loadQaMatrixCatalog(); });
	let searchTimer = null;
	matrix.search?.addEventListener('input', () => {
		window.clearTimeout(searchTimer);
		searchTimer = window.setTimeout(() => {
			qaMatrixState.filters.search = matrix.search.value;
			if (qaMatrixState.picker) qaMatrixState.picker.limit = 10;
			qaMatrixRender();
		}, 150);
	});
	// #15969: the facet dropdowns are removed from the markup — platform
	// filtering lives in the platform tab bar; the other facets via search.
}

function setQaFormError(message = '') {
	if (!qaUi.error) return;
	qaUi.error.className = `test-result${message ? ' bad' : ''}`;
	qaUi.error.textContent = message;
}

/** Test selection lives on the qaUi object itself so it survives any
 *  re-render of the dialog chrome while the user configures the run. */
qaUi.selectedTests = new Set();
const publicSmokeTests = new Set(['navigation', 'responsive', 'console_health', 'broken_links', 'media']);
const publicSmokeScope = new Set(['desktop-layout', 'mobile-layout', 'console-errors', 'navigation', 'accessibility']);

/** All selectable test inputs, both categories. Unavailable checks are never
 *  rendered as inputs, so they can never enter a selection. */
function qaSelectableInputs(scope = document) {
	return [...scope.querySelectorAll('input[name="qa-test"]:not([disabled])')];
}

function qaCheckedTests() {
	return qaSelectableInputs(qaUi.testOptions.ownerDocument).filter(input => input.checked).map(input => input.value);
}

/** Selected count and total exclude unavailable checks entirely. */
function qaCatalogSize() {
	return qaSelectableInputs().length;
}

function syncQaCategoryToggles() {
	for (const [section, toggle] of [
		[qaUi.testOptions?.closest('.qa-category'), qaUi.standardCategoryToggle],
		[qaUi.securityOptions?.closest('.qa-category'), qaUi.securityCategoryToggle]
	]) {
		if (!section || !toggle) continue;
		const inputs = qaSelectableInputs(section);
		const checked = inputs.filter(input => input.checked).length;
		toggle.checked = inputs.length > 0 && checked === inputs.length;
		toggle.indeterminate = checked > 0 && checked < inputs.length;
		toggle.disabled = inputs.length === 0;
	}
}

function syncQaSubmitState() {
	if (!qaUi.submit) return;
	// P13-2 (#24990): the Edge channel select follows the engine the current
	// selection resolves to (cheap; recomputed on every sync).
	syncQaEdgeChannelSelect();
	const selected = qaUi.selectedTests.size;
	// QA matrix (#15013): Start requires a valid URL and ≥1 selected
	// configuration while the dialog is open (fetch error → 0 selected → held).
	// Pipeline Phase 1: the 2,000 limit is a per-batch EXECUTION limit, not a
	// selection gate — any non-empty selection is startable (Phase 2 batches).
	const urlValid = !qaUi.dialog?.open || Boolean(normalizeWebsite(qaUi.targetUrl?.value));
	const selectedCount = qaMatrixState.selectedEnvIds.length;
	const matrixReady = qaJourneySelectionMode === 'quick' || !qaUi.dialog?.open || selectedCount === 1;
	// DEV merge: security tests require the explicit authorization checkbox
	// before Start unlocks. withinCap is deliberately NOT part of the gate —
	// Pipeline Phase 1: the 2,000 limit is a per-batch EXECUTION limit and
	// Phase 2 batches oversized selections on submit.
	const authorizationReady = !qaUi.dialog?.open || !qaSecuritySelected() || Boolean(qaUi.securityAuthorized?.checked);
	qaUi.submit.disabled = selected === 0 || !urlValid || !authorizationReady || !matrixReady || qaUi.submit.dataset.busy === 'true';
	const blockedReason = qaLaunchBlockedReason();
	qaUi.submit.disabled ||= Boolean(blockedReason);
	qaUi.submit.title = blockedReason ?? '';
	if (qaUi.testsCount) {
		qaUi.testsCount.textContent = `${selected} of ${qaUi.selectedTests.catalogSize ?? selected} selected`;
	}
	syncQaCategoryToggles();
	syncQaSelectionSummary();
	if (qaJourney) {
		qaUi.submit.disabled ||= !state.config?.ready;
		qaJourney.sync();
	}
}

/** Plain-language reason the primary action cannot run yet. This is also the
 * source for the button tooltip, so disabled never means unexplained. */
function qaLaunchBlockedReason() {
	if (!qaUi.dialog?.open || qaUi.submit?.dataset.busy === 'true') return null;
	const target = qaUi.targetUrl?.value?.trim() ?? '';
	if (!target) return 'Enter a website URL to start.';
	if (!normalizeWebsite(target)) return 'Enter a valid http(s) website URL.';
	if (signedJourney?.active()) return null;
	const agentChoice = qaLauncherSelectionProblem(qaUi.executionMode?.value, state.config); if (agentChoice) return agentChoice;
	if (!state.qaTestCatalog) return state.qaTestCatalogFailed ? 'The standard checks could not be loaded. Retry the check catalog.' : 'Loading recommended checks…';
	if (qaUi.selectedTests.size === 0) return 'Select at least one check.';
	if (qaSecuritySelected() && !qaUi.securityAuthorized?.checked) {
		return 'Confirm that you are authorized to test this site.';
	}
	if (qaJourneySelectionMode === 'quick') {
		// Quick mode hides the matrix, so its derived focused selection must
		// still satisfy the hybrid one-browser contract before the review step
		// claims readiness. Legacy quick mode always runs on the platform's
		// automatic browser and needs no catalog check here.
		if (qaUi.executionMode?.value !== 'hybrid') return null;
		if (qaMatrixState.fetchState === 'loading') return 'Loading browsers and devices…';
		if (qaMatrixState.fetchState === 'error') return 'Browsers and devices could not be loaded. Retry the browser list.';
		try { hybridLaunchOptions({ config: state.config, mode: 'hybrid', envIds: sanitizeSelection(qaMatrixState.index, qaMatrixEffectiveSelection()), configurations: qaMatrixState.index }); }
		catch (error) { return error.message; }
		return null;
	}
	if (qaMatrixState.fetchState === 'loading') return 'Loading browsers and devices…';
	if (qaMatrixState.fetchState === 'error') return 'Browsers and devices could not be loaded. Open Customize and retry.';
	const configurations = qaMatrixState.selectedEnvIds.length;
	if (configurations !== 1) return 'Choose one browser and one device.';
	// One exact environment; versions never expand into additional runs.
	// Hybrid still runs exactly one browser; validate its specific needs too.
	try { hybridLaunchOptions({ config: state.config, mode: qaUi.executionMode?.value, envIds: qaMatrixState.selectedEnvIds, configurations: qaMatrixState.index }); }
	catch (error) { return error.message; }
	return null;
}

/** Keep the compact launcher honest when availability or selection changes. */
let qaQualificationChecking = false;
function syncQaSelectionSummary() {
	const browser = qaBrowserStatus({ fetchState: qaMatrixState.fetchState, configurations: qaMatrixState.index,
		envIds: qaMatrixState.selectedEnvIds, mode: qaUi.executionMode?.value, config: state.config, qualificationChecking: qaQualificationChecking });
	renderQaBrowserStatus(browser, document);
	const launchBrowser = $('qa-launch-browser');
	launchBrowser.dataset.state = browser.state;
	for (const [id, value] of [['qa-launch-browser-title', browser.title], ['qa-launch-browser-detail', browser.detail]]) {
		if ($(id).textContent !== value) $(id).textContent = value;
	}
	const browserAction = $('qa-launch-browser-action');
	browserAction.dataset.action = browser.action || '';
	browserAction.hidden = !browser.action;
	browserAction.disabled = browser.state === 'loading' || qaUi.submit?.dataset.busy === 'true';
	browserAction.textContent = browser.actionLabel || '';
	$('qa-launch-retry-checks').hidden = !state.qaTestCatalogFailed;
	const smoke = $('qa-public-smoke');
	smoke.disabled = qaUi.testsFieldset.disabled || !qaSelectableInputs().some(input => publicSmokeTests.has(input.value));
	$('qa-public-smoke-status').hidden = smoke.disabled
		|| qaSelectableInputs().some(input => input.checked !== publicSmokeTests.has(input.value))
		|| [...qaUi.scopeOptions.querySelectorAll('.qa-scope')].some(input => input.checked !== publicSmokeScope.has(input.value))
		|| $('qa-allow-test-writes').checked;
	const summary = $('qa-selection-summary');
	if (!summary) return;
	const blockedReason = qaLaunchBlockedReason();
	if (!state.qaTestCatalog) {
		summary.textContent = 'Loading available checks…';
		return;
	}
	const checks = qaUi.selectedTests.size;
	if (qaJourneySelectionMode === 'quick') {
		summary.textContent = `${checks} checks selected · One browser configuration per run`;
		return;
	}
	const configurations = qaMatrixState.selectedEnvIds.length;
	const loading = qaMatrixState.fetchState === 'loading';
	const selected = qaMatrixState.index.find(row => qaMatrixState.selectedEnvIds.includes(row.envId));
	const detail = loading ? 'Loading browsers and devices…'
		: selected ? `${selected.browser || selected.browserCode} · ${selected.device} · One test run` : 'Choose one browser and one device.';
	summary.textContent = blockedReason
		? `${checks} check${checks === 1 ? '' : 's'} selected · ${blockedReason}`
		: `${checks} check${checks === 1 ? '' : 's'} selected · ${detail}`;
	if (!loading && configurations === 0) $('qa-customize').open = true;
}

function qaTestOption(test) {
	const label = document.createElement('label');
	const unavailableReason = test.id === 'edge_interaction'
		? 'Available through the dedicated Edge interaction workflow.'
		: test.availability?.available === false ? test.availability.reason : null;
	const isAvailable = test.id !== 'edge_interaction' && test.availability?.available !== false;
	label.className = `sqa-option${isAvailable ? '' : ' is-unavailable'}`;
	const input = document.createElement('input');
	input.type = 'checkbox';
	input.name = 'qa-test';
	input.value = test.id;
	if (isAvailable) {
		// A normal run starts with the recommended standard checks. Security is
		// opt-in because it requires explicit authorization and a safe target.
		const selectedByDefault = (test.category ?? 'standard') !== 'security';
		input.checked = selectedByDefault;
		input.defaultChecked = selectedByDefault;
	} else {
		// Unavailable checks are never selectable and never counted.
		input.disabled = true;
		input.setAttribute('aria-disabled', 'true');
	}
	const copy = document.createElement('span');
	const heading = document.createElement('strong');
	heading.textContent = test.title;
	const description = document.createElement('small');
	description.textContent = test.description;
	copy.append(heading, description);
	if (!isAvailable && unavailableReason) {
		const reason = document.createElement('em');
		reason.className = 'qa-unavailable-reason';
		reason.textContent = unavailableReason;
		copy.append(reason);
	}
	label.append(input, copy);
	return label;
}

/** Groups the catalog by category into its section grid. */
function paintQaTestCatalog(catalog) {
	const tests = catalog?.tests ?? [];
	const byCategory = new Map([
		['standard', []],
		['security', []]
	]);
	for (const test of tests) {
		const bucket = byCategory.get(test.category ?? 'standard');
		if (bucket) bucket.push(test);
	}
	const existing = qaUi.testOptions.childElementCount ? new Set(qaCheckedTests()) : null;
	qaUi.testOptions.replaceChildren(...byCategory.get('standard').map(qaTestOption));
	if (qaUi.securityOptions) {
		qaUi.securityOptions.replaceChildren(...byCategory.get('security').map(qaTestOption));
		qaUi.securityCategory.hidden = byCategory.get('security').length === 0;
	}
	if (existing) {
		for (const input of qaSelectableInputs()) input.checked = existing.has(input.value);
	}
	qaUi.testsState.hidden = true;
	qaUi.testsFieldset.disabled = false;
	applyQaGoalSelection();
}

let qaGoalDraft;

function applyQaGoalSelection() {
	const next = qaGoalSelection($('qa-goal').value);
	const key = next?.join(',');
	if (qaSelectableInputs().length && key !== qaGoalDraft?.key) {
		const previous = qaGoalDraft?.previous ?? { tests: qaCheckedTests(), scope: selectedQaScopeValues() };
		const tests = new Set(next ?? previous.tests);
		const scope = new Set(next ?? previous.scope);
		for (const input of qaSelectableInputs()) input.checked = tests.has(input.value);
		for (const input of qaUi.scopeOptions.querySelectorAll('.qa-scope')) {
			const checked = scope.has(input.value);
			if (input.checked === checked) continue;
			input.checked = checked;
			input.dispatchEvent(new Event('change', { bubbles: true }));
		}
		qaGoalDraft = key ? { key, previous } : undefined;
	}
	refreshQaSelection();
}

function refreshQaSelection() {
	qaUi.selectedTests = new Set(qaCheckedTests());
	qaUi.selectedTests.catalogSize = qaCatalogSize();
	syncQaSecurityGate();
	syncQaSubmitState();
}

/** True when the current selection includes at least one security check. */
function qaSecuritySelected() {
	return qaCheckedTests().some(id => id.startsWith('security_'));
}

/**
 * The authorization gate: security checks only run against targets the user
 * has explicitly confirmed are authorized, isolated test environments. The
 * confirmation travels with the run request; the server enforces it
 * independently (a forged client gets a 400), this gate just makes the honest
 * path the easy path.
 */
function syncQaSecurityGate() {
	if (!qaUi.securityAuth || !qaUi.securityAuthorized) return;
	const needed = qaSecuritySelected();
	qaUi.securityAuth.hidden = !needed;
	if (!needed) {
		// Confirmation becomes inert when no security check is selected.
		qaUi.securityAuthorized.required = false;
		qaUi.securityAuthorized.setCustomValidity('');
		return;
	}
	// Native validation would show a generic bubble; use the specific message —
	// but only while the box is actually unchecked. A stale custom validity on
	// a checked box would block the submit forever.
	qaUi.securityAuthorized.required = true;
	qaUi.securityAuthorized.setCustomValidity(qaUi.securityAuthorized.checked ? '' : 'Confirm the target is an explicitly authorized, isolated test environment before running security tests.');
}

if (qaUi.securityAuthorized) {
	// Mirror the gate's validity message into the dialog error element so the
	// wording is visible regardless of how the browser renders the bubble.
	qaUi.securityAuthorized.addEventListener('invalid', () => {
		setQaFormError('Confirm the target is an explicitly authorized, isolated test environment before running security tests.');
		// #15270: a first Start click that only surfaces this gate reads as
		// "the button does nothing" — bring the checkbox into view and focus
		// it so the required action is unmissable, still inside this modal.
		if (!qaUi.securityAuthorized.checked && typeof qaUi.securityAuthorized.scrollIntoView === 'function') {
			qaUi.securityAuthorized.scrollIntoView({ block: 'center', behavior: 'smooth' });
		}
		qaUi.securityAuthorized.focus({ preventScroll: true });
	});
	// Checking the box resolves the validity error immediately.
	qaUi.securityAuthorized.addEventListener('change', () => {
		syncQaSecurityGate();
		setQaFormError('');
		syncQaSubmitState();
	});
}

function qaSecurityAuthorization() {
	if (!qaSecuritySelected()) return undefined;
	if (!qaUi.securityAuthorized?.checked) return undefined;
	const notes = qaUi.securityNotes?.value?.trim();
	return notes ? { confirmed: true, notes } : { confirmed: true };
}

function qaCategoryFor(input) {
	return input.closest('.qa-category');
}

if (qaUi.testOptions) {
	for (const grid of [qaUi.testOptions, qaUi.securityOptions]) {
		if (!grid) continue;
		grid.addEventListener('change', event => {
			const input = event.target;
			if (input?.name !== 'qa-test') return;
			if (qaGoalDraft && ['navigation', 'forms'].includes(input.value)) {
				const scope = qaUi.scopeOptions.querySelector(`.qa-scope[value="${input.value}"]`);
				scope.checked = input.checked;
			}
			refreshQaSelection();
		});
	}
	// Category header toggles select/deselect every available check in their
	// own category (indeterminate state resolves toward "select all").
	for (const toggle of [qaUi.standardCategoryToggle, qaUi.securityCategoryToggle]) {
		if (!toggle) continue;
		toggle.addEventListener('click', () => {
			// click fires before checked settles for indeterminate boxes; the
			// handler runs on the final state, so decide from checked.
			const section = toggle.closest('.qa-category');
			const inputs = qaSelectableInputs(section);
			const willCheck = toggle.checked;
			for (const input of inputs) input.checked = willCheck;
			refreshQaSelection();
		});
	}
}

async function loadQaTestCatalog() {
	if (state.qaTestCatalog) return state.qaTestCatalog;
	if (!state.qaTestCatalogPromise) {
		state.qaTestCatalogPromise = api('/qa/catalog')
			.then(catalog => {
				if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.tests) || catalog.tests.length === 0) {
					throw new Error('The standard test catalog response is invalid.');
				}
				state.qaTestCatalog = catalog;
				state.qaTestCatalogFailed = false;
				return catalog;
			})
			.catch(error => {
				// #17933: record the failure so the Coverage step explains a
				// dead catalog HONESTLY ("could not be loaded") instead of a
				// misleading permanent "Loading available checks…" that keeps
				// the Review Test Run button disabled with no way forward.
				state.qaTestCatalogFailed = true;
				throw error;
			})
			.finally(() => {
				state.qaTestCatalogPromise = undefined;
			});
	}
	return state.qaTestCatalogPromise;
}

/** #17933: explicit retry for a failed catalog load — re-runs the fetch,
 *  repaints the catalog, and re-syncs the journey gates. */
function retryQaTestCatalog() {
	state.qaTestCatalogFailed = false;
	return loadQaTestCatalog()
		.then(catalog => {
			paintQaTestCatalog(catalog);
			setQaFormError();
			syncQaSubmitState();
		})
		.catch(error => {
			setQaFormError(error instanceof Error ? error.message : String(error));
			syncQaSubmitState();
		});
}

/** The built-in deliberately-broken demo site, when this instance serves one. */
function demoSiteUrl() {
	return `${window.location.origin}/demo`;
}

function studioProjectContext() {
	const context = window.qaseStudioContext;
	if (context?.mode !== 'mock-studio') return undefined;
	try {
		const target = new URL(context.targetUrl);
		if (!['http:', 'https:'].includes(target.protocol)) return undefined;
		return {
			project: String(context.project ?? '').trim().slice(0, 120),
			targetUrl: target.href
		};
	} catch {
		return undefined;
	}
}

function applyStudioTarget(input) {
	const context = studioProjectContext();
	if (input && context) input.value = context.targetUrl;
	return context;
}

async function openQaStartWithDemo() {
	if (!qaUi.dialog) return;
	await openQaStart();
	if (qaUi.targetUrl) {
		qaUi.targetUrl.value = demoSiteUrl();
		setQaFormError('Demo site loaded — it plants real bugs on purpose (login demo@qase.dev / demo1234).');
	}
}

/* ── First-run welcome checklist ─────────────────────────────────── */

/** One-time onboarding flag; true once the user has started their first run. */
async function markOnboarded() {
	try {
		await api('/profile', {
			method: 'PUT',
			body: JSON.stringify({ profile: { onboardingComplete: true } })
		});
	} catch { /* cosmetic — onboarding state does not block a run */ }
}

function qaPlayerRunScope() {
	const profiles = state.config?.qaPlayerProfiles;
	const profile = $('qa-player-profile')?.value || 'focused';
	if (!profiles?.[profile] || $('qa-six')?.checked || $('qa-full-review')?.checked || qaUi.executionMode?.value !== 'hybrid') return null;
	const limit = profiles[profile].maxPages;
	const focused = profile === 'focused';
	const summary = (focused ? 'Focused run' : 'Site audit') + ` · up to ${limit} ${limit === 1 ? 'page' : 'pages'} in the crawl · ` +
		(focused ? 'selected checks' : 'selected checks and related suites');
	const device = qaMatrixState.index.find(row => qaMatrixState.selectedEnvIds.includes(row.envId));
	const companion = device && playerCompanionLayout(qaCheckedTests(), selectedQaScopeValues(), deviceKindFor(device) !== 'desktop');
	return { profile, summary, companion };
}

async function openQaStart() {
	return pageRouter.navigate({ name: 'new-run' });
}

let signedJourney;

function showQaStartPage() {
	if (!qaUi.dialog) return;
	// A tab left open across an update still runs the old launcher: check the server's
	// UI version whenever the launcher opens, and reload once if this page is behind.
	void api('/config').then(ensureUiVersionFresh).catch(() => {});
	qaJourneySelectionMode = 'quick';
	syncJourneyPreset();
	signedJourney ??= createSignedJourneyEditor(document, syncQaSubmitState);
	qaJourney ??= createQaJourney({ document, signedJourney, changed: syncQaSubmitState, onBlocked: reason => {
		// #17933: a blocked advance must never be silent. The journey writes
		// the footer hint; we ALSO surface it on the form error element with
		// a retry action when the catalog fetch failed.
		if (state.qaTestCatalogFailed) {
			setQaFormError('The standard checks could not be loaded. Close this window and try again, or reload the page.');
			return;
		}
		setQaFormError(reason);
	}, getState: () => ({
		config: { ...state.config, model: qaLauncherModeLabel(qaUi.executionMode?.value, state.config) },
		checks: qaUi.selectedTests.size,
		checkNames: qaSelectableInputs().filter(input => input.checked).map(input => input.parentElement.querySelector('strong')?.textContent ?? input.value),
		playerScope: qaPlayerRunScope(),
		signIn: Boolean($('qa-account-username').value.trim() && $('qa-account-password').value && $('qa-account-consent').checked),
		environmentLabel: (() => {
			const row = qaMatrixState.index.find(r => qaMatrixState.selectedEnvIds.includes(r.envId));
			return row ? [[row.browser || row.browserCode, row.browserVersion].filter(Boolean).join(' '), row.device, '1 run'].filter(Boolean).join(' · ') : null;
		})(),
		browserLabel: qaMatrixState.selectedEnvIds.length === 1 ? qaBrowserStatus({ fetchState: qaMatrixState.fetchState, configurations: qaMatrixState.index,
			envIds: qaMatrixState.selectedEnvIds, mode: qaUi.executionMode?.value, config: state.config }).title : null,
		busy: qaUi.submit.dataset.busy === 'true',
		blocked: qaLaunchBlockedReason(),
		coverageBlocked: !state.qaTestCatalog ? (state.qaTestCatalogFailed ? 'The standard checks could not be loaded. Retry, then continue.' : 'Loading available checks…')
			: !qaUi.selectedTests.size ? 'Choose at least one check to continue.'
			: qaSecuritySelected() && !qaUi.securityAuthorized?.checked ? 'Confirm security testing authorization below.'
			: qaJourneySelectionMode !== 'quick' ? null
			: qaUi.executionMode?.value !== 'hybrid' ? null
			: qaMatrixState.fetchState === 'loading' ? 'Loading browsers and devices…'
			: qaMatrixState.fetchState === 'error' ? 'The device catalog could not load. Retry the browser list.'
			: qaLaunchBlockedReason() ?? null
	}) });
	setQaFormError();
	const draft = { url: qaUi.targetUrl.value, goal: $('qa-goal').value };
	// #17933: form.reset() would silently wipe the user's check selection
	// (the checkboxes live inside this form) — snapshot and restore them so
	// coverage configuration persists across dialog re-opens and steps.
	const draftChecks = [...qaUi.selectedTests];
	const draftScope = selectedQaScopeValues();
	qaUi.form.reset();
	signedJourney.reset(state.config?.signedInJourneyAvailable);
	const selectedMode = $('qa-selected-agent'); if (selectedMode) selectedMode.textContent = qaLauncherModeLabel(qaUi.executionMode?.value, state.config);
	if (draft.url) qaUi.targetUrl.value = draft.url;
	if (draft.goal) $('qa-goal').value = draft.goal;
	for (const input of qaSelectableInputs()) input.checked = draftChecks.includes(input.value);
	if (draft.goal && draftScope) {
		for (const input of qaUi.scopeOptions.querySelectorAll('.qa-scope')) input.checked = draftScope.includes(input.value);
	}
	applyQaGoalSelection();
	// Studio context prefill first, then the matrix top bar's target URL wins
	// if set (M4 #14423): applied AFTER reset() so it survives it.
	applyStudioTarget(qaUi.targetUrl);
	populateDeviceSelect(qaUi.deviceSelect, pendingDeviceId());
	qaUi.environmentSelect && populateEnvironmentSelect(qaUi.environmentSelect);
	const matrixUrl = $('mx-target-url')?.value?.trim();
	if (matrixUrl && qaUi.targetUrl) qaUi.targetUrl.value = matrixUrl;
	renderTestOn('qa-test-on');
	qaUi._testCaseId = undefined;
	qaUi._testCaseSnapshot = undefined;
	$('qa-selected-case').textContent = '';
	if (qaUi.deviceLandscape) qaUi.deviceLandscape.checked = pendingLandscape();
	qaUi.testsState.hidden = false;
	qaUi.testsState.textContent = 'Loading standard tests…';
	qaUi.submit.dataset.busy = 'false';
	qaUi.submit.disabled = true;
	qaUi.submit.textContent = $('qa-full-review')?.checked ? 'Start Full review' : 'Start QA test';
	$('qa-customize').open = false;
	// form.reset() restores the confirmation checkbox, but a stale custom
	// validity from a previous open must be cleared explicitly.
	qaUi.securityAuthorized?.setCustomValidity('');
	syncQaSecurityGate();
	if (qaUi.environmentSelect) {
		delete qaUi.environmentSelect._testCaseId;
		delete qaUi.environmentSelect._testCaseSnapshot;
		for (const option of qaUi.environmentSelect.options) {
			option.disabled = false;
			option.hidden = false;
		}
	}
	if (!qaUi.dialog.open) qaUi.dialog.showModal();
	qaJourney.start();
	syncJourneyPreset();
	if (matchMedia('(pointer: fine)').matches) setTimeout(() => qaUi.targetUrl?.focus(), 0);
	syncQaSubmitState();
	// #15164: 'Change device' stays INSIDE the Start QA run modal — it scrolls
	// to and focuses the in-modal device matrix (single source of truth)
	// instead of opening the separate #device-picker dialog.
	if (qaUi.testOnChange) qaUi.testOnChange.onclick = () => {
		const matrix = qaUi.matrix;
		const target = matrix.fieldset ?? matrix.root;
		if (!target) return;
		target.scrollIntoView({ behavior: 'smooth', block: 'start' });
		target.classList.remove('qa-matrix-flash');
		// restart the highlight animation
		void target.offsetWidth;
		target.classList.add('qa-matrix-flash');
		matrix.search?.focus({ preventScroll: true });
	};
	// QA matrix (#15013): reload the device & browser catalog on every open —
	// honest loading/empty/error states, defaults re-applied minus the user's
	// persisted deselections. Start stays disabled until it resolves.
	void loadQaMatrixCatalog();
	qaMatrixWiring();
	void loadQaTestCatalog()
		.then(paintQaTestCatalog)
		.catch(error => {
			qaUi.testsState.hidden = false;
			// #17933: actionable recovery — a Retry button replaces the dead
			// "close this window" advice, and re-syncs the journey gates.
			qaUi.testsState.replaceChildren();
			const message = document.createElement('span');
			message.textContent = 'The standard test catalog could not be loaded. ';
			const retry = document.createElement('button');
			retry.type = 'button';
			retry.className = 'link-btn';
			retry.textContent = 'Retry loading checks';
			retry.addEventListener('click', () => {
				qaUi.testsState.textContent = 'Retrying…';
				qaUi.testsState.hidden = false;
				void retryQaTestCatalog();
			});
			qaUi.testsState.append(message, retry);
			setQaFormError(error instanceof Error ? error.message : String(error));
			$('qa-customize').open = true;
			$('qa-selection-summary').textContent = 'Checks could not be loaded. Retry above.';
			syncQaSubmitState();
		});
}

function closeQaStart({ updateRoute = true } = {}) {
	if (updateRoute) {
		pageRouter.leave({ name: 'runs' });
		return;
	}
	if (qaUi.dialog?.open) qaUi.dialog.close();
}



if (qaUi.dialog) {
	async function handleQaBrowserAction(event) {
		setQaFormError();
		const action = event.currentTarget.dataset.action;
		if (action === 'recommended') {
			$('journey-focused').click();
			$(qaJourney.step === 0 ? 'qa-target-url' : 'qa-browser-status-title').focus({ preventScroll: true });
		} else if (action === 'change') {
			qaJourney.showCoverage();
			$('journey-custom').click();
			qaUi.matrix.fieldset?.scrollIntoView({ block: 'start' });
			qaUi.matrix.search?.focus({ preventScroll: true });
		} else if (action === 'reload') await loadQaMatrixCatalog();
	}
	$('qa-browser-status-action').addEventListener('click', handleQaBrowserAction);
	$('qa-launch-browser-action').addEventListener('click', handleQaBrowserAction);
	$('qa-launch-retry-checks').addEventListener('click', retryQaTestCatalog);
	for (const [button, openReview] of [
		['qa-launch-sqa', openSqaStart],
		['qa-launch-founder', openFounderStart]
	]) {
		$(button).onclick = async () => {
			const url = normalizeWebsite(qaUi.targetUrl.value);
			await pageRouter.navigate({ name: 'runs' }, { replace: true });
			await openReview({ targetUrl: url });
		};
	}
	$('journey-focused')?.addEventListener('click', () => {
		if (qaJourneySelectionMode !== 'quick') qaJourneyCustomSelection = qaMatrixState.selection;
		qaJourneySelectionMode = 'quick';
		qaMatrixApplySelection(qaFocusedSelection(), true);
		$('qa-customize').open = false;
	});
	$('journey-custom')?.addEventListener('click', () => {
		qaJourneySelectionMode = 'custom';
		if (qaJourneyCustomSelection) qaMatrixApplySelection(qaJourneyCustomSelection, true);
		syncJourneyPreset();
		qaMatrixRender();
		$('qa-customize').open = false;
	});
	qaUi.scopeOptions?.addEventListener('change', event => {
		const box = event.target;
		if (!qaGoalDraft || !box.matches('.qa-scope') || !['navigation', 'forms'].includes(box.value)) return;
		const test = qaSelectableInputs().find(input => input.value === box.value);
		if (test) test.checked = box.checked;
		refreshQaSelection();
	});
	for (const control of [qaUi.deviceSelect, qaUi.engineOptions, qaUi.scopeOptions]) {
		control?.addEventListener('change', syncQaSelectionSummary);
	}
	qaUi.form.addEventListener('invalid', event => {
		if (event.target.closest('#qa-customize')) $('qa-customize').open = true;
	}, true);
	// URL typing re-evaluates Start gating live (#15013).
	qaUi.targetUrl?.addEventListener('input', () => syncQaSubmitState());
	$('qa-goal').addEventListener('input', applyQaGoalSelection);
	$('qa-allow-test-writes')?.addEventListener('change', syncQaSelectionSummary);
	qaUi.close.onclick = () => closeQaStart();
	qaUi.cancel.onclick = () => closeQaStart();
	qaUi.dialog.addEventListener('cancel', event => {
		event.preventDefault();
		closeQaStart();
	});
	$('qa-demo-fill')?.addEventListener('click', () => {
		if (qaUi.targetUrl) {
			qaUi.targetUrl.value = demoSiteUrl();
			syncQaSubmitState();
			setQaFormError('Demo site loaded — it plants real bugs on purpose (login demo@qase.dev / demo1234).');
			qaUi.targetUrl.focus();
		}
	});

	// Select All / Deselect All drive the individual coverage checkboxes.
	// Individual toggles change only their own option — nothing else resets.
	// The UI & User Experience parent reflects (and drives) its child options;
	// browser compatibility tracks the engine checkboxes instead.
	if (qaUi.scopeOptions) {
		const scopeBoxes = () => [...qaUi.scopeOptions.querySelectorAll('.qa-scope')];
		$('qa-public-smoke').addEventListener('click', () => {
			for (const input of qaSelectableInputs()) input.checked = publicSmokeTests.has(input.value);
			for (const box of scopeBoxes()) box.checked = publicSmokeScope.has(box.value);
			$('qa-allow-test-writes').checked = false;
			syncUiuxParent();
			syncDomParent();
			validateDomDependencies();
			refreshQaSelection();
		});
		qaUi.scopeSelectAll?.addEventListener('click', () => {
			for (const box of scopeBoxes()) box.checked = true;
			syncUiuxParent();
			syncDomParent();
			validateDomDependencies();
			syncQaSelectionSummary();
		});
		qaUi.scopeDeselectAll?.addEventListener('click', () => {
			for (const box of scopeBoxes()) box.checked = false;
			syncUiuxParent();
			syncDomParent();
			validateDomDependencies();
			syncQaSelectionSummary();
		});
		const uiuxParent = document.getElementById('qa-uiux-parent');
		const uiuxGroup = document.getElementById('qa-scope-group-uiux');
		const uiuxChildren = () => [...(uiuxGroup?.querySelectorAll('.qa-scope') ?? [])];
		// Phase 13.1: DOM Engine Modules group behaves like the UI & UX group
		// (parent reflects + drives children); dependency validation warns
		// inline when a selected DOM module misses its required dependency.
		const domParent = document.getElementById('qa-dom-parent');
		const domGroup = document.getElementById('qa-scope-group-dom');
		const domChildren = () => [...(domGroup?.querySelectorAll('.qa-scope') ?? [])];
		const domDepNote = document.getElementById('qa-dom-dep-note');
		const DOM_DEPENDENCY_MAP = {
			'dom-interactions': ['dom-inspection'],
			'dom-dynamic': ['dom-inspection'],
			'dom-testgen': ['dom-inspection'],
			'dom-bug-detection': ['dom-inspection']
		};
		const syncDomParent = () => {
			if (!domParent || domChildren().length === 0) return;
			const boxes = domChildren();
			domParent.checked = boxes.length > 0 && boxes.every(box => box.checked);
			domParent.indeterminate = !domParent.checked && boxes.some(box => box.checked);
		};
		const validateDomDependencies = () => {
			if (!domDepNote) return;
			const selectedDom = domChildren().filter(box => box.checked).map(box => box.value);
			const problems = [];
			for (const [value, deps] of Object.entries(DOM_DEPENDENCY_MAP)) {
				if (!selectedDom.includes(value)) continue;
				const missing = deps.filter(dep => !selectedDom.includes(dep));
				if (missing.length) {
					const name = domChildren().find(box => box.value === value)?.nextElementSibling?.textContent?.trim().split('\n')[0] ?? value;
					problems.push(`${name} requires ${missing.join(' + ')} — select it or the module will be blocked at run start.`);
				}
			}
			domDepNote.textContent = problems.length
				? problems.join(' ')
				: 'Module dependencies are validated before a run starts — a module whose dependency is not selected will be reported, never silently skipped.';
			domDepNote.classList.toggle('qa-dom-dep-warning', problems.length > 0);
		};
		domParent?.addEventListener('change', () => {
			for (const box of domChildren()) box.checked = domParent.checked;
			syncDomParent();
			validateDomDependencies();
			syncQaSelectionSummary();
		});
		for (const box of domChildren()) {
			box.addEventListener('change', () => {
				syncDomParent();
				validateDomDependencies();
			});
		}
		syncDomParent();
		validateDomDependencies();

				// DOM Intelligence module picker (PROMPT A §11): module checkboxes are
		// visible/enabled only when the dom-intelligence scope is checked.
		const domModulesBox = () => document.getElementById('qa-dom-modules');
		const domIntelScope = () => [...qaUi.scopeOptions.querySelectorAll('.qa-scope')].find(box => box.value === 'dom-intelligence');
		const syncDomModulesVisibility = () => {
			const on = domIntelScope()?.checked === true;
			const box = domModulesBox();
			if (!box) return;
			box.classList.toggle('visible', on);
			for (const input of box.querySelectorAll('.qa-dom-module')) input.disabled = !on;
		};
		domIntelScope()?.addEventListener('change', syncDomModulesVisibility);
		syncDomModulesVisibility();
		// PHASE 10N (#24353): Network & Runtime subcategory picker mirrors the
		// DOM modules pattern — visible/enabled only when the network-runtime
		// scope is checked; unchecked boxes stay in the DOM but disabled.
		const networkRuntimeBox = () => document.getElementById('qa-network-runtime-modules');
		const networkRuntimeScope = () => [...qaUi.scopeOptions.querySelectorAll('.qa-scope')].find(box => box.value === 'network-runtime');
		const syncNetworkRuntimeVisibility = () => {
			const on = networkRuntimeScope()?.checked === true;
			const box = networkRuntimeBox();
			if (!box) return;
			box.classList.toggle('visible', on);
			for (const input of box.querySelectorAll('.qa-network-subcategory')) input.disabled = !on;
			// UCB-10 (#24469): the explicit API expectations textarea follows the
			// network-runtime scope exactly like the subcategory picker.
			const expectationsBox = document.getElementById('qa-api-expectations-wrap');
			if (expectationsBox) {
				expectationsBox.classList.toggle('visible', on);
				const field = document.getElementById('qa-api-expectations');
				if (field) field.disabled = !on;
			}
			// #24925: per-run Network & Runtime options (mode + thresholds)
			// follow the scope like the subcategory picker; individual-request
			// shows the URL field, regression shows the baseline field.
			const nrOptions = document.getElementById('qa-network-runtime-options');
			if (nrOptions) {
				nrOptions.hidden = !on;
				for (const input of nrOptions.querySelectorAll('input, select')) input.disabled = !on;
				if (!on) {
					const mode = document.getElementById('qa-network-runtime-mode');
					if (mode?.value) { mode.value = ''; syncNetworkRuntimeModeFields(); }
				}
			}
		};
		const syncNetworkRuntimeModeFields = () => {
			const mode = document.getElementById('qa-network-runtime-mode')?.value ?? '';
			const urlWrap = document.getElementById('qa-network-runtime-request-url-wrap');
			const baselineWrap = document.getElementById('qa-network-runtime-baseline-wrap');
			if (urlWrap) urlWrap.hidden = mode !== 'individual-request';
			if (baselineWrap) baselineWrap.hidden = mode !== 'regression';
		};
		document.getElementById('qa-network-runtime-mode')?.addEventListener('change', syncNetworkRuntimeModeFields);
		syncNetworkRuntimeModeFields();
		networkRuntimeScope()?.addEventListener('change', syncNetworkRuntimeVisibility);
		syncNetworkRuntimeVisibility();
		// PHASE 09 (#24368): Edge Dynamic DOM subcategory picker + run options
		// mirror the same pattern — visible/enabled only when the edge-dynamic
		// scope is checked; the options block follows the scope, not the
		// subcategory checkboxes (a full scan still honors monitoring options).
		const edgeDynamicBox = () => document.getElementById('qa-edge-dynamic-modules');
		const edgeDynamicOptions = () => document.getElementById('qa-edge-dynamic-options');
		const edgeDynamicScope = () => [...qaUi.scopeOptions.querySelectorAll('.qa-scope')].find(box => box.value === 'edge-dynamic');
		const syncEdgeDynamicVisibility = () => {
			const on = edgeDynamicScope()?.checked === true;
			const box = edgeDynamicBox();
			if (!box) return;
			box.classList.toggle('visible', on);
			for (const input of box.querySelectorAll('.qa-edge-dynamic-subcategory')) input.disabled = !on;
			const options = edgeDynamicOptions();
			if (options) options.hidden = !on;
		};
		edgeDynamicScope()?.addEventListener('change', syncEdgeDynamicVisibility);
		syncEdgeDynamicVisibility();
		// UCB-08 (#24467): Backend & DB subcategory picker mirrors the same
		// pattern — visible/enabled only when the backend-db scope is
		// checked; unchecked boxes stay in the DOM but disabled.
		const backendDbBox = () => document.getElementById('qa-backend-db-modules');
		const backendDbScope = () => [...qaUi.scopeOptions.querySelectorAll('.qa-scope')].find(box => box.value === 'backend-db');
		const syncBackendDbVisibility = () => {
			const on = backendDbScope()?.checked === true;
			const box = backendDbBox();
			if (!box) return;
			box.classList.toggle('visible', on);
			for (const input of box.querySelectorAll('.qa-backend-db-subcategory')) input.disabled = !on;
		};
		backendDbScope()?.addEventListener('change', syncBackendDbVisibility);
		syncBackendDbVisibility();
		const browserInline = document.getElementById('qa-scope-options')?.querySelector('.qa-browser-inline');
		const syncUiuxParent = () => {
			if (!uiuxParent || uiuxChildren().length === 0) return;
			const boxes = uiuxChildren();
			uiuxParent.checked = boxes.length > 0 && boxes.every(box => box.checked);
			uiuxParent.indeterminate = !uiuxParent.checked && uiuxParent.checked !== undefined && boxes.some(box => box.checked);
			// Browser compatibility rides the configuration matrix (≥1 selected).
			if (browserInline) {
				browserInline.checked = qaMatrixState.selectedEnvIds.length > 0;
			}
		};
		uiuxParent?.addEventListener('change', () => {
			for (const box of uiuxChildren()) box.checked = uiuxParent.checked;
		});
		for (const box of uiuxChildren()) {
			box.addEventListener('change', syncUiuxParent);
		}
		syncUiuxParent();
	}

	qaUi.selectAll.onclick = () => {
		for (const input of qaSelectableInputs()) {
			input.checked = true;
		}
		refreshQaSelection();
	};

	qaUi.deselectAll.onclick = () => {
		for (const input of qaSelectableInputs()) {
			input.checked = false;
		}
		refreshQaSelection();
	};

	// Full review includes compliance and the Founder review, so their separate follow-ups step aside.
	// It is chosen from the mode picker (the fourth card) or under Optional choices; both stay in step.
	function applyFullReviewMode() {
		const on = $('qa-full-review').checked;
		signedJourney?.sync(state.config?.signedInJourneyAvailable);
		$('qa-full-review-options').hidden = !on;
		for (const id of ['qa-founder-mode', 'qa-compliance']) { const box = $(id); if (box) { box.disabled = on; if (on) box.checked = false; } }
		qaUi.submit.textContent = on ? 'Start Full review' : 'Start QA test';
		for (const [id, current] of [['qa-launch-qa', !on], ['qa-launch-full', on]]) {
			const card = $(id);
			card?.classList.toggle('qe-mode-current', current);
			card?.setAttribute('aria-pressed', String(current));
		}
		const heading = $('journey-website-title');
		if (heading) heading.textContent = on ? 'Review the whole product' : 'Test a user journey';
	}
	$('qa-full-review')?.addEventListener('change', applyFullReviewMode);
	// Ticking both Founder Mode and Compliance means all three: run them as one Full review.
	for (const id of ['qa-founder-mode', 'qa-compliance']) {
		$(id)?.addEventListener('change', () => {
			if (!$('qa-founder-mode')?.checked || !$('qa-compliance')?.checked) return;
			$('qa-full-review').checked = true;
			applyFullReviewMode();
			toast('QA, compliance and Founder review will run together as one Full review.');
		});
	}
	$('qa-launch-full')?.addEventListener('click', () => { $('qa-full-review').checked = true; applyFullReviewMode(); qaUi.targetUrl?.focus(); });
	$('qa-launch-qa')?.addEventListener('click', () => { $('qa-full-review').checked = false; applyFullReviewMode(); });

	qaUi.form.onsubmit = async event => {
		event.preventDefault();
		if (qaUi.submit.dataset.busy === 'true') return;
		setQaFormError();
		if (!qaUi.form.reportValidity()) return;
		if (signedJourney.active()) {
			const targetUrl = normalizeWebsite(qaUi.targetUrl.value);
			if (!targetUrl || !signedJourney.validate(0) || !signedJourney.validate(1)) return;
			qaUi.submit.dataset.busy = 'true';
			syncQaSubmitState();
			try {
				await createQaRun({
					targetUrl, selectedTests: ['navigation'], scopeSelection: ['navigation'],
					qaViews: signedJourney.views, qaSignedInJourney: signedJourney.plan(),
					testAccount: {
						username: $('qa-account-username').value.trim(), password: $('qa-account-password').value,
						authorized: $('qa-account-consent').checked, loginUrl: $('qa-account-login-url').value.trim(), expectedUrl: targetUrl
					},
					kickoffText: 'Test the approved signed-in journey on ' + targetUrl
				});
				for (const id of ['qa-account-username', 'qa-account-password', 'qa-account-login-url', 'qa-goal']) $(id).value = '';
				$('qa-account-consent').checked = false;
				qaUi.targetUrl.value = '';
				closeQaStart({ updateRoute: false });
				toast('Signed-in journey started in six views.');
			} catch (error) {
				setQaFormError(error instanceof Error ? error.message : String(error));
			} finally {
				qaUi.submit.dataset.busy = 'false';
				syncQaSubmitState();
			}
			return;
		}
		const agentChoice = qaLauncherSelectionProblem(qaUi.executionMode?.value, state.config);
		if (agentChoice) { setQaFormError(agentChoice); qaJourney?.showCoverage(); return; }
		if (!ensureModelConfigured('QA launcher')) return;
		let targetUrl;
		try {
			const parsed = new URL(qaUi.targetUrl.value.trim());
			if (!['http:', 'https:'].includes(parsed.protocol)) throw new TypeError();
			targetUrl = parsed.toString();
		} catch {
			setQaFormError('Enter a valid http(s) URL.');
			qaUi.targetUrl.focus();
			return;
		}
		const selectedTests = qaCheckedTests();
		if (selectedTests.length === 0) {
			setQaFormError('Select at least one test.');
			$('qa-customize').open = true;
			return;
		}
		const securityAuthorization = qaSecurityAuthorization();
		if (qaSecuritySelected() && !securityAuthorization) {
			setQaFormError('Confirm the target is an explicitly authorized, isolated test environment before running security tests.');
			qaUi.securityAuthorized?.focus();
			return;
		}
		const scopeValues = selectedQaScopeValues();
		const domModules = selectedDomModules();
		const networkRuntimeSubcategories = selectedNetworkRuntimeSubcategories();
		const edgeDynamicSubcategories = selectedEdgeDynamicSubcategories();
		const backendDbSubcategories = selectedBackendDbSubcategories();
		const edgeDynamicOptions = edgeDynamicRunOptions();
		// #24925: per-run Network & Runtime options (mode incl. regression
		// baseline, duration + timing thresholds). undefined = omitted.
		const networkRuntimeOptions = networkRuntimeRunOptions();
		// UCB-10 (#24469): explicit API expectations from the launcher textarea.
		// undefined = omitted (derived baseline); {error} blocks the start with
		// a visible message; {expectations} forwards the validated array.
		const apiExpectationsInput = selectedApiExpectations();
		if (apiExpectationsInput?.error) {
			setQaFormError(apiExpectationsInput.error);
			$('qa-customize').open = true;
			return;
		}
		const apiExpectations = apiExpectationsInput?.parsed;
		// UCB-05 (#24464): per-run cross-browser fan-out engines (checkbox
		// group in the coverage section). [] = no per-run selection; the
		// server-side env default then applies exactly as before.
		const crossBrowserEngines = selectedFanoutEngines();
		const searchPilot = playerPilotTags(qaUi._testCaseSnapshot).length && selectedTests.includes('search');
		const scopeMessage = searchPilot && !scopeValues?.length
			? 'Test the selected catalog search and filter workflow.'
			: buildQaKickoffMessage(scopeValues);
		if (scopeMessage === null && Array.isArray(scopeValues) && scopeValues.length === 0) {
			setQaFormError('Check at least one item under “What to test”.');
			$('qa-customize').open = true;
			return;
		}
		const device = activeTestEnvStore?.get?.()?.device || pendingDeviceId();
		const deviceLandscape = (qaUi.deviceLandscape?.checked) === true;
		const goal = $('qa-goal')?.value.trim();
		const workflow = qaGoalSelection(goal) ? '' : goal;
		const kickoffText = [targetUrl, scopeMessage, workflow ? `User focus for this run: ${workflow}` : ''].filter(Boolean).join('\n');
		// QA matrix (#15013): the run set is the selected device–OS–browser–version
		// configurations. At least one configuration must be selected and validated.
		const automatic = qaJourneySelectionMode === 'quick';
		const hybridRequested = qaUi.executionMode?.value === 'hybrid';
		if (!automatic && qaMatrixState.selectedEnvIds.length === 0) {
			setQaFormError('Select at least one browser configuration.');
			$('qa-customize').open = true;
			return;
		}
		// Quick mode carries a DERIVED focused selection (qaFocusedSelection ran
		// when the catalog loaded); hybrid needs that one exact environment to
		// attach qaExecutionMode + environmentId. Legacy quick mode still submits
		// browserMode automatic with no env list.
		const selectedEnvIds = automatic
			? (hybridRequested ? sanitizeSelection(qaMatrixState.index, qaMatrixEffectiveSelection()) : [])
			: sanitizeSelection(qaMatrixState.index, qaMatrixState.selectedEnvIds);
		if (hybridRequested && selectedEnvIds.length !== 1) {
			setQaFormError('Choose one browser configuration for this run, or use the browser matrix to test several.');
			$('qa-customize').open = true;
			return;
		}
		if (!automatic && selectedEnvIds.length !== 1) {
			setQaFormError('The selected configurations are no longer available. Reload the catalog and pick again.');
			return;
		}
		const accountUser = $('qa-account-username')?.value.trim(), accountPassword = $('qa-account-password')?.value ?? '';
		if (Boolean(accountUser) !== Boolean(accountPassword) || (accountUser && !$('qa-account-consent')?.checked)) {
			setQaFormError('For a signed-in test, enter both the username and password and confirm the authorization, or leave the test account empty.');
			return;
		}
		const testAccount = accountUser ? { username: accountUser, password: accountPassword, loginUrl: $('qa-account-login-url')?.value.trim() || undefined, authorized: true } : undefined;
		// Full review: QA, compliance and Founder review in one run with one combined report.
		if ($('qa-full-review')?.checked) {
			if (!$('qa-full-authorized')?.checked) { setQaFormError('Confirm that you are allowed to test and review this product.'); $('qa-full-authorized')?.focus(); return; }
			qaUi.submit.dataset.busy = 'true';
			qaUi.submit.disabled = true;
			qaUi.submit.textContent = 'Starting…';
			try {
				const hybridOptions = hybridLaunchOptions({ config: state.config, mode: qaUi.executionMode?.value, envIds: selectedEnvIds, configurations: qaMatrixState.index });
				const text = id => $(id)?.value.trim() || undefined;
				const parent = await api('/full-review/sessions', { method: 'POST', body: JSON.stringify({
					targetUrl, authorizationConfirmed: true, device, deviceLandscape,
					environmentId: hybridOptions?.environmentId ?? selectedEnvIds[0], ...(hybridOptions?.engine ? { engine: hybridOptions.engine } : {}),
					...(testAccount ? { testAccount } : {}),
					qa: { selectedTests, securityAuthorization, scopeSelection: scopeValues, testCaseId: qaUi._testCaseId, allowTestWrites: $('qa-allow-test-writes')?.checked === true, kickoffText, ...(hybridOptions ? { qaExecutionMode: 'hybrid' } : {}) },
					sqa: { regions: text('qa-full-regions') },
					founder: { brief: { goals: text('qa-full-goals'), audience: text('qa-full-audience') } }
				}) });
				for (const id of ['qa-account-username', 'qa-account-password', 'qa-account-login-url', 'qa-full-regions', 'qa-full-goals', 'qa-full-audience']) { const input = $(id); if (input) input.value = ''; }
				$('qa-account-consent').checked = false;
				qaUi.targetUrl.value = ''; $('qa-goal').value = '';
				closeQaStart({ updateRoute: false });
				void markOnboarded();
				await selectSession(parent.id);
				void refreshRuns();
				toast('Full review started: QA, compliance and Founder review.');
			} catch (error) {
				// A server started before the update has no Full review route.
				const outdated = error?.status === 404 || /^not found\.?$/i.test(String(error?.message ?? ''));
				setQaFormError(outdated
					? 'This QASE server is running an older version without Full review. Restart QASE (stop it and run npm start again), then reload this page.'
					: error instanceof Error ? error.message : String(error));
			} finally {
				qaUi.submit.dataset.busy = 'false';
				qaUi.submit.disabled = false;
				qaUi.submit.textContent = $('qa-full-review')?.checked ? 'Start Full review' : 'Start QA test';
				syncQaSubmitState();
			}
			return;
		}
		// Exactly one request and one item. No parent runs, batches or version fan-out.
		qaUi.submit.dataset.busy = 'true';
		qaUi.submit.disabled = true;
		qaUi.submit.textContent = 'Starting…';
		syncQaSubmitState();
		try {
			// Hybrid QA: when hybrid mode is selected and qualified, the run goes
			// through /api/sessions with qaExecutionMode hybrid (one browser).
			const hybridOptions = hybridLaunchOptions({ config: state.config, mode: qaUi.executionMode?.value, envIds: selectedEnvIds, configurations: qaMatrixState.index });
			if (hybridOptions) {
				// P13-2 (#24990): Edge channel pin — only for Edge runs with an
				// installed, non-default channel selected (undefined otherwise).
				const browserChannel = browserChannelForRun($('qa-edge-channel')?.value, { engine: hybridOptions.engine, options: qaEdgeChannelState.options });
				await createQaRun({ targetUrl, device, deviceLandscape, selectedTests, securityAuthorization, kickoffText,
					qaPlayerProfile: qaPlayerRunScope()?.profile,
					scopeSelection: scopeValues, domModuleSelection: domModules, networkRuntimeSelection: networkRuntimeSubcategories, edgeDynSelection: edgeDynamicSubcategories, edgeDynRunOptions: edgeDynamicOptions, networkRuntimeRunOptions: networkRuntimeOptions, backendDbSelection: backendDbSubcategories, apiExpectations, testCaseId: qaUi._testCaseId, allowTestWrites: $('qa-allow-test-writes')?.checked === true, testAccount, crossBrowserEngines, ...(browserChannel ? { browserChannel } : {}), ...hybridOptions });
				for (const id of ['qa-account-username', 'qa-account-password', 'qa-account-login-url']) $(id).value = '';
				$('qa-account-consent').checked = false;
				qaUi.targetUrl.value = ''; $('qa-goal').value = '';
				closeQaStart({ updateRoute: false });
				toast('QA test started.');
				if (qaUi.founderMode?.checked) await openFounderStart({ targetUrl });
				else if (qaUi.compliance?.checked) { await openSqaStart(); sqaUi.targetUrl.value = targetUrl; }
				return;
			}
			// Legacy/single-browser path: exactly one request and one item.
			// No parent runs, batches or version fan-out.
			const matrixRun = await apiWithTimeout('/qa-matrix-runs', 20000, {
				method: 'POST',
					body: JSON.stringify({
						browserMode: automatic ? 'automatic' : 'custom', targetUrl,
						configurationEnvIds: selectedEnvIds, kickoffText, selectedTests,
						securityAuthorization, scopeSelection: scopeValues, domModuleSelection: domModules, networkRuntimeSelection: networkRuntimeSubcategories, edgeDynSelection: edgeDynamicSubcategories, edgeDynRunOptions: edgeDynamicOptions, networkRuntimeRunOptions: networkRuntimeOptions, backendDbSelection: backendDbSubcategories, apiExpectations, testCaseId: qaUi._testCaseId, crossBrowserEngines
					})
			});
			if (!matrixRun.reused) {
				qaUi.targetUrl.value = '';
				$('qa-goal').value = '';
			}
			closeQaStart({ updateRoute: false });
			void markOnboarded();
			// Persist the accepted test immediately, before its session is allocated.
			await pageRouter.navigate({ name: 'matrix-run', runId: matrixRun.id });
			void refreshRuns();
			toast(matrixRun.reused ? 'Opened your existing test. No additional run was created.' : 'Starting one test on your selected browser and device.');
			// Optional follow-on flows: the QA run is already underway; each
			// checked option opens the existing dialog prefilled with the same
			// target for the user to confirm — nothing starts automatically.
			if (qaUi.founderMode?.checked) {
				await openFounderStart({ targetUrl });
			} else if (qaUi.compliance?.checked) {
				await openSqaStart();
				sqaUi.targetUrl.value = targetUrl;
			}
		} catch (error) {
			setQaFormError(error instanceof Error ? error.message : String(error));
		} finally {
			qaUi.submit.dataset.busy = 'false';
			qaUi.submit.textContent = 'Start QA test';
			syncQaSubmitState();
		}
	};
}

/* ── Settings ────────────────────────────────────────────────────── */

const sqaUi = {
	dialog: $('sqa-start'),
	form: $('sqa-form'),
	close: $('sqa-close'),
	cancel: $('sqa-cancel'),
	submit: $('sqa-submit'),
	launchStatus: $('sqa-launch-status'),
	context: $('sqa-context'),
	businessLocation: $('sqa-business-location'),
	industry: $('sqa-industry'),
	otherStandards: $('sqa-other-standards'),
	standardsMode: $('sqa-standards-mode'),
	deviceLandscape: $('sqa-device-landscape'),
	testOnChange: document.querySelector('#sqa-start [data-test-on-change]'),
	targetUrl: $('sqa-target-url'),
	focus: $('sqa-focus'),
	regions: $('sqa-regions'),
	authorization: $('sqa-authorization'),
	error: $('sqa-form-error')
};

function setSqaFormError(message = '') {
	sqaUi.error.className = `test-result${message ? ' bad' : ''}`;
	sqaUi.error.textContent = message;
}

function sqaTargetUrl() {
	try {
		const url = new URL(sqaUi.targetUrl.value.trim());
		return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
	} catch { return undefined; }
}

function syncSqaSubmitState() {
	const missing = [];
	if (!sqaTargetUrl()) missing.push('enter the product URL');
	if (!sqaUi.authorization.checked) missing.push('confirm you may test it');
	if (!selectedEnvironmentForRun()) missing.push('choose a device in TEST ON');
	const busy = sqaUi.submit.dataset.busy === 'true';
	sqaUi.submit.disabled = busy || missing.length > 0;
	const message = busy ? 'Starting the compliance test…'
		: missing.length ? `To start: ${missing.join(', ')}.` : 'Ready to start.';
	if (sqaUi.launchStatus && sqaUi.launchStatus.textContent !== message) sqaUi.launchStatus.textContent = message;
}

let sqaStartupRequested = false;

async function openSqaStart({ targetUrl } = {}) {
	// Authentication can expose the workspace before its initial route is ready.
	// An explicit SQA launch must take precedence over the automatic QA setup.
	if (!pageRouter.started) sqaStartupRequested = true;
	if (!pageRouter.started || pageRouter.current().name === 'new-run') {
		await pageRouter.navigate({ name: 'runs' }, { replace: true, applyRoute: pageRouter.started });
	}
	setSqaFormError();
	sqaUi.form.reset();
	applyStudioTarget(sqaUi.targetUrl);
	if (targetUrl) sqaUi.targetUrl.value = targetUrl;
	syncSqaStandardsMode();
	void ensureReviewEnvironment().then(() => { renderAllTestOnBlocks(); syncSqaSubmitState(); syncFounderSubmitState(); }).catch(() => {});
	renderTestOn('sqa-test-on');
	if (sqaUi.testOnChange) sqaUi.testOnChange.onclick = () => devicePicker?.open?.();
	if (sqaUi.deviceLandscape) sqaUi.deviceLandscape.checked = pendingLandscape();
	sqaUi.submit.dataset.busy = 'false';
	syncSqaSubmitState();
	if (!sqaUi.dialog.open) sqaUi.dialog.showModal();
	if (matchMedia('(pointer: fine)').matches) setTimeout(() => sqaUi.targetUrl?.focus(), 0);
}

function closeSqaStart() {
	if (sqaUi.dialog.open) sqaUi.dialog.close();
}

/** The project context from the popup; only what the owner filled in. */
function sqaContextPayload() {
	const form = sqaUi.form;
	const checked = name => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map(input => input.value);
	const context = {
		businessLocation: sqaUi.businessLocation?.value.trim() || undefined,
		regions: sqaUi.regions?.value.trim() || undefined,
		industry: sqaUi.industry?.value || undefined,
		audiences: checked('audiences'),
		data: checked('data'),
		standards: checked('standards'),
		otherStandards: sqaUi.otherStandards?.value.trim() || undefined,
		standardsMode: form.querySelector('input[name="standardsMode"]:checked')?.value === 'only' ? 'only' : 'include',
		focus: sqaUi.focus?.value.trim() || undefined
	};
	const given = context.businessLocation || context.regions || context.industry || context.audiences.length || context.data.length || context.standards.length || context.otherStandards || context.focus;
	return given ? context : undefined;
}

/** "Test only these" makes sense only once a standard is chosen. */
function syncSqaStandardsMode() {
	if (!sqaUi.standardsMode) return;
	const any = Boolean(sqaUi.form.querySelector('input[name="standards"]:checked') || sqaUi.otherStandards?.value.trim());
	sqaUi.standardsMode.hidden = !any;
	if (!any) { const include = sqaUi.standardsMode.querySelector('input[value="include"]'); if (include) include.checked = true; }
}
sqaUi.context?.addEventListener('change', syncSqaStandardsMode);
sqaUi.otherStandards?.addEventListener('input', syncSqaStandardsMode);

sqaUi.close.onclick = closeSqaStart;
sqaUi.cancel.onclick = closeSqaStart;
sqaUi.authorization.onchange = syncSqaSubmitState;
sqaUi.targetUrl.addEventListener('input', syncSqaSubmitState);

sqaUi.form.onsubmit = async event => {
	event.preventDefault();
	setSqaFormError();
	if (!sqaUi.form.reportValidity()) return;
	if (!ensureModelConfigured('SQA launcher')) return;
	const targetUrl = sqaTargetUrl();
	if (!targetUrl) {
		setSqaFormError('Enter a complete http:// or https:// product URL.');
		sqaUi.targetUrl.focus();
		return;
	}
	if (!sqaUi.authorization.checked) {
		setSqaFormError('Confirm that you have permission to test this product.');
		sqaUi.authorization.focus();
		return;
	}
	const environmentId = selectedEnvironmentForRun();
	if (!environmentId) {
		setSqaFormError('Choose a device and browser before starting.');
		sqaUi.testOnChange?.focus();
		return;
	}
	sqaUi.submit.dataset.busy = 'true';
	sqaUi.submit.textContent = 'Starting…';
	syncSqaSubmitState();
	try {
		const result = await api('/sqa/sessions', {
			method: 'POST',
			body: JSON.stringify({
				authorizationConfirmed: true,
				focus: sqaUi.focus.value.trim() || undefined,
				regions: sqaUi.regions.value.trim() || undefined,
				context: sqaContextPayload(),
				deviceLandscape: (sqaUi.deviceLandscape?.checked) === true,
				environmentId
			})
		});
		const session = result?.session ?? result;
		if (!session?.id) throw new Error('The server did not return the new compliance run.');
		closeSqaStart();
		await selectSession(session.id);
		const startError = await api(`/sessions/${session.id}/message`, {
			method: 'POST',
			body: JSON.stringify({ text: targetUrl })
		}).then(() => undefined, error => error);
		if (startError) {
			fail(new Error(`The compliance run was created, but it could not start: ${startError.message}`));
			el.composerInput.value = targetUrl;
			el.composerInput.focus();
		}
	} catch (error) {
		setSqaFormError(error instanceof Error ? error.message : String(error));
	} finally {
		sqaUi.submit.dataset.busy = 'false';
		sqaUi.submit.textContent = 'Start compliance test';
		syncSqaSubmitState();
	}
};

const founderUi = {
	dialog: $('founder-start'),
	form: $('founder-form'),
	close: $('founder-close'),
	cancel: $('founder-cancel'),
	submit: $('founder-submit'),
	launchStatus: $('founder-launch-status'),
	deviceLandscape: $('founder-device-landscape'),
	testOnChange: document.querySelector('#founder-start [data-test-on-change]'),
	targetUrl: $('founder-target-url'),
	targetName: $('founder-target-name'),
	goals: $('founder-goals'),
	audience: $('founder-audience'),
	stage: $('founder-stage'),
	journeys: $('founder-journeys'),
	competitors: $('founder-competitors'),
	authorization: $('founder-authorization'),
	error: $('founder-form-error')
};

function setFounderFormError(message = '') {
	founderUi.error.className = `test-result${message ? ' bad' : ''}`;
	founderUi.error.textContent = message;
}

function founderTargetUrl() {
	try {
		const url = new URL(founderUi.targetUrl.value.trim());
		return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
	} catch { return undefined; }
}

function syncFounderSubmitState() {
	const missing = [];
	if (!founderTargetUrl()) missing.push('enter the product URL');
	if (!founderUi.authorization.checked) missing.push('confirm you may review it');
	if (!selectedEnvironmentForRun()) missing.push('choose a device in TEST ON');
	const busy = founderUi.submit.dataset.busy === 'true';
	founderUi.submit.disabled = busy || missing.length > 0;
	const message = busy ? 'Starting the Founder review…' : missing.length ? `To start: ${missing.join(', ')}.` : 'Ready to start.';
	if (founderUi.launchStatus && founderUi.launchStatus.textContent !== message) founderUi.launchStatus.textContent = message;
}

async function openFounderStart({ targetUrl } = {}) {
	// Like SQA: an explicit launch during startup wins over the automatic QA page.
	if (!pageRouter.started) sqaStartupRequested = true;
	if (!pageRouter.started || pageRouter.current().name === 'new-run') {
		await pageRouter.navigate({ name: 'runs' }, { replace: true, applyRoute: pageRouter.started });
	}
	setFounderFormError();
	founderUi.form.reset();
	const studioContext = applyStudioTarget(founderUi.targetUrl);
	if (targetUrl) founderUi.targetUrl.value = targetUrl;
	if (studioContext && founderUi.targetName) founderUi.targetName.value = studioContext.project;
	void ensureReviewEnvironment().then(() => { renderAllTestOnBlocks(); syncSqaSubmitState(); syncFounderSubmitState(); }).catch(() => {});
	renderTestOn('founder-test-on');
	if (founderUi.testOnChange) founderUi.testOnChange.onclick = () => devicePicker?.open?.();
	if (founderUi.deviceLandscape) founderUi.deviceLandscape.checked = pendingLandscape();
	founderUi.submit.dataset.busy = 'false';
	syncFounderSubmitState();
	if (!founderUi.dialog.open) founderUi.dialog.showModal();
	if (matchMedia('(pointer: fine)').matches) setTimeout(() => founderUi.targetUrl?.focus(), 0);
}

function closeFounderStart() {
	if (founderUi.dialog.open) founderUi.dialog.close();
}

founderUi.close.onclick = closeFounderStart;
founderUi.cancel.onclick = closeFounderStart;
founderUi.authorization.onchange = syncFounderSubmitState;
founderUi.targetUrl.addEventListener('input', syncFounderSubmitState);

founderUi.form.onsubmit = async event => {
	event.preventDefault();
	setFounderFormError();
	if (!founderUi.form.reportValidity()) return;
	if (!ensureModelConfigured('Founder launcher')) return;
	const targetUrl = founderTargetUrl();
	if (!targetUrl) { setFounderFormError('Enter a complete http:// or https:// product URL.'); founderUi.targetUrl.focus(); return; }
	if (!founderUi.authorization.checked) { setFounderFormError('Confirm that you own this product or may review it.'); founderUi.authorization.focus(); return; }
	const environmentId = selectedEnvironmentForRun();
	if (!environmentId) { setFounderFormError('Choose a device and browser before starting.'); founderUi.testOnChange?.focus(); return; }
	founderUi.submit.dataset.busy = 'true';
	founderUi.submit.textContent = 'Starting…';
	syncFounderSubmitState();
	try {
		const focus = [...founderUi.form.querySelectorAll('input[name="focus"]:checked')].map(input => input.value);
		const result = await api('/founder/sessions', {
			method: 'POST',
			body: JSON.stringify({
				authorizationConfirmed: true, targetUrl, name: founderUi.targetName.value.trim() || undefined,
				brief: { goals: founderUi.goals.value.trim() || undefined, audience: founderUi.audience.value.trim() || undefined, stage: founderUi.stage.value || undefined, journeys: founderUi.journeys.value, competitors: founderUi.competitors.value, focus },
				deviceLandscape: founderUi.deviceLandscape?.checked === true,
				environmentId
			})
		});
		const session = result?.session ?? result;
		if (!session?.id) throw new Error('The server did not return the new Founder review.');
		closeFounderStart();
		await selectSession(session.id);
		const startError = await api(`/sessions/${session.id}/message`, { method: 'POST', body: JSON.stringify({ text: targetUrl }) }).then(() => undefined, error => error);
		if (startError) {
			fail(new Error(`The Founder review was created, but it could not start: ${startError.message}`));
			el.composerInput.value = targetUrl;
			el.composerInput.focus();
		}
	} catch (error) {
		setFounderFormError(error instanceof Error ? error.message : String(error));
	} finally {
		founderUi.submit.dataset.busy = 'false';
		founderUi.submit.textContent = 'Start Founder review';
		syncFounderSubmitState();
	}
};

const cfg = {
	dialog: $('settings'),
	provider: $('cfg-provider'),
	providerNote: $('cfg-provider-note'),
	key: $('cfg-key'),
	keyField: $('cfg-key-field'),
	keyNote: $('cfg-key-note'),
	baseUrlField: $('cfg-baseurl-field'),
	baseUrl: $('cfg-baseurl'),
	model: $('cfg-model'),
	modelCustom: $('cfg-model-custom'),
	reasoning: $('cfg-reasoning'),
	maxTurns: $('cfg-maxturns'),
	headless: $('cfg-headless'),
	theme: $('cfg-theme'),
	test: $('cfg-test'),
	testBtn: $('cfg-test-btn'),
	saveBtn: $('cfg-save')
};

/** Providers whose endpoint the user supplies themselves. */
const BASE_URL_REQUIRED = new Set(['custom', 'azureOpenAI', 'jev']);
const BASE_URL_OPTIONAL = new Set(['openai', 'openrouter', 'nvidia', 'grok']);
const CUSTOM_MODEL_VALUE = '__qase_custom_model__';
const DEFAULT_CUSTOM_MODEL = 'z-ai/glm-5.2';

function selectedModelId() {
	return (cfg.model.value === CUSTOM_MODEL_VALUE ? cfg.modelCustom.value : cfg.model.value).trim();
}

function syncCustomModelField() {
	const custom = cfg.model.value === CUSTOM_MODEL_VALUE;
	cfg.modelCustom.hidden = !custom;
	cfg.modelCustom.required = custom;
	if (custom) cfg.modelCustom.focus();
}

function fillModelOptions(models = [], selected = '') {
	const uniqueModels = [...new Set(models.filter(model => typeof model === 'string' && model.trim()).map(model => model.trim()))];
	const selectedIsListed = uniqueModels.includes(selected);
	const options = uniqueModels.map(id => {
		const option = document.createElement('option');
		option.value = id;
		option.textContent = id;
		return option;
	});
	const customOption = document.createElement('option');
	customOption.value = CUSTOM_MODEL_VALUE;
	customOption.textContent = 'Custom model ID…';
	options.push(customOption);
	cfg.model.replaceChildren(...options);
	if (selected && !selectedIsListed) {
		cfg.model.value = CUSTOM_MODEL_VALUE;
		cfg.modelCustom.value = selected;
	} else {
		// When no model is explicitly configured, prefer the server default
		// (z-ai/glm-5.2 for the managed custom gateway) over the first listed.
		const preferred = selectedIsListed ? selected
			: (uniqueModels.includes(DEFAULT_CUSTOM_MODEL) ? DEFAULT_CUSTOM_MODEL : (uniqueModels[0] ?? CUSTOM_MODEL_VALUE));
		cfg.model.value = preferred;
		if (preferred !== CUSTOM_MODEL_VALUE) cfg.modelCustom.value = '';
	}
	syncCustomModelField();
}

function paintConfig(config) {
	state.config = config;
	signedJourney?.sync(config.signedInJourneyAvailable);
	const modeField = $('qa-execution-mode-field');
	if (modeField) modeField.dataset.state = config.hybridQa?.available ? 'ready' : 'attention';
	const hybridStatus = $('qa-hybrid-availability');
	if (hybridStatus) hybridStatus.textContent = hybridAvailabilityMessage(config);
	const selectedAgent = $('qa-selected-agent'); if (selectedAgent) selectedAgent.textContent = qaLauncherModeLabel(qaUi.executionMode?.value, config);
	qaJourney?.sync();
	if (qaJourney) syncQaSubmitState();
	// #15643: the sidebar model badge was removed with the Advanced section;
	// model status surfaces via Settings and the launcher gate instead.
	// #16228 follow-up (rule from #15766 round 3): a tab that loaded older
	// assets never refetches them — hash routes keep stale code alive. The
	// server stamps /api/config with the CURRENT asset version; a mismatch
	// here means this tab is stale. ONE clean reload, guarded against loops.
	ensureUiVersionFresh(config);
}

/** Asset version bundled into THIS document's script URLs (e.g. 20261014-3). */
function currentUiAssetVersion() {
	const scripts = document.querySelectorAll('script[src], link[href]');
	const stamps = [];
	for (const node of scripts) {
		const stamp = /[?&]v=(\d{8}-\d+)\b/.exec(node.getAttribute('src') ?? node.getAttribute('href') ?? '');
		if (stamp) stamps.push(stamp[1]);
	}
	return stamps.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) ?? null;
}

/**
 * Stale-tab handshake: reload ONCE when the server's asset version is newer
 * than this document's. Session-guarded so a reload loop cannot form; if
 * the reloaded tab is still behind (intercepting cache), it degrades to a
 * visible banner with a manual Reload button instead of spinning forever.
 */
function ensureUiVersionFresh(config) {
	const serverVersion = config?.uiVersion;
	const localVersion = currentUiAssetVersion();
	if (!serverVersion) return; // server could not read a stamp — never reload
	if (localVersion && String(serverVersion) === String(localVersion)) return;
	if (sessionStorage.getItem('qase.ui.reload') === serverVersion) {
		renderStaleUiBanner(serverVersion);
		return;
	}
	try {
		sessionStorage.setItem('qase.ui.reload', String(serverVersion));
	} catch { /* private mode — the banner fallback covers it */ }
	console.warn(`[qase] stale client UI (have ${localVersion ?? '?'}), reloading for ${serverVersion}.`);
	window.location.reload();
}

/** Visible escape hatch when a reload did not (or cannot) refresh assets. */
function renderStaleUiBanner(serverVersion) {
	if (document.getElementById('stale-ui-banner')) return;
	const banner = document.createElement('div');
	banner.id = 'stale-ui-banner';
	banner.setAttribute('role', 'alert');
	const text = document.createElement('span');
	text.textContent = `This tab is running an older version of Qase (page has ${currentUiAssetVersion() ?? 'no version'}, latest is ${serverVersion}). If the page looks blank or broken, reload once.`;
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'btn btn-primary';
	button.textContent = 'Reload';
	button.onclick = () => {
		sessionStorage.removeItem('qase.ui.reload');
		window.location.reload();
	};
	banner.append(text, button);
	(document.body ?? document.documentElement).prepend(banner);
}

/**
 * Launcher gate: every run mode needs a working model endpoint. Returns true
 * when the platform model is configured; customers do not supply credentials.
 */
function ensureModelConfigured(contextLabel) {
	if (state.config?.ready) return true;
	toast('Qase’s model service is unavailable. Please try again later or contact support.', 'bad');
	if (contextLabel) console.debug(`[qase] ${contextLabel} blocked: model not configured.`);
	return false;
}

function fillSettings(config) {
	cfg.provider.replaceChildren(...config.providers.map(name => {
		const option = document.createElement('option');
		option.value = name;
		option.textContent = name === 'custom' ? 'custom (OpenAI-compatible endpoint)' : name === 'jev' ? 'JEV Decisions' : name;
		return option;
	}));
	cfg.provider.value = config.provider;
	cfg.baseUrl.value = config.baseUrl ?? '';
	fillModelOptions([], config.model ?? '');
	cfg.reasoning.value = config.reasoning ?? 'medium';
	cfg.maxTurns.value = config.maxTurns ?? 120;
	cfg.headless.checked = config.headless !== false;
	cfg.provider.disabled = config.modelLocked === true;
	cfg.model.disabled = config.modelLocked === true;
	cfg.modelCustom.disabled = config.modelLocked === true;
	cfg.baseUrl.disabled = config.modelLocked === true;
	cfg.key.disabled = config.modelLocked === true;
	cfg.reasoning.disabled = config.provider === 'jev';

	// The stored key is never sent to the browser; leaving the box empty keeps it.
	cfg.key.value = '';
	cfg.key.placeholder = config.hasApiKey ? `${config.apiKeyHint} — leave blank to keep` : 'sk-…';
	cfg.keyNote.textContent = config.hasApiKey
		? 'A key is already configured. Leave this blank to keep it, or enter a replacement.'
		: 'Enter the API key for your chosen provider. It is used by the server to contact that provider.';

	cfg.test.className = 'test-result';
	cfg.test.textContent = '';
	syncProviderFields();
}

function syncProviderFields() {
	const provider = cfg.provider.value;
	if (provider === 'jev') {
		cfg.baseUrlField.hidden = false;
		cfg.providerNote.textContent = 'JEV selects from observed browser actions and judges captured evidence. Reports use bounded host-authored templates; unsampled checks are identified as not tested.';
		return;
	}
	const required = BASE_URL_REQUIRED.has(provider);
	cfg.baseUrlField.hidden = !required && !BASE_URL_OPTIONAL.has(provider);
	// The custom gateway is provisioned by the server (key comes from env) —
	// no API key entry needed unless the user wants to override with their own.
	const managedKey = provider === 'custom' && state.config?.provider === 'custom' && state.config?.hasApiKey && state.config?.apiKeyFromEnv;
	cfg.keyField.hidden = false;
	cfg.keyNote.hidden = false;
	cfg.providerNote.textContent = required
		? (managedKey
			? 'A server-managed key is available. Keep it, or enter your own endpoint and key.'
			: 'Use an OpenAI-compatible gateway. Enter its API key, endpoint URL, and model ID.')
		: BASE_URL_OPTIONAL.has(provider)
			? 'Base URL is optional — leave it blank to use the provider default.'
			: 'This provider uses its own endpoint.';
}

function readSettings() {
	const patch = {
		model: selectedModelId(),
		reasoning: cfg.reasoning.value,
		maxTurns: Number(cfg.maxTurns.value),
		headless: cfg.headless.checked
	};
	return patch;
}

cfg.provider.onchange = syncProviderFields;
cfg.model.onchange = syncCustomModelField;

async function probeModelEndpoint({ announce = true } = {}) {
	if (announce) {
		cfg.test.className = 'test-result busy';
		cfg.test.textContent = 'Checking model availability…';
	}
	const requestedModel = selectedModelId();
	const result = await api('/config/test', {
		method: 'POST',
		body: JSON.stringify(readSettings())
	}).catch(error => ({ ok: false, error: error.message }));

	if (!result.ok) {
		if (announce) {
			cfg.test.className = 'test-result bad';
			cfg.test.textContent = 'Qase’s model service could not be reached. Try again shortly or contact your workspace administrator.';
		}
		return result;
	}
	fillModelOptions(result.models ?? [], requestedModel);
	cfg.test.className = 'test-result ok';
	cfg.test.textContent = result.completionVerified === false
		? result.message
		: result.matched === false
			? `${result.message} But "${requestedModel}" is not in the list — choose another model or keep it as a custom ID.`
			: result.message;
	return result;
}

async function openSettings() {
	const config = await api('/config');
	fillSettings(config);
	cfg.dialog.showModal();
	if (config.ready) void probeModelEndpoint({ announce: false });
}

let authRegisterMode = false;
let workspaceBooted = false;
const pageRouteNotice = $('page-route-notice');
const pageRouteMessage = $('page-route-message');
const pageRouteRetry = $('page-route-retry');

function setPageRouteNotice(message = '', { state: noticeState = 'loading', retry } = {}) {
	if (!pageRouteNotice || !pageRouteMessage || !pageRouteRetry) return;
	pageRouteMessage.textContent = message;
	pageRouteNotice.dataset.state = noticeState;
	pageRouteNotice.hidden = !message;
	pageRouteRetry.hidden = typeof retry !== 'function';
	pageRouteRetry.onclick = typeof retry === 'function' ? retry : null;
}

function focusPageHeading(node) {
	requestAnimationFrame(() => node?.focus({ preventScroll: true }));
}

function closePageDialog(dialog) {
	if (dialog?.open) dialog.close();
}

function renderResultsPageHeader() {
	const session = state.session;
	if (!session) return;
	const findings = session.findings?.length ?? 0;
	$('results-page-title').textContent = session.title || 'Test results';
	const displayStatus = runPresentationStatus(session);
	$('results-page-status').textContent = displayStatus === 'blocked'
		? 'Blocked'
		: displayStatus === 'partial' ? 'Completed with gaps' : session.status === 'done' ? 'Complete' : 'Results available';
	$('results-page-status').dataset.status = displayStatus;
	if (isQaEvidenceRun(session)) $('results-page-status').textContent = runPresentationLabel(session);
	$('results-page-findings').textContent = `${findings} finding${findings === 1 ? '' : 's'}`;
	if (isSqaComplianceRun(session) && session.report) {
		const verdict = session.report.verdict;
		$('results-page-status').textContent = session.report.verdictLabel ?? 'Assessment complete';
		$('results-page-status').dataset.status = verdict === 'non_compliant' ? 'failed' : verdict === 'no_gaps_found' ? 'done' : displayStatus;
		const counts = session.report.counts ?? {};
		$('results-page-findings').textContent = `${session.report.frameworks?.length ?? 0} standards · ${counts.fail ?? 0} failed · ${counts.partial ?? 0} partial · ${counts.pass ?? 0} passed`;
	}
	let target = '';
	try { target = session.targetUrl ? new URL(session.targetUrl).host : ''; } catch { target = session.targetUrl ?? ''; }
	$('results-page-target').textContent = target;
	$('results-page-target').hidden = !target;
	$('results-page-title').textContent = target || session.title || 'Test results';
	$('results-page-title').title = session.title || 'Test results';
	$('results-page-target').hidden = Boolean(target);
	const finished = new Date(session.report?.ts || session.completedAt || session.updatedAt || NaN);
	const date = $('results-page-date');
	date.hidden = Number.isNaN(finished.getTime());
	if (!date.hidden) {
		date.dateTime = finished.toISOString();
		date.textContent = finished.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	}
	const exported = $('results-page-export');
	exported.hidden = !session.report;
}

async function applyPageRoute(route) {
	if (!workspaceBooted || !el.authGate?.hidden) return;
	document.body.dataset.page = route.name;
	syncSidebarNav();
	const workspace = document.querySelector('.app');
	if (route.name === 'matrix-run' || route.name === 'exec-detail') { workspace?.setAttribute('inert', ''); workspace?.setAttribute('aria-hidden', 'true'); }
	else { workspace?.removeAttribute('inert'); workspace?.removeAttribute('aria-hidden'); }
	$('tab-report').textContent = route.name === 'results' ? 'Overview' : isFullReviewRun(state.session) ? 'Full review' : 'Report';
	document.body.dataset.pageLoading = 'true';
	document.querySelector('.app')?.setAttribute('aria-busy', 'true');
	if (route.name !== 'new-run') closePageDialog(qaUi.dialog);
	if (route.name !== 'account') closePageDialog(profileDialog);
	if (route.name !== 'matrix-run') closeQaMatrixRunDialog({ updateRoute: false });
	if (route.name !== 'matrix-run') runStartupView?.stop();
	if (route.name !== 'exec-detail') { $('exec-detail-page')?.setAttribute('hidden', ''); unifiedExecutionsPanel?.stop(); }
	if (route.name !== 'bugs' && state.bugsViewOpen) setBugsViewOpen(false);
		if (route.name !== 'review-queue' && state.reviewQueueOpen) setReviewQueueOpen(false);
		if (route.name !== 'dom-phases' && state.domPhasesViewOpen) setDomPhasesViewOpen(false);

	try {
		if (route.name === 'matrix-run') {
			setPageRouteNotice('Loading your queued test run…');
			void runStartupView?.load(route.runId);
			document.title = 'Starting your test — QASE';
			return;
		}
		if (route.name === 'exec-detail') {
			setPageRouteNotice('Loading unified execution…');
			document.title = 'Unified execution — Qase';
			const back = $('exec-detail-back');
			if (back && !back.dataset.wired) {
				back.dataset.wired = '1';
				back.onclick = () => void pageRouter.navigate({ name: 'runs' });
			}
			await showExecDetailPage(route.executionId);
			$('exec-detail-title')?.focus?.({ preventScroll: true });
			return;
		}
		if (route.name === 'new-run') {
			setPageRouteNotice('Preparing test setup…');
			showQaStartPage();
			document.title = 'Start testing — Qase';
			focusPageHeading($('qa-start-title'));
			return;
		}
		if (route.name === 'account') {
			setPageRouteNotice('Loading account settings…');
			await showAccountPage();
			document.title = 'My account — Qase';
			focusPageHeading($('profile-title'));
			return;
		}
		if (route.name === 'bugs') {
			setPageRouteNotice('Loading bug tracker…');
			setBugsViewOpen(true);
			document.title = 'Bug tracker — Qase';
			focusPageHeading($('bugs-title'));
			return;
		}
		if (route.name === 'review-queue') {
			setPageRouteNotice('Loading review queue…');
			setReviewQueueOpen(true);
			document.title = 'Finding review — Qase';
			focusPageHeading($('review-queue-title'));
			return;
		}
		if (route.name === 'dom-phases') {
			setPageRouteNotice('Loading DOM phases…');
			setDomPhasesViewOpen(true);
			document.title = 'DOM Phases — Qase';
			focusPageHeading($('dom-phases-title'));
			return;
		}
		if (route.name === 'run' || route.name === 'results') {
			setPageRouteNotice(route.name === 'results' ? 'Loading test results…' : 'Loading test run…');
			if (state.sessionId !== route.runId) await selectSession(route.runId, { updateRoute: false });
			if (isQaEvidenceRun(state.session)) $('tab-report').textContent = 'Results';
			if (route.name === 'results') {
				const resultTab = $(preferredResultTab(state.session, {
					sqaVisible: !$('tab-sqa').hidden, founderVisible: !$('tab-founder').hidden
				}));
				renderResultsPageHeader();
				state.stageCollapsePreferences.delete(route.runId);
				renderStageCollapse();
				activateDetailTab(resultTab);
				setWorkspaceView('results');
				focusPageHeading($('results-page-title'));
				document.title = `Results — ${state.session?.title ?? 'Qase'}`;
			} else {
				if (isQaEvidenceRun(state.session)) {
					// A finished run opens on its results summary; a live one on the plan.
					const finished = state.session?.report && !['running', 'awaiting_input'].includes(state.session?.status);
					activateDetailTab(finished ? $('tab-report') : $('tab-plan'));
					setWorkspaceView(matchMedia('(max-width: 720px)').matches && state.session?.status === 'running' && !state.session.pendingQuestion ? 'browser' : 'agent');
				} else if (isFullReviewRun(state.session)) {
					// A Full review has no browser of its own: its Report tab shows the three parts.
					$('tab-report').textContent = 'Full review';
					activateDetailTab($('tab-report'));
					setWorkspaceView('agent');
				} else if (matchMedia('(max-width: 720px)').matches && state.session?.status === 'running') setWorkspaceView('browser');
				else if (matchMedia('(max-width: 720px)').matches) setWorkspaceView('agent');
				else if (document.body.dataset.workspaceView === 'runs') setWorkspaceView('agent');
				focusPageHeading(el.chatTitle);
				document.title = `${state.session?.title ?? 'Test run'} — Qase`;
			}
			return;
		}

		const narrow = matchMedia('(max-width: 720px)').matches;
		setWorkspaceView(narrow && state.session?.status === 'running'
				? 'browser'
				: 'agent');
		document.title = 'Qase — autonomous QA agent';
		focusPageHeading(el.chatTitle);
	} catch (error) {
		const message = route.name === 'account'
			? 'Account settings could not be loaded.'
			: route.name === 'bugs'
				? 'The bug tracker could not be loaded.'
				: 'That test run could not be opened.';
		setPageRouteNotice(`${message} Try again or return to your runs.`, {
			state: 'error',
			retry: () => void applyPageRoute(route)
		});
		return;
	} finally {
		delete document.body.dataset.pageLoading;
		document.querySelector('.app')?.removeAttribute('aria-busy');
		if (pageRouteNotice?.dataset.state !== 'error') setPageRouteNotice();
	}
}

const pageRouter = createPageRouter({ onRoute: applyPageRoute });

document.addEventListener('click', event => {
	const jump = event.target.closest('[data-page-jump]');
	if (!jump) return;
	const target = document.getElementById(jump.dataset.pageJump);
	if (!target) return;
	if (target instanceof HTMLDetailsElement) target.open = true;
	const focusTarget = target instanceof HTMLDetailsElement
		? target.querySelector('summary')
		: target;
	target.scrollIntoView({
		behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
		block: 'start'
	});
	focusTarget?.focus({ preventScroll: true });
});

function renderAuthMode() {
	if (!el.authGate) return;
	if (el.authNotice) el.authNotice.hidden = true;
	const register = authRegisterMode;
	if (el.authTitle) el.authTitle.textContent = register ? 'Create your account.' : 'Welcome back.';
	if (el.authCopy) el.authCopy.textContent = register
		? 'A dedicated space for your test runs, findings, and context.'
		: 'Sign in to pick up where you left off.';
	const passwordHint = $('auth-password-hint');
	if (passwordHint) passwordHint.hidden = !register;
	const switchContext = $('auth-switch-context');
	if (switchContext) switchContext.textContent = register ? 'Already have an account?' : 'New to QASE?';
	if (el.authDisplay) { el.authDisplay.hidden = !register; el.authDisplay.required = register; }
	if (el.authDisplayLabel) el.authDisplayLabel.hidden = !register;
	// Invite code field: only meaningful when this instance is in pilot
	// (invite-only) mode — surfaced when the server says so.
	if (el.authInvite) el.authInvite.hidden = !(register && state.pilotMode);
	if (el.authInviteLabel) el.authInviteLabel.hidden = !(register && state.pilotMode);
	if (el.authInvite && !state.pilotMode) { el.authInvite.required = false; }
	if (el.authPassword) {
		el.authPassword.autocomplete = register ? 'new-password' : 'current-password';
		el.authPassword.minLength = register ? 8 : 1;
		if (register) el.authPassword.setAttribute('aria-describedby', 'auth-password-hint');
		else el.authPassword.removeAttribute('aria-describedby');
	}
	if (el.authSubmit) el.authSubmit.textContent = register ? 'Create account' : 'Sign in';
	if (el.authSwitch) el.authSwitch.textContent = register ? 'Sign in' : 'Create an account';
	// Forgot-password entry point lives on the login card only.
	if (el.authForgotSwitch) el.authForgotSwitch.hidden = register;
}

function showAuthGate() {
	if (!el.authGate) return;
	el.authGate.hidden = false;
	document.querySelector('.app').inert = true;
	document.querySelector('.app').setAttribute('aria-hidden', 'true');
	// Restore the plain sign-in card (forgot/reset panels stay hidden).
	showAuthCard('signin');
	el.authEmail?.focus({ preventScroll: true });
}

function hideAuthGate() {
	if (el.authGate) el.authGate.hidden = true;
	for (const node of document.querySelectorAll('.app, .skip-link, #settings, #environments, #toasts')) { node.inert = false; node.removeAttribute('aria-hidden'); }
}

el.authSwitch?.addEventListener('click', () => {
	authRegisterMode = !authRegisterMode;
	if (el.authError) el.authError.hidden = true;
	renderAuthMode();
	el.authPassword?.focus();
});

el.authForm?.addEventListener('submit', async event => {
	event.preventDefault();
	if (!el.authEmail || !el.authPassword || !el.authSubmit) return;
	if (el.authError) el.authError.hidden = true;
	el.authSubmit.disabled = true;
	el.authSubmit.textContent = authRegisterMode ? 'Creating account…' : 'Signing in…';
	el.authSwitch.disabled = true;
	if (el.authForgotSwitch) el.authForgotSwitch.disabled = true;
	el.authForm.setAttribute('aria-busy', 'true');
	try {
		state.user = await api(authRegisterMode ? '/auth/register' : '/auth/login', {
			method: 'POST',
			body: JSON.stringify({
				email: el.authEmail.value.trim(),
				password: el.authPassword.value,
				displayName: el.authDisplay?.value.trim(),
				inviteCode: el.authInvite && !el.authInvite.hidden ? el.authInvite.value.trim() : undefined
			})
		});
		el.authPassword.value = '';
		hideAuthGate();
		await bootWorkspace();
	} catch (error) {
		if (el.authError) {
			el.authError.textContent = error instanceof Error ? error.message : String(error);
			el.authError.hidden = false;
		}
	} finally {
		el.authSubmit.disabled = false;
		el.authSubmit.textContent = authRegisterMode ? 'Create account' : 'Sign in';
		el.authSwitch.disabled = false;
		if (el.authForgotSwitch) el.authForgotSwitch.disabled = false;
		el.authForm.removeAttribute('aria-busy');
	}
});

// ── Forgot / reset password (ticket #15673) ─────────────────────────
// The four cards (sign-in, forgot, OTP, reset) swap inside the same auth gate.
// Flow: email → 6-digit email OTP → new password (min 8 chars).
let resetAuthorization; // short-lived single-use authorization from OTP verification
let resetEmail;        // email the OTP was requested for (kept for resend)

function showAuthCard(which) {
	el.authGate?.setAttribute('aria-labelledby', ({ signin: 'auth-title', forgot: 'forgot-title', recover: 'recover-title', otp: 'otp-title', reset: 'reset-title' })[which] ?? 'auth-title');
	if (el.forgotPanel) el.forgotPanel.hidden = which !== 'forgot';
	if (el.otpPanel) el.otpPanel.hidden = which !== 'otp';
	if (el.resetPanel) el.resetPanel.hidden = which !== 'reset';
	if (el.recoverPanel) el.recoverPanel.hidden = which !== 'recover';
	const signInPanel = document.querySelector('.auth-panel:not(#forgot-panel):not(#otp-panel):not(#reset-panel):not(#recover-panel)');
	if (signInPanel) signInPanel.hidden = which !== 'signin';
	if (which === 'signin') { authRegisterMode = false; renderAuthMode(); }
	if (el.authGate) el.authGate.hidden = false;
	document.querySelector('.app').inert = true;
	document.querySelector('.app').setAttribute('aria-hidden', 'true');
}

el.authForgotSwitch?.addEventListener('click', () => {
	showAuthCard('recover');
	if (el.recoverError) el.recoverError.hidden = true;
	if (el.recoverNotice) el.recoverNotice.hidden = true;
	if (el.recoverEmail) el.recoverEmail.value = el.authEmail?.value.trim() || '';
	if (el.recoverCode) el.recoverCode.value = '';
	(el.recoverEmail?.value ? el.recoverCode : el.recoverEmail)?.focus();
});
// Recovery-code card (#15727): email + one unused code → new password.
// Verifying the code yields the SAME short-lived single-use reset
// authorization the email-OTP flow issues, so the existing #reset-panel
// completes the journey unchanged.
el.recoverBack?.addEventListener('click', () => {
	showAuthCard('signin');
	el.authEmail?.focus();
});
el.forgotRecoverLink?.addEventListener('click', () => {
	showAuthCard('recover');
	if (el.recoverError) el.recoverError.hidden = true;
	if (el.recoverNotice) el.recoverNotice.hidden = true;
	el.recoverEmail?.focus();
});
el.recoverForm?.addEventListener('submit', async event => {
	event.preventDefault();
	if (!el.recoverEmail || !el.recoverCode || !el.recoverSubmit) return;
	if (el.recoverError) el.recoverError.hidden = true;
	if (el.recoverNotice) el.recoverNotice.hidden = true;
	const email = el.recoverEmail.value.trim();
	const code = el.recoverCode.value.trim();
	if (!/^[A-Za-z0-9]{12}$|^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/.test(code)) {
		if (el.recoverError) { el.recoverError.textContent = 'Enter a recovery code in the format XXXX-XXXX-XXXX.'; el.recoverError.hidden = false; }
		return;
	}
	el.recoverSubmit.disabled = true;
	el.recoverForm.setAttribute('aria-busy', 'true');
	try {
		const result = await api('/auth/recover', {
			method: 'POST',
			body: JSON.stringify({ email, code })
		});
		resetAuthorization = result?.authorization;
		if (!resetAuthorization) throw new Error('This recovery code is invalid or has expired.');
		el.recoverCode.value = '';
		showAuthCard('reset');
		if (el.resetError) el.resetError.hidden = true;
		if (el.resetNotice) el.resetNotice.hidden = true;
		el.resetPassword?.focus();
	} catch (error) {
		if (el.recoverError) {
			el.recoverError.textContent = error instanceof Error ? error.message : String(error);
			el.recoverError.hidden = false;
		}
	} finally {
		el.recoverSubmit.disabled = false;
		el.recoverForm.removeAttribute('aria-busy');
	}
});
el.forgotBack?.addEventListener('click', () => {
	showAuthCard('signin');
	el.authEmail?.focus();
});
el.otpBack?.addEventListener('click', () => {
	showAuthCard('signin');
	el.authEmail?.focus();
});
el.resetBack?.addEventListener('click', () => {
	showAuthCard('signin');
	el.authEmail?.focus();
});

async function requestCode() {
	if (!el.forgotEmail || !el.forgotSubmit) return false;
	if (el.forgotError) el.forgotError.hidden = true;
	el.forgotSubmit.disabled = true;
	el.forgotForm.setAttribute('aria-busy', 'true');
	try {
		resetEmail = el.forgotEmail.value.trim();
		const result = await api('/auth/forgot-password', {
			method: 'POST',
			body: JSON.stringify({ email: resetEmail })
		});
		// Same neutral message whether or not the account exists.
		if (el.forgotNotice) {
			el.forgotNotice.textContent = result?.message ?? 'If an account exists for that email, a reset code has been sent.';
			el.forgotNotice.hidden = false;
		}
		showAuthCard('otp');
		if (el.otpError) el.otpError.hidden = true;
		if (el.otpNotice) el.otpNotice.hidden = true;
		el.otpInput?.focus();
		return true;
	} catch (error) {
		if (el.forgotError) {
			el.forgotError.textContent = error instanceof Error ? error.message : String(error);
			el.forgotError.hidden = false;
		}
		return false;
	} finally {
		el.forgotSubmit.disabled = false;
		el.forgotForm.removeAttribute('aria-busy');
	}
}

el.forgotForm?.addEventListener('submit', async event => {
	event.preventDefault();
	await requestCode();
});

el.otpResend?.addEventListener('click', () => {
	// Resend from the OTP card: reuse the email step's request path.
	showAuthCard('forgot');
	if (el.forgotNotice) { el.forgotNotice.hidden = true; }
	el.forgotEmail?.focus();
});

el.otpForm?.addEventListener('submit', async event => {
	event.preventDefault();
	if (!el.otpInput || !el.otpSubmit) return;
	if (el.otpError) el.otpError.hidden = true;
	const otp = el.otpInput.value.trim();
	if (!/^[0-9]{6}$/.test(otp)) {
		if (el.otpError) { el.otpError.textContent = 'Enter the 6-digit code from your email.'; el.otpError.hidden = false; }
		return;
	}
	el.otpSubmit.disabled = true;
	el.otpForm.setAttribute('aria-busy', 'true');
	try {
		const result = await api('/auth/verify-reset-otp', {
			method: 'POST',
			body: JSON.stringify({ email: resetEmail, otp })
		});
		resetAuthorization = result?.authorization;
		if (!resetAuthorization) throw new Error('Verification failed. Request a new code.');
		el.otpInput.value = '';
		showAuthCard('reset');
		if (el.resetError) el.resetError.hidden = true;
		if (el.resetNotice) el.resetNotice.hidden = true;
		el.resetPassword?.focus();
	} catch (error) {
		if (el.otpError) {
			el.otpError.textContent = error instanceof Error ? error.message : String(error);
			el.otpError.hidden = false;
		}
	} finally {
		el.otpSubmit.disabled = false;
		el.otpForm.removeAttribute('aria-busy');
	}
});

el.resetForm?.addEventListener('submit', async event => {
	event.preventDefault();
	if (!el.resetPassword || !el.resetConfirm || !el.resetSubmit) return;
	if (el.resetError) el.resetError.hidden = true;
	if (el.resetNotice) el.resetNotice.hidden = true;
	// Inline validation before any network call.
	if (el.resetPassword.value !== el.resetConfirm.value) {
		if (el.resetError) { el.resetError.textContent = 'Passwords do not match.'; el.resetError.hidden = false; }
		return;
	}
	if (!resetAuthorization) {
		if (el.resetError) { el.resetError.textContent = 'This reset session is invalid or has expired. Start again.'; el.resetError.hidden = false; }
		return;
	}
	el.resetSubmit.disabled = true;
	el.resetForm.setAttribute('aria-busy', 'true');
	try {
		const result = await api('/auth/reset-password', {
			method: 'POST',
			body: JSON.stringify({ authorization: resetAuthorization, password: el.resetPassword.value })
		});
		if (el.resetNotice) {
			el.resetNotice.textContent = result?.message ?? 'Password updated. You can now sign in.';
			el.resetNotice.hidden = false;
		}
		el.resetPassword.value = '';
		el.resetConfirm.value = '';
		// The authorization is single-use; drop it and return to sign-in.
		resetAuthorization = undefined;
		showAuthCard('signin');
		if (el.authNotice) {
			el.authNotice.textContent = result?.message ?? 'Password updated. Sign in with your new password.';
			el.authNotice.hidden = false;
		}
		el.authEmail?.focus();
	} catch (error) {
		if (el.resetError) {
			el.resetError.textContent = error instanceof Error ? error.message : String(error);
			el.resetError.hidden = false;
		}
	} finally {
		el.resetSubmit.disabled = false;
		el.resetForm.removeAttribute('aria-busy');
	}
});

// Merge note (807bd76 regression): the legacy #open-settings button was
// removed by DEV's sidebar footer redesign (#15651). Binding onclick on the
// null element threw during module evaluation and silently killed EVERY
// handler below this line — no nav, no dialogs, no sign-in. Settings is now
// reached via #sidebar-open-settings below; keep a guard in case the old
// button ever returns.
document.getElementById('open-settings')?.addEventListener('click', openSettings);

// Sidebar footer (#15651): Settings / Account / Sign out. Account uses the
// route-backed account page (merged from origin/DEV) so URL + dialog stay in sync.
const openSettingsButton = $('sidebar-open-settings');
if (openSettingsButton) openSettingsButton.onclick = () => void openSettings();
const openProfileButton = $('sidebar-open-profile');
if (openProfileButton) openProfileButton.onclick = () => void pageRouter.navigate({ name: 'account' });
const sidebarSignOut = $('sidebar-sign-out');
sidebarSignOut?.addEventListener('click', async () => {
	sidebarSignOut.disabled = true;
	try {
		await api('/auth/logout', { method: 'POST' });
		state.stream?.close();
		localStorage.removeItem('qase.session');
		window.location.reload();
	} catch (error) {
		fail(error);
		sidebarSignOut.disabled = false;
	}
});

const openDeviceMatrixButton = $('open-device-matrix');

const envUi = {
	dialog: $('environments'),
	close: $('env-close'),
	filters: {
		platform: $('env-filter-platform'),
		osVersion: $('env-filter-osversion'),
		browser: $('env-filter-browser'),
		browserVersion: $('env-filter-browserversion'),
		active: $('env-filter-active'),
		search: $('env-filter-search')
	},
	summary: $('env-summary'),
	tbody: $('env-tbody'),
	detail: $('env-detail'),
	availabilityBody: $('env-availability-body')
};

function fillEnvFilterOptions(select, values) {
	if (!select) return;
	const current = select.value;
	select.innerHTML = '';
	const all = document.createElement('option');
	all.value = '';
	all.textContent = 'All';
	select.append(all);
	for (const value of values) {
		const option = document.createElement('option');
		option.value = String(value);
		option.textContent = String(value);
		select.append(option);
	}
	if ([...select.options].some(option => option.value === current)) select.value = current;
}

function envActiveQuery() {
	const filters = {};
	for (const [key, select] of Object.entries(envUi.filters)) {
		if (!select || !select.value) continue;
		filters[key === 'osVersion' ? 'osVersion' : key === 'browserVersion' ? 'browserVersion' : key] = select.value;
	}
	return filters;
}

async function refreshEnvTable() {
	if (!envUi.tbody) return;
	const filters = envActiveQuery();
	const params = new URLSearchParams(filters);
	params.set('limit', '300');
	const payload = await api(`/environments?${params.toString()}`).catch(() => ({ total: 0, environments: [] }));
	const rows = payload.environments ?? [];
	envUi.tbody.innerHTML = '';
	for (const env of rows) {
		const tr = document.createElement('tr');
		tr.dataset.envId = env.envId;
		tr.className = env.active ? '' : 'env-inactive';
		const cells = [
			env.envId,
			env.device,
			`${env.os} ${env.osVersion}`,
			env.browser,
			env.browserVersion,
			env.deviceType,
			env.executionProvider === 'browserstack' ? 'Remote runtime' : env.executionProvider,
			env.active ? 'active' : 'inactive'
		];
		for (const [index, text] of cells.entries()) {
			const td = document.createElement('td');
			td.textContent = String(text);
			if (index === 7) td.dataset.state = env.active ? 'active' : 'inactive';
			tr.append(td);
		}
		tr.title = `${env.screenSize}${env.isRealDevice ? ' · real device' : ' · desktop VM'} — click to inspect capabilities`;
		tr.onclick = () => {
			envUi.detail.textContent = `${env.envId} → ${JSON.stringify(env.browserstackCapabilities ?? env.runtimeCapabilities ?? null)}${env.active ? '' : ' (INACTIVE — not selectable for new runs)'}`;
		};
		envUi.tbody.append(tr);
	}
	envUi.summary.textContent = `${payload.total} environment${payload.total === 1 ? '' : 's'} match the current filters (showing first ${rows.length}).`;
}

async function refreshEnvFacets() {
	const payload = await api(`/environments/facets?${new URLSearchParams(envActiveQuery()).toString()}`).catch(() => null);
	if (!payload) return;
	fillEnvFilterOptions(envUi.filters.platform, payload.platform.map(entry => entry.value));
	fillEnvFilterOptions(envUi.filters.osVersion, payload.osVersion.map(entry => entry.value).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })));
	fillEnvFilterOptions(envUi.filters.browser, payload.browser.map(entry => entry.value));
	fillEnvFilterOptions(envUi.filters.browserVersion, payload.browserVersion.map(entry => entry.value).sort((a, b) => Number(b) - Number(a)));
}

async function openEnvironments() {
	if (!envUi.dialog) return;
	if (!envUi.dialog.open) envUi.dialog.showModal();
	await Promise.all([refreshEnvFacets(), refreshEnvTable()]);
	if (envUi.availabilityBody && !envUi.availabilityBody.dataset.filled) {
		const report = await api('/environments/availability').catch(() => []);
		envUi.availabilityBody.innerHTML = '';
		for (const entry of report) {
			const p = document.createElement('p');
			const strong = document.createElement('strong');
			strong.textContent = entry.platformLabel;
			p.append(strong, ` — available: ${entry.available.join(', ') || 'none'}.`);
			if (entry.unavailable.length) {
				const ul = document.createElement('ul');
				for (const { browser, reason } of entry.unavailable) {
					const li = document.createElement('li');
					li.textContent = `${browser}: ${reason}`;
					ul.append(li);
				}
				p.append(ul);
			}
			envUi.availabilityBody.append(p);
		}
		envUi.availabilityBody.dataset.filled = '1';
	}
}

if (envUi.dialog) {
	envUi.close.onclick = () => envUi.dialog.close();
	for (const select of Object.values(envUi.filters)) {
		select?.addEventListener('change', () => {
			void refreshEnvFacets();
			void refreshEnvTable();
		});
	}
	envUi.filters.search?.addEventListener('input', () => {
		clearTimeout(envUi.filters.search._timer);
		envUi.filters.search._timer = setTimeout(() => void refreshEnvTable(), 250);
	});
}
	const openEnvironmentsButton = $('nav-environments');
	if (openEnvironmentsButton) openEnvironmentsButton.onclick = openEnvironments;

/* ── Sidebar workspace nav (UX U2) ─────────────────────────────── */
const sidebarNav = [
	['nav-analytics', () => analyticsView?.open()]
];
for (const [id, opener] of sidebarNav) {
	const btn = $(id);
	if (btn) btn.onclick = () => opener();
}

/* ── Device & Environment Matrix (Phase 3) ────────────────────── */
const deviceMatrix = $('device-matrix') ? createDeviceMatrixView({
	api,
	toast,
	fail,
	onRunEnvironment: (env) => startEnvironmentRun(env),
	onOpenRun: (runId) => selectSession(runId),
	elements: {
		dialog: $('device-matrix'),
		navButton: $('nav-device-matrix'),
		tabs: [...document.querySelectorAll('#device-matrix [data-dm-tab]')],
		browseList: $('dm-browse-list'),
		browseSearch: $('dm-browse-search'),
		browseCategory: $('dm-browse-category'),
		builderDevices: $('dm-builder-devices'),
		builderOs: $('dm-builder-os'),
		builderBrowsers: $('dm-builder-browsers'),
		builderPreview: $('dm-builder-preview'),
		builderCreate: $('dm-builder-create'),
		envTbody: $('dm-env-tbody'),
		envSummary: $('dm-env-summary'),
		envFilterPlatform: $('dm-env-platform'),
		envFilterBrowser: $('dm-env-browser'),
		envFilterActive: $('dm-env-active'),
		envFilterSearch: $('dm-env-search'),
		envPrev: $('dm-env-prev'),
		envNext: $('dm-env-next'),
		envEditor: $('dm-env-editor'),
		catalogForms: $('dm-catalog-forms'),
		coverageMetrics: $('dm-coverage-metrics'),
		coverageHead: $('dm-coverage-head'),
		coverageTbody: $('dm-coverage-tbody'),
		coverageDetail: $('dm-coverage-detail'),
		facetSummary: $('dm-facet-summary')
	}
}) : null;

openDeviceMatrixButton?.addEventListener('click', () => deviceMatrix?.open());

/* ── Test cases (Phase 4) ───────────────────────────────────────── */
async function startRunForTestCase(testCase) {
	if (!qaUi.dialog.open) await openQaStart();
	// DX Phase 3: assigned-env prefill goes through the ONE picker's data, not
	// a disabled select. If the current selection isn't assigned to the case,
	// switch to the first assigned environment (still one source of truth).
	const assigned = testCase.environmentIds ?? [];
	if (assigned.length) {
		const current = activeTestEnvStore?.get?.();
		if (!current || !assigned.includes(current.envId)) {
			const env = (devicePicker?.state?.environments ?? []).find((e) => assigned.includes(e.envId));
			if (env) {
				activeTestEnvStore.setSelection(env);
				if (devicePicker) devicePicker.state.selectedDevice = env.device;
				renderAllTestOnBlocks();
				deviceDrawer?.paintChip?.();
			}
		}
	}
	qaUi._testCaseId = testCase.caseNumber;
	qaUi._testCaseSnapshot = testCase;
	$('qa-selected-case').textContent = testCase.caseNumber + ' · ' + testCase.title;
	const pilot = PLAYER_PILOT_CASES.find(item => testCase.tags?.includes(playerPilotTag(item)));
	const caseChecks = selectsBusinessOutcomeCase(testCase) ? ['forms'] : pilot?.checks;
	if (caseChecks) {
		$('qa-goal').value = '';
		qaGoalDraft = undefined;
		for (const input of qaSelectableInputs()) input.checked = caseChecks.includes(input.value);
		for (const input of qaUi.scopeOptions.querySelectorAll('.qa-scope')) input.checked = caseChecks.includes(input.value);
		refreshQaSelection();
	}
	if (testCase.generation) { qaUi.targetUrl.value = testCase.sourceUrl; syncQaSubmitState(); }
	el.composerInput.placeholder = `Run ${testCase.caseNumber} — ${testCase.title}`;
}

function createQaRunWithCase({ targetUrl, device, deviceLandscape, environmentId, testCaseId }) {
	if (!testCaseId) return createQaRun({ targetUrl, device, deviceLandscape, environmentId });
	return api('/sessions', { method: 'POST', body: JSON.stringify({
		device, deviceLandscape, ...(environmentId ? { environmentId } : {}), testCaseId
	}) }).then(async (session) => {
		await selectSession(session.id);
		if (targetUrl) {
			await api(`/sessions/${session.id}/message`, { method: 'POST', body: JSON.stringify({ text: targetUrl }) }).catch(fail);
		}
		return session;
	});
}

const quickRunState = { testCase: null };

const workflow = {
	lastRunByCase,
	caseStatus,
	platformsOf,
	caseEnvLines,
	oneClickRun(testCase) {
		if (testCase.generation || playerPilotTags(testCase).length || selectsBusinessOutcomeCase(testCase)) {
			$('test-cases')?.close();
			return startRunForTestCase(testCase);
		}
		const assigned = testCase.environmentIds ?? [];
		if (!assigned.length) {
			// Zero assigned environments → current device emulation with a note.
			openRunTarget(testCase);
			return;
		}
		if (assigned.length === 1) {
			// One-click: no configuration steps.
			void launchPairs([{ testCase, envId: assigned[0] }], `${testCase.caseNumber}: `);
			return;
		}
		openRunTarget(testCase);
	}
};

const testCaseView = $('test-cases') ? createTestCaseView({
	api, toast, fail,
	onStartRun: startRunForTestCase,
	onOpenRun: (runId) => { void selectSession(runId).catch(fail); },
	workflow,
	elements: {
		dialog: $('test-cases'),
		navButton: $('nav-test-cases'),
		list: $('tc-tbody'),
		search: $('tc-search'),
		source: $('tc-source'),
		form: $('tc-form'),
		formTitle: $('tc-title'),
		formDescription: $('tc-description'),
		formExpected: $('tc-expected'),
		formSteps: $('tc-steps'),
		formTags: $('tc-tags'),
		deviceChips: $('tc-device-chips'),
		addDeviceBtn: $('tc-add-device'),
		submitBtn: $('tc-submit'),
		formCancel: $('tc-cancel'),
		closeButton: $('tc-close'),
		editorSummary: $('tc-summary')
	}
}) : null;

const bulkRunView = $('bulk-run') ? createBulkRunView({
	api, toast, fail,
	onLaunch: (pairs, label) => launchPairs(pairs, label),
	elements: {
		dialog: $('bulk-run'),
		navButton: $('nav-bulk-runs'),
		close: $('bulk-close'),
		what: $('bulk-what'),
		casesField: $('bulk-cases-field'),
		caseList: $('bulk-case-list'),
		casesCount: $('bulk-cases-count'),
		casesAll: $('bulk-cases-all'),
		casesNone: $('bulk-cases-none'),
		where: $('bulk-where'),
		deviceChips: $('bulk-device-chips'),
		addDeviceBtn: $('bulk-add-device'),
		preview: $('bulk-preview'),
		availabilityEl: $('bulk-availability'),
		launchBtn: $('bulk-launch'),
		result: $('bulk-result'),
		steps: [...document.querySelectorAll('#bulk-run [data-bulk-step]')]
	}
}) : null;
if (bulkRunView) {
	bulkRunView.setWizardFilter((mode) => filterCasesForWizard(bulkRunView.state.cases, mode, bulkRunView.state.lastRuns));
	bulkRunView.setLastRunIndex(lastRunByCase);
	// Phase D6 (#13782): step-3 availability rows read the runtime board.
	bulkRunView.setRuntimeBoardFetch(fetchRuntimeBoard);
}

/* ── Analytics dashboard (UX U5) ────────────────────────────────── */
const analyticsView = $('analytics') ? createAnalyticsView({
	api,
	fail,
	elements: {
		dialog: $('analytics'),
		navButton: $('nav-analytics'),
		closeButton: $('analytics-close'),
		body: $('analytics-body'),
		refreshButton: $('analytics-refresh')
	}
}) : null;

/* ── QA matrix run results board (#14942 Phase 4) ──────────────────── */

const runStartupView = $('run-startup-page') ? createRunStartupView({
	container: $('run-startup-page'),
	api: (path, options) => apiWithTimeout(path, 15000, options),
	openSession: sessionId => void pageRouter.navigate({ name: 'run', runId: sessionId }, { replace: true }).catch(fail),
	back: () => void pageRouter.navigate({ name: 'runs' }),
	details: openQaMatrixRunDialog
}) : null;

/* ── DAE F14 (#24694): Unified executions panel (list + detail + SSE) ── */

const unifiedExecutionsPanel = $('exec-detail-page') ? createUnifiedExecutionsPanel({
	api: (path, options) => apiWithTimeout(path, 20000, options),
	container: $('exec-detail-body'),
	openChildRun: runId => void pageRouter.navigate({ name: 'run', runId }, { replace: true }).catch(fail),
	onExecutionsLoaded: () => {}
}) : null;

async function showExecDetailPage(executionId) {
	$('exec-detail-page').hidden = false;
	$('exec-detail-title').textContent = 'Unified execution';
	try {
		await unifiedExecutionsPanel?.openDetail(executionId);
	} finally {
		$('exec-detail-page').hidden = false;
	}
}

const qaMatrixResultsView = $('qa-matrix-run-dialog') ? createQaMatrixResultsView({
	container: $('qa-matrix-run-body'),
	api,
	selectSession: async (sessionId) => {
		closeQaMatrixRunDialog({ updateRoute: false });
		await selectSession(sessionId).catch(fail);
	},
	toast,
	onRunFinished: () => {},
	onRunUpdated: run => {
		const route = pageRouter.current();
		if (route.name !== 'matrix-run' || route.runId !== run.id) return;
		const sessionId = firstMatrixSessionId(run);
		// The startup page owns automatic handoff. This is an explicit diagnostics view.
	}
}) : null;

/** Open the results board for a QA matrix run (live updates until terminal). */
function openQaMatrixRunDialog(matrixRunId) {
	const dialog = $('qa-matrix-run-dialog');
	if (!dialog || !qaMatrixResultsView || !matrixRunId) return;
	if (!dialog.open) dialog.showModal();
	void qaMatrixResultsView.load(matrixRunId);
}

function closeQaMatrixRunDialog({ updateRoute = false } = {}) {
	const dialog = $('qa-matrix-run-dialog');
	if (dialog?.open) dialog.close();
	qaMatrixResultsView?.stop();
	if (updateRoute && pageRouter.current().name === 'matrix-run') void pageRouter.navigate({ name: 'runs' }, { replace: true });
}

if ($('qa-matrix-run-close')) {
	$('qa-matrix-run-close').onclick = closeQaMatrixRunDialog;
}
$('qa-matrix-run-dialog')?.addEventListener('cancel', event => {
	event.preventDefault();
	closeQaMatrixRunDialog();
});
// The view renders its own Cancel-run button (it knows live run status).

/* ── Phase 11: run-target dialog + quick actions + presets ────────── */

const runTarget = $('run-target') ? {
	dialog: $('run-target'),
	close: $('rt-close'),
	cancel: $('rt-cancel'),
	runBtn: $('rt-run'),
	envsField: $('rt-envs-field'),
	error: $('rt-error'),
	sub: $('run-target-sub')
} : null;

/** Run-target dialog chip list (DX Phase 4) — same picker, add-mode. */
const runTargetDevices = $('run-target') ? createDeviceChipList({
	container: $('rt-device-chips'),
	addBtn: $('rt-add-device'),
	environmentsById: (id) => (testCaseView?.state.environmentsById ?? new Map()).get(id),
	onChange: () => {}
}) : null;


async function defaultEnvironmentId() {
	return localStorage.getItem('qase.environmentId') || '';
}

async function launchPairs(pairs, sourceLabel = '') {
	let created = 0;
	const failures = [];
	const sessionIds = [];
	const testCaseTitles = {};
	for (const { testCase, envId } of pairs) {
		try {
			const session = await createQaRunWithCase({ testCaseId: testCase.caseNumber, environmentId: envId });
			created += 1;
			if (session?.id) {
				sessionIds.push(session.id);
				testCaseTitles[session.id] = `${testCase.caseNumber} ${testCase.title ?? ''}`.trim();
			}
		} catch (error) {
			failures.push(`${testCase.caseNumber} @ ${envId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (batchTracker && sessionIds.length) {
		batchTracker.track(recordBatch({ label: sourceLabel.trim() || 'Bulk run', sessionIds, testCaseTitles }));
	}
	toast(
		created && !failures.length
			? `${sourceLabel}${created} run${created === 1 ? '' : 's'} launched.`
			: failures.length ? `${created} launched, ${failures.length} failed.` : 'Nothing launched.',
		failures.length ? 'bad' : ''
	);
	return { created, failures };
}

function openRunTarget(testCase) {
	if (!runTarget) return;
	quickRunState.testCase = testCase;
	runTarget.error.hidden = true;
	runTarget.error.textContent = '';
	const assigned = testCase.environmentIds ?? [];
	if (runTarget.sub) {
		runTarget.sub.textContent = assigned.length
			? `${assigned.length} device${assigned.length === 1 ? '' : 's'} assigned to this test.`
			: 'This test has no assigned devices — it will run on the current device emulation.';
	}
	runTargetDevices?.set(assigned);
	runTarget.envsField.hidden = true;
	for (const radio of runTarget.dialog.querySelectorAll('input[name="rt-choice"]')) radio.checked = radio.value === 'current';
	runTarget.dialog.querySelectorAll('input[name="rt-choice"]').forEach((radio) => {
		radio.onchange = () => { if (runTarget.envsField) runTarget.envsField.hidden = radio.value !== 'choose' || !radio.checked; };
	});
	if (!runTarget.dialog.open) runTarget.dialog.showModal();
}

async function submitRunTarget() {
	if (!runTarget || !quickRunState.testCase) return;
	const choice = runTarget.dialog.querySelector('input[name="rt-choice"]:checked')?.value ?? 'current';
	const testCase = quickRunState.testCase;
	const pairs = resolveRunPairs([testCase], choice, {
		defaultEnvId: await defaultEnvironmentId(),
		chosenEnvIds: runTargetDevices?.ids ?? []
	});
	runTarget.error.hidden = true;
	if (!pairs.length) {
		if (choice === 'current' && !(await defaultEnvironmentId())) {
			runTarget.error.hidden = false;
			runTarget.error.textContent = 'No current device chosen — open the device panel and pick one, or choose "All selected devices".';
			return;
		}
		runTarget.error.hidden = false;
		runTarget.error.textContent = 'Pick at least one device to run on.';
		return;
	}
	runTarget.dialog.close();
	await launchPairs(pairs, `${testCase.caseNumber}: `);
}


async function loadSessionsForFilters() {
	const sessions = await api('/sessions');
	return sessions.filter(run => !run.mode || run.mode === 'qa');
}

async function runAllTests() {
	if (!bulkRunView) return;
	const sessions = await loadSessionsForFilters();
	bulkRunView.state.lastRuns = lastRunByCase(sessions);
	bulkRunView.state.cases = (await api('/test-cases').then((p) => p.testCases ?? []).catch(() => []));
	const pairs = resolveRunPairs(bulkRunView.state.cases, 'all');
	if (!pairs.length) {
		toast('No test cases with assigned environments yet — create one first.');
		return;
	}
	await launchPairs(pairs, 'Run all: ');
}

async function runFailedTests() {
	const sessions = await loadSessionsForFilters();
	const lastRuns = lastRunByCase(sessions);
	const cases = (await api('/test-cases').then((p) => p.testCases ?? []).catch(() => []));
	const failed = filterCasesForWizard(cases, 'failed', lastRuns);
	if (!failed.length) {
		toast('No failed runs to re-run — nice and green.');
		return;
	}
	await launchPairs(resolveRunPairs(failed, 'all'), 'Re-run failed: ');
}

async function createBugReport() {
	const sessions = await loadSessionsForFilters();
	const failed = sessions
		.filter((s) => s.mode !== 'sqa' && s.mode !== 'founder' && Array.isArray(s.findings) && s.findings.length)
		.sort((a, b) => (Date.parse(b.updatedAt ?? b.createdAt ?? '') || 0) - (Date.parse(a.updatedAt ?? a.createdAt ?? '') || 0));
	if (!failed.length) {
		toast('No findings recorded yet — nothing to report.');
		return;
	}
	const session = failed[0];
	const env = session.environmentSnapshot
		?? (session.environmentId ? (await api(`/environments/${encodeURIComponent(session.environmentId)}`).catch(() => null)) : null);
	const markdown = buildBugMarkdown(session, env);
	try {
		await navigator.clipboard.writeText(markdown);
		toast('Bug report copied to the clipboard.');
	} catch {
		toast('Bug report generated (clipboard blocked) — downloading instead.');
	}
	const blob = new Blob([markdown], { type: 'text/markdown' });
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = `bug-${session.id?.slice(0, 8) ?? 'report'}.md`;
	link.click();
	URL.revokeObjectURL(url);
}

/* Permanent quick actions were removed. Start testing stays primary; the
   current run exposes only the actions that make sense for its state. */

if (runTarget) {
	runTarget.close?.addEventListener('click', () => runTarget.dialog.close());
	runTarget.cancel?.addEventListener('click', () => runTarget.dialog.close());
	runTarget.runBtn?.addEventListener('click', () => void submitRunTarget());
}

/* ── Phase 12: run-screen environment block + bulk progress ───────── */

const batchTracker = $('bulk-progress') ? createBatchTracker({
	api,
	elements: {
		block: $('bulk-progress'),
		label: $('bulk-progress-label'),
		pct: $('bulk-progress-pct'),
		bar: $('bulk-progress-bar'),
		counts: $('bulk-progress-counts'),
		list: $('bulk-progress-list')
	},
	// Phase 4: the live preview follows the ACTIVE batch run. When the
	// executing run changes (RUN 1 finishes → RUN 2 starts), the whole live
	// view — device frame, browser chrome, environment card, runtime id —
	// switches to that run's environment automatically. One preview per
	// execution; environments are never blended.
	onTick: (batch, sessionsById) => {
		const activeId = activeBatchRunId(batch, sessionsById);
		if (!activeId || activeId === state.sessionId) return;
		void selectSession(activeId);
	}
}) : null;

// Environment block inside #run-summary-detail: test-case title, current
// environment, batch size — driven from the selected session's snapshot.
setRunEnvHook(renderRunEnvBlock);

// Restore a persisted batch after reload so mid-batch progress reappears.
if (batchTracker) {
	const restored = loadBatches().at(-1);
	if (restored?.sessionIds?.length) batchTracker.track(restored);
}

function renderRunEnvBlock(session) {
	const block = $('run-env-block');
	const details = $('execution-details');
	if (!block || !details) return;
	const testcaseLine = $('run-env-testcase');
	const currentLine = $('run-env-current');
	const executionLine = $('run-env-execution');
	const sessionLine = $('run-env-session');
	const usageLine = $('run-env-usage');
	const countLine = $('run-env-count');
	const snap = session?.environmentSnapshot;
	const hasEnv = Boolean(snap || session?.environmentId);
	details.hidden = !session?.id;
	if (details.dataset.sessionId !== session?.id) {
		details.open = false;
		details.dataset.sessionId = session?.id ?? '';
	}
	if (testcaseLine) {
		const title = session?.testCaseSnapshot?.title ?? session?.testCaseId;
		testcaseLine.textContent = title ? `Test case: ${title}` : '';
		testcaseLine.hidden = !title;
	}
	if (currentLine) {
		const deviceText = snap
			? [snap.device, [snap.os, snap.osVersion].filter(Boolean).join(' '), [snap.browser, snap.browserVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ')
			: session?.environmentId ?? '';
		currentLine.textContent = `Browser and device: ${deviceText || 'Not recorded'}`;
		currentLine.hidden = false;
	}
	if (executionLine) {
		const rawLevel = session?.runtimeFacts?.executionLevel
			?? (snap?.executionProvider === 'local' ? 'SIMULATED' : hasEnv ? 'VIRTUAL_DEVICE' : 'Not recorded');
		const level = String(rawLevel).toLowerCase().replaceAll('_', ' ').replace(/^./, value => value.toUpperCase());
		const runState = runPresentationStatus(session) === 'blocked' ? 'Blocked'
			: runPresentationStatus(session) === 'partial' ? 'Completed with gaps'
			: session?.status === 'done' ? 'Complete'
			: session?.status === 'running' ? 'Running'
				: session?.status === 'interrupted' ? 'Paused' : String(session?.status ?? 'Unknown');
		executionLine.textContent = `Execution: ${level} · ${runState}`;
		executionLine.hidden = false;
	}
	if (sessionLine) {
		sessionLine.textContent = `Session: ${session?.id ?? 'Not recorded'}`;
		sessionLine.hidden = false;
	}
	if (usageLine) {
		const usage = tokenSummaryText(session?.tokenUsage);
		usageLine.textContent = usage ? `Model usage: ${usage}` : 'Model usage: Not recorded';
		usageLine.title = el.tokenText.title;
		usageLine.hidden = false;
	}
	if (countLine) {
		const batch = batchTracker?.current;
		countLine.textContent = batch && batch.sessionIds.length > 1
			? `${batch.sessionIds.length} environments in this batch`
			: hasEnv ? '1 environment' : '';
		countLine.hidden = !countLine.textContent;
	}
}

// Paint on every snapshot and restore any persisted batch on load.
// Re-render the env block on every snapshot without redefining the hoisted
// function: a small post-hook invoked from applySessionSnapshot itself.

/* ── ONE Device Picker + activeTestEnvironment store (DX Phase 1) ── */
const activeTestEnvStore = createActiveTestEnvironmentStore();

// One live preference for Settings, the sidebar, the entry screen and Studio.
function syncThemeControls({ preference, applied }) {
	applyThemeToDocument(document, applied);
	document.documentElement.style.colorScheme = applied;
	document.querySelector('meta[name="theme-color"]').content = applied === 'dark' ? '#000000' : '#ffffff';
	const icon = document.querySelector('link[rel="icon"]');
	if (icon) icon.href = applied === 'dark' ? 'qase-mark-white.svg' : 'qase-mark.svg';
	for (const control of document.querySelectorAll('[data-theme-control]')) control.value = preference;
	const themeToggle = $('theme-toggle');
	if (themeToggle) {
		const dark = applied === 'dark';
		const nextTheme = dark ? 'light' : 'dark';
		themeToggle.setAttribute('aria-pressed', String(dark));
		themeToggle.setAttribute('aria-label', `Switch to ${nextTheme} theme`);
		themeToggle.title = `Switch to ${nextTheme} theme`;
		const label = $('theme-toggle-text');
		if (label) label.textContent = dark ? 'Dark' : 'Light';
	}
}
const themeStore = createThemeStore({
	onChange: syncThemeControls
});
syncThemeControls({ preference: themeStore.preference(), applied: themeStore.applied() });
globalThis.__qaseThemeStore = themeStore; // Settings UI (Phase T2) + tests
for (const control of document.querySelectorAll('[data-theme-control]')) {
	control.addEventListener('change', () => themeStore.set(control.value));
}
$('theme-toggle')?.addEventListener('click', () => {
	themeStore.set(themeStore.applied() === 'dark' ? 'light' : 'dark');
});
window.addEventListener('storage', event => {
	if (event.key !== 'qase.theme' && event.key !== null) return;
	try { if (event.storageArea !== localStorage) return; } catch { return; }
	themeStore.set(event.newValue);
});
/* UI Fix Phase 3: the feature-dock device chip (deviceDrawer.js, non-module
 * script scope boundary) reads the store through this accessor — one source
 * of truth for the selection. */
globalThis.__qaseActiveSelection = () => activeTestEnvStore.get();
const devicePicker = $('device-picker') ? createDevicePicker({
	elements: {
		dialog: $('device-picker'),
		search: $('dp-search'),
		cards: $('dp-cards'),
		summary: $('dp-summary'),
		closeBtn: $('dp-close')
	},
	store: activeTestEnvStore,
	runtimeProfiles: RUNTIME_PROFILES,
	onSelect: (selection, env) => {
		if (deviceDrawer) deviceDrawer.state.defaultEnvId = env?.envId ?? null;
		deviceDrawer?.paintChip?.();
		if (state.session) applySessionSnapshot(state.session);
		// #14132: with no card to carry identity, a fresh pick must repaint the
		// header/preview IMMEDIATELY — even with no session (idle), so exec badge
		// + device frame reflect the new selection at once, not on next render.
		renderLiveDeviceViewHeader(state.session ?? null, state.activeRuntimeEnvironment);
		renderAllTestOnBlocks(); // start dialogs read the same selection (DX Phase 3)
		syncSqaSubmitState();
		syncFounderSubmitState();
		// M3 (#14422): keep the sidebar highlight in sync with card selections.
		matrixSidebar?.setSelection?.(selection?.device ?? null, selection?.osVersion ?? null);
	},
	onOpen: () => {
		const forSqa = sqaUi.dialog.open && !devicePicker.state.addPick;
		$('mx-target-field').hidden = forSqa;
		$('dp-sqa-actions').hidden = !forSqa;
		void refreshDevicePickerData();
		// Re-sync the sidebar highlight to the current selection on every open.
		const current = activeTestEnvStore.get();
		if (current) matrixSidebar?.setSelection?.(current.device, current.osVersion);
	}
}) : null;
$('dp-sqa-continue')?.addEventListener('click', () => devicePicker.close());

/* ── Device & Browser Matrix (M3 #14422): sidebar + stores inside the picker.
 * The M2 model layer builds the tree; this wires the renderer, the shared
 * search box, and selection sync with the legacy card list. */
const matrixFavorites = createFavoritesStore({});
const matrixRecents = createRecentsStore({});
/** Shared cache of the picker's environment data for column derivation. */
const matrixPickerData = { environments: [], boardByEnvId: new Map() };
const matrixSidebar = $('mx-sidebar') ? createMatrixSidebar({
	container: $('mx-sidebar'),
	favoritesStore: matrixFavorites,
	recentsStore: matrixRecents,
	onSelectDevice: (device, osVersion, env) => {
		// Route through the picker's own selection path so add-mode (chip
		// lists' [+ Add device]) and every onSelect side effect (drawer chip,
		// session snapshot, header repaint) behave EXACTLY as the card path.
		if (env) {
			if (devicePicker?.state) devicePicker.state.selectedDevice = device;
			devicePicker?.selectEnvironment?.(env);
		}
		// M4: device/OS selection drives the browser columns.
		renderMatrixColumns();
	}
}) : null;
// Shared search: the legacy card list filters via its own handler; the
// sidebar mirrors the same query.
if ($('dp-search')) $('dp-search').addEventListener('input', () => matrixSidebar?.setSearch?.($('dp-search').value));

/* ── Browser columns + top bar (M4 #14423) ────────────────────────────── */
const matrixColumns = $('mx-columns') ? createMatrixColumns({
	container: $('mx-columns'),
	emptyState: $('mx-columns-empty'),
	favoritesStore: matrixFavorites,
	recentsStore: matrixRecents,
	onSelectVersion: (env, column, row) => {
		// Same selection path as every other matrix surface: picker reselect
		// (add-mode honored) + recents write-through. R5 #14494: carry the
		// board's honest unavailability reason onto the selection so the live
		// view can name WHY the device is unavailable.
		env.unavailableReason = matrixPickerData.boardByEnvId?.get?.(env.envId)?.unavailableReason ?? null;
		if (devicePicker?.state) devicePicker.state.selectedDevice = env.device;
		devicePicker?.selectEnvironment?.(env);
		matrixRecents?.record?.(env);
	}
}) : null;

/** Derive + paint the browser columns for the sidebar's current selection. */
function renderMatrixColumns() {
	if (!matrixColumns || !matrixSidebar) return;
	const { device, osVersion } = matrixSidebar.getSelection();
	if (!device) {
		matrixColumns.setColumns([]);
		return;
	}
	const envs = matrixPickerData.environments ?? [];
	const columns = buildBrowserColumns(device, osVersion, envs, {
		favorites: matrixFavorites.list(),
		channelFor: channelForClient,
		boardByEnvId: matrixPickerData.boardByEnvId ?? new Map()
	});
	const current = activeTestEnvStore.get();
	matrixColumns.setColumns(columns, current?.envId ?? null);
}

// channelForClient (top-of-file import) mirrors the server ladder client-side
// (see browserChannels.js).

/* Refresh the shared device catalog. Outside SQA, retain the target for the
 * next QA setup. */
if ($('mx-target-url')) {
	const urlInput = $('mx-target-url');
	urlInput.value = state.session?.targetUrl ?? '';
}
if ($('mx-refresh')) {
	$('mx-refresh').addEventListener('click', async () => {
		const forSqa = sqaUi.dialog.open;
		await refreshDevicePickerData();
		renderMatrixColumns();
		if (forSqa) return;
		const url = $('mx-target-url')?.value?.trim();
		if (url) {
			const qa = $('qa-target-url');
			if (qa) qa.value = url;
		}
	});
}
// M5 (#14424): mobile collapse toggle for the sidebar (CSS-only visibility;
// the class flips on the shell, the button's aria state stays truthful).
if ($('mx-sidebar-toggle')) {
	const toggle = $('mx-sidebar-toggle');
	toggle.addEventListener('click', () => {
		const shell = toggle.closest('.mx-shell');
		if (!shell) return;
		const collapsed = shell.classList.toggle('mx-sidebar-collapsed');
		toggle.setAttribute('aria-expanded', String(!collapsed));
		toggle.textContent = collapsed ? '▸ Categories' : '▾ Categories';
	});
}

async function refreshDevicePickerData() {
	if (!devicePicker) return;
	devicePicker.setData({ environments: [], boardByEnvId: new Map(), dataState: 'loading' });
	matrixSidebar?.setData?.({ environments: [], boardByEnvId: new Map(), dataState: 'loading' });
	const environments = await api('/environments?active=true&limit=80000').then((p) => p.environments ?? []).catch(() => null);
	if (!Array.isArray(environments)) {
		// Catalog fetch failed: surface an honest error state, not empty data.
		devicePicker.setData({ environments: [], boardByEnvId: new Map(), dataState: 'error' });
		matrixSidebar?.setData?.({ environments: [], boardByEnvId: new Map(), dataState: 'error' });
		return;
	}
	let boardByEnvId = new Map();
	try {
		const board = await api('/device-runtime/devices').catch(() => null);
		for (const device of board?.devices ?? []) {
			// R1 #14490: board rows are flat per envId (one slot per environment).
			if (device?.envId) boardByEnvId.set(device.envId, {
				status: device.status,
				maximumLevel: device.maximumLevel ?? null,
				unavailableReason: device.unavailableReason ?? null
			});
		}
	} catch { /* board unavailable — badges fall back to neutral */ }
	devicePicker.setData({ environments, boardByEnvId, dataState: 'ready' });
	matrixSidebar?.setData?.({ environments, boardByEnvId, dataState: 'ready' });
	matrixPickerData.environments = environments;
	matrixPickerData.boardByEnvId = boardByEnvId;
	renderMatrixColumns();
}

// Hydrate the persisted selection once environments are known. Refresh the
// catalog when the picker opens, so closing it keeps the selected device and
// does not start more requests just before the user continues or reloads.
void (async () => {
	if (!devicePicker) return;
	const environments = await api('/environments?active=true&limit=80000').then((p) => p.environments ?? []).catch(() => null);
	if (!Array.isArray(environments)) {
		// Boot fetch failed: keep the picker in its honest error state instead
		// of an empty catalog (which would read as "nothing configured").
		devicePicker.setData({ environments: [], boardByEnvId: new Map(), dataState: 'error' });
		return;
	}
	devicePicker.setData({ environments, boardByEnvId: new Map() });
	matrixSidebar?.setData?.({ environments, boardByEnvId: new Map(), dataState: 'ready' });
	const persisted = activeTestEnvStore.persistedEnvId();
	if (persisted) {
		const env = environments.find((e) => e.envId === persisted);
		if (env) devicePicker.hydrate(env);
		else activeTestEnvStore.clear();
	}
	// Mirror the hydrated selection into the sidebar (focus device + OS).
	const focus = resolvePickerFocus({ selection: activeTestEnvStore.get(), environments });
	matrixSidebar?.setSelection?.(focus.device, focus.osVersion);
	renderMatrixColumns();
	renderAllTestOnBlocks();
	// A saved device can arrive after the user has completed the SQA form.
	// Recompute readiness even though restoration does not fire onSelect.
	syncSqaSubmitState();
	syncFounderSubmitState();
})();

/* ── Device Matrix drawer (Phase 10) ─────────────────────────────── */
const deviceDrawer = $('device-drawer') ? createDeviceDrawer({
	api, toast, fail,
	onRunEnvironment: (env) => startEnvironmentRun(env),
	onApplied: (created) => {
		if (created?.length && testCaseView) testCaseView.refresh?.();
	},
	onOpenPicker: () => devicePicker?.open?.(),
	elements: {
		drawer: $('device-drawer'),
		chip: $('device-chip'),
		chipChange: $('device-chip-change'),
		chipLabel: $('device-chip-env'),
		search: $('dd-search'),
		tabs: [...document.querySelectorAll('#device-drawer [data-dd-tab]')],
		sections: $('dd-sections'),
		detail: $('dd-detail'),
		detailBody: $('dd-detail-body'),
		selectionSummary: $('dd-selection-summary'),
		applyBtn: $('dd-apply'),
		clearSelection: $('dd-clear-selection'),
		savedList: $('dd-saved-list'),
		savedRefresh: $('dd-saved-refresh'),
		closeBtn: $('dd-close'),
		advancedToggle: $('dd-advanced-toggle'),
		advancedBody: $('dd-advanced-body')
	}
}) : null;

// Wire the live-view header's [Change] action (#14132).
// DX Phase 2 → #14132: the header [Change] opens THE picker (single selection
// surface). The CURRENT TEST DEVICE card is removed; device identity lives in
// the LIVE DEVICE VIEW header. Device details is reachable via Settings →
// Device Management.
(function wireDeviceChangeAction() {
	const change = document.getElementById('ldv-change-device');
	if (change) change.onclick = () => devicePicker?.open?.();
})();

// Paint the collapsed chip once environments are loaded (and refresh the
// saved list so Run/Set-default actions target real envIds).
// DX Phase 2: NO silent default device — if nothing was persisted, the chip
// stays empty and the header Change button invites the user to choose one.
void (async () => {
	if (!deviceDrawer) return;
	await deviceDrawer.refreshEnvironments();
	deviceDrawer.state.defaultEnvId = localStorage.getItem('qase.environmentId') ?? null;
	deviceDrawer.paintChip();
})();

cfg.testBtn.onclick = async () => {
	await probeModelEndpoint();
};

cfg.saveBtn.onclick = async () => {
	if (cfg.saveBtn.disabled) return;
	cfg.saveBtn.disabled = true;
	cfg.saveBtn.textContent = 'Saving…';
	try {
		const config = await api('/config', { method: 'PUT', body: JSON.stringify(readSettings()) });
		paintConfig(config);
		if (config.problem) {
			cfg.test.className = 'test-result bad';
			cfg.test.textContent = 'Preferences saved. Qase’s model service is not configured. Please contact your workspace administrator.';
			return;
		}
		cfg.dialog.close();
		toast(config.runsKeepingOldSettings > 0
			? `Saved. ${config.runsKeepingOldSettings} run(s) already going keep the old settings.`
			: 'Settings saved.', 'good');
	} catch (error) {
		cfg.test.className = 'test-result bad';
		cfg.test.textContent = error instanceof Error ? error.message : String(error);
	} finally {
		cfg.saveBtn.disabled = false;
		cfg.saveBtn.textContent = 'Save & return';
	}
};

/* ── Wiring ──────────────────────────────────────────────────────── */

el.composer.onsubmit = async event => {
	event.preventDefault();
	const text = el.composerInput.value.trim();
	if (!text) return;
	if (!state.sessionId) {
		await openQaStart();
		try {
			const normalized = normalizeWebsite(text);
			if (!normalized) throw new TypeError('A website URL is required');
			const target = new URL(normalized);
			if (!['http:', 'https:'].includes(target.protocol)) throw new TypeError('Unsupported target protocol');
			qaUi.targetUrl.value = target.href;
			syncQaSubmitState();
		} catch {
			setQaFormError('Choose the website first. You can send testing instructions after the run starts.');
		}
		return;
	}
	if (!ensureModelConfigured('Run message')) return;
	el.composerInput.value = '';
	el.composerInput.style.height = 'auto';
	el.composerInput.style.overflowY = 'hidden';
	el.questionSlot.replaceChildren();
	await api(`/sessions/${state.sessionId}/message`, {
		method: 'POST',
		body: JSON.stringify({ text })
	}).catch(fail);
};

el.composerInput.addEventListener('input', () => {
	el.composerInput.style.height = 'auto';
	el.composerInput.style.height = `${Math.min(el.composerInput.scrollHeight, 170)}px`;
	el.composerInput.style.overflowY = el.composerInput.scrollHeight > 170 ? 'auto' : 'hidden';
});

// Collapse/expand the run summary. Pure UI: values already in state keep
// flowing to the mini row — nothing is refetched or recalculated.
el.runSummaryToggle?.addEventListener('click', () => {
	setRunSummaryCollapsed(!state.runSummaryCollapsed);
	renderMiniSummary();
});

el.composerInput.addEventListener('keydown', event => {
	if (event.key === 'Enter' && !event.shiftKey) {
		event.preventDefault();
		el.composer.requestSubmit();
	}
});

window.addEventListener('resize', fitStageFrame, { passive: true });

// The stage's own box changes without a window resize — pane-resizer drags,
// the plan/activity panel expanding when a run starts, tab switches, and the
// results/browser workspace view swap all reflow the grid rows. The window
// resize listener alone misses those, so a tall device frame kept its stale
// height and .stage{overflow:hidden} cropped its bottom edge. Re-fit on every
// real size change of the stage (and of the browser-chrome bar, which shifts
// the stage's top edge).
if (typeof ResizeObserver === 'function' && el.stage) {
	const refitStageFrame = () => fitStageFrame();
	const stageObserver = new ResizeObserver(refitStageFrame);
	stageObserver.observe(el.stage);
	const chromeBar = document.getElementById('browser-chrome');
	if (chromeBar) stageObserver.observe(chromeBar);
	// ResizeObserver callbacks are batched per frame; no further throttling needed.
}

el.stageToggle.onclick = toggleStageCollapse;
el.stage.addEventListener('click', event => {
	if (el.viewer.classList.contains('stage-collapsed') && stageHasContent()) {
		event.preventDefault();
		toggleStageCollapse();
	}
});
el.stage.addEventListener('keydown', event => {
	if (!el.viewer.classList.contains('stage-collapsed') || !stageHasContent() || (event.key !== 'Enter' && event.key !== ' ')) return;
	event.preventDefault();
	toggleStageCollapse();
});

$('empty-start')?.addEventListener('click', () => { void startRun(); });
$('empty-demo')?.addEventListener('click', openQaStartWithDemo);
el.progressFindings?.addEventListener('click', () => {
	activateDetailTab($('tab-findings'), true);
	if (state.session?.status === 'done' && pageRouter.started) void pageRouter.navigate({ name: 'results', runId: state.sessionId });
	else if (matchMedia('(max-width: 720px)').matches) setWorkspaceView('results');
	el.viewer.scrollIntoView({ block: 'nearest' });
});

el.newRun.onclick = openQaStart;
$('sidebar-new-run').onclick = openQaStart;
$('results-page-back')?.addEventListener('click', () => {
	if (state.sessionId) void pageRouter.navigate({ name: 'run', runId: state.sessionId });
});
$('results-page-all')?.addEventListener('click', () => { void pageRouter.navigate({ name: 'runs' }); });
$('results-page-new')?.addEventListener('click', openQaStart);
$('results-page-export')?.addEventListener('click', async event => {
	const button = event.currentTarget;
	if (button.disabled) return;
	button.disabled = true;
	try { await downloadReportPdf('qase-report.pdf'); }
	catch (error) { exportError(error, 'The PDF export failed.'); }
	finally { button.disabled = false; }
});
el.newSqa.onclick = openSqaStart;
el.newFounder.onclick = openFounderStart;
$('qa-workspace-switch').onclick = () => {
	if (document.body.dataset.workspaceView === 'agent') {
		activateDetailTab($('tab-plan'));
		setWorkspaceView('results');
	} else setWorkspaceView('agent');
};
el.stopRun.onclick = async () => {
	const runId = state.sessionId;
	if (!runId || state.stopRequests.has(runId)) return;
	state.stopRequests.add(runId);
	setStatus(state.session.status);
	try {
		await api(`/sessions/${runId}/stop`, { method: 'POST' });
		// Reconcile with the saved state; acknowledgement alone does not mean stopped.
		const snapshot = await api(`/sessions/${runId}`);
		if (state.sessionId === runId) applySessionSnapshot(snapshot);
	} catch (error) {
		toast(`Could not stop this run. Try Stop again. ${error.message ?? ''}`, 'bad');
	} finally {
		state.stopRequests.delete(runId);
		if (state.sessionId === runId) setStatus(state.session.status);
	}
};
el.resumeRun.onclick = async () => {
	if (workflowStatus(state.session).resumeBlocked) { toast(workflowStatus(state.session).resumeBlocked, 'bad'); return; }
	el.resumeRun.disabled = true;
	try {
		await api(`/sessions/${state.sessionId}/message`, {
			method: 'POST',
			body: JSON.stringify({ text: 'continue' })
		});
	} catch (error) {
		fail(error);
	} finally {
		el.resumeRun.disabled = false;
	}
};

el.thinkingHead.onclick = () => {
	if (el.thinkingStrip.classList.contains('has-detail')) {
		el.thinkingStrip.classList.toggle('is-open');
		updateThinkingStrip();
	}
};

document.addEventListener('keydown', event => {
	if (!el.authGate.hidden) return;
	if ((event.metaKey || event.ctrlKey) && event.key === 'n') {
		event.preventDefault();
		void startRun();
	}
	if ((event.metaKey || event.ctrlKey) && event.key === ',') {
		event.preventDefault();
		void openSettings();
	}
	/* Escape closes the topmost open dialog (UI Fix Phase 4). Native <dialog>
	 * cancels on Escape already; this is a safety net for dialogs whose close
	 * is JS-driven (form method=dialog submit interception etc.). */
	if (event.key === 'Escape') {
		const top = [...document.querySelectorAll('dialog[open]')].pop();
		if (top && !top.matches(':modal')) top.close();
	}
});

const detailTabs = [...document.querySelectorAll('#tabs .tab')];

function setWorkspaceView(view) {
	if (!['runs', 'agent', 'browser', 'results'].includes(view)) view = 'agent';
	const nav = document.querySelector('.workspace-mobile-nav');
	const focusedPanel = document.activeElement?.closest('.panel');
	document.body.dataset.workspaceView = view;
	$('qa-workspace-switch').textContent = view === 'agent' ? 'Test workspace' : 'Agent conversation';
	if (view === 'browser' && state.sessionId && matchMedia('(max-width: 720px)').matches) {
		state.stageCollapsePreferences.set(state.sessionId, false);
		renderStageCollapse();
	}
	for (const button of nav.querySelectorAll('button')) {
		button.setAttribute('aria-pressed', String(button.dataset.workspaceView === view));
	}
	if (matchMedia('(max-width: 720px)').matches && focusedPanel && getComputedStyle(focusedPanel).display === 'none') {
		nav.querySelector(`[data-workspace-view="${view}"]`).focus({ preventScroll: true });
	}
	requestAnimationFrame(fitStageFrame);
}

setWorkspaceView('agent');
for (const button of document.querySelectorAll('.workspace-mobile-nav button')) {
	button.addEventListener('click', () => {
		if (button.dataset.workspaceView === 'results' && state.session?.status === 'done' && state.sessionId) void pageRouter.navigate({ name: 'results', runId: state.sessionId });
		else setWorkspaceView(button.dataset.workspaceView);
	});
}

function activateDetailTab(tab, moveFocus = false) {
	for (const other of detailTabs) {
		const active = other === tab;
		other.classList.toggle('is-active', active);
		other.setAttribute('aria-selected', String(active));
		other.tabIndex = active ? 0 : -1;
	}
	for (const pane of document.querySelectorAll('.tab-pane')) {
		pane.classList.toggle('is-active', pane.dataset.pane === tab.dataset.tab);
	}
	if (moveFocus) tab.focus();
}

function selectDetailTab(tab, moveFocus = false) {
	if (tab === el.reportTab && isQaEvidenceRun(state.session) && state.session.status === 'done' && pageRouter.current().name === 'run') {
		void pageRouter.navigate({ name: 'results', runId: state.sessionId });
		return;
	}
	activateDetailTab(tab, moveFocus);
}

for (const tab of detailTabs) {
	tab.onclick = () => selectDetailTab(tab);
	tab.onkeydown = event => {
		const availableTabs = detailTabs.filter(candidate => !candidate.hidden);
		const index = availableTabs.indexOf(tab);
		let next = index;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % availableTabs.length;
		else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + availableTabs.length) % availableTabs.length;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = availableTabs.length - 1;
		else return;
		event.preventDefault();
		selectDetailTab(availableTabs[next], true);
	};
}

/* ── Boot ────────────────────────────────────────────────────────── */

async function bootWorkspace() {
	if (workspaceBooted) return;
	workspaceBooted = true;
	hideAuthGate();
	renderSidebarAccount(state.user);
	void refreshBugCounts();
	// Phase 11 D: review queue pending count for the sidebar chip (fire-and-forget;
	// the queue endpoint is cheap and the chip only renders when non-zero).
	findingReviewView.load().catch(() => undefined);
	await window.qaseEntryReady;

	const config = await api('/config').catch(() => undefined);
	if (config) {
		unifiedExecutionsAvailable = config.workspaceFeatures?.unifiedExecutions === true;
		if (config.workspaceFeatures?.edgeSessions) initializeEdgeViews();
		paintConfig(config);
	}

	await loadDevices();
	void loadEnvironments();

	const runs = await apiWithTimeout('/sessions', 15000).catch(() => []);
	const launchParameters = new URLSearchParams(window.location.search);
	const requestedRunId = launchParameters.get('run');
	let initialRoute = pageRouter.current();
	let selectedInitialRun = false;
	if (requestedRunId && RUN_ID_PATTERN.test(requestedRunId)) {
		try {
			const runId = requestedRunId.toLowerCase();
			await selectSession(runId, { updateRoute: false });
			selectedInitialRun = true;
			initialRoute = { name: 'run', runId };
			launchParameters.delete('run');
			const query = launchParameters.toString();
			window.history.replaceState({ qaseRoute: true, qasePushed: false }, '', `${window.location.pathname}${query ? `?${query}` : ''}${routeHash(initialRoute)}`);
		} catch {
			// A stale or cross-project launch handle cannot select a run. Fall back
			// to the user's own latest visible run without leaking whether it exists.
			launchParameters.delete('run');
			const query = launchParameters.toString();
			window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
		}
	}
	if (!selectedInitialRun && (initialRoute.name === 'run' || initialRoute.name === 'results')) {
		try {
			await selectSessionWithTimeout(initialRoute.runId, { updateRoute: false }, 20000);
			selectedInitialRun = true;
		} catch {
			initialRoute = { name: 'runs' };
			await pageRouter.navigate(initialRoute, { replace: true, applyRoute: false });
		}
	}
	if (!selectedInitialRun) {
		const remembered = localStorage.getItem('qase.session');
		const target = runs.find(run => run.id === remembered) ?? runs[0];
		if (target) {
			try {
				// #16228: an unreachable or corrupted remembered run must never kill
				// boot after the auth gate is hidden — that leaves a permanently
				// blank page with no way forward. Fall back to the runs list, the
				// same contract the URL-route paths above already honor.
				await selectSessionWithTimeout(target.id, { updateRoute: false }, 20000);
			} catch {
				localStorage.removeItem('qase.session');
				state.sessionId = undefined;
				// Honest notice, not silence: the workspace opens usable either way.
				setPageRouteNotice('Your last run could not be opened. Pick a run from the list or start a new test.');
				if (initialRoute.name === 'runs') {
					initialRoute = { name: 'runs' };
					await pageRouter.navigate(initialRoute, { replace: true, applyRoute: false });
				}
			}
			if (initialRoute.name === 'runs' && state.sessionId === target.id && !sqaStartupRequested) {
				// Restoring a completed run is not a request to open Results.
				// Keep result navigation behind an explicit user action or URL.
				initialRoute = { name: 'run', runId: target.id };
				await pageRouter.navigate(initialRoute, { replace: true, applyRoute: false });
			}
		} else {
			// Fresh account: prepare the empty workspace without forcing a dialog on
			// direct links such as Account or Bugs.
			el.transcript.append(el.chatEmpty);
			el.chatEmpty.hidden = false;
			renderRunsEmptyState();
			if (initialRoute.name === 'runs' && !sqaStartupRequested) {
				initialRoute = { name: 'new-run' };
				await pageRouter.navigate(initialRoute, { replace: true, applyRoute: false });
			}
		}
	}
	await pageRouter.start();
	startRenderWatchdog();
	void refreshBugs();
	if (pageRouter.current().name === 'runs') el.composerInput.focus();
}

/**
 * #16228 permanent safety net: if the workspace finishes booting but the
 * running UI is inert (auth gate hidden, app not interactive, no pointer
 * events landing on workspace chrome), surface a recovery banner instead of
 * a silent blank page. Paint failures (GPU layer loss, corrupted layout
 * state) must never leave the user with no way forward.
 */
function startRenderWatchdog() {
	window.setTimeout(() => {
		try {
			const gate = el.authGate;
			const app = document.querySelector('.app');
			if (!gate || gate.hidden !== true || !app) return;
			// Full-page destinations intentionally hide the workspace panels.
			// Probe the current destination (or a legitimate open modal), and
			// accept compact sidebar rails rather than requiring >100px.
			if (renderProbeIds(document.body.dataset.page).some(id => hasInteractiveSurface($(id)))) return;
			if ([...document.querySelectorAll('dialog[open]')].some(hasInteractiveSurface)) return;
			const banner = document.createElement('div');
			banner.id = 'render-watchdog-banner';
			banner.setAttribute('role', 'alert');
			banner.style.cssText = 'position:fixed;inset:auto 0 0 0;z-index:2147483647;display:flex;gap:12px;align-items:center;justify-content:center;padding:12px 16px;background:#1c1c22;color:#f2f2f4;font:14px/1.4 system-ui,sans-serif;border-top:1px solid #3a3a44;flex-wrap:wrap';
			const text = document.createElement('span');
			text.textContent = 'The workspace did not render correctly.';
			const reload = document.createElement('button');
			reload.type = 'button';
			reload.textContent = 'Reload page';
			reload.style.cssText = 'padding:6px 14px;border-radius:8px;border:1px solid #565666;background:#4b4bf4;color:#fff;cursor:pointer';
			reload.onclick = () => {
				sessionStorage.removeItem('qase.ui.reload');
				window.location.reload();
			};
			const runsLink = document.createElement('button');
			runsLink.type = 'button';
			runsLink.textContent = 'Go to runs list';
			runsLink.style.cssText = 'padding:6px 14px;border-radius:8px;border:1px solid #565666;background:transparent;color:#f2f2f4;cursor:pointer';
			runsLink.onclick = () => { banner.remove(); void pageRouter.navigate({ name: 'runs' }); };
			banner.append(text, reload, runsLink);
			document.body.append(banner);
			console.error('[qase] render watchdog: workspace booted but its primary view is not interactive/painted.',
				{ page: document.body.dataset.page, route: pageRouter.current()?.name });
		} catch { /* the watchdog itself must never throw */ }
	}, 10_000);
}

(async function boot() {
	await window.qaseEntryReady;
	// Password-reset deep link: /#reset-password?token=... opens the reset
	// card directly (arriving from an email link while signed out).
	function routeResetHash() {
		if (!window.location.hash.startsWith('#reset-password')) return false;
		showAuthCard('reset');
		el.resetPassword?.focus();
		return true;
	}
	if (routeResetHash()) return;
	window.addEventListener('hashchange', routeResetHash);
	// Test Execution Timer: one shared second-hand for every live timer view.
	startTimerInterval();
	el.feedbackForm?.addEventListener('submit', submitFeedback);
	el.feedbackClose?.addEventListener('click', closeFeedbackModal);
	el.feedbackCancel?.addEventListener('click', cancelEditFeedback);
	// Esc on a <dialog> fires `cancel` — keep the in-flight guard there too.
	el.feedbackModal?.addEventListener('cancel', event => {
		if (state.feedback.submitting) event.preventDefault();
	});
	el.feedbackEdit?.addEventListener('click', startEditFeedback);
	el.feedbackComments?.addEventListener('input', updateFeedbackSubmitEnabled);
	el.feedbackCategory?.addEventListener('change', updateFeedbackSubmitEnabled);
	try {
		const pilot = await api('/pilot-status').catch(() => undefined);
		if (pilot?.pilot) {
			state.pilotMode = true;
			renderPilotBanner();
		}
	} catch { /* pilot status is decorative */ }
	try {
		state.user = await api('/auth/me');
	} catch (error) {
		if (error?.status === 401) {
			showAuthGate();
			return;
		}
		// Older embedded hosts can omit the first-party auth adapter. Keep the
		// dashboard usable there while production instances always expose it.
		if (error?.status !== 404) {
			showAuthGate();
			return;
		}
	}
	await bootWorkspace();
})();

/** One-time honest beta notice for pilot instances. */
function renderPilotBanner() {
	if (localStorage.getItem('qase.pilot-banner.dismissed') === '1') return;
	const banner = document.createElement('div');
	banner.className = 'pilot-banner';
	banner.setAttribute('role', 'note');
	const text = document.createElement('span');
	text.textContent = 'Qase pilot — you are testing a beta build. Runs may be slower and reports may contain errors. Your thumbs feedback goes straight to the team.';
	const dismiss = document.createElement('button');
	dismiss.type = 'button';
	dismiss.className = 'btn btn-ghost';
	dismiss.textContent = 'Got it';
	dismiss.onclick = () => {
		localStorage.setItem('qase.pilot-banner.dismissed', '1');
		banner.remove();
	};
	banner.append(text, dismiss);
	const app = document.querySelector('.app');
	app?.prepend(banner);
}

$('auth-show-password').onchange = event => { el.authPassword.type = event.target.checked ? 'text' : 'password'; };
const profileDialog = $('profile-dialog');
$('profile-close').onclick = () => pageRouter.leave({ name: 'runs' });
profileDialog.addEventListener('cancel', event => {
  event.preventDefault();
  pageRouter.leave({ name: 'runs' });
});
profileDialog.addEventListener('close', () => { $('password-form').reset(); });
async function refreshMemory() {
  const entries = await api('/memory');
  $('profile-memory').replaceChildren();
	  if (!entries.length) {
	    const empty = document.createElement('li');
	    empty.className = 'is-empty';
	    empty.textContent = 'No saved memory yet.';
	    $('profile-memory').append(empty);
	  }
  for (const entry of entries) {
    const item = document.createElement('li');
    item.textContent = entry.key + ': ' + entry.value + ' ';
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'btn btn-ghost'; remove.textContent = 'Delete';
    remove.setAttribute('aria-label', 'Delete memory ' + entry.key);
    remove.onclick = () => accountAction(remove, async () => { await api('/memory/' + entry.id, { method:'DELETE' }); await refreshMemory(); });
    item.append(remove); $('profile-memory').append(item);
  }
}
async function accountAction(button, work) {
  button.disabled = true; $('profile-message').textContent = '';
  try { await work(); } catch(error) { $('profile-message').textContent = error.message; }
  finally { button.disabled = false; }
}
async function showAccountPage() {
  const user = await api('/profile');
  $('profile-name').value = user.displayName; $('profile-timezone').value = user.profile.timezone; $('profile-email').textContent = user.email;
  $('recovery-codes-result').hidden = true; // codes are shown once per generation, never re-shown
  profileDialog.showModal(); await refreshMemory(); await refreshRecoveryStatus();
}
$('profile-form').onsubmit = event => { event.preventDefault(); accountAction(event.submitter, async () => {
  state.user = await api('/profile', { method:'PUT', body:JSON.stringify({displayName:$('profile-name').value,profile:{timezone:$('profile-timezone').value}}) });
  renderSidebarAccount(state.user);
  $('profile-message').textContent = 'Profile saved.';
}); };
$('password-form').onsubmit = event => { event.preventDefault(); accountAction(event.submitter, async () => {
  await api('/auth/password', { method:'POST', body:JSON.stringify({currentPassword:$('current-password').value,password:$('new-password').value}) });
  state.stream?.close(); window.location.reload();
}); };
// Recovery codes (#15727): generated only after confirming the current
// password; shown exactly once with copy/download. The plaintext codes exist
// only in this one response — never retrievable again from the server.
async function refreshRecoveryStatus() {
  try {
    const status = await api('/auth/recovery-codes');
    $('recovery-status').textContent = status?.unused > 0
      ? `${status.unused} unused recovery code${status.unused === 1 ? '' : 's'} remaining (of ${status.total} generated).`
      : 'No unused recovery codes. Generate a set to be able to regain access without email.';
  } catch { $('recovery-status').textContent = 'Recovery codes are not available on this instance.'; }
}
$('recovery-generate-form').onsubmit = event => { event.preventDefault(); accountAction(event.submitter, async () => {
  const generated = await api('/auth/recovery-codes', { method:'POST', body:JSON.stringify({currentPassword:$('recovery-current-password').value}) });
  $('recovery-current-password').value = '';
  const list = $('recovery-codes-list'); list.replaceChildren();
  for (const code of generated.codes) {
    const item = document.createElement('li'); item.textContent = code; list.append(item);
  }
  // Keep the codes ONLY in the DOM + the download payload — dropping them
  // from module state so they can't leak into other handlers or telemetry.
  $('recovery-codes-result').dataset.generated = generated.generatedAt ?? '';
  const copy = $('recovery-copy'), download = $('recovery-download');
  copy.onclick = async () => { try { await navigator.clipboard.writeText(generated.codes.join('\n')); copy.textContent = 'Copied ✓'; setTimeout(() => { copy.textContent = 'Copy all'; }, 1600); } catch { copy.textContent = 'Copy failed'; } };
  download.onclick = () => {
    const user = state.user?.email ?? 'account';
    const text = `Qase recovery codes\nAccount: ${user}\nGenerated: ${new Date(generated.generatedAt ?? Date.now()).toLocaleString()}\n\n${generated.codes.join('\n')}\n\nEach code works once to reset your password. Regenerating invalidates all previous codes. Store this file somewhere safe.\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = document.createElement('a'); link.href = url; link.download = 'qase-recovery-codes.txt'; link.click();
    URL.revokeObjectURL(url);
  };
  $('recovery-codes-result').hidden = false;
  await refreshRecoveryStatus();
  $('profile-message').textContent = 'Recovery codes generated. Save them now — they will not be shown again.';
}); };
$('memory-form').onsubmit = event => { event.preventDefault(); accountAction(event.submitter, async () => {
  await api('/memory', { method:'PUT', body:JSON.stringify({key:$('memory-key').value,value:$('memory-value').value}) });
  $('memory-form').reset(); await refreshMemory(); $('profile-message').textContent = 'Memory saved.';
}); };

/* Wire the picker host into the chip lists (DX Phase 4). Runs at the very end
 * of module evaluation, after devicePicker and runTargetDevices exist — the
 * earlier placement hit a temporal-dead-zone ReferenceError. */
if (devicePicker) {
	testCaseView?.deviceList?.setPickerHost?.(devicePicker);
	bulkRunView?.deviceList?.setPickerHost?.(devicePicker);
	runTargetDevices?.setPickerHost?.(devicePicker);
}

// ── Edge Orchestration view wiring (PROMPT A · O7 #24976) ────────────────
// ONE small appended block: lazy dynamic import (the browser bundle stays
// lean for runs that never open the DOM Phases screen), element map from
// the additive index.html section, and the view mounted with the app's own
// api/toast/fail/role seams. SSE events reach the view through the
// handleEvent 'edge-orchestration-*' cases above — no new transport.
let edgeOrchestrationView = null;

/** Lazily create + bind the Edge Orchestration view (idempotent). */
async function ensureEdgeOrchestrationView() {
	if (edgeOrchestrationView) return edgeOrchestrationView;
	if (!$('edge-orchestration-section')) return null;
	try {
		const { createEdgeOrchestrationView } = await import('./edgeOrchestrationView.js');
		edgeOrchestrationView = createEdgeOrchestrationView({
			elements: {
				notice: $('eo-notice'),
				moduleTbody: $('eo-module-tbody'),
				selectionSummary: $('eo-selection-summary'),
				selectionWarning: $('eo-selection-warning'),
				roleNotice: $('eo-role-notice'),
				runId: $('eo-run-id'),
				targetUrl: $('eo-target-url'),
				mode: $('eo-mode'),
				start: $('eo-start'),
				cancel: $('eo-cancel'),
				retryModule: $('eo-retry-module'),
				rerunFailed: $('eo-rerun-failed'),
				refresh: $('eo-refresh'),
				groupInspection: $('eo-group-inspection'),
				groupFull: $('eo-group-full'),
				groupFailed: $('eo-group-failed'),
				viewLogs: $('eo-view-logs'),
				viewDependencies: $('eo-view-deps'),
				viewFindings: $('eo-view-findings'),
				viewEvidence: $('eo-view-evidence'),
				generateReport: $('eo-generate-report'),
				dashboard: $('eo-dashboard'),
				dashboardEmpty: $('eo-dash-empty'),
				stateChip: $('eo-state-chip'),
				executionLine: $('eo-execution-line'),
				progressLine: $('eo-progress-line'),
				browserStatus: $('eo-browser-line'),
				countsLine: $('eo-counts-line'),
				errorsList: $('eo-errors'),
				resultTbody: $('eo-result-tbody'),
				resultEmpty: $('eo-result-empty'),
				logView: $('eo-log-view'),
				planView: $('eo-plan-view'),
				reportView: $('eo-report-view'),
				downloadReport: $('eo-download-report'),
				reportRender: $('eo-report-render'),
			},
			api,
			toast,
			fail,
			role: () => state.user?.role,
		});
		edgeOrchestrationView.bind();
	} catch (error) {
		// Honest degradation: the section shows the failure notice; nothing
		// else in the workspace is affected.
		fail(error);
		return null;
	}
	return edgeOrchestrationView;
}

// PROMPT C · C6 (#25051): investigation dashboard — lazy dynamic import of
// the additive view module; binds to the additive index.html section; the
// server (investigationApi.js) is the enforcement point for auth, roles,
// CSRF and the 14-status lifecycle. Read-only until the user acts.
let edgeInvestigationView = null;

/** Lazily create + bind the Edge Investigation view (idempotent). */
async function ensureEdgeInvestigationView() {
	if (edgeInvestigationView) return edgeInvestigationView;
	const section = $('edge-investigation-section');
	if (!section) return null;
	try {
		const { createEdgeInvestigationView } = await import('./edgeInvestigationView.js');
		edgeInvestigationView = createEdgeInvestigationView({
			fetchJson: async (path, { method, json } = {}) => api(path, { method, body: json ? JSON.stringify(json) : undefined }),
			document,
			role: state.user?.role ?? 'viewer',
		});
		edgeInvestigationView.bind(section);
		$('ei-refresh')?.addEventListener('click', () => {
			edgeInvestigationView.load().catch(() => { /* list render keeps the prior honest state */ });
		});
	} catch (error) {
		// Honest degradation: only this section stays empty; nothing else
		// in the workspace is affected.
		fail(error);
		return null;
	}
	return edgeInvestigationView;
}

// PROMPT B · Phase 5 (#25019/#25126): Edge DOM E2E Validation view — lazy
// dynamic import of the additive view module; mounts into the additive
// index.html section inside the DOM Phases screen. The view renders only
// real API data from /api/edge-e2e-validation (report, scenarios, state);
// readiness classification comes from the server; no success percentage;
// nothing auto-runs — opening the screen only reads.
let edgeE2eValidationView = null;

/** Lazily create + mount the Edge E2E Validation view (idempotent). */
async function ensureEdgeE2eValidationView() {
	if (edgeE2eValidationView) return edgeE2eValidationView;
	if (!$('edge-e2e-validation')) return null;
	try {
		const { ensureEdgeE2eValidationView: ensure } = await import('./edgeE2eValidationView.js');
		edgeE2eValidationView = ensure();
	} catch (error) {
		// Honest degradation: only this section stays empty.
		fail(error);
		return null;
	}
	return edgeE2eValidationView;
}
