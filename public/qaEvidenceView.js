/**
 * QA run workspace for QA-engine runs (session.hybrid.version === 2).
 *
 * Shows, live and after completion: phase progress, coverage, model usage,
 * findings with their screenshots and copyable fix prompts, limitations and
 * the candidates triage dismissed. Data comes from the session (pushed over
 * SSE) plus GET /api/sessions/:id/qa-evidence for the finding index.
 */
import { completedQaCoverage, appendCompletedQaCoverage } from './qaResultCoverage.js';
import { runPresentationLabel } from './runPresentation.js';
import { buildFindingFixPrompt } from './fixPromptBuilder.js';
import { describeQaLaunchChecks } from './qaScopeCatalog.js';

export const isQaEvidenceRun = session => session?.mode === 'qa' && session.hybrid?.version === 2;

const PHASE_TONE = { done: 'pass', running: 'active', failed: 'fail', skipped: 'gap', pending: 'neutral' };
const PHASE_LABEL = { done: 'Done', running: 'In progress', failed: 'Did not complete', skipped: 'Skipped', pending: 'Waiting' };
const SEVERITY_TONE = { critical: 'fail', high: 'fail', medium: 'gap', low: 'neutral', info: 'neutral' };
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

const engineLabels = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };
const runtimeIdentityFor = session => session.report?.runtimeIdentity ?? session.runtimeFacts?.identity;

export function qaBrowserSummary(session) {
	const identity = runtimeIdentityFor(session);
	const selection = identity?.selectedProfile ?? session.environmentSnapshot;
	const requested = [
		selection?.device ?? session.device,
		[selection?.os, selection?.osVersion].filter(Boolean).join(' '),
		[selection?.browser, selection?.browserVersion].filter(Boolean).join(' ')
	].filter(Boolean).join(' · ') || 'Profile unrecorded';

	if (identity?.status === 'unavailable') {
		return { requested, executed: 'Browser execution did not start', reason: identity.reason };
	}
	// Legacy reports stored the observed engine/version and sometimes the execution level.
	// An engine requested on the session is not evidence that it launched.
	const facts = session.runtimeFacts;
	const engine = identity?.status ? identity.engine : identity?.engine ?? facts?.launchedEngineId;
	const version = identity?.status ? identity.version : identity?.version ?? facts?.browserVersion;
	const emulated = identity?.status ? identity.emulationMode === 'emulated' : facts?.executionLevel === 'SIMULATED';
	const runtime = [engineLabels[engine] ?? engine, version].filter(Boolean).join(' ');
	const executed = runtime
		? [runtime, version ? '' : 'Runtime version unrecorded', emulated ? 'Emulated' : 'Emulation unrecorded'].filter(Boolean).join(' · ')
		: 'Runtime identity unrecorded';
	return { requested, executed };
}

export function renderQaRuntimeDetails(session, document) {
	if (!isQaEvidenceRun(session)) return null;
	const identity = runtimeIdentityFor(session);
	const sources = identity?.sources;
	const rows = [
		['Page user agent', identity?.status ? identity.observedUserAgent : session.runtimeFacts?.userAgent],
		['User-agent override', identity?.userAgentOverride],
		['Engine source', sources?.engine],
		['Version source', sources?.version],
		['Emulation source', sources?.emulationMode],
		['Page user-agent source', sources?.observedUserAgent]
	].filter(([, value]) => value);
	if (!rows.length) return null;
	const section = document.createElement('section');
	section.className = 'qe-details qe-browser-details';
	const heading = document.createElement('h3');
	heading.textContent = 'Browser identity details';
	const list = document.createElement('dl');
	for (const [label, value] of rows) {
		const term = document.createElement('dt');
		term.textContent = label;
		const detail = document.createElement('dd');
		detail.textContent = value;
		list.append(term, detail);
	}
	section.append(heading, list);
	return section;
}

