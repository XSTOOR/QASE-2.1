/**
 * Phase 11 · D (#21823): finding review queue + detail view.
 *
 * The controller (app.js) supplies state access, API helpers, toasts, and
 * navigation — same dependency contract as bugsView.js. This module owns DOM
 * construction only; it never mutates run state or the SSE stream. All data
 * comes from the real review endpoints (Phase 11 C): GET
 * /findings/review-queue, GET /sessions/:id/findings/:findingId, POST
 * /sessions/:id/findings/:findingId/review. Nothing is hardcoded.
 *
 * Role model: mutating actions (confirm/reject/…) are rendered only for
 * developer+ users (owner/admin/developer); viewers/pilots get a read-only
 * queue — the server enforces 403 regardless, this is UX-layer honesty.
 */

import { appendSafariDefectLadderSection } from './safariDefectLadderView.js';

const CONFIDENCE_CLASS_LABELS = Object.freeze({
	verified_defect: 'Verified defect',
	potential_defect: 'Potential defect',
	environment_issue: 'Environment issue',
	expected_behavior: 'Expected behavior',
	informational: 'Informational',
	inconclusive: 'Inconclusive'
});

const DEDUPE_BADGE_LABELS = Object.freeze({
	new: 'New finding',
	potential_duplicate: 'Potential duplicate',
	confirmed_duplicate: 'Confirmed duplicate',
	related: 'Related'
});

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

// Phase 12 (#22883): priority is SEPARATE from severity — the urgency to fix,
// a human decision (default requires-review).
const PRIORITY_LABELS = Object.freeze({
	'requires-review': 'Requires review',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	urgent: 'Urgent'
});

// Phase 12 (#22883): root-cause assessment classes with honest labels.
const ROOT_CAUSE_LABELS = Object.freeze({
	confirmed: 'Confirmed',
	probable: 'Probable',
	possible: 'Possible',
	unknown: 'Unknown'
});

// Phase 12 (#22883): the 6-class duplicate vocabulary (labels only; scores
// and diffs render from the routing record).
const DUPLICATE_LABELS = Object.freeze({
	'Exact Duplicate': 'Exact duplicate',
	'Likely Duplicate': 'Likely duplicate',
	'Related Finding': 'Related finding',
	'Similar Symptom': 'Similar symptom',
	'Unique Finding': 'Unique finding',
	'Requires Manual Review': 'Requires manual review'
});
const CATEGORY_ORDER = [
	'functional', 'layout', 'accessibility', 'dom', 'network', 'runtime',
	'animation', 'content', 'security', 'performance', 'other'
];
const MAX_HISTORY_RENDER = 50;
const MAX_REFS_RENDER = 40;

/** Role gate mirrored from the server's requireDeveloperPlus. */
export function canReview(role) {
	return ['owner', 'admin', 'developer'].includes(String(role ?? '').toLowerCase());
}

