/**
 * QA run workspace for QA-engine runs (session.hybrid.version === 2).
 *
 * Shows, live and after completion: phase progress, coverage, model usage,
 * findings with their screenshots and copyable fix prompts, limitations and
 * the candidates triage dismissed. Data comes from the session (pushed over
 * SSE) plus GET /api/sessions/:id/qa-evidence for the finding index.
 */
import { journeyPanel } from './qaJourneyReplay.js';
import { runPresentationLabel } from './runPresentation.js';
import { buildFindingFixPrompt } from './fixPromptBuilder.js';
import { appendDomSnapshotCard } from './domSnapshotView.js';
import { appendLayoutCard } from './layoutFindingsView.js';
import { appendA11yCard } from './a11yFindingsView.js';
import { appendDynamicCard } from './dynamicFindingsView.js';
import { appendRuntimeCard } from './runtimeFindingsView.js';
import { computeNetworkRuntimeDashboard, appendNetworkRuntimeDashboardCard } from './networkRuntimeDashboard.js';
import { computeUiConsistencyDashboard, appendUiConsistencyDashboardCard, collectUiConsistencyFindings, appendUiConsistencyFindingsPanel } from './uiConsistencyDashboard.js';
import { collectNetworkRuntimeIssues, appendNetworkRuntimeFindingsPanel, subcategoryOfIssue } from './networkRuntimeFindings.js';
import { computeEdgeDynamicDashboard, appendEdgeDynamicDashboardCard } from './edgeDynamicDashboard.js';
import { collectEdgeDynamicFindings, appendEdgeDynamicFindingsPanel } from './edgeDynamicFindings.js';
import { appendDomModulesCard } from './domModulesView.js';
import { appendInteractionRunsCard } from './interactionRunsView.js';
import { appendDomCompareCard } from './domCompareView.js';
import { screenshotEvidenceLink, screenshotFigure } from './screenshotEvidenceView.js';
import { computeCrossBrowserDashboard, appendCrossBrowserDashboardCard, appendCrossBrowserComparisonCard } from './crossBrowserDashboard.js';
import { appendSafariDefectQueueCard } from './safariDefectLadderView.js';
import { safariBrowserMetadata } from './safariRunProvenance.js';
import { appendToolOutcomesCard, appendBlockersCard, appendBrowserMetadataCard, appendPlanReconciliationCard } from './toolOutcomesView.js';
import { appendQaPlayerPlan } from './qaPlayerPlanView.js';
import { renderResultsSummary } from './resultsSummary.js';
import { qaLimitations } from './qaLimitations.js';

export const isQaEvidenceRun = session => session?.mode === 'qa' && session.hybrid?.version === 2;

const PHASE_TONE = { done: 'pass', running: 'active', failed: 'fail', skipped: 'gap', pending: 'neutral' };
const PHASE_LABEL = { done: 'Done', running: 'In progress', failed: 'Did not complete', skipped: 'Skipped', pending: 'Waiting' };
const SEVERITY_TONE = { critical: 'fail', high: 'fail', medium: 'gap', low: 'neutral', info: 'neutral' };
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