function browserComparisonCard(root, create, comparison) {
	if (!comparison) return null;
	const card = create('section', 'qe-card qe-browser-comparison');
	card.setAttribute('aria-label', 'Browser comparison');
	const count = comparison.checks.filter(check => check.outcomes.some(outcome => outcome.comparable)).length;
	card.append(create('h3', '', 'Browser comparison'));
	card.append(create('p', '', count
		? `${count} check${count === 1 ? '' : 's'} with comparable browser evidence`
		: 'No checks have comparable evidence from distinct observed browsers or engines.'));
	const runtimeLabel = browser => [engineLabels[browser.engine] ?? browser.engine, browser.version].filter(Boolean).join(' ');
	const profiles = create('ul', 'qe-list');
	for (const profile of comparison.profiles) {
		const status = { NOT_SUPPORTED: 'Browser unavailable', BLOCKED: 'Blocked', NOT_RUN: 'Not run' }[profile.status] ?? profile.status;
		profiles.append(create('li', '', [profile.requested, profile.recordedRuntime && runtimeLabel(profile.recordedRuntime),
			profile.browser ? '' : status, profile.reason].filter(Boolean).join(' · ')));
	}
	card.append(profiles);
	for (const check of comparison.checks) {
		const section = create('section', 'qe-details');
		section.append(create('h4', '', check.title));
		const rows = create('ul', 'qe-list');
		for (const outcome of check.outcomes) {
			const row = create('li', '', [outcome.requested, outcome.recordedRuntime && runtimeLabel(outcome.recordedRuntime),
				outcome.browser ? '' : 'Runtime identity insufficient', outcome.outcome,
				outcome.evidenceId && (outcome.comparable ? 'Comparable evidence' : 'Individual evidence')].filter(Boolean).join(' · '));
			if (outcome.evidenceId) {
				const url = new URL(root.ownerDocument.location.href);
				url.searchParams.set('qaEvidence', (outcome.outcome === 'Failed' ? 'qa-fail-' : 'qa-pass-') + outcome.evidenceId);
				url.hash = '/runs/' + encodeURIComponent(outcome.runId) + '/results';
				const link = create('a', 'qe-link', 'View evidence');
				link.href = url.href;
				row.append(' ', link);
			}
			rows.append(row);
		}
		section.append(rows);
		card.append(section);
	}
	return card;
}

