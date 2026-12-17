/**
 * Edge Phase 07 (#24487): Accessibility Analysis view.
 *
 * Same conventions as edgeLayoutView.js (the canonical Edge viewer):
 *   - injected `api` — no fetch import, testable against a fake.
 *   - textContent-only rendering (no innerHTML anywhere).
 *   - honest empty / not-executed / 503 / error states, no polling, no
 *     fabricated numbers: every metric comes from a real report payload.
 *   - viewer role sees read-only; scan button disabled for non-ACTION roles.
 *   - expandable findings (details/summary) with WCAG mapping (version, SC,
 *     level — separate from severity and axe impact), severity, evidence
 *     details, remediation, copy-selector, and real screenshot evidence via
 *     img src to the artifact route with a click-to-open anchor — never
 *     placeholders (missing → honest note).
 *   - finding status actions (Open/Fixed/Ignored/Requires Revalidation)
 *     POST to the status route; per-check rerun via a11y-recheck.
 *   - filters: severity, WCAG version, WCAG level, category, status, URL,
 *     detection method — all server-side filtered with honest counts.
 *
 * Sections rendered from the report:
 *   overview metrics · check summary (completed/failed/skipped/blocked —
 *   skipped NEVER shown as passed) · severity breakdown · WCAG violations ·
 *   keyboard evidence · a11y tree capability · findings panel.
 */
const ACTION_ROLES = ['owner', 'admin', 'developer'];
const FINDING_STATUSES = ['open', 'fixed', 'ignored', 'requires_revalidation'];