function browserLabel(session) {
	const journey = session.hybrid?.signedInJourney ?? session.report?.qaEngine?.signedInJourney;
	if (journey) {
		const observed = new Set(journey.views.map(view => view.runtime?.engine).filter(Boolean));
		const names = [...observed].map(engine => ({ chromium: 'Chromium', firefox: 'Firefox' })[engine] ?? engine);
		return [`${journey.views.length} selected views`, names.join(' and ') || 'Awaiting browser launch'];
	}
	const env = session.environmentSnapshot;
	const facts = session.runtimeFacts;
	const engine = facts?.launchedEngineId || session.engine;
	const engineLabel = ({ chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' })[engine] || engine || 'Browser';
	// Phase 13 S3 (#23582): Safari provenance — REAL Safari (WebDriver) when
	// the resolution upgraded the selection, the honest engine-equivalent
	// label otherwise; never a claim of branded Safari from WebKit.
	const safariProvenance = (env?.browserCode === 'safari' || engine === 'webkit') && env?.browserCode === 'safari'
		? (env?.browserSupport?.realSafari ? ' · REAL Safari (WebDriver)' : ' · engine-equivalent')
		: '';
	return [env?.device ? `${env.device} · ${[env.browser, env.browserVersion].filter(Boolean).join(' ')}` : 'Desktop, tablet and mobile viewports',
		[engineLabel, facts?.browserVersion].filter(Boolean).join(' ') + safariProvenance];
}

/**
 * Phase 3.3 (#24830): compact re-render signature pieces for the runtime
 * facts and the blocker sources — coarse enough to stay cheap on every live
 * poll, specific enough that any transition (fallback flag, viewport change,
 * scenario blocked, limitation added) re-renders the new cards.
 */
const runtimeFactsSignatureOf = session => {
	const facts = session?.runtimeFacts ?? {};
	return [facts.launchedEngineId, facts.browserVersion, facts.platform, facts.viewport?.width, facts.viewport?.height, facts.devicePixelRatio, facts.executionLevel, facts.brandedBinary?.fallbackUsed ? 1 : 0].map(v => v ?? '').join('|');
};
const blockerSignatureOf = session => {
	const state = session?.hybrid ?? {};
	const scenarios = (state.plan?.scenarios ?? []).map(s => `${s.id}:${s.state}:${s.reason ?? ''}`).join(';');
	const limitations = (state.limitations ?? session?.report?.qaEngine?.limitations ?? []).map(l => String(l?.message ?? l ?? '')).join(';');
	const navFailure = session?.report?.navigationFailure ? `${session.report.navigationFailure.category}:${session.report.navigationFailure.originalError ?? ''}` : '';
	return `${scenarios}||${limitations}||${navFailure}`;
};

function appendFormOutcomes(root, create, session) {
	const outcomes = session.report?.qaEngine?.formOutcomes ?? session.hybrid?.formOutcomes ?? [];
	const checks = session.report?.qaEngine?.formValidation ?? session.hybrid?.pageReview?.formValidation ?? [];
	const gaps = session.report?.qaEngine?.formSaveGaps ?? [];
	if (!outcomes.length && !checks.length && !gaps.length) return;
	const card = create('section', 'qe-card');
	card.append(create('h3', '', 'Form outcomes'));
	for (const gap of gaps) card.append(create('p', 'qe-notice', 'Coverage gap · ' + gap));
	const screenshot = (row, id, label) => {
		if (!id) return;
		const link = create('a', 'qe-link', label);
		link.href = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(id)}`;
		link.target = '_blank';
		link.rel = 'noopener';
		row.append(link);
	};
	const displayedChecks = new Set();
	for (const outcome of outcomes) {
		const item = create('section', 'qe-details');
		const validated = outcome.validation && outcome.submitted && outcome.receipt;
		const label = validated ? 'Submission confirmed' : outcome.postStatus >= 400 ? 'Submission rejected' : outcome.submitted ? 'Submitted · confirmation unverified' : 'Validation observed · submission unverified';
		item.append(create('h4', '', `${outcome.path} · Form ${outcome.form} · ${label}`));
		const check = checks.find(entry => entry.path === outcome.path && entry.form === outcome.form && entry.field === outcome.field && entry.status === 'passed' && entry.detail?.includes(outcome.validation));
		if (check) displayedChecks.add(check);
		const fieldLabel = outcome.field ? `Empty required field (${outcome.field})` : 'Empty required field';
		item.append(create('p', '', `${fieldLabel}: “${outcome.validation}”`));
		if (outcome.submitted) item.append(create('p', '', 'The browser submitted the corrected field to the form endpoint.' + (outcome.postStatus ? ' HTTP ' + outcome.postStatus + '.' : '')));
		if (validated) item.append(create('p', '', `Receipt: “${outcome.receipt.heading}” · HTTP ${outcome.receipt.status} · ${outcome.receipt.path}`));
		if (validated && outcome.receipt.kind === 'in-page') item.append(create('p', '', 'Server reference matched the visible receipt: ' + outcome.receipt.reference));
		screenshot(item, check?.artifactId, 'View validation screenshot');
		screenshot(item, outcome.artifactId, 'View receipt screenshot');
		card.append(item);
	}
	for (const check of checks) {
		if (displayedChecks.has(check)) continue;
		const row = create('p', '', [check.path, 'Form ' + check.form, 'Required-field check: ' + check.status, check.field, check.detail].filter(Boolean).join(' · '));
		screenshot(row, check.artifactId, 'View validation screenshot');
		card.append(row);
	}
	if (!outcomes.length) {
		card.append(create('p', '', 'A successful submission receipt was not verified in this report.'));
		// Older runs have action observations but no structured form receipts.
		// Show the recorded change without deriving a pass from model commentary.
		if (!session.report?.qaEngine?.formOutcomes && !session.hybrid?.formOutcomes?.length) {
			const observations = (session.activities ?? []).filter(item => /^qa_explore_(?:type|press|click)$/.test(item.toolName))
				.map(item => String(item.summary ?? '').split('\n')[0])
				.filter(text => /^RESULT: URL changed to .*\. Appeared: (?:record|project|item|form|request) (?:saved|created|submitted)\b/i.test(text));
			for (const text of [...new Set(observations)].slice(0, 3)) card.append(create('p', '', 'Recorded browser action · ' + text));
		}
	}
	root.append(card);
}

function appendPageResults(root, create, session, { includeValidation = true } = {}) {
	const review = session.hybrid?.pageReview;
	if (!review?.pages?.length) return;
	const card = create('section', 'qe-card');
	card.append(create('h3', '', 'Page results'));
	const screenshotLink = (label, artifactId) => {
		const link = create('a', 'qe-link', label);
		link.href = '/api/sessions/' + encodeURIComponent(session.id) + '/artifacts/' + encodeURIComponent(artifactId);
		link.target = '_blank';
		link.rel = 'noopener';
		return link;
	};
	for (const page of review.pages) {
		const section = create('section', 'qe-details');
		section.append(create('h4', '', page.path));
		for (const check of page.checks) section.append(create('p', '', `${check.name} · ${check.status} · ${check.detail}`));
		if (page.screenshot) section.append(screenshotLink('View screenshot', page.screenshot));
		card.append(section);
	}
	const journey = review.journey;
	if (journey) {
		card.append(create('p', '', [journey.control ? 'Click “' + journey.control + '”' : 'Navigation', journey.status, journey.detail, journey.expected && 'Expected ' + journey.expected, journey.actual && 'Observed ' + journey.actual].filter(Boolean).join(' · ')));
	}
	const menu = review.mobileMenu;
	if (menu) {
		const section = create('section', 'qe-details');
		section.append(create('h4', '', 'Mobile navigation menu · ' + (menu.status === 'not_applicable' ? 'Not applicable' : menu.status)));
		section.append(create('p', '', [review.pages[0].path, menu.viewport, menu.control].filter(Boolean).join(' · ')));
		if (menu.expected) section.append(create('p', '', 'Expected · ' + menu.expected));
		if (menu.detail) section.append(create('p', '', 'Observed · ' + menu.detail));
		for (const item of menu.evidence ?? []) section.append(screenshotLink(item.label, item.artifactId));
		card.append(section);
	}
	if (includeValidation && review.formValidation?.length) {
		const section = create('section', 'qe-details');
		section.append(create('h4', '', 'Required-field validation'));
		for (const check of review.formValidation) {
			const row = create('p', '', [check.path, 'Form ' + check.form, check.status, check.field, check.detail].filter(Boolean).join(' · '));
			if (check.artifactId) row.append(' ', screenshotLink('View validation screenshot', check.artifactId));
			section.append(row);
		}
		card.append(section);
	}
	root.append(card);
}

/**
 * Phase XB1 (#23153): the engine dimension label for a finding card badge.
 * 'chromium + firefox' for cross-engine correlated findings, the single
 * engine otherwise; falsy (no badge) when the finding has no engine data —
 * legacy findings render exactly as before.
 */
function enginesOfFinding(finding) {
	const engines = Array.isArray(finding.engines) && finding.engines.length
		? finding.engines
		: finding.engine ? [finding.engine] : [];
	return engines.length ? engines.join(' + ') : '';
}

/** Phase XB1 (#23153): one honest line of browser facts under the finding
 *  body — only from fields the backend actually recorded. */
function browserLineOfFinding(finding) {
	const parts = [];
	const engines = enginesOfFinding(finding);
	if (engines && engines.includes('+')) parts.push(`Browsers: ${engines}`);
	if (finding.browserVersion) parts.push(`${enginesOfFinding(finding) || 'browser'} ${finding.browserVersion}`);
	if (finding.platform) parts.push(finding.platform);
	if (finding.pagePath) parts.push(`path ${finding.pagePath}`);
	return parts.join(' · ');
}


/** Phase 1.3 (#24788): structured navigation context for a finding.
 *  Reads the existing data contracts — the crawl link triple
 *  (data.link = { source, href, destination, status }, Phase XB3 Gap 5),
 *  the observed landing heading (data.link.heading / data.heading) and the
 *  check linkage (scenarioIds from the engine's publish loop). Pure read:
 *  nothing is invented, and a legacy finding without these fields yields
 *  an empty list so the card renders exactly as before. */
export function navigationContextOfFinding(finding) {
	const data = finding?.data;
	// Phase 1.3 (#24788): the qa-evidence endpoint forwards a whitelisted
	// `navigation` projection (label/href/destination/heading) and a flat
	// `heading`; the session payload carries the raw crawl triple under
	// data.link. Both shapes map here; neither is invented.
	const link = finding?.navigation ?? data?.link;
	const out = [];
	if (link && typeof link === 'object') {
		const label = finding.element?.accessibleName ?? data?.linkLabel ?? link.label;
		if (label) out.push({ key: 'linkLabel', label: 'Link', value: label });
		const expected = link.expectedDestination ?? link.expected ?? (typeof link.href === 'string' ? link.href : undefined);
		if (expected) out.push({ key: 'expectedDestination', label: 'Expected destination', value: expected });
		if (link.destination) out.push({ key: 'actualDestination', label: 'Actual destination', value: link.destination });
		const heading = link.heading ?? finding?.heading ?? data?.heading ?? data?.observedHeading;
		if (heading) out.push({ key: 'observedHeading', label: 'Observed heading', value: heading });
	}
	// Phase 2.3 (#24826): the navigation-engine finding shape — structured
	// destination fields on data (served flat by the qa-evidence projection
	// too). Additive: findings without these fields keep the exact legacy
	// output above.
	if (!out.length) {
		const label = data?.linkLabel ?? finding?.navigation?.label ?? null;
		if (label) out.push({ key: 'linkLabel', label: 'Link', value: label });
		const expected = data?.expectedDestination ?? finding?.expectedDestination ?? null;
		if (expected) out.push({ key: 'expectedDestination', label: 'Expected destination', value: expected });
		const actual = data?.actualDestination ?? finding?.actualDestination ?? null;
		if (actual) out.push({ key: 'actualDestination', label: 'Actual destination', value: actual });
		const heading = data?.observedHeading ?? finding?.observedHeading ?? finding?.heading ?? null;
		if (heading) out.push({ key: 'observedHeading', label: 'Observed heading', value: heading });
	}
	return out;
}

/** Check IDs (plan scenario ids) linked to a finding. Accepts the served
 *  `checkIds` projection (qa-evidence endpoint) or the raw scenarioIds /
 *  scenarioId fields from the session payload. */
export function checkIdsOfFinding(finding) {
	const projected = Array.isArray(finding?.checkIds) ? finding.checkIds : [];
	const ids = projected.length ? projected
		: Array.isArray(finding?.scenarioIds) ? finding.scenarioIds : finding?.scenarioId ? [finding.scenarioId] : [];
	return ids.filter(id => id).slice(0, 8);
}

// Phase 2.3 merge: keep BOTH sides — Phase 1.3 mapping helpers (HEAD) and
// DEV's extended present() signature (network runtime / edge dynamic /
// UI consistency filters + comparison). The two helpers sit above present().
function present(root, session, evidence, { api, live, error, retry, onFinding, onFindings, onActivity, domSnapshotData, layoutData, a11yData, dynamicData, runtimeData, domCompareData, safariDefectData, crossBrowserData, crossBrowserComparison, findingFilters, networkRuntimeFilters, edgeDynamicFilters, uiConsistencyFilters, onNetworkRuntimeIssueStatus, onNetworkRuntimeRerun, onEdgeDynamicIssueStatus, onEdgeDynamicRerun, rerender }) {
	const doc = root.ownerDocument;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const button = (text, action) => {
		const node = create('button', 'qe-link', text);
		node.type = 'button';
		node.onclick = action;
		return node;
	};
	const badge = (label, tone) => {
		const node = create('span', 'qe-badge', label);
		node.dataset.tone = tone;
		return node;
	};
	const details = label => {
		const node = create('details', 'qe-details');
		node.append(create('summary', '', label));
		return node;
	};
	const state = session.hybrid ?? {};
	const coverage = state.coverage ?? {};
	const findings = session.findings ?? [];
	const status = runPresentationLabel(session);
	// Phase 13.2: DOM Engine module statuses (live) ride the same session
	// state the workspace already renders from — no separate fetch.
	const domModules = state.domIntelligence;
	const workspace = create('section', 'qe-workspace');
	const title = live ? 'Test progress' : 'QA results';
	workspace.setAttribute('aria-label', title);

	// Header: status, browser, current phase.
	const hero = create('header', 'qe-hero');
	const heading = create('div', 'qe-hero-heading');
	heading.append(create('h2', '', title));
	const tone = session.report?.verdict === 'fail' ? 'fail' : session.status === 'running' ? 'active' : ['error', 'interrupted'].includes(session.status) ? 'gap' : session.report?.verdict === 'pass' ? 'pass' : 'neutral';
	heading.append(badge(status, tone));
	hero.append(heading);
	const current = (state.phases ?? []).find(phase => phase.status === 'running');
	if (session.status === 'running' && current) hero.append(create('p', '', `${current.label}…`));
	else if (session.report?.summary) hero.append(create('p', '', session.report.summary));
	const [device, engine] = browserLabel(session);
	const environment = create('div', 'qe-browser');
	environment.append(create('strong', '', device), create('span', '', engine));
	hero.append(environment);
	workspace.append(hero);

	// #24400 Phase 4: navigation diagnostics card — renders ONLY when the run
	// recorded a structured navigationFailure (blocked runs from #24398).
	// Every field is drawn from the recorded execution data; nothing is
	// invented. Runs without the record (the overwhelming majority) are
	// byte-identical — no card, no layout shift.
	const navFailure = session.report?.navigationFailure;
	if (navFailure?.category) {
		const navCard = create('section', 'qe-card');
		navCard.setAttribute('data-navigation-failure', navFailure.category);
		navCard.append(create('h3', '', 'Navigation diagnostics'));
		if (navFailure.headline) navCard.append(create('p', '', navFailure.headline));
		const dl = create('dl');
		dl.className = 'review-detail-grid';
		for (const [label, value] of [
			['Target URL', navFailure.targetUrl],
			['Browser', [navFailure.browser, navFailure.browserVersion].filter(Boolean).join(' ') || null],
			['Execution host', navFailure.executionHost],
			['Execution stage', navFailure.executionStage],
			['Status', 'FAILED'],
			['Error category', navFailure.category],
			['Original error', navFailure.originalError ? String(navFailure.originalError).split('\n')[0] : null],
			['HTTP status', Number.isFinite(navFailure.httpStatus) ? navFailure.httpStatus : null],
			['Retry attempts', Array.isArray(navFailure.attempts) ? `${navFailure.attempts.length} (${navFailure.attempts.map(a => `#${a.attempt} ${a.category}`).join(', ')})` : (navFailure.attemptCount ?? 0) || null],
			['Final URL', navFailure.finalUrl && navFailure.finalUrl !== navFailure.targetUrl ? navFailure.finalUrl : null],
			['Document readiness', navFailure.readiness],
			['Timestamp', navFailure.ts ? new Date(navFailure.ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : null]
		]) {
			if (value === undefined || value === null || value === '') continue;
			const row = create('div', 'review-detail-row');
			row.append(create('dt', '', label), create('dd', '', String(value)));
			dl.append(row);
		}
		navCard.append(dl);
		if (navFailure.recommendedAction) navCard.append(create('p', '', 'Recommended action: ' + navFailure.recommendedAction));
		workspace.append(navCard);
	}

	// Show the observed browser environment for every QA run. Safari-specific
	// WebDriver and provenance fields are present only when applicable.
	const safariMeta = safariBrowserMetadata(session);
	if (safariMeta) {
		const metaCard = create('section', 'qe-card');
		metaCard.append(create('h3', '', 'Browser execution environment'));
		const grid = create('dl');
		grid.className = 'review-detail-grid';
		for (const [label, value] of [
			['Browser', safariMeta.browserName],
			['Browser version', safariMeta.browserVersion],
			['Engine', safariMeta.engineId],
			['WebDriver', safariMeta.webdriverStatus],
			['Operating system', [safariMeta.operatingSystem, safariMeta.osVersion].filter(Boolean).join(' ') || null],
			['Viewport', typeof safariMeta.viewport === 'string' ? safariMeta.viewport : (safariMeta.viewport ? `${safariMeta.viewport.width}×${safariMeta.viewport.height}` : null)],
			['Device pixel ratio', safariMeta.devicePixelRatio],
			['Browser session', safariMeta.sessionId],
			['Execution', safariMeta.executionId],
			['Target', safariMeta.targetUrl],
			['Started', typeof safariMeta.startedAt === 'string' ? safariMeta.startedAt : (safariMeta.startedAt ? new Date(safariMeta.startedAt).toLocaleString() : null)],
			['Completed', typeof safariMeta.completedAt === 'string' ? safariMeta.completedAt : (safariMeta.completedAt ? new Date(safariMeta.completedAt).toLocaleString() : null)],
			['Provenance', safariMeta.safariProvenance],
		]) {
			if (value === undefined || value === null || value === '') continue;
			grid.append(create('dt', '', label), create('dd', '', String(value)));
		}
		metaCard.append(grid);
		workspace.append(metaCard);
	}
	if (error) {
		const notice = create('p', 'qe-notice', 'Live results could not be refreshed. ');
		notice.append(button('Retry', retry));
		workspace.append(notice);
	}

	// Phase 4.3: the Results summary — every saved scenario outcome with its
	// evidence (0bec89f contract: .rs-row rows with data-check-id, link
	// destination controls, per-check screenshots, review groups). The chosen
	// filter and open checks survive live refreshes. Falls back to nothing
	// when the session has no scenario data yet (older/foreign runs).
	const previous = typeof root?.querySelector === 'function' ? root.querySelector('.rs') : null;
	const summaryView = renderResultsSummary(session, {
		document: doc,
		onFinding,
		filter: previous?.querySelector('.rs-filter.is-on')?.dataset.outcome,
		open: [...(previous?.querySelectorAll('.rs-row details[open]') ?? [])].map(node => node.closest('.rs-row').dataset.checkId)
	});
	if (api && session.status === 'done' && session.mode === 'qa' &&
		session.report?.qaEngine?.plan?.scenarios?.some(check => check.navigation?.controls?.length)) {
		const old = root.querySelector?.('.qa-journeys');
		workspace.append(old?.dataset?.run === session.id ? old : journeyPanel(doc, api, session.id));
	}
	if (summaryView) workspace.append(summaryView);

	// Metrics.
	const metrics = create('div', 'qe-metrics');
	const metric = (value, label) => { const node = create('div', 'qe-metric'); node.append(create('span', '', label), create('strong', '', String(value ?? 0))); metrics.append(node); };
	metric(findings.length, findings.length === 1 ? 'finding' : 'findings');
	const signedInJourney = state.signedInJourney ?? session.report?.qaEngine?.signedInJourney;
	metric(coverage.pages, signedInJourney ? 'journey pages verified' : 'pages audited');
	metric((coverage.viewports ?? []).length, signedInJourney ? 'browser views' : 'viewports');
	metric(coverage.interactions, signedInJourney ? 'journey actions dispatched' : 'controls & animations tested');
	metric(coverage.forms, 'forms tested');
	metric(coverage.securityChecks, 'security checks');
	if (coverage.exploration) metric(coverage.exploration, 'AI exploration steps');
	workspace.append(metrics);
	appendPageResults(workspace, create, session, { includeValidation: false });


	// Coverage and the dynamic plan replace the old fixed phase list.
	const coverageView = coverageCard(create, session);
	if (coverageView) workspace.append(coverageView);
	const scenarioView = scenarioCard(create, session, { live });
	if (scenarioView) workspace.append(scenarioView);
	const phases = create('section', 'qe-card qx-stages');
	phases.append(create('h3', '', 'Stages'));
	const phaseList = create('ol', 'qe-list qe-phases');
	for (const phase of state.phases ?? []) {
		const item = create('li', 'qe-phase');
		item.dataset.status = phase.status;
		item.append(badge(PHASE_LABEL[phase.status] ?? phase.status, PHASE_TONE[phase.status] ?? 'neutral'), create('span', '', ` ${phase.label}`));
		if (phase.detail) item.append(create('small', '', ` — ${phase.detail}`));
		phaseList.append(item);
	}
	phases.append(phaseList);
	workspace.append(phases);

	// DOM Engine module execution status (Phase 13.2): live per-module
	// statuses with ACTUAL counts. Renders only when the run streams DOM
	// Intelligence data (all DOM flags OFF → card absent, workspace
	// byte-identical to pre-Phase-13.2).
	if (domModules) {
		const domModulesCard = create('section', 'qe-card');
		// Phase 13 S3 (#23582): pass the session so the module card projects
		// the spec's 9-state phase-level vocabulary from the same rows.
		appendDomModulesCard(domModulesCard, create, domModules, { live: session.status === 'running', session });
		if (domModulesCard.children.length) workspace.append(domModulesCard);
	}

	// Unified DOM Interaction Testing steps timeline (#25136 Phase 3):
	// the stashed raw interaction cycles with per-step detail and evidence
	// links. Renders only when interaction cycles are on record (gate off →
	// card absent, workspace unchanged — honest absence, never a placeholder).
	{
		const interactionCycles = session.domIntelPhaseReports?.interaction;
		if (Array.isArray(interactionCycles) && interactionCycles.length) {
			const interactionCard = create('section', 'qe-card');
			appendInteractionRunsCard(interactionCard, create, interactionCycles, { sessionId: session.id, live: session.status === 'running' });
			if (interactionCard.children.length) workspace.append(interactionCard);
		}
	}

	// Cross-run DOM comparison (Phase 13.5): previous vs current module
	// results, only for comparable runs (same target, DOM data both sides).
	// Renders only when comparison data loaded; honest reason text otherwise
	// comes from the API body itself — never fabricated.
	if (domCompareData) {
		const compareCard = create('section', 'qe-card');
		appendDomCompareCard(compareCard, create, domCompareData);
		if (compareCard.children.length) workspace.append(compareCard);
	}

	// Safari defect review (Phase 13 S5, #23584): ladder counts + one line per
	// Safari-stamped finding, from the run's existing safari-defects REST
	// surface. Empty queue / no stamp → card absent; detail transitions live in
	// the finding review dialog's ladder section.
	if (safariDefectData && Array.isArray(safariDefectData.queue) && safariDefectData.queue.length) {
		const safariCard = create('section', 'qe-card');
		appendSafariDefectQueueCard(safariCard, create, safariDefectData);
		if (safariCard.children.length) workspace.append(safariCard);
	}

	// Cross-browser sub-executions (Phase XB2): one row per additional
	// engine the fan-out really launched — real browser version when it ran,
	// honest blocked/failed + reason when it did not. Renders only for runs
	// that recorded sub-executions (single-engine runs: card absent).
	if (crossBrowserData?.subExecutions?.length) {
		const xbCard = create('section', 'qe-card');
		const xbHead = create('div', 'qe-section-head');
		xbHead.append(create('h3', '', `Cross-browser executions (${crossBrowserData.subExecutions.length})`));
		xbCard.append(xbHead);
		const list = create('div', 'qe-phase-list');
		for (const sub of crossBrowserData.subExecutions) {
			const row = create('div', 'qe-phase');
			row.dataset.state = sub.status;
			const engineLabel = `${sub.engine}${sub.runtimeFacts?.browserVersion ? ` ${String(sub.runtimeFacts.browserVersion).split('.')[0]}` : ''}`;
			const state = sub.status === 'completed' ? 'done' : sub.status;
			row.append(create('span', 'qe-phase-badge', state));
			row.append(create('span', '', ` ${engineLabel} — ${sub.status}`));
			if (sub.runtimeFacts?.viewport) row.append(create('small', '', ` · ${sub.runtimeFacts.viewport.width}×${sub.runtimeFacts.viewport.height}`));
			if (sub.reason) row.append(create('small', '', ` · ${sub.reason}`));
			if (sub.cycles?.inspection?.elements) row.append(create('small', '', ` · inspected ${sub.cycles.inspection.elements} elements`));
			list.append(row);
		}
		xbCard.append(list);
		workspace.append(xbCard);

		// Phase XB4 (#23156): Cross-Browser Bug Comparison Dashboard —
		// tiles + per-browser table + page × engine matrix, built ONLY from
		// the real sub-executions and the engine-stamped findings above.
		const dashboardModel = computeCrossBrowserDashboard({
			crossBrowserData,
			findings,
			primaryEngine: session.engine ?? session.runtimeFacts?.launchedEngineId ?? null
		});
		if (dashboardModel) {
			const dashCard = create('section', 'qe-card');
			appendCrossBrowserDashboardCard(dashCard, create, dashboardModel, { onFinding });
			if (dashCard.children.length) workspace.append(dashCard);
		}

		// UCB-06 (#24465): the structured comparison & compatibility report —
		// engine coverage rows with per-engine evidence links, classification
		// lists (severity preserved), and the screenshot-comparison policy.
		// Absent for single-engine runs; nothing fabricated.
		if (crossBrowserComparison?.engines?.length) {
			const comparisonCard = create('section', 'qe-card');
			appendCrossBrowserComparisonCard(comparisonCard, create, crossBrowserComparison, { onFinding });
			if (comparisonCard.children.length) workspace.append(comparisonCard);
		}
	}

	// Findings grouped by severity.
	appendFormOutcomes(workspace, create, session);

	// Dec-15 (#24838): Plan ↔ Results reconciliation — the plan's scenario
	// state counts next to the findings count, with not-executed items
	// explicit (never folded into Passed). Renders only when the run
	// recorded a plan summary.
	const planReconCard = create('section', 'qe-card');
	appendPlanReconciliationCard(planReconCard, create, session, { findings: findings });
	if (planReconCard.children.length) workspace.append(planReconCard);

	// Phase 3.3 (#24829): the four tool outcome rows — navigation, form
	// validation, scrolling, layout — one table with the full field set
	// (run id, check id, tool, URL, section, expected/actual, status,
	// bug description, evidence). Renders only when the run recorded checks.
	const toolOutcomesCard = create('section', 'qe-card');
	appendToolOutcomesCard(toolOutcomesCard, create, session, { layoutAnalyses: layoutData?.analyses ?? [], findings: findings });
	if (toolOutcomesCard.children.length) workspace.append(toolOutcomesCard);

	// Phase 3.3 (#24830): explicit blocker presentation — the recorded
	// launch failures, model unavailability, permission restrictions,
	// blocked controls and missing evidence, never silently dropped.
	const blockersCard = create('section', 'qe-card');
	appendBlockersCard(blockersCard, create, session, { findings: findings });
	if (blockersCard.children.length) workspace.append(blockersCard);

	// Phase 3.3 (#24830): ACTUAL browser/runtime metadata (observed facts,
	// not the selected configuration) — renders only when a runtime record
	// or environment snapshot exists.
	const runtimeMetaCard = create('section', 'qe-card');
	appendBrowserMetadataCard(runtimeMetaCard, create, session);
	if (runtimeMetaCard.children.length) workspace.append(runtimeMetaCard);

	// Phase XB4 (#23156): browser / page-URL / category / severity / status
	// filters on the findings card — client-side over the real finding rows,
	// additive (no filters selected → exact prior behavior). State lives in
	// the workspace closure so re-renders (live polling) keep the selection.
	const filterState = findingFilters ?? { engine: '', url: '', category: '', severity: '', status: '', checkId: '' };
	const scheduleRerender = () => { if (typeof rerender === 'function') rerender(); };
	const filterBar = create('div', 'qe-filter-bar');
	const visibleFindings = () => findings.filter(f => {
		if (filterState.engine) {
			const engines = f.engines?.length ? f.engines : (f.engine ? [f.engine] : []);
			if (!engines.includes(filterState.engine)) return false;
		}
		if (filterState.url && !String(f.url ?? '').toLowerCase().includes(filterState.url.toLowerCase())) return false;
		if (filterState.category && String(f.category ?? '').toLowerCase() !== filterState.category) return false;
		if (filterState.severity && f.severity !== filterState.severity) return false;
		if (filterState.status && f.status !== filterState.status) return false;
		// Navigation Testing Engine (#24510): a Check ID (NAV-XXX) search —
		// the same identifier travels with the check, the finding, the
		// screenshot evidence, the bug report and the dashboard.
		if (filterState.checkId && !String(f.data?.checkId ?? '').toLowerCase().includes(filterState.checkId.toLowerCase())) return false;
		return true;
	});
	if (findings.length) {
		const engineChoices = [...new Set(findings.flatMap(f => (f.engines?.length ? f.engines : (f.engine ? [f.engine] : []))))];
		const categoryChoices = [...new Set(findings.map(f => f.category).filter(Boolean))];
		const statusChoices = [...new Set(findings.map(f => f.status).filter(Boolean))];
		const addSelect = (key, label, choices) => {
			if (!choices.length) return;
			const select = create('select', 'qe-filter-select');
			const allOption = create('option', '', `${label}: all`);
			select.append(allOption);
			for (const choice of choices) {
				const option = create('option', '', `${label}: ${choice}`);
				option.value = choice;
				select.append(option);
			}
			if (filterState[key]) select.value = filterState[key];
			select.addEventListener('change', () => {
				filterState[key] = select.value === `${label}: all` ? '' : select.value;
				scheduleRerender();
			});
			filterBar.append(select);
		};
		const addSearch = (key, placeholder) => {
			const input = create('input', 'qe-filter-input');
			input.type = 'search';
			input.placeholder = placeholder;
			if (filterState[key]) input.value = filterState[key];
			input.addEventListener('input', () => { filterState[key] = input.value; scheduleRerender(); });
			filterBar.append(input);
		};
		addSelect('engine', 'browser', engineChoices);
		addSearch('url', 'Filter by page URL');
		// Navigation Check ID (NAV-XXX) — searchable across the evidence.
		addSearch('checkId', 'Filter by Check ID (e.g. NAV-001)');
		addSelect('category', 'category', categoryChoices);
		addSelect('severity', 'severity', SEVERITIES.filter(s => findings.some(f => f.severity === s)));
		addSelect('status', 'status', statusChoices);
	}
	const findingCard = create('section', 'qe-card');
	const findingHead = create('div', 'qe-section-head');
	const shownFindings = () => filterState.engine || filterState.url || filterState.category || filterState.severity || filterState.status || filterState.checkId ? visibleFindings() : findings;
	findingHead.append(create('h3', '', `Findings (${shownFindings().length}${shownFindings().length !== findings.length ? ` of ${findings.length}` : ''})`));
	if (findings.length && onFindings) findingHead.append(button('Open findings', onFindings));
	findingCard.append(findingHead);
	if (filterBar.children.length) findingCard.append(filterBar);
	if (!findings.length) findingCard.append(create('p', '', session.status === 'running' ? 'Findings appear here once candidates are verified at the end of the run.' : 'No verified defects were found.'));
	else if (!shownFindings().length) findingCard.append(create('p', '', 'No findings match the selected filters.'));
	if (!findings.length || shownFindings().length) for (const severity of SEVERITIES) {
		const group = shownFindings().filter(finding => finding.severity === severity);
		if (!group.length) continue;
		const section = create('div', 'qe-finding-group');
		section.append(create('h4', '', `${severity[0].toUpperCase()}${severity.slice(1)} (${group.length})`));
		for (const finding of group) {
			const row = create('article', 'qe-finding');
			row.dataset.findingId = finding.id;
			// #23142 reference layout: two-section card — info LEFT, the
			// actual captured screenshot thumbnail RIGHT (stacked on narrow
			// screens via CSS). Findings without an artifact keep the exact
			// pre-existing single-column structure.
			const shots = finding.artifactId ? [{ artifactId: finding.artifactId, label: finding.title }] : [];
			const body = create(shots.length ? 'div' : 'div', 'qe-finding-body');
			const info = create('div', 'qe-finding-info');
			const head = create('div', 'qe-finding-head');
			head.append(badge(finding.category ?? 'general', SEVERITY_TONE[severity]), create('strong', '', ` ${finding.title}`));
			// Phase XB1 (#23153): the engine dimension — a real browser badge on
			// the card (chromium / firefox / webkit), plus a cross-browser note
			// when a correlated finding spanned engines. Rendered only when the
			// data exists; legacy findings keep the exact prior layout.
			const engineLabel = enginesOfFinding(finding);
			if (engineLabel) head.append(badge(engineLabel, 'qx-gate qx-gate-neutral'));
			info.append(head);
			const where = [finding.url, finding.viewports?.length ? finding.viewports.join(', ') : '', finding.selector].filter(Boolean).join(' · ');
			if (where) info.append(create('small', 'qe-path', where));
			info.append(create('p', '', finding.actual));
			const browserLine = browserLineOfFinding(finding);
			if (browserLine) info.append(create('small', 'qe-path', browserLine));
			// Phase 1.3 (#24788): navigation context — link label, expected
			// and actual destination, observed heading — plus the check ids
			// (plan scenarios) the finding confirmed. Rendered only from the
			// structured fields; legacy findings without them keep the exact
			// prior card layout.
			const navContext = navigationContextOfFinding(finding);
			if (navContext.length) {
				const nav = create('small', 'qe-path');
				nav.textContent = navContext.map(item => `${item.label}: ${item.value}`).join(' · ');
				info.append(nav);
			}
			const checkIds = checkIdsOfFinding(finding);
			if (checkIds.length) {
				const checks = create('small', 'qe-path');
				checks.textContent = `Check${checkIds.length > 1 ? 's' : ''}: ${checkIds.join(', ')}`;
				info.append(checks);
			}
			const actions = create('div', 'qe-finding-actions');
			if (onFinding) actions.append(button('Details', () => onFinding(finding.id)));
			actions.append(button('Copy fix prompt', async event => {
				try {
					await navigator.clipboard.writeText(buildFindingFixPrompt(finding, { targetUrl: session.targetUrl, mode: 'qa' }));
					event.target.textContent = 'Copied';
				} catch { event.target.textContent = 'Copy failed'; }
			}));
			const evidenceLinks = (Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : []).slice(0, 40)
				.map(ref => screenshotEvidenceLink(session.id, ref)).filter(Boolean);
			for (const link of evidenceLinks) link.className = 'qe-link';
			actions.append(...evidenceLinks);
			if (!evidenceLinks.length && finding.artifactId) {
				const link = create('a', 'qe-link', 'Screenshot');
				link.href = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(finding.artifactId)}`;
				link.target = '_blank';
				link.rel = 'noopener';
				actions.append(link);
			}
			info.append(actions);
			body.append(info);
			if (shots.length && !live) {
				const figure = screenshotFigure({ sessionId: session.id, shots, create, altBase: `Screenshot: ${finding.title}` });
				if (figure) body.append(figure);
			}
			row.append(body);
			section.append(row);
		}
		findingCard.append(section);
	}
	workspace.append(findingCard);

	// DOM Snapshot & Change Detection (Phase 05.6): history timeline +
	// before/after diff summaries, additive to the existing workspace.
	// Renders only when the run stored snapshot data (feature is opt-in).
	if (domSnapshotData) {
		const snapshotCard = create('section', 'qe-card');
		appendDomSnapshotCard(snapshotCard, create, domSnapshotData, { sessionId: session.id });
		if (snapshotCard.children.length) workspace.append(snapshotCard);
	}

	// CSS & Layout Analysis (Phase 06.7): layout findings card with
	// detection statuses and visual-baseline outcomes, additive to the
	// workspace. Renders only when the run stored layout analyses.
	if (layoutData) {
		const layoutCard = create('section', 'qe-card');
		appendLayoutCard(layoutCard, create, layoutData, { sessionId: session.id });
		if (layoutCard.children.length) workspace.append(layoutCard);
	}

	// Accessibility Analysis (Phase 07.D): a11y scan + findings card,
	// additive to the workspace. Renders only when the run stored scans.
	if (a11yData) {
		const a11yCard = create('section', 'qe-card');
		appendA11yCard(a11yCard, create, a11yData, { sessionId: session.id });
		if (a11yCard.children.length) workspace.append(a11yCard);
	}

	// Dynamic DOM & animation findings (Phase 09 Stage 3, #23932): unified
	// Dynamic Behavior Report card, additive to the workspace. Renders only
	// when the run recorded real dynamic cycles (executed:true).
	if (dynamicData?.report) {
		const dynamicCard = create('section', 'qe-card');
		appendDynamicCard(dynamicCard, create, dynamicData, { sessionId: session.id });
		if (dynamicCard.children.length) workspace.append(dynamicCard);
	}

	// Network & runtime diagnostics (Phase 10 Stage 3, #23962): diagnostics
	// card, additive to the workspace. Renders only when the run recorded
	// real runtime diagnostics (executed:true).
	if (runtimeData?.executed) {
		const runtimeCard = create('section', 'qe-card');
		appendRuntimeCard(runtimeCard, create, runtimeData, { sessionId: session.id });
		if (runtimeCard.children.length) workspace.append(runtimeCard);
	}

	// PHASE 10N (#24415): Network & Runtime dashboard — 21 metrics derived
	// ONLY from the run's real networkRuntime cycles (stashed on the session,
	// rendered live during the run and after completion). A run without
	// cycles renders nothing — the workspace stays byte-identical.
	const networkRuntimeModel = computeNetworkRuntimeDashboard(session);
	if (networkRuntimeModel) {
		const networkRuntimeCard = create('section', 'qe-card');
		appendNetworkRuntimeDashboardCard(networkRuntimeCard, create, networkRuntimeModel, { live });
		if (networkRuntimeCard.children.length) workspace.append(networkRuntimeCard);
	}

	// PHASE 10N (#24430): Network & Runtime findings panel — the run's real
	// classified issue records with severity/category/status filters and the
	// Fixed/Open/Ignored/Requires Revalidation lifecycle (persisted via
	// PATCH /api/sessions/:id/network-runtime/issues/:issueId/status). No
	// issues → no card. Filter state lives in the workspace closure so live
	// re-renders keep the selection (same contract as findingFilters).
	const networkRuntimeIssues = collectNetworkRuntimeIssues(session);
	if (networkRuntimeIssues.length) {
		const cycles = session.domIntelPhaseReports.networkRuntime;
		for (const issue of networkRuntimeIssues) issue.subcategory ??= subcategoryOfIssue(issue, cycles) ?? undefined;
		const issueCard = create('section', 'qe-card');
		appendNetworkRuntimeFindingsPanel(issueCard, create, networkRuntimeIssues, {
			session,
			panelState: networkRuntimeFilters,
			rerender: scheduleRerender,
			setStatus: onNetworkRuntimeIssueStatus ? (issueId, status) => onNetworkRuntimeIssueStatus(issueId, status) : undefined,
			// #24927: individual test rerun — one fresh Edge revalidation
			// cycle for the issue (POST /api/sessions/:id/network-runtime/rerun).
			onRerun: onNetworkRuntimeRerun ? issue => onNetworkRuntimeRerun(issue) : undefined
		});
		if (issueCard.children.length) workspace.append(issueCard);
	}

	// UIC-12 (#24554): Cross-Page UI Consistency dashboard — 21 metrics
	// derived ONLY from the run's real uiConsistency cycles (stashed on the
	// session by the engine cycle, rendered live during the run and after
	// completion). A run without cycles renders nothing.
	const uiConsistencyModel = computeUiConsistencyDashboard(session);
	if (uiConsistencyModel) {
		const uiConsistencyCard = create('section', 'qe-card');
		appendUiConsistencyDashboardCard(uiConsistencyCard, create, uiConsistencyModel, { live });
		if (uiConsistencyCard.children.length) workspace.append(uiConsistencyCard);
	}

	// UIC-12 (#24554): Cross-Page UI Consistency findings panel — defect +
	// informational candidates with kind/severity/component filters.
	// No findings → no card.
	const uiConsistencyFindings = collectUiConsistencyFindings(session);
	if (uiConsistencyFindings.length) {
		const uicFindingsCard = create('section', 'qe-card');
		appendUiConsistencyFindingsPanel(uicFindingsCard, create, uiConsistencyFindings, {
			panelState: uiConsistencyFilters,
			rerender: scheduleRerender
		});
		if (uicFindingsCard.children.length) workspace.append(uicFindingsCard);
	}

	// Edge Dynamic DOM & Animation dashboard (PHASE 09 #24368): real
	// edgeDynamic cycles → dashboard metrics card. Renders only when the
	// run actually recorded cycles (the category was selected) — honest
	// absence otherwise, matching the networkRuntime contract.
	const edgeDynamicModel = computeEdgeDynamicDashboard(session);
	if (edgeDynamicModel) {
		const edgeDynamicCard = create('section', 'qe-card');
		appendEdgeDynamicDashboardCard(edgeDynamicCard, create, edgeDynamicModel, { live });
		if (edgeDynamicCard.children.length) workspace.append(edgeDynamicCard);
	}

	// Edge Dynamic DOM & Animation findings panel (PHASE 09 #24368):
	// severity/category/animation-type/dom-change/WCAG/browser/page/test-status/status/date
	// filters, prev→current DOM state comparison, screenshots, remediation
	// and the Fixed/Open/Ignored/Requires Revalidation lifecycle (PATCH API
	// from P5). No findings → no card.
	const edgeDynamicFindings = collectEdgeDynamicFindings(session);
	if (edgeDynamicFindings.length) {
		const edgeFindingCard = create('section', 'qe-card');
		appendEdgeDynamicFindingsPanel(edgeFindingCard, create, edgeDynamicFindings, {
			session,
			panelState: edgeDynamicFilters,
			rerender: scheduleRerender,
			setStatus: onEdgeDynamicIssueStatus ? (findingId, status) => onEdgeDynamicIssueStatus(findingId, status) : undefined,
			onRerun: onEdgeDynamicRerun ? finding => onEdgeDynamicRerun(finding) : undefined
		});
		if (edgeFindingCard.children.length) workspace.append(edgeFindingCard);
	}

	// Limitations: everything that was not tested, and why.
	const { limitations } = qaLimitations(session);
	if (limitations.length) {
		const card = create('section', 'qe-card');
		card.append(create('h3', '', 'Limitations'));
		const list = create('ul', 'qe-list');
		for (const item of limitations) list.append(create('li', '', item));
		card.append(list);
		workspace.append(card);
	}

	// Models.
	const models = session.report?.qaEngine?.models ?? state.models;
	if (models) {
		const card = details('Models used');
		const list = create('ul', 'qe-list');
		const entries = [['Reasoning model', models.reasoner], ['JEV', models.jev]];
		if (models.vision) entries.push(['Screenshot reviewer', models.vision]);
		for (const [label, model] of entries) {
			const calls = model?.calls ?? 0;
			const usage = model?.enabled === false ? 'not configured'
				: `${calls} ${calls === 1 ? 'call' : 'calls'}${model?.failures ? `, ${model.failures} failed` : ''}`;
			list.append(create('li', '', `${label} ${model?.model ?? ''}: ${usage}`));
		}
		const screenshotReview = session.report?.qaEngine?.coverage?.screenshotReview;
		if (screenshotReview) {
			const { planned, captured, verified, outsideSample } = screenshotReview;
			list.append(create('li', '', `Screenshot heading review · ${planned} planned page views, ${captured} captured, ${verified} verified.${outsideSample ? ` ${outsideSample} page views were outside the screenshot sample.` : ''}`));
		}
		card.append(list);
		workspace.append(card);
	}

	// Candidates triage dismissed (transparency).
	const dismissed = evidence?.dismissed ?? session.report?.qaEngine?.dismissed ?? [];
	if (dismissed.length) {
		const card = details(`Dismissed candidates (${dismissed.length})`);
		card.append(create('p', '', 'Automated observations that verification judged unlikely to be real defects. Review them if a result looks missing.'));
		const list = create('ul', 'qe-list');
		for (const item of dismissed) list.append(create('li', '', `${item.title} — ${item.category}, score ${item.score ?? 'n/a'}${item.reason ? ` (${item.reason})` : ''}`));
		card.append(list);
		workspace.append(card);
	}
	if (onActivity) {
		const footer = create('p', '');
		footer.append(button('Open the activity log', onActivity));
		workspace.append(footer);
	}
	root.replaceChildren(workspace);
}