function appendFormOutcomes(root, create, session, completed) {
	const outcomes = session.report?.qaEngine?.formOutcomes ?? session.hybrid?.formOutcomes ?? [];
	const checks = session.report?.qaEngine?.formValidation ?? session.hybrid?.pageReview?.formValidation ?? [];
	const gaps = session.report?.qaEngine?.formSaveGaps ?? [];
	if (!outcomes.length && !checks.length && !gaps.length) return;
	const card = create('section', 'qe-card');
	card.append(create('h3', '', 'Form validation and receipts'));
	if (!completed) for (const gap of gaps) card.append(create('p', 'qe-notice', 'Coverage gap · ' + gap));
	const linkedChecks = completed ? [...completed.passes, ...completed.observations] : [];
	const linkedTargets = (session.report?.qaEngine?.plan?.scenarios ?? [])
		.filter(item => item.lastStep && item.saveTarget && linkedChecks.some(check => check.scenarioId === item.id))
		.map(item => item.saveTarget);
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
		const linked = linkedTargets.some(target => target.path === outcome.path && target.form === outcome.form);
		const validated = outcome.validation && outcome.submitted && outcome.receipt;
		const label = validated ? 'Submission confirmed' : outcome.postStatus >= 400 ? 'Submission rejected' : outcome.submitted ? 'Submitted · confirmation unverified' : 'Validation observed · submission unverified';
		item.append(create('h4', '', [outcome.path, 'Form ' + outcome.form, linked ? '' : label].filter(Boolean).join(' · ')));
		const check = checks.find(entry => entry.path === outcome.path && entry.form === outcome.form && entry.field === outcome.field && entry.status === 'passed' && entry.detail?.includes(outcome.validation));
		if (check) displayedChecks.add(check);
		const fieldLabel = outcome.field ? `Empty required field (${outcome.field})` : 'Empty required field';
		item.append(create('p', '', `${fieldLabel}: “${outcome.validation}”`));
		if (!linked && outcome.submitted) item.append(create('p', '', 'The browser submitted the corrected field to the form endpoint.' + (outcome.postStatus ? ' HTTP ' + outcome.postStatus + '.' : '')));
		if (!linked && validated) item.append(create('p', '', `Receipt: “${outcome.receipt.heading}” · HTTP ${outcome.receipt.status} · ${outcome.receipt.path}`));
		screenshot(item, check?.artifactId, 'View validation screenshot');
		if (!linked) screenshot(item, outcome.artifactId, 'View receipt screenshot');
		card.append(item);
	}
	for (const check of checks) {
		if (displayedChecks.has(check)) continue;
		const row = create('p', '', [check.path, 'Form ' + check.form, 'Required-field check: ' + observationLabel(check.status), check.field, check.detail].filter(Boolean).join(' · '));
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

// These details describe observations. The pass list uses the persisted check assertions.
const observationLabel = status => status === 'passed' ? 'observed' : status;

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
		for (const check of page.checks) section.append(create('p', '', `${check.name} · ${observationLabel(check.status)} · ${check.detail}`));
		if (page.screenshot) section.append(screenshotLink('View screenshot', page.screenshot));
		card.append(section);
	}
	const journey = review.journey;
	if (journey) {
		card.append(create('p', '', [journey.control ? 'Click “' + journey.control + '”' : 'Navigation', observationLabel(journey.status), journey.detail, journey.expected && 'Expected ' + journey.expected, journey.actual && 'Observed ' + journey.actual].filter(Boolean).join(' · ')));
	}
	const menu = review.mobileMenu;
	if (menu) {
		const section = create('section', 'qe-details');
		section.append(create('h4', '', 'Mobile navigation menu · ' + (menu.status === 'not_applicable' ? 'Not applicable' : observationLabel(menu.status))));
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
			const row = create('p', '', [check.path, 'Form ' + check.form, observationLabel(check.status), check.field, check.detail].filter(Boolean).join(' · '));
			if (check.artifactId) row.append(' ', screenshotLink('View validation screenshot', check.artifactId));
			section.append(row);
		}
		card.append(section);
	}
	root.append(card);
}