export function createFindingReviewView({
	documentRef = globalThis.document,
	elements,
	api,
	toast,
	fail,
	openRun,
	onQueueCount,
	navigatorRef = globalThis.navigator
}) {
	const doc = documentRef;
	const state = { rows: [], filters: { category: '', severity: '', confidence: '', runId: '' } };

	async function load() {
		const payload = await api('/findings/review-queue?limit=200');
		state.rows = payload.queue ?? [];
		render();
		// Real count for the sidebar chip (caller caps display).
		onQueueCount?.(payload.total ?? state.rows.length);
	}

	function visibleRows() {
		return state.rows.filter(row =>
			(!state.filters.category || row.category === state.filters.category)
			&& (!state.filters.severity || row.severity === state.filters.severity)
			&& (!state.filters.confidence || (row.confidenceClass ?? 'unclassified') === state.filters.confidence)
			&& (!state.filters.runId || row.runId === state.filters.runId)
		);
	}

	function groupedByCategory(rows) {
		const groups = new Map();
		for (const row of rows) {
			const key = row.category ?? 'other';
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(row);
		}
		return groups;
	}

	function categoryLabel(category) {
		return String(category ?? 'other').replace(/_/g, ' ');
	}

	function relativeTime(ts) {
		if (!ts) return '';
		const delta = Date.now() - ts;
		const minutes = Math.round(delta / 60_000);
		if (minutes < 1) return 'just now';
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.round(minutes / 60);
		if (hours < 24) return `${hours}h ago`;
		const days = Math.round(hours / 24);
		if (days < 30) return `${days}d ago`;
		return new Date(ts).toLocaleDateString();
	}

	function severityCell(row) {
		const cell = doc.createElement('div');
		const sev = doc.createElement('span');
		sev.className = 'sev';
		sev.textContent = row.severity ?? 'info';
		cell.append(sev);
		if (row.confidenceClass) {
			const badge = doc.createElement('span');
			badge.className = 'review-badge';
			badge.dataset.class = row.confidenceClass;
			badge.textContent = CONFIDENCE_CLASS_LABELS[row.confidenceClass] ?? row.confidenceClass;
			cell.append(' ', badge);
		}
		return cell;
	}

	function dedupeHints(row) {
		const hints = [];
		const matches = row.potentialDuplicates ?? [];
		if (!matches.length && !row.dedupeStatus) {
			hints.push({ kind: 'new', label: DEDUPE_BADGE_LABELS.new });
			return hints;
		}
		const kinds = new Set(matches.map(match => match.kind));
		if (matches.length) {
			const best = matches[0];
			// Bug-tracker matches are "related" (a tracked bug exists); finding
			// matches map to the duplicate vocabulary of the same engine.
			const labelKind = best.kind === 'bug' ? 'related' : best.kind === 'finding' ? 'potential_duplicate' : best.kind;
			hints.push({ kind: labelKind, label: `${DEDUPE_BADGE_LABELS[labelKind] ?? labelKind} · ${matches.length} match${matches.length === 1 ? '' : 'es'}` });
		}
		return hints;
	}

	function rowNode(row, { canAct }) {
		const node = doc.createElement('article');
		node.className = 'review-queue-row';
		node.dataset.sev = row.severity ?? 'info';
		node.dataset.findingId = row.id;

		node.append(severityCell(row));

		const main = doc.createElement('div');
		main.className = 'review-queue-row-main';

		const titleWrap = doc.createElement('div');
		titleWrap.className = 'review-queue-row-title';
		const title = doc.createElement('button');
		title.type = 'button';
		title.className = 'review-queue-title';
		title.textContent = row.title ?? 'Untitled finding';
		title.onclick = () => openDetail(row);
		titleWrap.append(title);
		main.append(titleWrap);

		const meta = doc.createElement('div');
		meta.className = 'review-queue-row-meta';
		const parts = [];
		if (row.detector) parts.push(`detector: ${row.detector}`);
		if (row.url) parts.push(shortUrl(row.url));
		if (row.ts) parts.push(relativeTime(row.ts));
		if (row.processingStatus && row.processingStatus !== 'completed') {
			parts.push(row.processingStatus.replaceAll('_', ' '));
		}
		if (parts.length) {
			const text = doc.createElement('span');
			text.textContent = parts.join(' · ');
			meta.append(text);
		}
		if (row.runId) {
			const run = doc.createElement('button');
			run.type = 'button';
			run.className = 'review-queue-run-link';
			run.textContent = row.runTitle ?? row.runId;
			run.onclick = () => openRun(row.runId);
			meta.append(' ', run);
		}
		if (meta.children.length) main.append(meta);

		const hints = dedupeHints(row);
		// Phase 12 (#22883): routing badge — verification outcome + root cause
		// in the queue row itself (sourced from the committed finding).
		if (row.reviewRouting?.verification?.outcome) {
			hints.push({
				kind: row.reviewRouting.verification.canConfirm === true ? 'verified' : 'potential',
				label: `${row.reviewRouting.verification.outcome}${row.reviewRouting.rootCauseClass ? ` · cause: ${ROOT_CAUSE_LABELS[row.reviewRouting.rootCauseClass] ?? row.reviewRouting.rootCauseClass}` : ''}`
			});
		}
		if (hints.length) {
			const hintWrap = doc.createElement('div');
			hintWrap.className = 'review-queue-hints';
			for (const hint of hints) {
				const badge = doc.createElement('span');
				badge.className = 'review-badge';
				badge.dataset.dedupe = hint.kind;
				badge.textContent = hint.label;
				hintWrap.append(badge);
			}
			main.append(hintWrap);
		}
		node.append(main);

		const actions = doc.createElement('div');
		actions.className = 'review-queue-row-actions';
		if (canAct) {
			const confirm = doc.createElement('button');
			confirm.type = 'button';
			confirm.className = 'btn btn-primary btn-sm';
			confirm.textContent = 'Confirm as bug';
			confirm.onclick = () => openConfirm(row);
			const reject = doc.createElement('button');
			reject.type = 'button';
			reject.className = 'btn btn-ghost btn-sm';
			reject.textContent = 'Reject';
			reject.onclick = () => quickReject(row);
			const view = doc.createElement('button');
			view.type = 'button';
			view.className = 'btn btn-ghost btn-sm';
			view.textContent = 'Detail';
			view.onclick = () => openDetail(row);
			actions.append(confirm, reject, view);
		} else {
			const view = doc.createElement('button');
			view.type = 'button';
			view.className = 'btn btn-ghost btn-sm';
			view.textContent = 'Detail';
			view.onclick = () => openDetail(row);
			actions.append(view);
		}
		node.append(actions);
		return node;
	}

	function shortUrl(url) {
		try {
			const parsed = new URL(url);
			return `${parsed.host}${parsed.pathname}`.slice(0, 60);
		} catch {
			return String(url).slice(0, 60);
		}
	}

	function render() {
		renderFilters();
		const rows = visibleRows();
		const list = elements.list;
		list.replaceChildren();
		const empty = rows.length === 0;
		elements.empty.hidden = !empty;
		elements.count.textContent = empty
			? 'No findings pending review'
			: `${rows.length} pending review`;
		if (empty) return;
		const groups = groupedByCategory(rows);
		const order = [...groups.keys()].sort((a, b) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b));
		for (const category of order) {
			const group = doc.createElement('section');
			group.className = 'review-queue-group';
			const head = doc.createElement('h3');
			head.className = 'review-queue-group-title';
			head.textContent = `${categoryLabel(category)} · ${groups.get(category).length}`;
			group.append(head);
			for (const row of groups.get(category)) {
				group.append(rowNode(row, { canAct: canReview(elements.role?.()) }));
			}
			list.append(group);
		}
	}

	function renderFilters() {
		const buildGroup = (container, name, values, current) => {
			if (!container || container.dataset.bound === name) return;
			container.dataset.bound = name;
			container.replaceChildren();
			const chips = [];
			for (const [value, label] of values) {
				const chip = doc.createElement('button');
				chip.type = 'button';
				chip.className = 'bugs-chip';
				chip.dataset.value = value;
				chip.textContent = label;
				chip.setAttribute('aria-pressed', String(value === current));
				chip.classList.toggle('is-active', value === current);
				chip.onclick = () => {
					state.filters[name] = value;
					for (const sibling of chips) {
						const active = sibling === chip;
						sibling.classList.toggle('is-active', active);
						sibling.setAttribute('aria-pressed', String(active));
					}
					render();
				};
				chips.push(chip);
				container.append(chip);
			}
		};
		buildGroup(elements.categoryFilter, 'category',
			[['', 'All'], ...CATEGORY_ORDER.map(cat => [cat, categoryLabel(cat)])],
			state.filters.category);
		buildGroup(elements.severityFilter, 'severity',
			[['', 'Any'], ...SEVERITY_ORDER.map(sev => [sev, sev[0].toUpperCase() + sev.slice(1)])],
			state.filters.severity);
		buildGroup(elements.confidenceFilter, 'confidence',
			[['', 'Any'], ...Object.entries(CONFIDENCE_CLASS_LABELS)],
			state.filters.confidence);
		// Run filter: distinct runs present in the current queue rows.
		if (elements.runFilter && elements.runFilter.dataset.bound !== 'runId') {
			elements.runFilter.dataset.bound = 'runId';
			elements.runFilter.replaceChildren();
			const runChips = [];
			const runs = [...new Map(state.rows.filter(row => row.runId)
				.map(row => [row.runId, row.runTitle ?? row.runId])).entries()]
				.slice(0, 25);
			for (const [runId, runTitle] of [['', 'All runs'], ...runs]) {
				const chip = doc.createElement('button');
				chip.type = 'button';
				chip.className = 'bugs-chip';
				chip.dataset.value = runId;
				chip.textContent = String(runTitle).slice(0, 40);
				chip.setAttribute('aria-pressed', String(runId === state.filters.runId));
				chip.classList.toggle('is-active', runId === state.filters.runId);
				chip.onclick = () => {
					state.filters.runId = runId;
					for (const sibling of runChips) {
						const active = sibling === chip;
						sibling.classList.toggle('is-active', active);
						sibling.setAttribute('aria-pressed', String(active));
					}
					render();
				};
				runChips.push(chip);
				elements.runFilter.append(chip);
			}
		}
	}

	async function refresh() {
		try { await load(); } catch (error) { fail?.(error); }
	}

	/* ── Detail dialog ─────────────────────────────────────────── */

	function copyButton(text, label = 'Copy') {
		const button = doc.createElement('button');
		button.type = 'button';
		button.className = 'btn btn-ghost btn-sm review-detail-copy';
		button.textContent = label;
		button.onclick = async () => {
			try {
				await navigatorRef.clipboard.writeText(String(text));
				toast(`${label} copied.`, 'good');
			} catch {
				toast('Clipboard is blocked in this browser.', 'bad');
			}
		};
		return button;
	}

	function section(title, extras = []) {
		const wrap = doc.createElement('section');
		wrap.className = 'review-detail-section';
		const head = doc.createElement('h3');
		head.textContent = title;
		head.append(...extras);
		wrap.append(head);
		return wrap;
	}

	function refLine(ref, runId) {
		const line = doc.createElement('div');
		line.className = 'review-detail-ref';
		const id = doc.createElement('span');
		id.className = 'review-detail-ref-id';
		id.textContent = ref.id ?? ref.ref ?? '—';
		const kind = doc.createElement('span');
		kind.className = 'review-badge';
		kind.textContent = String(ref.type ?? 'ref').replaceAll('_', ' ');
		line.append(kind, id);
		// Snapshot/artifact refs link into the existing artifact viewer for
		// the owning run (same URL pattern qaEvidenceView uses).
		const artifactId = ref.artifactId ?? (String(ref.type ?? '').includes('snapshot') ? ref.id : null);
		if (artifactId && runId) {
			const link = doc.createElement('a');
			link.className = 'review-queue-run-link';
			link.href = `/api/sessions/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`;
			link.textContent = 'open evidence';
			link.target = '_blank';
			link.rel = 'noopener';
			line.append(link);
		}
		const text = doc.createElement('span');
		text.className = 'review-detail-ref-text';
		text.textContent = summarizeRef(ref);
		text.title = summarizeRef(ref);
		line.append(text);
		return line;
	}

	function summarizeRef(ref) {
		if (typeof ref.ref === 'string') return ref.ref.slice(0, 200);
		if (ref.url) return `${ref.method ?? 'GET'} ${ref.url} ${ref.status ? `→ ${ref.status}` : ''}`.trim();
		if (ref.text) return String(ref.text).slice(0, 200);
		if (ref.summary) return String(ref.summary).slice(0, 200);
		return '';
	}

	function renderDetail(payload) {
		const finding = payload.finding ?? {};
		const dialog = elements.detailDialog;
		const body = elements.detailBody;
		body.replaceChildren();

		const grid = doc.createElement('dl');
		grid.className = 'review-detail-grid';
		for (const [label, value] of [
			// P13-6 (#24994): Table B surfaced — info-severity findings carry
			// the honest hint that promotion maps to bug severity low.
			['Severity', finding.severity === 'info' ? 'info (→ bug: low — Table B)' : finding.severity],
			['Category', finding.category],
			['URL', finding.url],
			['Detector', finding.detector],
			['Confidence', finding.detection?.confidenceClass
				? `${CONFIDENCE_CLASS_LABELS[finding.detection.confidenceClass] ?? finding.detection.confidenceClass}`
				: null],
			['Processing', finding.processingStatus],
			['Linked bug', finding.linkedBugNumber ?? finding.review?.linkedBugNumber ?? null]
		]) {
			if (value === undefined || value === null || value === '') continue;
			const term = doc.createElement('dt');
			term.textContent = label;
			const desc = doc.createElement('dd');
			desc.textContent = String(value);
			grid.append(term, desc);
		}
		body.append(grid);

		// Phase 1.3 (#24788): structured navigation context from the crawl
		// link triple (data.link) — link label, expected/actual destination
		// and observed heading — free of the prose expected/actual fields.
		// Additive: findings without data.link never see this section.
		// Phase 2.3 (#24826): the navigation-engine finding shape (no
		// data.link — data.checkId / expectedDestination / actualDestination
		// / observedHeading) maps through the same section.
		const link = finding.data?.link;
		const navPairs = (link && typeof link === 'object'
			? [
				['Link label', finding.element?.accessibleName ?? finding.data?.linkLabel ?? link.label],
				['Expected destination', link.expectedDestination ?? link.expected ?? link.href],
				['Actual destination', link.destination],
				['Observed heading', link.heading ?? finding.data?.heading ?? finding.data?.observedHeading]
			]
			: [
				['Expected destination', finding.data?.expectedDestination ?? finding.expectedDestination],
				['Actual destination', finding.data?.actualDestination ?? finding.actualDestination],
				['Observed heading', finding.data?.observedHeading ?? finding.observedHeading ?? finding.heading]
			]
		).filter(([, value]) => value !== undefined && value !== null && value !== '');
		if (navPairs.length) {
			const navSection = section('Navigation');
			const navGrid = doc.createElement('dl');
			navGrid.className = 'review-detail-grid';
			for (const [label, value] of navPairs) {
				const term = doc.createElement('dt');
				term.textContent = label;
				const desc = doc.createElement('dd');
				desc.textContent = String(value);
				navGrid.append(term, desc);
			}
			navSection.append(navGrid);
			body.append(navSection);
		}

		// Phase 1.3 (#24788): traceability — run id, check ids (plan
		// scenario ids this finding confirmed) and the screenshot artifact.
		// Additive: a finding with none of them gets no section.
		// Phase 2.3 (#24826): navigation findings carry the artifact id in
		// evidenceRefs[].id (finding.artifactId is null for them) — resolve
		// it from there; also accept the engine check id (data.checkId,
		// NAV-XXX) alongside the plan scenario ids.
		const checkIds = [
			...(Array.isArray(finding.data?.checkId) ? finding.data.checkId : finding.data?.checkId ? [finding.data.checkId] : []),
			...(Array.isArray(finding.scenarioIds) ? finding.scenarioIds.filter(id => id) : finding.scenarioId ? [finding.scenarioId] : [])
		].filter(Boolean).slice(0, 8);
		const screenshotArtifactId = finding.artifactId
			?? (Array.isArray(finding.evidenceRefs) && finding.evidenceRefs.some(ref => ref?.type === 'screenshot' && ref?.id) ? finding.evidenceRefs.find(ref => ref?.type === 'screenshot' && ref?.id).id : null);
		const tracePairs = [
			['Run ID', finding.runId ?? payload.session?.id ?? null],
			['Check ID' + (checkIds.length > 1 ? 's' : ''), checkIds.length ? checkIds.join(', ') : null],
			['Screenshot', screenshotArtifactId]
		].filter(([, value]) => value !== undefined && value !== null && value !== '');
		if (tracePairs.length) {
			const traceSection = section('Traceability');
			const traceGrid = doc.createElement('dl');
			traceGrid.className = 'review-detail-grid';
			for (const [label, value] of tracePairs) {
				const term = doc.createElement('dt');
				term.textContent = label;
				const desc = doc.createElement('dd');
				if (label === 'Screenshot' && screenshotArtifactId && payload.session?.id) {
					const link = doc.createElement('a');
					link.className = 'review-queue-run-link';
					link.href = `/api/sessions/${encodeURIComponent(payload.session.id)}/artifacts/${encodeURIComponent(screenshotArtifactId)}`;
					link.textContent = String(value);
					link.target = '_blank';
					link.rel = 'noopener';
					desc.append(link);
				} else {
					desc.textContent = String(value);
				}
				traceGrid.append(term, desc);
			}
			traceSection.append(traceGrid);
			body.append(traceSection);
		}

		// Affected element
		if (finding.element && typeof finding.element === 'object') {
			const el = finding.element;
			const elSection = section('Affected element');
			const elGrid = doc.createElement('dl');
			elGrid.className = 'review-detail-grid';
			for (const [label, value] of [
				['Tag', el.tag], ['Role', el.role], ['ID', el.id],
				['Accessible name', el.accessibleName], ['Selector', el.selector],
				['CSS selector', el.cssSelector], ['XPath', el.xpath],
				['Rect', el.rect ? JSON.stringify(el.rect) : null]
			]) {
				if (value === undefined || value === null || value === '') continue;
				const term = doc.createElement('dt');
				term.textContent = label;
				const desc = doc.createElement('dd');
				desc.textContent = String(value);
				if (label === 'Selector' || label === 'CSS selector' || label === 'XPath') {
					desc.append(' ', copyButton(value, `Copy ${label.toLowerCase()}`));
				}
				elGrid.append(term, desc);
			}
			elSection.append(elGrid);
			body.append(elSection);
		}

		// Evidence refs
		if (Array.isArray(finding.evidenceRefs) && finding.evidenceRefs.length) {
			const refs = finding.evidenceRefs.slice(0, MAX_REFS_RENDER);
			const refsSection = section('Evidence');
			for (const ref of refs) refsSection.append(refLine(ref, payload.session?.id ?? finding.runId));
			if (finding.evidenceRefs.length > MAX_REFS_RENDER) {
				const more = doc.createElement('p');
				more.className = 'review-queue-readout';
				more.textContent = `showing ${MAX_REFS_RENDER} of ${finding.evidenceRefs.length}`;
				refsSection.append(more);
			}
			body.append(refsSection);
		}

		// Correlation / root cause (labeled as a HINT)
		if (finding.correlation?.rootCause) {
			const rc = finding.correlation.rootCause;
			const corSection = section('Correlation');
			const hint = doc.createElement('p');
			hint.className = 'review-detail-hint';
			hint.textContent = `Root-cause hint (${String(Math.round((rc.confidence ?? 0) * 100))}% confidence): ${rc.hint ?? ''} · type: ${rc.type ?? 'unknown'} — correlated hint, not a confirmed cause`;
			corSection.append(hint);
			if (Array.isArray(finding.correlation.evidenceRefIds) && finding.correlation.evidenceRefIds.length) {
				const note = doc.createElement('p');
				note.className = 'review-queue-readout';
				note.textContent = `correlated signals: ${(finding.correlation.signals ?? []).join(', ') || 'unspecified'} (${finding.correlation.evidenceRefIds.length} refs)`;
				corSection.append(note);
			}
			body.append(corSection);
		}

		// ── Phase 12 (#22883): verification checklist ────────────────
		const routing = finding.reviewRouting ?? null;
		if (routing?.verification) {
			const v = routing.verification;
			const verSection = section(`Verification · ${v.outcome ?? 'unclassified'}`, []);
			const outcome = doc.createElement('p');
			outcome.className = 'review-detail-hint';
			const canConfirmNote = v.canConfirm === true
				? 'The evidence supports confirmation.'
				: v.canConfirm === false
					? 'The evidence does NOT support confirmation — promoting this would violate the never-promote rule.'
					: 'Confirmation support unknown.';
			outcome.textContent = `${v.outcome ?? 'unclassified'} — ${canConfirmNote}`;
			verSection.append(outcome);
			const answers = v.answers ?? null;
			if (answers && typeof answers === 'object') {
				const list = doc.createElement('ul');
				list.className = 'review-detail-history';
				for (const [question, answer] of Object.entries(answers).slice(0, 12)) {
					const item = doc.createElement('li');
					const strong = doc.createElement('b');
					strong.textContent = question;
					const rest = doc.createElement('span');
					rest.textContent = `: ${String(answer).replaceAll('_', ' ')}`;
					item.append(strong, rest);
					list.append(item);
				}
				verSection.append(list);
			}
			if (Array.isArray(v.blockers) && v.blockers.length) {
				const blockers = doc.createElement('p');
				blockers.className = 'review-detail-error';
				blockers.textContent = `Blockers: ${v.blockers.slice(0, 5).join('; ')}`;
				verSection.append(blockers);
			}
			body.append(verSection);
		}

		// ── Phase 12 (#22883): root cause + duplicate context ────────
		if (routing && (routing.rootCauseClass || routing.duplicateLabel || routing.reason)) {
			const contextSection = section('Phase 12 assessment');
			const grid = doc.createElement('dl');
			grid.className = 'review-detail-grid';
			for (const [label, value] of [
				['Root cause', routing.rootCauseClass ? (ROOT_CAUSE_LABELS[routing.rootCauseClass] ?? routing.rootCauseClass) : null],
				['Duplicate class', routing.duplicateLabel ? (DUPLICATE_LABELS[routing.duplicateLabel] ?? routing.duplicateLabel) : null],
				['Routing reason', routing.reason]
			]) {
				if (!value) continue;
				const term = doc.createElement('dt');
				term.textContent = label;
				const desc = doc.createElement('dd');
				desc.textContent = String(value);
				grid.append(term, desc);
			}
			contextSection.append(grid);
			// Root-cause rationale: finding.rootCause carries the #22879
			// record with alternatives + rationale when the ladder engaged.
			const rcRecord = finding.rootCause ?? finding.reviewRouting?.rootCause ?? null;
			if (rcRecord && typeof rcRecord === 'object' && rcRecord.rationale) {
				const note = doc.createElement('p');
				note.className = 'review-queue-readout';
				note.textContent = `Root-cause rationale: ${String(rcRecord.rationale).slice(0, 400)}`;
				contextSection.append(note);
			}
			if (Array.isArray(rcRecord?.alternatives) && rcRecord.alternatives.length) {
				const alts = doc.createElement('p');
				alts.className = 'review-queue-readout';
				alts.textContent = `Alternatives considered: ${rcRecord.alternatives.map(alt => String(alt?.cause ?? alt).slice(0, 60)).join(' · ').slice(0, 400)}`;
				contextSection.append(alts);
			}
			body.append(contextSection);
		}

		// ── Phase 12 (#22883): evidence manifest (honest states) ─────
		const manifest = finding.evidenceManifest ?? null;
		if (manifest && Array.isArray(manifest.entries) && manifest.entries.length) {
			const manSection = section(`Evidence manifest (${manifest.entries.length})`);
			const list = doc.createElement('ul');
			list.className = 'review-detail-history';
			for (const entry of manifest.entries.slice(0, MAX_HISTORY_RENDER)) {
				const item = doc.createElement('li');
				const strong = doc.createElement('b');
				strong.textContent = entry.kind ? String(entry.kind).replaceAll('_', ' ') : 'evidence';
				const parts = [String(entry.status ?? 'unknown').replaceAll('_', ' ')];
				if (entry.artifactId) parts.push(entry.artifactId);
				if (entry.reason) parts.push(String(entry.reason).slice(0, 120));
				const rest = doc.createElement('span');
				rest.textContent = `: ${parts.join(' · ')}`;
				item.append(strong, rest);
				list.append(item);
			}
			manSection.append(list);
			if (Array.isArray(manifest.issues) && manifest.issues.length) {
				const issues = doc.createElement('p');
				issues.className = 'review-detail-error';
				issues.textContent = `Capture issues: ${manifest.issues.slice(0, 5).join('; ')}`;
				manSection.append(issues);
			}
			const mode = doc.createElement('p');
			mode.className = 'review-queue-readout';
			mode.textContent = `capture mode: ${manifest.mode ?? 'standard'} · captured ${manifest.captured ?? manifest.counts?.captured ?? '—'}`;
			manSection.append(mode);
			body.append(manSection);
		}

		// ── Phase 12 (#22883): advisory AI analysis (clearly labeled) ─
		const ai = finding.aiAnalysis ?? finding.review?.aiAnalysis ?? null;
		if (ai && typeof ai === 'object') {
			const aiSection = section('AI analysis (advisory only)');
			const banner = doc.createElement('p');
			banner.className = 'review-detail-hint';
			banner.textContent = 'Suggestions from the AI assistant — never confirmed, never auto-applied. A human reviewer decides.';
			aiSection.append(banner);
			if (Array.isArray(ai.suggestions) && ai.suggestions.length) {
				for (const suggestion of ai.suggestions.slice(0, 10)) {
					const item = doc.createElement('div');
					item.className = 'review-detail-occ';
					const kind = doc.createElement('b');
					kind.textContent = String(suggestion.kind ?? 'suggestion').replace('ai-suggestion:', '');
					const text = doc.createElement('span');
					text.textContent = ` ${suggestion.title ?? ''} — ${String(suggestion.rationale ?? '').slice(0, 300)} (confidence ${Math.round((Number(suggestion.confidence) || 0) * 100)}%)`;
					item.append(kind, text);
					aiSection.append(item);
				}
			} else {
				const empty = doc.createElement('p');
				empty.className = 'review-queue-readout';
				empty.textContent = 'No suggestions returned.';
				aiSection.append(empty);
			}
			if (Array.isArray(ai.issues) && ai.issues.length) {
				const issues = doc.createElement('p');
				issues.className = 'review-detail-error';
				issues.textContent = ai.issues.slice(0, 3).join('; ');
				aiSection.append(issues);
			}
			const meta = doc.createElement('p');
			meta.className = 'review-queue-readout';
			meta.textContent = `model: ${ai.model ?? 'unknown'} · prompt v${ai.promptVersion ?? '?'} · ${ai.generatedAt ? new Date(ai.generatedAt).toLocaleString() : ''}`;
			aiSection.append(meta);
			body.append(aiSection);
		}

		// Reproduction (executed steps only — the API never invents them)
		if (Array.isArray(finding.steps) && finding.steps.length || finding.expected || finding.actual) {
			const repro = section('Reproduction');
			if (Array.isArray(finding.steps) && finding.steps.length) {
				const list = doc.createElement('ol');
				for (const step of finding.steps) {
					const item = doc.createElement('li');
					item.textContent = String(step);
					list.append(item);
				}
				repro.append(list);
			}
			const dl = doc.createElement('dl');
			dl.className = 'review-detail-grid';
			for (const [label, value] of [['Expected', finding.expected], ['Actual', finding.actual]]) {
				if (!value) continue;
				const term = doc.createElement('dt');
				term.textContent = label;
				const desc = doc.createElement('dd');
				desc.textContent = String(value);
				dl.append(term, desc);
			}
			repro.append(dl);
			body.append(repro);
		}

		// Occurrences
		if (Array.isArray(finding.occurrences) && finding.occurrences.length) {
			const occSection = section(`Occurrences (${finding.occurrences.length})`);
			for (const occurrence of finding.occurrences.slice(0, MAX_HISTORY_RENDER)) {
				const line = doc.createElement('div');
				line.className = 'review-detail-occ';
				const when = occurrence.ts ? relativeTime(occurrence.ts) : 'earlier';
				const run = occurrence.runId ? `run ${String(occurrence.runId).slice(0, 8)}` : '';
				const matched = Array.isArray(occurrence.matchedOn) ? occurrence.matchedOn.join('+') : '';
				line.textContent = [when, run, matched, occurrence.bugNumber ?? ''].filter(Boolean).join(' · ');
				occSection.append(line);
			}
			body.append(occSection);
		}

		// Review history (append-only)
		if (finding.review?.history?.length) {
			const histSection = section('Review history');
			const list = doc.createElement('ul');
			list.className = 'review-detail-history';
			for (const entry of finding.review.history.slice(-MAX_HISTORY_RENDER)) {
				const item = doc.createElement('li');
				const when = entry.at ? new Date(entry.at).toLocaleString() : '';
				item.innerHTML = '';
				const strong = doc.createElement('b');
				strong.textContent = entry.action ?? '?';
				const rest = doc.createElement('span');
				rest.textContent = ` — ${entry.actorRole ?? entry.actorUserId ?? 'system'} · ${when}${entry.bugNumber ? ` · ${entry.bugNumber}` : ''}${entry.reason ? ` · “${entry.reason}”` : ''}`;
				item.append(strong, rest);
				list.append(item);
			}
			histSection.append(list);
			body.append(histSection);
		}

		// Phase 13 S5 (#23584): Safari defect ladder — additive layer rendered
		// ONLY when the finding carries a safariDefect stamp. Chrome/ordinary
		// findings keep the exact dialog they had (section returns undefined).
		if (finding.safariDefect) {
			const create = (tag, className, text) => {
				const node = doc.createElement(tag);
				if (className) node.className = className;
				if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
				return node;
			};
			appendSafariDefectLadderSection(body, create, {
				session: payload.session,
				finding,
				api,
				canAct: canReview(elements.role?.()),
				onTransitioned: async () => {
					const fresh = await api(`/sessions/${payload.session?.id ?? finding.runId}/findings/${finding.id}`).catch(() => null);
					if (fresh) renderDetail(fresh);
				}
			});
		}

		// Action footer (developer+ only)
		const foot = elements.detailActions;
		foot.replaceChildren();
		if (canReview(elements.role?.()) && finding.review?.state !== 'confirmed') {
			const confirm = doc.createElement('button');
			confirm.type = 'button';
			confirm.className = 'btn btn-primary btn-sm';
			confirm.textContent = 'Confirm as bug';
			confirm.onclick = () => {
				dialog.close();
				// Phase 12 (#22883): pre-fill from the routing bugDraft.
				openConfirm(payloadToQueueRow(payload), finding.reviewRouting?.bugDraft ?? null);
			};
			foot.append(confirm);
			// Phase 12 (#22883): on-demand advisory AI analysis — developer+
			// only, clearly labeled, never auto-confirmed.
			if (elements.analyzeAction) {
				const analyze = doc.createElement('button');
				analyze.type = 'button';
				analyze.className = 'btn btn-ghost btn-sm';
				analyze.textContent = 'AI analysis';
				analyze.title = 'Request advisory AI suggestions for this finding (suggestions only — never confirmed)';
				analyze.onclick = async () => {
					analyze.disabled = true;
					analyze.textContent = 'Analyzing…';
					try {
						const result = await api(`/sessions/${payload.session?.id ?? finding.runId}/findings/${finding.id}/analyze`, { method: 'POST' });
						if (result?.status === 'completed' || result?.status === 'partially completed') {
							toast(`AI analysis returned ${(result.suggestions ?? []).length} suggestion(s) — advisory only.`, 'good');
							// Attach the advisory record via the review endpoint so it
							// persists on the review slot (filing action only).
							if (result.record) {
								await api(`/sessions/${payload.session?.id ?? finding.runId}/findings/${finding.id}/review`, {
									method: 'POST',
									body: JSON.stringify({ action: 'attachAiAnalysis', record: result.record })
								}).catch(() => toast('The analysis returned but could not be attached to the review record.', 'bad'));
							}
							// Re-open the detail with the attached record visible.
							await openDetail(payloadToQueueRow(payload));
						} else {
							toast(`AI analysis unavailable: ${result?.reason ?? result?.issues?.[0] ?? result?.status ?? 'no result'}`, 'bad');
						}
					} catch (error) {
						toast(`AI analysis failed: ${error?.message ?? error}`, 'bad');
					} finally {
						analyze.disabled = false;
						analyze.textContent = 'AI analysis';
					}
				};
				foot.append(analyze);
			}
		}
		const close = doc.createElement('button');
		close.type = 'button';
		close.className = 'btn btn-ghost btn-sm';
		close.textContent = 'Close';
		close.onclick = () => dialog.close();
		foot.append(close);

		dialog.showModal();
	}

	function payloadToQueueRow(payload) {
		const finding = payload.finding ?? {};
		const aggregate = payload.aggregate ?? {};
		return {
			id: finding.id,
			runId: payload.session?.id ?? aggregate.runId,
			runTitle: payload.session?.title ?? aggregate.runTitle,
			title: finding.title,
			severity: finding.severity,
			category: finding.category,
			url: finding.url,
			ts: finding.ts,
			confidenceClass: finding.detection?.confidenceClass ?? null,
			processingStatus: finding.processingStatus ?? null,
			potentialDuplicates: (aggregate.dedupe?.matches ?? []).map(match => ({
				id: match.id, kind: match.kind, title: match.title, matchScore: match.matchScore
			}))
		};
	}

	async function openDetail(row) {
		try {
			const payload = await api(`/sessions/${row.runId}/findings/${row.id}`);
			renderDetail(payload);
		} catch (error) {
			fail?.(error);
		}
	}

	/* ── Confirm-as-bug modal ────────────────────────────────────── */

	function openConfirm(row, draft = null) {
		const dialog = elements.confirmDialog;
		const form = elements.confirmForm;
		elements.confirmTitle.textContent = `Confirm “${row.title}” as a bug`;
		// Phase 12 (#22883): pre-fill from the engine's bugDraft when present
		// (the Option A routing artifact) — the reviewer edits, never blindly
		// accepts; title/severity defaults remain the reviewer's own.
		const prefill = draft ?? row.bugDraft ?? null;
		elements.confirmInputTitle.value = prefill?.title ?? row.title ?? '';
		const sev = SEVERITY_ORDER.includes(prefill?.severity ?? row.severity) ? (prefill?.severity ?? row.severity) : 'low';
		elements.confirmInputSeverity.value = sev === 'info' ? 'low' : sev;
		// Priority: the engine NEVER sets it (spec §9) — default requires-review.
		const priorityInput = elements.confirmInputPriority;
		if (priorityInput) priorityInput.value = 'requires-review';
		elements.confirmInputReason.value = '';
		// Pre-filled defectCategory from the draft (editable via the field).
		const categoryInput = elements.confirmInputDefectCategory;
		if (categoryInput) categoryInput.value = prefill?.defectCategory ?? '';
		elements.confirmMeta.textContent = [
			row.runTitle ? `run: ${row.runTitle}` : '',
			row.url ? `url: ${row.url}` : '',
			row.confidenceClass ? `class: ${CONFIDENCE_CLASS_LABELS[row.confidenceClass] ?? row.confidenceClass}` : '',
			// P13-6 (#24994): Table B surfaced — an informational finding maps
			// to bug severity low (the bug tracker has no info severity); the
			// informational marker stays on the finding, not the bug. Static
			// note citing the documented mapping (audit Table B §4) — never a
			// reimplementation, never shown for direct severities.
			(prefill?.severity ?? row.severity) === 'info'
				? 'finding severity info → bug severity low (Table B); informational marker stays on the finding'
				: ''
		].filter(Boolean).join(' · ');
		elements.confirmError.hidden = true;
		elements.confirmError.textContent = '';
		dialog.dataset.runId = row.runId;
		dialog.dataset.findingId = row.id;
		dialog.showModal();
	}

	async function submitConfirm(event) {
		event.preventDefault();
		const runId = elements.confirmDialog.dataset.runId;
		const findingId = elements.confirmDialog.dataset.findingId;
		if (!runId || !findingId) return;
		const body = {
			action: 'confirm',
			title: elements.confirmInputTitle.value.trim() || undefined,
			severity: elements.confirmInputSeverity.value,
			// Phase 12 (#22883): reviewer-supplied priority (separate from
			// severity) + defect category — the engine never sets either.
			priority: elements.confirmInputPriority?.value ?? 'requires-review'
		};
		const defectCategory = elements.confirmInputDefectCategory?.value?.trim();
		if (defectCategory) body.defectCategory = defectCategory;
		const reason = elements.confirmInputReason.value.trim();
		if (reason) body.reason = reason;
		try {
			const payload = await api(`/sessions/${runId}/findings/${findingId}/review`, {
				method: 'POST',
				body: JSON.stringify(body)
			});
			toast(`Confirmed as ${payload.bugNumber}.`, 'good');
			elements.confirmDialog.close();
			await refresh();
		} catch (error) {
			// Inline error surfacing — no silent failures (403/422 both land here).
			elements.confirmError.hidden = false;
			elements.confirmError.textContent = error?.message ?? 'The review action failed.';
		}
	}

	async function quickReject(row) {
		const reason = prompt('Why are you rejecting this finding? (required)');
		if (reason === null) return;
		if (!reason.trim()) { toast('A reason is required to reject a finding.', 'bad'); return; }
		try {
			await api(`/sessions/${row.runId}/findings/${row.id}/review`, {
				method: 'POST',
				body: JSON.stringify({ action: 'reject', reason: reason.trim() })
			});
			toast(`Rejected “${row.title}”.`, 'good');
			await refresh();
		} catch (error) {
			fail?.(error);
		}
	}

	function bind() {
		elements.refresh?.addEventListener('click', () => refresh());
		if (elements.confirmForm) {
			elements.confirmForm.addEventListener('submit', submitConfirm);
		}
		// CSP-safe cancel binding — no inline handlers anywhere in the app.
		elements.confirmCancel?.addEventListener('click', () => elements.confirmDialog?.close());
	}

	return { load, refresh, render, bind, openDetail, canReview };
}