const STEP_STATE = {
	done: { label: 'Done', icon: '✓' },
	running: { label: 'In progress', icon: '' },
	failed: { label: 'Did not finish', icon: '!' },
	skipped: { label: 'Skipped', icon: '–' },
	pending: { label: 'Up next', icon: '' }
};

function duration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return '';
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
}

function hostOf(url) {
	try { return new URL(url).host; } catch { return url ?? ''; }
}

/**
 * The Plan tab: a clean, scannable test plan. Progress and the current step
 * at the top, what has been covered so far, then every step with its status,
 * outcome and duration. The live browser is shown above the tabs, so it is not
 * repeated here.
 */
function presentPlan(root, session, { error, retry, onFindings }) {
	const doc = root.ownerDocument;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const state = session.hybrid ?? {};
	const coverage = state.coverage ?? {};
	const phases = state.phases ?? [];
	const findings = session.findings ?? [];
	const finished = phases.filter(phase => ['done', 'skipped', 'failed'].includes(phase.status)).length;
	const percent = phases.length ? Math.round(finished / phases.length * 100) : 0;
	const current = phases.find(phase => phase.status === 'running');
	const running = ['running', 'awaiting_input'].includes(session.status);

	const plan = create('section', 'qp');
	plan.setAttribute('aria-label', 'Test plan');
	appendQaPlayerPlan(plan, create, state.launchPlan ?? session.report?.qaEngine?.launchPlan);

	// Overview: what is happening now and how far along the run is.
	const overview = create('header', 'qp-overview');
	const top = create('div', 'qp-overview-top');
	const titles = create('div', 'qp-titles');
	titles.append(create('p', 'qp-eyebrow', `Test plan · ${hostOf(session.targetUrl)}`));
	const headline = session.status === 'awaiting_input' ? 'Waiting for your answer in the conversation'
		: running ? (current ? current.label : 'Preparing the next step')
			: session.report ? 'Testing complete' : 'Run stopped';
	titles.append(create('h2', 'qp-headline', headline));
	const sub = running && current?.detail ? current.detail : running ? `Step ${Math.min(finished + 1, phases.length)} of ${phases.length}` : session.report?.summary ?? '';
	if (sub) titles.append(create('p', 'qp-sub', sub));
	const pill = create('span', `qp-pill qp-pill-${session.status === 'awaiting_input' ? 'wait' : running ? 'live' : session.report?.verdict === 'fail' ? 'fail' : session.report ? 'done' : 'gap'}`,
		session.status === 'awaiting_input' ? 'Needs you' : running ? 'Running' : runPresentationLabel(session));
	top.append(titles, pill);
	overview.append(top);
	const progress = create('div', 'qp-progress');
	const bar = create('div', 'qp-bar');
	bar.setAttribute('role', 'progressbar');
	bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(phases.length)); bar.setAttribute('aria-valuenow', String(finished));
	bar.setAttribute('aria-label', 'Steps completed');
	const fill = create('span', 'qp-bar-fill');
	fill.style.width = `${percent}%`;
	bar.append(fill);
	progress.append(bar, create('span', 'qp-progress-label', `${finished} of ${phases.length} steps · ${percent}%`));
	overview.append(progress);
	const [, engine] = browserLabel(session);
	const meta = create('ul', 'qp-meta');
	const models = state.models ?? {};
	const viewports = coverage.viewports ?? [];
	for (const [label, value] of [
		['Viewports', viewports.length ? `${viewports[0]}${viewports.length > 1 ? ` + ${viewports.length - 1} more` : ''}` : 'Desktop, then tablet and mobile'], ['Browser', engine],
		['Signed in', state.signedInJourney ? `${state.signedInJourney.views.filter(view => view.signIn?.verified).length} of ${state.signedInJourney.views.length} views verified`
			: state.signedIn ? 'Yes, read-only' : state.loginWall ? 'No (public pages)' : 'Not needed'],
		['AI', [models.reasoner?.enabled ? 'Reasoning model' : '', models.jev?.enabled ? 'JEV verification' : ''].filter(Boolean).join(' + ') || 'Automated checks only']
	]) {
		const item = create('li');
		item.append(create('span', 'qp-meta-label', label), create('span', 'qp-meta-value', value));
		meta.append(item);
	}
	overview.append(meta);
	plan.append(overview);
	if (error) {
		const notice = create('p', 'qe-notice', 'Live progress could not be refreshed. ');
		const again = create('button', 'qe-link', 'Retry');
		again.type = 'button'; again.onclick = retry;
		notice.append(again);
		plan.append(notice);
	}

	// Coverage so far.
	const stats = create('div', 'qp-stats');
	const stat = (value, label, action) => {
		const node = create(action ? 'button' : 'div', 'qp-stat');
		if (action) { node.type = 'button'; node.onclick = action; }
		node.append(create('strong', '', String(value ?? 0)), create('span', '', label));
		stats.append(node);
	};
	stat(findings.length, findings.length === 1 ? 'Finding' : 'Findings', findings.length && onFindings ? onFindings : undefined);
	stat(coverage.pages, coverage.pages === 1 ? 'Page' : 'Pages');
	stat((coverage.viewports ?? []).length, 'Viewports');
	stat(coverage.interactions, 'Controls');
	stat(coverage.forms, 'Forms');
	stat(coverage.securityChecks, 'Security checks');
	if (!findings.length && state.candidates) stat(state.candidates, 'To verify');
	plan.append(stats);
	appendPageResults(plan, create, session);

	// Every step, in order.
	const card = create('section', 'qp-card');
	const head = create('div', 'qp-card-head');
	head.append(create('h3', '', 'Steps'), create('span', 'qp-card-note', running ? 'Updates live' : `Took ${duration((state.updatedAt ?? Date.now()) - (state.startedAt ?? Date.now()))}`));
	card.append(head);
	const list = create('ol', 'qp-steps');
	phases.forEach((phase, index) => {
		const info = STEP_STATE[phase.status] ?? STEP_STATE.pending;
		const item = create('li', 'qp-step');
		item.dataset.status = phase.status;
		if (phase.status === 'running') item.setAttribute('aria-current', 'step');
		const marker = create('span', 'qp-marker', info.icon || String(index + 1));
		marker.setAttribute('aria-hidden', 'true');
		const body = create('div', 'qp-step-body');
		body.append(create('span', 'qp-step-title', phase.label));
		if (phase.detail) body.append(create('span', 'qp-step-detail', phase.detail));
		const side = create('div', 'qp-step-side');
		side.append(create('span', 'qp-step-state', info.label));
		const took = phase.status !== 'skipped' && phase.startedAt && phase.endedAt ? (phase.endedAt - phase.startedAt < 1000 ? '<1s' : duration(phase.endedAt - phase.startedAt)) : '';
		if (took) side.append(create('span', 'qp-step-time', took));
		item.append(marker, body, side);
		list.append(item);
	});
	card.append(list);
	plan.append(card);
	const scenarioView = scenarioCard(create, session, { live: running });
	if (scenarioView) plan.append(scenarioView);
	const coverageView = coverageCard(create, session);
	if (coverageView) plan.append(coverageView);

	// What could not be covered, as soon as it is known.
	const { gaps } = qaLimitations(session);
	if (gaps.length) {
		const callout = create('section', 'qp-gaps');
		callout.append(create('h3', '', `Not covered (${gaps.length})`));
		const items = create('ul');
		for (const gap of gaps) items.append(create('li', '', gap));
		callout.append(items);
		plan.append(callout);
	}
	root.replaceChildren(plan);
}