function present(root, session, evidence, { live, error, retry, onFinding, onFindings, onActivity }) {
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
	const completed = !live && completedQaCoverage(session);
	const status = runPresentationLabel(session);
	const workspace = create('section', 'qe-workspace');
	const title = live ? 'Test progress' : 'QA results';
	workspace.setAttribute('aria-label', title);

	// Header: status, browser, current phase.
	const hero = create('header', 'qe-hero');
	const heading = create('div', 'qe-hero-heading');
	heading.append(create('h2', '', title));
	const tone = session.report?.verdict === 'fail' ? 'fail' : session.status === 'running' ? 'active' : ['error', 'interrupted'].includes(session.status) ? 'gap' : session.report?.verdict === 'pass' ? 'pass' : 'neutral';
	if (!completed) heading.append(badge(status, tone));
	hero.append(heading);
	const current = (state.phases ?? []).find(phase => phase.status === 'running');
	if (session.status === 'running' && current) hero.append(create('p', '', `${current.label}…`));
	else if (!completed && session.report?.summary) hero.append(create('p', '', session.report.summary));
	const browser = qaBrowserSummary(session);
	const environment = create('div', 'qe-browser');
	environment.append(create('strong', '', 'Requested: ' + browser.requested), create('span', '', 'Executed: ' + browser.executed));
	if (browser.reason) environment.append(create('p', '', browser.reason));
	const identity = runtimeIdentityFor(session);
	if (identity?.status !== 'unavailable' && (identity?.engine || (!identity?.status && session.runtimeFacts?.launchedEngineId))) {
		environment.append(create('p', '', 'Single-browser test'));
	}
	hero.append(environment);
	workspace.append(hero);
	if (completed) appendCompletedQaCoverage(workspace, create, completed);
	const comparison = browserComparisonCard(root, create, evidence?.browserComparison);
	if (comparison) workspace.append(comparison);
	if (error) {
		const notice = create('p', 'qe-notice', 'Live results could not be refreshed. ');
		notice.append(button('Retry', retry));
		workspace.append(notice);
	}

	// Metrics.
	const metrics = create('div', 'qe-metrics');
	const metric = (value, label) => { const node = create('div', 'qe-metric'); node.append(create('span', '', label), create('strong', '', String(value ?? 0))); metrics.append(node); };
	metric(coverage.pages, 'pages audited');
	metric((coverage.viewports ?? []).length, 'viewports');
	metric(coverage.interactions, 'toggle, menu & dialog checks');
	if (coverage.journeyActions) metric(coverage.journeyActions, 'recorded journey actions on controls');
	metric(coverage.forms, 'forms tested');
	metric(coverage.securityChecks, 'security checks');
	if (coverage.exploration) metric(coverage.exploration, 'AI exploration steps');
	const auth = session.report?.qaEngine?.applicationGraph?.auth;
	if (auth?.detected && auth.verifiedBy && auth.signedIn) {
		workspace.append(create('p', 'qe-details', 'Signed in and verified · ' + auth.verifiedBy));
	}
	appendPageResults(workspace, create, session, { includeValidation: false });


	// Coverage and the dynamic plan replace the old fixed phase list.
	const coverageView = coverageCard(create, session, completed);
	const scenarioView = scenarioCard(create, session, { live, completed });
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
	const execution = details('Execution activity');
	execution.append(metrics);
	if (coverageView) execution.append(coverageView);
	if (phaseList.childElementCount) execution.append(phases);
	workspace.append(execution);

	// Findings grouped by severity.
	appendFormOutcomes(workspace, create, session, completed);
	const inspections = session.report?.qaEngine?.fieldInspections ?? [];
	if (inspections.length) {
		const card = create('section', 'qe-card');
		card.append(create('h3', '', 'Field inspection evidence'));
		for (const field of inspections) {
			const description = field.label ? `“${field.label}” identified by ${field.source}` : `Label unverified (${field.source})`;
			card.append(create('p', '', `${field.kind} ${field.ref} · ${description}`));
			if (field.gap) card.append(create('p', '', field.gap));
			if (field.initialViewVerified === false) card.append(create('p', '', 'The final view could not be matched to the initial view.'));
		}
		if (inspections.some(field => field.initialViewVerified === true)) card.append(create('p', '', 'Initial view verified at the end of the journey.'));
		workspace.append(card);
	}
	const findingCard = create('section', 'qe-card');
	const findingHead = create('div', 'qe-section-head');
	findingHead.append(create('h3', '', `Findings (${findings.length})`));
	if (findings.length && onFindings) findingHead.append(button('Open findings', onFindings));
	findingCard.append(findingHead);
	if (!findings.length) findingCard.append(create('p', '', session.status === 'running' ? 'Findings appear here once candidates are verified at the end of the run.' : 'No verified defects were found.'));
	for (const severity of SEVERITIES) {
		const group = findings.filter(finding => finding.severity === severity);
		if (!group.length) continue;
		const section = create('div', 'qe-finding-group');
		section.append(create('h4', '', `${severity[0].toUpperCase()}${severity.slice(1)} (${group.length})`));
		for (const finding of group) {
			const row = create('article', 'qe-finding');
			row.dataset.findingId = finding.id;
			const head = create('div', 'qe-finding-head');
			head.append(badge(finding.category ?? 'general', SEVERITY_TONE[severity]), create('strong', '', ` ${finding.title}`));
			row.append(head);
			const where = [finding.url, finding.viewports?.length ? finding.viewports.join(', ') : '', finding.selector].filter(Boolean).join(' · ');
			if (where) row.append(create('small', 'qe-path', where));
			const linked = completed?.failedChecks.some(check => check.evidence.some(record => record.id === finding.id));
			if (!linked) row.append(create('p', '', finding.actual));
			const actions = create('div', 'qe-finding-actions');
			if (onFinding) actions.append(button('Details', () => onFinding(finding.id)));
			actions.append(button('Copy fix prompt', async event => {
				try {
					await navigator.clipboard.writeText(buildFindingFixPrompt(finding, { targetUrl: session.targetUrl, mode: 'qa' }));
					event.target.textContent = 'Copied';
				} catch { event.target.textContent = 'Copy failed'; }
			}));
			if (!linked && finding.artifactId) {
				const link = create('a', 'qe-link', 'Screenshot');
				link.href = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(finding.artifactId)}`;
				link.target = '_blank';
				link.rel = 'noopener';
				actions.append(link);
			}
			row.append(actions);
			if (!live && !linked && finding.artifactId) {
				const image = create('img', 'qe-finding-shot');
				image.loading = 'lazy';
				image.alt = `Screenshot: ${finding.title}`;
				image.src = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(finding.artifactId)}`;
				row.append(image);
			}
			section.append(row);
		}
		findingCard.append(section);
	}
	workspace.append(findingCard);

	// Limitations: everything that was not tested, and why.
	const limitations = completed ? completed.notes : session.report?.notCovered?.length ? session.report.notCovered : (state.limitations ?? []).map(item => item.message);
	if (limitations.length) {
		const card = create('section', 'qe-card');
		card.append(create('h3', '', completed ? 'Other coverage notes' : 'Limitations'));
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
		const reasoner = models.reasoner ?? {}, jev = models.jev ?? {};
		list.append(create('li', '', `Reasoning model ${reasoner.model ?? ''}: ${reasoner.enabled === false ? 'not configured' : `${reasoner.calls ?? 0} calls${reasoner.failures ? `, ${reasoner.failures} failed` : ''}`}`));
		list.append(create('li', '', `JEV ${jev.model ?? ''}: ${jev.enabled === false ? 'not configured' : `${jev.calls ?? 0} verification calls${jev.failures ? `, ${jev.failures} failed` : ''}`}`));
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
	const launch = state.plan?.launch ?? session.report?.qaEngine?.plan?.launch;
	if (launch) {
		const profile = session.environmentSnapshot;
		const panel = create('section', 'qp-launch-plan');
		panel.setAttribute('aria-label', 'Launch plan');
		panel.append(create('h3', '', 'Planned checks'), create('p', '', describeQaLaunchChecks(launch.checks, launch.scopeSelection)));
		if (profile && profile.envId === launch.environmentId) {
			panel.append(create('p', '', [profile.device, [profile.os, profile.osVersion].filter(Boolean).join(' '),
				[profile.browser, profile.browserVersion].filter(Boolean).join(' ')].filter(Boolean).join(' · ')));
		}
		if (launch.viewports?.length) panel.append(create('div', '', 'Planned viewports · ' + launch.viewports.map(p => p.label).join(', ')));
		overview.append(panel);
	}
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
	const engine = session.runtimeFacts?.launchedEngineId || session.engine;
	const browser = [engineLabels[engine] ?? engine ?? 'Browser', session.runtimeFacts?.browserVersion].filter(Boolean).join(' ');
	const meta = create('ul', 'qp-meta');
	const models = state.models ?? {};
	const viewports = coverage.viewports ?? [];
	for (const [label, value] of [
		['Viewports', viewports.join(', ') || 'Awaiting browser observations'], ['Browser', browser],
		['Signed in', state.signedIn ? 'Yes, read-only' : state.loginWall ? 'No (public pages)' : 'Not needed'],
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
	stat(coverage.interactions, 'Toggle, menu & dialog checks');
	if (coverage.journeyActions) stat(coverage.journeyActions, 'Journey actions on controls');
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
	const gaps = (session.report?.notCovered?.length ? session.report.notCovered : (state.limitations ?? []).map(item => item.message));
	if (gaps.length) {
		const callout = create('section', 'qp-gaps');
		callout.append(create('h3', '', `Not covered (${gaps.length})`));
		const items = create('ul');
		for (const gap of gaps.slice(0, 6)) items.append(create('li', '', gap));
		callout.append(items);
		plan.append(callout);
	}
	root.replaceChildren(plan);
}

const COVERAGE_ORDER = [['passed', 'Passed'], ['failed', 'Failed'], ['blocked', 'Blocked'], ['inconclusive', 'Inconclusive'], ['not_executed', 'Not run'], ['not_applicable', 'N/A'], ['unsupported', 'Unsupported']];
const SCENARIO_LABEL = { pending: 'Queued', running: 'Running', passed: 'Executed', failed: 'Issues', blocked: 'Blocked', inconclusive: 'Inconclusive', not_applicable: 'N/A', unsupported: 'Unsupported', not_executed: 'Not run' };

/** The dynamic plan: scenarios as they are planned, revised and executed. */
function scenarioCard(create, session, { live, completed } = {}) {
	const state = session.hybrid ?? {};
	const scenarios = session.report?.qaEngine?.plan?.scenarios ?? state.plan?.scenarios ?? [];
	if (!scenarios.length) return undefined;
	const revisions = state.plan?.revisions ?? session.report?.qaEngine?.plan?.revisions ?? [];
	const card = create('section', 'qp-card qx-scenarios');
	const head = create('div', 'qp-card-head');
	head.append(create('h3', '', 'Test plan'), create('span', 'qp-card-note', `${scenarios.length} scenarios · ${revisions.length > 1 ? `revised ${revisions.length - 1}×` : 'from observation'}${live ? ' · live' : ''}`));
	card.append(head);
	const linked = new Set(completed ? [...completed.passes, ...completed.failedChecks, ...completed.observations].map(check => check.scenarioId) : []);
	const list = create('ol', 'qx-list');
	const order = { running: 0, failed: 1, blocked: 2, inconclusive: 3, pending: 4, passed: 5, not_executed: 6, not_applicable: 7, unsupported: 8 };
	for (const item of [...scenarios].sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9)).slice(0, 40)) {
		const row = create('li', 'qx-row');
		row.dataset.state = item.state;
		const dot = create('span', 'qx-dot');
		dot.setAttribute('aria-hidden', 'true');
		const body = create('div', 'qx-row-body');
		body.append(create('span', 'qx-row-title', item.title));
		if (item.viewports?.length) body.append(create('span', 'qx-row-reason', 'Browser viewport · ' + item.viewports.join(', ')));
		if (item.required === false) body.append(create('span', 'qx-row-reason', 'Outside required coverage'));
		if (item.reason && item.state !== 'passed' && !linked.has(item.id)) body.append(create('span', 'qx-row-reason', item.reason));
		const tag = create('span', 'qx-row-state', SCENARIO_LABEL[item.state] ?? item.state);
		if (item.revision > 1) body.append(create('span', 'qx-row-new', `added in revision ${item.revision}`));
		row.append(dot, body, tag);
		list.append(row);
	}
	card.append(list);
	if (scenarios.length > 40) card.append(create('p', 'qp-card-note', `…and ${scenarios.length - 40} more in the report.`));
	return card;
}