function fmtTimestamp(value) {
	if (!value) return '—';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function metricLine(parts) {
	return parts.filter((part) => part !== null && part !== undefined && part !== '').join(' · ');
}

/**
 * @param {object} options
 * @param {Document} [options.documentRef]
 * @param {object} options.elements — { root, sessionSelect, refresh, scan,
 *   notice, listBody, listEmpty, detail, detailTitle, detailMeta, detailBody,
 *   findingsBody, findingsEmpty, pager, pagerPrev, pagerNext, pagerInfo,
 *   filterSeverity, filterWcagVersion, filterWcagLevel, filterCategory,
 *   filterStatus, filterUrl, filterMethod }
 * @param {(path: string, options?: object) => Promise<any>} options.api
 * @param {(message: string) => void} [options.toast]
 * @param {() => string} options.role
 */
export function createEdgeA11yView({
	documentRef = globalThis.document,
	elements,
	api,
	toast = () => {},
	role,
} = {}) {

	const doc = documentRef;
	const state = {
		sessionId: null,
		sessions: [],
		scans: [],
		current: null,
		findings: [],
		pagination: { offset: 0, limit: 50, matching: 0, total: 0 },
		filters: { severity: null, wcagVersion: null, wcagLevel: null, category: null, status: null, pageUrl: null, detectionMethod: null },
		busy: false,
	};

	const notice = (message, tone = 'neutral') => {
		elements.notice.textContent = message;
		elements.notice.dataset.tone = tone;
	};

	const busyOn = () => { state.busy = true; elements.scan.disabled = true; elements.refresh.disabled = true; };
	const busyOff = () => { state.busy = false; elements.scan.disabled = false; elements.refresh.disabled = false; };

	const canAnalyze = () => {
		const r = role();
		return ACTION_ROLES.includes(r);
	};

	/** Load live Edge sessions (Phase 02 surface). */
	async function loadSessions() {
		try {
			const payload = await api('/edge/sessions');
			const sessions = Array.isArray(payload?.sessions) ? payload.sessions : [];
			elements.sessionSelect.textContent = '';
			if (sessions.length === 0) {
				const option = doc.createElement('option');
				option.value = '';
				option.textContent = 'No live Edge sessions';
				elements.sessionSelect.append(option);
				elements.sessionSelect.disabled = true;
				notice('No live Edge sessions — create one from the Edge connection card first.', 'neutral');
				return;
			}
			for (const session of sessions) {
				const option = doc.createElement('option');
				option.value = String(session.sessionId ?? session.id ?? '');
				option.textContent = `${option.value} — ${session.status ?? 'active'}`;
				elements.sessionSelect.append(option);
			}
			elements.sessionSelect.disabled = false;
			const first = elements.sessionSelect.children[0];
			state.sessionId = first?.value || elements.sessionSelect.value || null;
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load sessions');
			notice(`Edge sessions unavailable: ${detail}`, 'fail');
			elements.sessionSelect.disabled = true;
		}
	}

	/** Load a11y scans for the selected session. */
	async function loadScans() {
		if (!state.sessionId) { renderList([]); return; }
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-scans`);
			renderList(Array.isArray(payload?.scans) ? payload.scans : []);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load scans');
			notice(`A11y scans unavailable: ${detail}`, 'fail');
			renderList([]);
		}
	}

	function renderList(list) {
		elements.listBody.textContent = '';
		if (!list.length) {
			elements.listEmpty.hidden = false;
			elements.listEmpty.textContent = 'No a11y scans yet for this session — run one with the button above.';
			return;
		}
		elements.listEmpty.hidden = true;
		for (const stub of list) {
			const row = doc.createElement('tr');
			row.className = 'eav-row';
			const idCell = doc.createElement('td');
			idCell.textContent = String(stub.inspectionId ?? '—');
			const modeCell = doc.createElement('td');
			modeCell.textContent = String(stub.mode ?? 'full');
			const statusCell = doc.createElement('td');
			statusCell.textContent = String(stub.status ?? 'unknown');
			const urlCell = doc.createElement('td');
			urlCell.textContent = String(stub.url ?? '—');
			const findCell = doc.createElement('td');
			findCell.textContent = String(stub.summary?.findings ?? 0);
			const wcagCell = doc.createElement('td');
			wcagCell.textContent = String(stub.summary?.wcagViolations ?? 0);
			const whenCell = doc.createElement('td');
			whenCell.textContent = fmtTimestamp(stub.finishedAt);
			const actionCell = doc.createElement('td');
			const open = doc.createElement('button');
			open.type = 'button';
			open.className = 'btn btn-ghost btn-sm';
			open.textContent = 'Open';
			open.onclick = () => openScan(stub.inspectionId);
			actionCell.append(open);
			row.append(idCell, modeCell, statusCell, urlCell, findCell, wcagCell, whenCell, actionCell);
			elements.listBody.append(row);
		}
	}

	/** Open one scan report and its (paginated, filtered) findings. */
	async function openScan(inspectionId) {
		state.current = { id: inspectionId };
		state.pagination.offset = 0;
		await loadReport();
		await loadFindings();
	}

	async function loadReport() {
		if (!state.current?.id) return;
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-analyses/${encodeURIComponent(state.current.id)}`);
			const scan = payload?.scan ?? null;
			if (!scan) throw new Error('No scan payload returned.');
			state.current = { id: state.current.id, scan, summary: payload?.summary ?? null, report: payload?.report ?? null };
			renderDetail(payload);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load report');
			elements.detailTitle.textContent = `A11y scan ${state.current.id}`;
			elements.detailBody.textContent = `Could not load the report: ${detail}`;
			elements.detail.hidden = false;
		}
	}

	async function loadFindings() {
		if (!state.current?.id) return;
		const { offset, limit } = state.pagination;
		const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
		for (const [key, value] of Object.entries(state.filters)) {
			if (value) query.set(key === 'pageUrl' ? 'pageUrl' : key, value);
		}
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-analyses/${encodeURIComponent(state.current.id)}/findings?${query.toString()}`);
			state.findings = Array.isArray(payload?.findings) ? payload.findings : [];
			state.pagination = {
				offset: payload?.offset ?? offset,
				limit: payload?.limit ?? limit,
				matching: payload?.matching ?? payload?.total ?? 0,
				total: payload?.total ?? 0,
			};
			renderFindings();
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load findings');
			notice(`Findings unavailable: ${detail}`, 'fail');
			renderFindings([]);
		}
	}

	function hasFilters() {
		return Object.values(state.filters).some(Boolean);
	}

	function renderFindings(list = state.findings) {
		elements.findingsBody.textContent = '';
		if (!list.length) {
			elements.findingsEmpty.hidden = false;
			elements.findingsEmpty.textContent = hasFilters()
				? 'No findings match the current filters.'
				: 'No findings in this scan.';
			return;
		}
		elements.findingsEmpty.hidden = true;
		for (const finding of list) {
			elements.findingsBody.append(renderFindingBlock(finding));
		}
		elements.pagerInfo.textContent = `findings ${state.pagination.offset + 1}–${state.pagination.offset + list.length} of ${state.pagination.matching}${state.pagination.total !== state.pagination.matching ? ` (total ${state.pagination.total})` : ''}`;
	}

	/** One expandable finding (details/summary — real data only). */
	function renderFindingBlock(finding) {
		const details = doc.createElement('details');
		details.className = 'eav-finding';
		const summary = doc.createElement('summary');
		summary.textContent = [
			String(finding.rule ?? finding.id ?? 'finding'),
			String(finding.severity ?? ''),
			String(finding.status ?? 'open'),
		].filter(Boolean).join(' — ');
		details.append(summary);

		const body = doc.createElement('div');
		body.className = 'eav-finding-body';

		const line = (text, className = 'eav-finding-line') => {
			const p = doc.createElement('p');
			p.className = className;
			p.textContent = text;
			body.append(p);
		};

		if (finding.title) line(`title: ${String(finding.title)}`);
		if (finding.description) line(String(finding.description).slice(0, 500));
		if (finding.url) line(`page: ${String(finding.url)}`);
		if (finding.classification) line(`classification: ${String(finding.classification)} (severity kept separate from WCAG level and axe impact)`);
		if (finding.detector ?? finding.detectionMethod) line(`detection method: ${String(finding.detector ?? finding.detectionMethod)}`);

		// WCAG mapping — version, SC, level.
		const criteria = Array.isArray(finding.wcag) ? finding.wcag : [];
		for (const criterion of criteria) {
			line(`WCAG ${String(criterion.version ?? '?')} SC ${String(criterion.sc ?? '?')} (level ${String(criterion.level ?? 'unspecified')})`);
		}

		// Contrast data — real fg/bg/ratio/threshold.
		if (finding.data && typeof finding.data === 'object') {
			const { ratio, threshold, foreground, background, largeText } = finding.data;
			if (ratio !== undefined || threshold !== undefined) {
				line(`contrast: ratio ${ratio ?? '—'} vs threshold ${threshold ?? '—'}${largeText ? ' (large text)' : ''}${foreground ? ` · fg ${foreground}` : ''}${background ? ` · bg ${background}` : ''}`);
			}
		}

		// Element + copy selector.
		const selector = finding.elementSelector ?? finding.selector ?? null;
		if (selector) {
			const p = doc.createElement('p');
			p.className = 'eav-finding-line';
			p.textContent = `element: ${String(selector)}`;
			const copy = doc.createElement('button');
			copy.type = 'button';
			copy.className = 'btn btn-ghost btn-sm';
			copy.textContent = 'Copy selector';
			copy.onclick = async () => {
				try {
					await navigator.clipboard.writeText(String(selector));
					toast('Selector copied.');
				} catch {
					toast('Could not copy the selector.');
				}
			};
			p.append(copy);
			body.append(p);
		}

		// Remediation guidance.
		if (finding.remediation ?? finding.help) {
			line(`remediation: ${String(finding.remediation ?? finding.help).slice(0, 500)}`, 'eav-remediation');
		}

		// Screenshot evidence — real artifact route, click-to-open anchor.
		const artifactId = finding.screenshot?.artifactId ?? finding.screenshotArtifactId ?? null;
		if (artifactId) {
			const href = `/api/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-analyses/${encodeURIComponent(state.current.id)}/screenshots/${encodeURIComponent(artifactId)}`;
			const figure = doc.createElement('figure');
			figure.className = 'eav-shot';
			const anchor = doc.createElement('a');
			anchor.href = href;
			anchor.target = '_blank';
			anchor.rel = 'noopener';
			anchor.title = 'Open full-size screenshot';
			const img = doc.createElement('img');
			img.src = href;
			img.alt = `accessibility screenshot ${artifactId} (${finding.rule ?? 'finding'})`;
			img.loading = 'lazy';
			anchor.append(img);
			figure.append(anchor);
			if (finding.screenshot?.method) {
				const caption = doc.createElement('figcaption');
				caption.textContent = `${String(finding.screenshot.method)} — ${artifactId}`;
				figure.append(caption);
			}
			body.append(figure);
		} else {
			const p = doc.createElement('p');
			p.className = 'eav-empty';
			p.textContent = finding.screenshotEvidence
				? `No screenshot evidence: ${String(finding.screenshotEvidence)}`
				: 'No screenshot evidence captured for this finding.';
			body.append(p);
		}

		// Status actions (owner/admin/developer only).
		if (canAnalyze()) {
			const actions = doc.createElement('p');
			actions.className = 'eav-actions';
			for (const status of FINDING_STATUSES) {
				const button = doc.createElement('button');
				button.type = 'button';
				button.className = 'btn btn-ghost btn-sm';
				button.textContent = status === 'requires_revalidation' ? 'Requires revalidation' : status[0].toUpperCase() + status.slice(1);
				button.disabled = String(finding.status ?? 'open') === status;
				button.onclick = () => setFindingStatus(finding, status, button);
				actions.append(button);
			}
			body.append(actions);
		}

		// Rerun this check family.
		if (canAnalyze()) {
			const rerun = doc.createElement('p');
			rerun.className = 'eav-actions';
			const button = doc.createElement('button');
			button.type = 'button';
			button.className = 'btn btn-ghost btn-sm';
			button.textContent = `Rerun ${(finding.category ?? finding.rule?.split('.')[0] ?? 'check')} check`;
			button.onclick = () => recheckCategory(finding.category ?? finding.rule?.split('.')[0] ?? null);
			rerun.append(button);
			body.append(rerun);
		}

		details.append(body);
		return details;
	}

	async function setFindingStatus(finding, status, button) {
		try {
			await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-analyses/${encodeURIComponent(state.current.id)}/findings/${encodeURIComponent(finding.id)}/status`, {
				method: 'POST',
				body: { status },
			});
			finding.status = status;
			button.disabled = true;
			toast(`Finding marked ${status}.`);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'status update failed');
			notice(`Status update failed: ${detail}`, 'fail');
		}
	}

	async function recheckCategory(category) {
		if (!category || !canAnalyze()) return;
		busyOn();
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-recheck`, { method: 'POST', body: { categories: [category] } });
			const status = typeof payload?.status === 'string' ? payload.status : 'unknown (no status in response)';
			notice(`Recheck ${status} — ${payload?.inspectionId ?? '—'}`, payload?.status === 'completed' || payload?.status === 'partially-completed' ? 'ok' : 'fail');
			await loadScans();
			if (payload?.inspectionId) await openScan(payload.inspectionId);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'recheck failed');
			notice(`Recheck failed: ${detail}`, 'fail');
		} finally {
			busyOff();
		}
	}

	/** Full report detail — overview, checks, severity, WCAG, evidence blocks. */
	function renderDetail(payload) {
		elements.detail.hidden = false;
		const scan = payload?.scan ?? {};
		const summary = payload?.summary ?? scan.summary ?? {};
		const checks = summary.checks ?? {};
		elements.detailTitle.textContent = `A11y scan ${scan.inspectionId ?? '—'}`;

		const bySeverity = summary.bySeverity ?? {};
		elements.detailMeta.textContent = metricLine([
			`status: ${scan.status ?? 'unknown'}`,
			`mode: ${scan.mode ?? 'full'}`,
			`page: ${scan.url ?? '—'}`,
			`findings: ${summary.findings ?? 0}`,
			`WCAG violations: ${summary.wcagViolations ?? 0} (criteria ${summary.wcagCriteriaCount ?? 0})`,
			`checks: ${checks.passed ?? 0}/${checks.total ?? 0} completed, ${checks.skipped ?? 0} skipped, ${checks.blocked ?? 0} blocked (skipped/blocked never counted as passed)`,
			`browser: ${summary.browserExecution?.browser ?? '—'} ${summary.browserExecution?.version ?? ''}`.trim(),
			scan.finishedAt ? `finished: ${fmtTimestamp(scan.finishedAt)}` : null,
		]);

		elements.detailBody.textContent = '';
		elements.detailBody.append(renderSection('Overview metrics', summary));
		elements.detailBody.append(renderSection('Check statuses (per check, honest)', scan.report?.phase7?.checks ?? null, 'checks'));
		elements.detailBody.append(renderSection('Severity breakdown', bySeverity));
		elements.detailBody.append(renderSection('Classification breakdown', summary.byClassification ?? null));
		elements.detailBody.append(renderSection('Keyboard evidence (real Playwright keys)', scan.keyboardEvidence ?? scan.report?.phase7?.keyboardEvidence ?? null));
		elements.detailBody.append(renderSection('A11y tree capability (CDP honest)', scan.treeCapability ?? scan.report?.phase7?.treeCapability ?? null));
		elements.detailBody.append(renderSection('No-conformance disclaimer', scan.report?.phase7?.noConformanceClaim ?? null));
	}

	/** One metric/summary section; honest 'no data in this report' note. */
	function renderSection(title, data, mode = null) {
		const section = doc.createElement('div');
		section.className = 'eav-section';
		const heading = doc.createElement('h5');
		heading.textContent = title;
		section.append(heading);
		if (data === null || data === undefined) {
			const p = doc.createElement('p');
			p.className = 'eav-empty';
			p.textContent = 'No data recorded for this section in this report.';
			section.append(p);
			return section;
		}
		if (typeof data !== 'object') {
			const p = doc.createElement('p');
			p.className = 'eav-line';
			p.textContent = String(data);
			section.append(p);
			return section;
		}
		if (mode === 'checks') {
			for (const [name, entry] of Object.entries(data)) {
				const p = doc.createElement('p');
				p.className = 'eav-line';
				p.textContent = `${name}: ${String(entry?.status ?? 'not-run')}${entry?.issues?.length ? ` (${entry.issues.length} issue(s))` : ''}`;
				section.append(p);
			}
			return section;
		}
		const metrics = [];
		for (const [key, value] of Object.entries(data)) {
			if (value === null || value === undefined) continue;
			if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') metrics.push(`${key}: ${value}`);
			else if (typeof value === 'object') metrics.push(`${key}: ${summarizeObject(value)}`);
		}
		if (metrics.length) {
			const p = doc.createElement('p');
			p.className = 'eav-line';
			p.textContent = metricLine(metrics);
			section.append(p);
		}
		return section;
	}

	function summarizeObject(value, depth = 0) {
		if (value === null || value === undefined) return '';
		if (typeof value !== 'object') return String(value);
		if (depth > 1) return '[object]';
		return Object.entries(value)
			.slice(0, 8)
			.filter(([, v]) => v !== null && v !== undefined)
			.map(([k, v]) => `${k}: ${typeof v === 'object' ? summarizeObject(v, depth + 1) : String(v)}`)
			.join(', ');
	}

	/** Run a new scan (ACTION roles only). */
	async function runScan() {
		if (!state.sessionId) {
			notice('Select an Edge session first.', 'fail');
			return;
		}
		if (!canAnalyze()) {
			notice('A11y scans are limited to owner/admin/developer roles.', 'fail');
			return;
		}
		busyOn();
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/a11y-scan`, { method: 'POST', body: {} });
			const status = typeof payload?.status === 'string' ? payload.status : 'unknown (no status in response)';
			notice(`A11y scan ${status} — ${payload?.inspectionId ?? '—'}`, payload?.status === 'completed' || payload?.status === 'partially-completed' ? 'ok' : 'fail');
			await loadScans();
			if (payload?.inspectionId) await openScan(payload.inspectionId);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'scan failed');
			notice(`A11y scan failed: ${detail}`, 'fail');
		} finally {
			busyOff();
		}
	}

	function onFilter(key) {
		return (value) => {
			state.filters[key] = value || null;
			state.pagination.offset = 0;
			if (state.current?.id) loadFindings();
		};
	}

	function page(delta) {
		const next = state.pagination.offset + delta * state.pagination.limit;
		if (next < 0 || (state.pagination.matching && next >= state.pagination.matching)) return;
		state.pagination.offset = next;
		loadFindings();
	}

	// Initial wiring.
	elements.sessionSelect.addEventListener('change', () => {
		state.sessionId = elements.sessionSelect.value || null;
		state.current = null;
		elements.detail.hidden = true;
		void loadScans();
	});
	elements.refresh.addEventListener('click', () => {
		void (async () => { await loadSessions(); await loadScans(); })();
	});
	elements.scan.addEventListener('click', () => { void runScan(); });
	const filterBindings = [
		['filterSeverity', 'severity'], ['filterWcagVersion', 'wcagVersion'], ['filterWcagLevel', 'wcagLevel'],
		['filterCategory', 'category'], ['filterStatus', 'status'], ['filterUrl', 'pageUrl'], ['filterMethod', 'detectionMethod'],
	];
	for (const [elementKey, filterKey] of filterBindings) {
		const element = elements[elementKey];
		if (element) {
			const handler = onFilter(filterKey);
			element.addEventListener('change', () => handler(element.value));
		}
	}
	if (elements.pagerPrev) elements.pagerPrev.addEventListener('click', () => page(-1));
	if (elements.pagerNext) elements.pagerNext.addEventListener('click', () => page(1));

	// Role gating: non-ACTION roles never see an enabled scan button.
	if (!canAnalyze()) elements.scan.disabled = true;

	void (async () => {
		await loadSessions();
		await loadScans();
	})();

	return {
		refresh: async () => { await loadSessions(); await loadScans(); },
		openScan: (id) => openScan(id),
	};
}