const COVERAGE_ORDER = [['passed', 'Passed'], ['failed', 'Failed'], ['blocked', 'Blocked'], ['inconclusive', 'Inconclusive'], ['not_executed', 'Not run'], ['not_applicable', 'N/A'], ['unsupported', 'Unsupported']];
const SCENARIO_LABEL = { pending: 'Queued', running: 'Running', passed: 'Passed', failed: 'Issues', blocked: 'Blocked', inconclusive: 'Inconclusive', not_applicable: 'N/A', unsupported: 'Unsupported', not_executed: 'Not run' };

/** The dynamic plan: scenarios as they are planned, revised and executed. */
function scenarioCard(create, session, { live } = {}) {
	const state = session.hybrid ?? {};
	const scenarios = state.plan?.scenarios ?? session.report?.qaEngine?.plan?.scenarios ?? [];
	if (!scenarios.length) return undefined;
	const revisions = state.plan?.revisions ?? session.report?.qaEngine?.plan?.revisions ?? [];
	const card = create('section', 'qp-card qx-scenarios');
	const head = create('div', 'qp-card-head');
	const journey = state.signedInJourney ?? session.report?.qaEngine?.signedInJourney;
	const description = journey ? `${scenarios.length} browser views · approved journey`
		: `${scenarios.length} scenarios · ${revisions.length > 1 ? `revised ${revisions.length - 1}×` : 'from observation'}`;
	head.append(create('h3', '', journey ? 'Signed-in journey' : 'Test plan'),
		create('span', 'qp-card-note', `${description}${live ? ' · live' : ''}`));
	card.append(head);
	const counts = {};
	for (const item of scenarios) counts[item.state] = (counts[item.state] ?? 0) + 1;
	const chips = create('div', 'qx-chips');
	for (const [key, text] of Object.entries(SCENARIO_LABEL)) if (counts[key]) { const chip = create('span', `qx-chip qx-${key}`, `${counts[key]} ${text}`); chips.append(chip); }
	card.append(chips);
	const list = create('ol', 'qx-list');
	const order = { running: 0, failed: 1, blocked: 2, inconclusive: 3, pending: 4, passed: 5, not_executed: 6, not_applicable: 7, unsupported: 8 };
	for (const item of [...scenarios].sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9))) {
		const row = create('li', 'qx-row');
		row.dataset.state = item.state;
		row.dataset.checkId = item.id;
		const dot = create('span', 'qx-dot');
		dot.setAttribute('aria-hidden', 'true');
		const body = create('div', 'qx-row-body');
		body.append(create('span', 'qx-row-title', item.title));
		if (item.reason && item.state !== 'passed') body.append(create('span', 'qx-row-reason', item.reason));
		if (item.reviewedCase) {
			const reviewed = item.reviewedCase;
			if (reviewed.pilotId) body.append(create('span', 'qx-row-reason',
				[reviewed.pilotId + ' · revision ' + reviewed.definitionRevision, reviewed.view?.label].filter(Boolean).join(' · ')));
			const steps = create('ol', 'qx-case-steps');
			const values = value => Object.entries(value).map(([key, entry]) => `${key} ${Array.isArray(entry) ? (entry.join(', ') || 'none') : (entry || 'empty')}`).join(' · ');
			for (const step of reviewed.steps) {
				const line = create('li', '');
				line.dataset.caseStep = step.id;
				line.dataset.state = step.state;
				line.append(create('strong', '', step.label),
					create('div', '', step.state === 'failed' ? 'Failed' : SCENARIO_LABEL[step.state] ?? step.state),
					create('div', '', 'Expected ' + values(step.expected)));
				if (step.actual) line.append(create('div', '', 'Observed ' + values(step.actual)));
				if (step.reason) line.append(create('div', '', step.reason));
				if (step.artifactId) {
					const link = create('a', '', 'View step screenshot');
					link.href = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(step.artifactId)}`;
					link.target = '_blank';
					link.rel = 'noopener';
					line.append(link);
				}
				steps.append(line);
			}
			if (steps.childElementCount) body.append(steps);
		}
		if (item.signedInView) {
			const view = item.signedInView;
			if (view.runtime) {
				const { engine, version, viewport } = view.runtime;
				body.append(create('span', 'qx-row-reason', `${engine} ${version} · ${viewport.width}×${viewport.height}`));
			}
			const evidence = create('ul', '');
			const add = (description, artifactId, fromRunId) => {
				const line = create('li', '', description);
				if (artifactId) {
					const link = create('a', '', fromRunId ? 'View previous screenshot' : 'View screenshot');
					link.href = `/api/sessions/${encodeURIComponent(fromRunId ?? session.id)}/artifacts/${encodeURIComponent(artifactId)}`;
					link.target = '_blank';
					link.rel = 'noopener';
					line.append(' · ', link);
				}
				evidence.append(line);
			};
			if (view.signIn?.verified) add(`Sign-in verified · ${view.signIn.heading}`, view.signIn.artifactId);
			const steps = journey?.steps ?? [];
			for (const action of view.actions ?? []) {
				const step = steps.find(step => step.id === action.stepId);
				const label = step?.label ?? action.stepId;
				const outcome = action.heading ?? action.reason ?? SCENARIO_LABEL[action.state];
				const verification = action.verification === 'reused' ? ' · Reused result'
					: action.verification === 'fresh' ? ' · Fresh check' : '';
				const expected = action.expectedHeading ? ` · Expected “${action.expectedHeading}”` : '';
				const observed = action.observedHeading ? ` · Observed “${action.observedHeading}”` : '';
				add(`${label} · ${outcome}${expected}${observed}${verification}${action.recoveredDialog ? ' · dialog dismissed' : ''}`,
					action.artifactId ?? action.reusedFrom?.artifactId, action.reusedFrom?.runId);
			}
			if (evidence.childElementCount) body.append(evidence);
		}
		if (state.architecture === 'player' && item.unit === 'explore' && item.evidence?.length) {
			const evidence = create('details', 'qx-journey-evidence');
			evidence.append(create('summary', '', 'Journey evidence'));
			const observations = create('ul', '');
			for (const line of item.evidence) observations.append(create('li', '', line));
			evidence.append(observations);
			if (item.artifactId) {
				const link = create('a', '', 'View screenshot');
				link.href = '/api/sessions/' + encodeURIComponent(session.id) + '/artifacts/' + encodeURIComponent(item.artifactId);
				link.target = '_blank';
				link.rel = 'noopener';
				evidence.append(link);
			}
			body.append(evidence);
		}
		const tag = create('span', 'qx-row-state', SCENARIO_LABEL[item.state] ?? item.state);
		if (item.revision > 1) body.append(create('span', 'qx-row-new', `added in revision ${item.revision}`));
		row.append(dot, body, tag);
		list.append(row);
	}
	card.append(list);
	if (scenarios.length > 40) card.append(create('p', 'qp-card-note', `…and ${scenarios.length - 40} more in the report.`));
	const planning = session.report?.qaEngine?.planning;
	if (['shadow', 'assisted'].includes(planning?.mode) && planning.candidateCount) {
		const comparison = create('details', 'qp-card-note');
		comparison.dataset.shadowPlanning = planning.status;
		comparison.append(create('summary', '', 'Optional case ranking · ' + (planning.mode === 'shadow' ? 'shadow only' : 'assisted')),
			create('p', '', 'Rules · ' + planning.rules.map(item => item.pilotId).join(' → ')));
		if (planning.status === 'ranked') {
			comparison.append(create('p', '', 'AI · ' + planning.order.join(' → ')));
			for (const item of planning.ranked) comparison.append(create('div', '', item.pilotId + ' · ' + item.reason));
		} else {
			comparison.append(create('p', '', 'No AI ranking · ' + planning.status.replaceAll('_', ' ')));
		}
		if (planning.execution) {
			const { source, started } = planning.execution;
			comparison.append(create('p', '', 'Started · ' + (started.join(' → ') || 'None') + ' · ' + (source === 'ai' ? 'AI order' : 'Rules order')));
		}
		card.append(comparison);
	}
	return card;
}

/** Every category as one stacked bar, plus the completion gate. */
function coverageCard(create, session) {
	const state = session.hybrid ?? {};
	const summary = state.capabilities ?? state.capabilitySummary ?? session.report?.qaEngine?.capabilitySummary;
	if (!summary?.total) return undefined;
	const gate = state.gate ?? session.report?.qaEngine?.completion;
	const card = create('section', 'qp-card qx-coverage');
	const head = create('div', 'qp-card-head');
	head.append(create('h3', '', 'Coverage'), create('span', `qx-gate qx-gate-${gate?.status ?? 'partial'}`, gate ? `Gate: ${gate.status}` : ''));
	card.append(head);
	const bar = create('div', 'qx-bar');
	bar.setAttribute('role', 'img');
	bar.setAttribute('aria-label', COVERAGE_ORDER.map(([key, text]) => `${summary[key] ?? 0} ${text}`).join(', '));
	const legend = create('ul', 'qx-legend');
	for (const [key, text] of COVERAGE_ORDER) {
		const value = summary[key] ?? 0;
		if (!value) continue;
		const segment = create('span', `qx-seg qx-${key}`);
		segment.style.flexGrow = String(value);
		segment.title = `${value} ${text}`;
		bar.append(segment);
		const item = create('li', `qx-key qx-${key}`);
		item.append(create('strong', '', String(value)), create('span', '', text));
		legend.append(item);
	}
	card.append(create('p', 'qx-total', `${summary.total} test categories`), bar, legend);
	if (gate?.failed?.length) card.append(create('p', 'qp-card-note', `Open gate checks: ${gate.failed.join(', ').replace(/_/g, ' ')}`));
	return card;
}

/** Live-updating workspace; checkpoints coalesce into one fetch per interval. */
export function createQaEvidenceWorkspace({ api, plan, report, ...actions }) {
	let session, evidence, domSnapshotData, layoutData, a11yData, dynamicData, runtimeData, domCompareData, safariDefectData, error, timer, inFlight, pending, signature;
	// Phase XB4 (#23156): findings filter state outlives re-renders.
	const findingFilters = { engine: '', url: '', category: '', severity: '', status: '' };
	// PHASE 10N (#24430): network-runtime findings filter state + issue
	// status changes outlive re-renders the same way.
	const networkRuntimeFilters = { severity: '', category: '', status: '', subcategory: '', statusCode: '', method: '', resourceType: '', browser: '', date: '', search: '' };
	// UIC-12 (#24554): UI Consistency findings filter state — same contract.
	const uiConsistencyFilters = { severity: '', kind: '', component: '' };
	const edgeDynamicFilters = { filters: { severity: '', category: '', animationType: '', domChangeType: '', wcagImpact: '', browser: '', pageUrl: '', testStatus: '', status: '', search: '', date: '' } };

	function render() {
		if (!session) return;
		// Phase 13.2: domIntelligence module statuses join the signature so
		// live module transitions re-render the DOM Engine card.
		const snapshot = JSON.stringify([session.id, session.status, session.statusDetail, session.report?.ts, session.findings?.length, session.hybrid?.phases, session.hybrid?.domIntelligence, session.hybrid?.coverage, session.hybrid?.pageReview, session.hybrid?.formOutcomes, session.hybrid?.plan?.summary, (session.hybrid?.plan?.scenarios ?? []).map(item => item.state[0]).join(''), session.hybrid?.capabilities, session.hybrid?.gate, session.hybrid?.limitations, session.hybrid?.signedIn, session.hybrid?.candidates, evidence?.dismissed?.length, domSnapshotData?.snapshots?.length, layoutData?.analyses?.length, a11yData?.scans?.length,
			// Phase 09 Stage 3 (#23932): the dynamic report joins the signature —
			// a live run that gains a dynamic cycle re-renders the card.
			dynamicData?.report?.cycles ?? 0, dynamicData?.report?.summary?.findings ?? 0,
			// Phase 10 Stage 3 (#23962): runtime diagnostics join the signature —
			// a live run that gains runtime records re-renders the card.
			runtimeData?.diagnostics?.length ?? 0, runtimeData?.monitor?.attached ? 1 : 0,
			// Phase 10N (#24415): the stashed networkRuntime cycles join the
			// signature — a live run that gains/updates a cycle re-renders the
			// dashboard (rerun cycles too: they land on the same stash).
			session?.domIntelPhaseReports?.networkRuntime?.length ?? 0,
			// Phase 10N (#24430): issue-status changes join the signature so
			// a persisted status flip re-renders the findings panel.
			Object.entries(session?.networkRuntimeIssueStatuses ?? {}).map(String),
			// PHASE 09 (#24368): edge-dynamic finding-status changes join the
			// signature for the same reason.
			Object.entries(session?.edgeDynIssueStatuses ?? {}).map(String),
			// PHASE 09 (#24368): stashed edgeDynamic cycles join the signature
			// so a live run that gains/updates an Edge Dynamic cycle re-renders
			// the dashboard + findings panel.
			session?.domIntelPhaseReports?.edgeDynamic?.length ?? 0,
			// Phase 13 S5 (#23584): the Safari defect ladder queue joins the
			// signature — a transition during review re-renders the card.
			safariDefectData?.queue?.length ?? 0,
			error,
			// Phase XB4 (#23156): the cross-browser fan-out and the findings
			// array themselves join the signature — a live run that gains
			// sub-executions, engine coverage or new findings MUST re-render
			// the dashboard, filter bar and finding cards even when the
			// coarse counts above are unchanged.
			evidence?.crossBrowser ?? session.crossBrowser,
			// Phase 3.3 (#24829/#24830): tool outcome rows, blockers and the
			// runtime facts join the signature — a live run that gains check
			// records or runtime facts MUST re-render the new cards.
			(session.hybrid?.navigationChecks ?? session.report?.qaEngine?.navigationChecks ?? []).length,
			(session.hybrid?.scrollingChecks ?? session.report?.qaEngine?.scrollingChecks ?? []).length,
			(session.report?.qaEngine?.formValidation ?? session.hybrid?.pageReview?.formValidation ?? []).length,
			(layoutData?.analyses ?? []).length,
			blockerSignatureOf(session),
			runtimeFactsSignatureOf(session),
			// Dec-15 (#24838): the plan summary joins the signature so a
			// scenario changing state re-renders the reconciliation strip.
			(() => { const s = session.hybrid?.plan?.summary ?? session.report?.qaEngine?.plan?.summary; return s ? JSON.stringify(s) : ''; })(),
			session.report?.notCovered, session.report?.qaEngine?.limitations, session.report?.qaEngine?.models ?? session.hybrid?.models,
			(evidence?.findings ?? session.findings ?? []).map(finding => [finding.id, finding.engine, finding.severity, finding.status, finding.artifactId, finding.url]).map(String),
			// Phase XB4 (#23156): filter state is signature-irrelevant on
			// purpose — filters mutate filterState and call rerender()
			// directly (signature reset); counting them here would double-render.
			]);
		if (snapshot === signature) return;
		signature = snapshot;
		const options = { api, ...actions, error, retry: () => schedule(0) };
		presentPlan(plan, session, options);
			present(report, session, evidence, { ...options, ...actions, live: false, domSnapshotData, layoutData, a11yData, dynamicData, runtimeData, domCompareData, safariDefectData, crossBrowserData: evidence?.crossBrowser ?? session.crossBrowser, crossBrowserComparison: evidence?.crossBrowserComparison ?? report?.crossBrowserComparison, findingFilters, networkRuntimeFilters, edgeDynamicFilters, uiConsistencyFilters, rerender: () => { signature = undefined; render(); } });
	}
	function schedule(delay = 1500) {
		if (!session) return;
		pending = true;
		if (timer || inFlight) return;
		timer = setTimeout(async () => {
			timer = undefined;
			const id = session?.id;
			if (!id) return;
			pending = false;
			const request = api(`/sessions/${encodeURIComponent(id)}/qa-evidence`);
			// Phase 05.6: snapshot history + diffs ride their own REST surface.
			// A run without the snapshot feature answers empty lists — that is
			// fine; the card simply does not render.
			const snapshotRequest = api(`/sessions/${encodeURIComponent(id)}/dom-snapshots`).catch(() => null);
			const diffRequest = api(`/sessions/${encodeURIComponent(id)}/dom-diffs`).catch(() => null);
			// Phase 06.7: layout analyses ride their own REST surface; a run
			// without the layout feature answers an empty list — the card
			// simply does not render.
			const layoutRequest = api(`/sessions/${encodeURIComponent(id)}/layout-analysis`).catch(() => null);
			// Phase 07.D: a11y scans ride their own REST surface; a run
			// without the accessibility feature answers an empty list — the
			// card simply does not render.
			const a11yRequest = api(`/sessions/${encodeURIComponent(id)}/a11y-analysis`).catch(() => null);
			// Phase 09 Stage 3 (#23932): the unified Dynamic Behavior Report
			// rides the Stage 2 REST surface; executed:false → no card.
			const dynamicRequest = api(`/sessions/${encodeURIComponent(id)}/dynamic-behavior`).catch(() => null);
			// Phase 10 Stage 3 (#23962): runtime diagnostics ride their own REST
			// surface; executed:false → no card.
			const runtimeRequest = api(`/sessions/${encodeURIComponent(id)}/runtime-diagnostics`).catch(() => null);
			// Phase 13 S5 (#23584): Safari defect ladder queue rides its own
			// existing REST surface; empty queue → card absent (Chrome runs
			// and unstamped runs render the workspace exactly as before).
			const safariDefectsRequest = api(`/sessions/${encodeURIComponent(id)}/safari-defects`).catch(() => null);
			// Phase 13.5: cross-run DOM module comparison — only fetched once
			// the run is finished (a running run's comparison is meaningless);
			// failures render no card.
			const compareRequest = session?.status === 'done'
				? api(`/sessions/${encodeURIComponent(id)}/dom-analytics/compare`).catch(() => null)
				: Promise.resolve(null);
			inFlight = request;
			try {
				const result = await request;
				if (inFlight === request) { evidence = result; error = false; }
			} catch {
				if (inFlight === request) error = true;
			} finally {
				if (inFlight === request) {
					inFlight = undefined;
				const [snapshots, diffs, layout, a11y, dynamic, runtime, compare, safariDefects] = await Promise.all([snapshotRequest, diffRequest, layoutRequest, a11yRequest, dynamicRequest, runtimeRequest, compareRequest, safariDefectsRequest]);
				domSnapshotData = snapshots ? { snapshots: snapshots?.snapshots ?? [], diffs: diffs?.diffs ?? [] } : domSnapshotData;
				layoutData = layout ? { analyses: layout?.analyses ?? [] } : layoutData;
				a11yData = a11y ? { scans: a11y?.scans ?? [] } : a11yData;
				// Phase 09 Stage 3 (#23932): keep the report only when the run
				// really executed dynamic cycles (executed:true).
				dynamicData = dynamic?.executed ? { report: dynamic.report } : dynamicData;
				// Phase 10 Stage 3 (#23962): keep diagnostics only when the run
				// really recorded them (executed:true).
				runtimeData = runtime?.executed ? runtime : runtimeData;
				domCompareData = compare ?? domCompareData;
				safariDefectData = safariDefects ?? safariDefectData;
					render();
					if (pending) schedule();
				}
			}
		}, delay);
	}

	function update(next, refresh = false) {
		const engineRun = isQaEvidenceRun(next) ? next : undefined;
		const changed = session?.id !== engineRun?.id;
		if (changed) {
			clearTimeout(timer);
			timer = inFlight = evidence = domSnapshotData = layoutData = a11yData = dynamicData = runtimeData = domCompareData = safariDefectData = signature = undefined;
			error = pending = false;
			plan.replaceChildren();
			report.replaceChildren();
		}
		session = engineRun;
		plan.hidden = report.hidden = !engineRun;
		render();
		if (changed || refresh) schedule(changed ? 0 : undefined);
	}

	return { update };
}