/** Every category as one stacked bar, plus the completion gate. */
function coverageCard(create, session, completed = completedQaCoverage(session)) {
	const state = session.hybrid ?? {};
	const summary = session.report?.qaEngine?.capabilitySummary ?? state.capabilities ?? state.capabilitySummary;
	if (!summary?.total) return undefined;
	const gate = state.gate ?? session.report?.qaEngine?.completion;
	const card = create('section', 'qp-card qx-coverage');
	const head = create('div', 'qp-card-head');
	head.append(create('h3', '', 'Capability categories'));
	if (!completed && gate) head.append(create('span', `qx-gate qx-gate-${gate.status}`, `Gate: ${gate.status}`));
	card.append(head);
	const bar = create('div', 'qx-bar');
	bar.setAttribute('role', 'img');
	// Individual verified checks are counted and linked in completed Results.
	// A persisted category aggregate cannot substantiate an individual pass.
	const categories = COVERAGE_ORDER.map(([key, text]) => key === 'passed'
		? [key, completed?.passCountVerified ? 'With verified evidence' : 'Unverified'] : [key, text]);
	bar.setAttribute('aria-label', categories.map(([key, text]) => `${summary[key] ?? 0} ${text}`).join(', '));
	const legend = create('ul', 'qx-legend');
	for (const [key, text] of categories) {
		const value = summary[key] ?? 0;
		if (!value) continue;
		const segment = create('span', `qx-seg qx-${key}`);
		segment.style.flexGrow = String(value);
		segment.title = `${value} ${text}`;
		bar.append(segment);
		const item = create('li', `qx-key qx-${key === 'passed' && !completed?.passCountVerified ? 'inconclusive' : key}`);
		item.append(create('strong', '', String(value)), create('span', '', text));
		legend.append(item);
	}
	card.append(create('p', 'qx-total', `${summary.total} categories in the capability registry`), bar, legend);
	if (gate?.failed?.length) card.append(create('p', 'qp-card-note', `Open gate checks: ${gate.failed.join(', ').replace(/_/g, ' ')}`));
	return card;
}

/** Live-updating workspace; checkpoints coalesce into one fetch per interval. */
export function createQaEvidenceWorkspace({ api, plan, report, ...actions }) {
	let session, evidence, error, timer, inFlight, pending, signature;

	function render() {
		if (!session) return;
		const snapshot = JSON.stringify([session.id, session.status, session.statusDetail, session.report?.ts, session.findings?.length, session.hybrid?.phases, session.hybrid?.coverage, session.hybrid?.pageReview, session.hybrid?.formOutcomes, session.hybrid?.plan?.summary, (session.hybrid?.plan?.scenarios ?? []).map(item => item.state[0]).join(''), session.hybrid?.capabilities, session.hybrid?.gate, session.hybrid?.limitations, session.hybrid?.signedIn, session.hybrid?.candidates, evidence?.dismissed?.length, error]);
		const nextSignature = snapshot + JSON.stringify([qaBrowserSummary(session), evidence?.browserComparison, session.report?.verdict, session.report?.notCovered, session.report?.qaEngine?.fieldInspections, session.report?.qaEngine?.completion, session.report?.qaEngine?.formSaveGaps, (session.report?.qaEngine?.plan?.scenarios ?? session.hybrid?.plan?.scenarios ?? []).map(s => [s.id, s.title, s.state, s.reason])]);
		if (nextSignature === signature) return;
		signature = nextSignature;
		const options = { ...actions, error, retry: () => schedule(0) };
		presentPlan(plan, session, options);
		present(report, session, evidence, { ...options, live: false });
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
			inFlight = request;
			try {
				const result = await request;
				if (inFlight === request) { evidence = result; error = false; }
			} catch {
				if (inFlight === request) error = true;
			} finally {
				if (inFlight === request) {
					inFlight = undefined;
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
			timer = inFlight = evidence = signature = undefined;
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
