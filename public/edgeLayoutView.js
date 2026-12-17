/**
 * Edge Phase 06 (#24484): CSS & Layout Analysis view.
 *
 * Same conventions as edgeDomInspectionView.js (the canonical Edge viewer):
 *   - injected `api` — no fetch import, testable against a fake.
 *   - textContent-only rendering (no innerHTML anywhere).
 *   - honest empty / not-executed / 503 / error states, no polling, no
 *     fabricated numbers: every metric comes from a real report payload.
 *   - viewer role sees read-only; run button disabled for non-ACTION roles.
 *   - expandable findings (details/summary) with selector, CSS values,
 *     geometry, explanation and real screenshot evidence via img src to the
 *     artifact route — never placeholders (missing → honest note).
 *
 * Sections rendered from the report (spec: 17 required sections):
 *   overview metrics · computed CSS · bounding rectangles · layout analysis ·
 *   overlap · overflow/clipping · flexbox · grid · responsive · scroll ·
 *   z-index/stacking · font/text · layout shift · visual comparison ·
 *   Edge-specific differences · defect report.
 */
const ACTION_ROLES = ['owner', 'admin', 'developer'];

function fmtTimestamp(value) {
	if (!value) return '—';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Dashboard metrics strip (all values from the real report — never invented). */
function metricLine(parts) {
	return parts.filter((part) => part !== null && part !== undefined && part !== '').join(' · ');
}

/**
 * @param {object} options
 * @param {Document} [options.documentRef]
 * @param {object} options.elements — { root, sessionSelect, refresh, run,
 *   notice, listBody, listEmpty, detail, detailTitle, detailMeta, detailBody,
 *   findingsBody, findingsEmpty, pager, pagerPrev, pagerNext, pagerInfo,
 *   evidence, evidenceNote }
 * @param {(path: string, options?: object) => Promise<any>} options.api
 * @param {(message: string) => void} [options.toast]
 * @param {() => string} options.role
 */
export function createEdgeLayoutView({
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
		analyses: [],
		current: null,
		findings: [],
		pagination: { offset: 0, limit: 50, matching: 0, total: 0 },
		filterCategory: null,
		filterStatus: null,
		busy: false,
	};

	const notice = (message, tone = 'neutral') => {
		elements.notice.textContent = message;
		elements.notice.dataset.tone = tone;
	};

	const busyOn = () => { state.busy = true; elements.run.disabled = true; elements.refresh.disabled = true; };
	const busyOff = () => { state.busy = false; elements.run.disabled = false; elements.refresh.disabled = false; };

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

	/** Load layout analyses for the selected session. */
	async function loadAnalyses() {
		if (!state.sessionId) { renderList([]); return; }
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analyses`);
			renderList(Array.isArray(payload?.analyses) ? payload.analyses : []);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load analyses');
			notice(`Layout analyses unavailable: ${detail}`, 'fail');
			renderList([]);
		}
	}

	function renderList(list) {
		elements.listBody.textContent = '';
		if (!list.length) {
			elements.listEmpty.hidden = false;
			elements.listEmpty.textContent = 'No layout analyses yet for this session — run one with the button above.';
			return;
		}
		elements.listEmpty.hidden = true;
		for (const stub of list) {
			const row = doc.createElement('tr');
			row.className = 'elv-row';
			const idCell = doc.createElement('td');
			idCell.textContent = String(stub.inspectionId ?? '—');
			const statusCell = doc.createElement('td');
			statusCell.textContent = String(stub.status ?? 'unknown');
			const urlCell = doc.createElement('td');
			urlCell.textContent = String(stub.url ?? '—');
			const findCell = doc.createElement('td');
			findCell.textContent = String(stub.summary?.findings ?? 0);
			const defCell = doc.createElement('td');
			defCell.textContent = String(stub.summary?.defects ?? 0);
			const whenCell = doc.createElement('td');
			whenCell.textContent = fmtTimestamp(stub.finishedAt);
			const actionCell = doc.createElement('td');
			const open = doc.createElement('button');
			open.type = 'button';
			open.className = 'btn btn-ghost btn-sm';
			open.textContent = 'Open';
			open.onclick = () => openAnalysis(stub.inspectionId);
			actionCell.append(open);
			row.append(idCell, statusCell, urlCell, findCell, defCell, whenCell, actionCell);
			elements.listBody.append(row);
		}
	}

	/** Open one analysis report and its (paginated) findings. */
	async function openAnalysis(inspectionId) {
		state.current = { id: inspectionId };
		state.pagination.offset = 0;
		await loadReport();
		await loadFindings();
	}

	async function loadReport() {
		if (!state.current?.id) return;
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analyses/${encodeURIComponent(state.current.id)}`);
			const report = payload?.report ?? payload?.analysis;
			if (!report) throw new Error('No layout report payload returned.');
			state.current = { id: state.current.id, report };
			renderDetail(report);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load report');
			elements.detailTitle.textContent = `Layout analysis ${state.current.id}`;
			elements.detailBody.textContent = `Could not load the report: ${detail}`;
			elements.detail.hidden = false;
		}
	}

	async function loadFindings() {
		if (!state.current?.id) return;
		const { offset, limit } = state.pagination;
		const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
		if (state.filterCategory) query.set('category', state.filterCategory);
		if (state.filterStatus) query.set('status', state.filterStatus);
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analyses/${encodeURIComponent(state.current.id)}/findings?${query.toString()}`);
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

	function renderFindings(list = state.findings) {
		elements.findingsBody.textContent = '';
		if (!list.length) {
			elements.findingsEmpty.hidden = false;
			elements.findingsEmpty.textContent = state.filterCategory || state.filterStatus
				? 'No findings match the current filters.'
				: 'No layout findings in this report.';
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
		details.className = 'elv-finding';
		const summary = doc.createElement('summary');
		summary.textContent = [
			String(finding.category ?? finding.rule ?? 'finding'),
			String(finding.detectionStatus ?? finding.class ?? ''),
			typeof finding.severity === 'string' ? finding.severity : '',
		].filter(Boolean).join(' — ');
		details.append(summary);

		const body = doc.createElement('div');
		body.className = 'elv-finding-body';

		// Element selector.
		if (finding.elementSelector || finding.selector) {
			const p = doc.createElement('p');
			p.className = 'elv-finding-line';
			p.textContent = `element: ${String(finding.elementSelector ?? finding.selector)}`;
			body.append(p);
		}

		// Explanation.
		if (finding.explanation || finding.reason || finding.message) {
			const p = doc.createElement('p');
			p.className = 'elv-finding-line';
			p.textContent = String(finding.explanation ?? finding.reason ?? finding.message);
			body.append(p);
		}

		// CSS values (key: value pairs from the real finding).
		if (finding.cssValues && typeof finding.cssValues === 'object') {
			const dl = doc.createElement('dl');
			dl.className = 'elv-css';
			for (const [key, value] of Object.entries(finding.cssValues)) {
				const dt = doc.createElement('dt');
				dt.textContent = String(key);
				const dd = doc.createElement('dd');
				dd.textContent = typeof value === 'string' ? value : JSON.stringify(value);
				dl.append(dt, dd);
			}
			body.append(dl);
		}

		// Geometry / bounding rect.
		if (finding.geometry && typeof finding.geometry === 'object') {
			const p = doc.createElement('p');
			p.className = 'elv-finding-line';
			p.textContent = `geometry: ${Object.entries(finding.geometry).map(([k, v]) => `${k}=${v}`).join(' ')}`;
			body.append(p);
		} else if (finding.rect && typeof finding.rect === 'object') {
			const p = doc.createElement('p');
			p.className = 'elv-finding-line';
			p.textContent = `rect: ${Object.entries(finding.rect).map(([k, v]) => `${k}=${v}`).join(' ')}`;
			body.append(p);
		}

		// Screenshot evidence — real artifact route, alt text, never placeholders.
		// The shared layout engine emits {artifactId, ...} per finding (no
		// screenshotId), so require only artifactId here.
		const evidence = Array.isArray(finding.screenshotEvidence ?? finding.evidence) ? (finding.screenshotEvidence ?? finding.evidence) : [];
		for (const item of evidence) {
			if (!item?.artifactId) continue;
			const figure = doc.createElement('figure');
			figure.className = 'elv-shot';
			const img = doc.createElement('img');
			img.src = `/api/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analyses/${encodeURIComponent(state.current.id)}/screenshots/${encodeURIComponent(item.artifactId)}`;
			img.alt = item.label ? String(item.label) : `layout screenshot ${item.artifactId}`;
			img.loading = 'lazy';
			figure.append(img);
			if (item.label) {
				const caption = doc.createElement('figcaption');
				caption.textContent = String(item.label);
				figure.append(caption);
			}
			body.append(figure);
		}
		// Engine findings carry a single artifactId at the top level too.
		if (finding.artifactId && !evidence.some((item) => item?.artifactId === finding.artifactId)) {
			const figure = doc.createElement('figure');
			figure.className = 'elv-shot';
			const img = doc.createElement('img');
			img.src = `/api/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analyses/${encodeURIComponent(state.current.id)}/screenshots/${encodeURIComponent(finding.artifactId)}`;
			img.alt = `layout screenshot ${finding.artifactId}`;
			img.loading = 'lazy';
			figure.append(img);
			body.append(figure);
		}

		details.append(body);
		return details;
	}

	/** Full report detail: 17 sections, all values from the payload. */
	function renderDetail(report) {
		elements.detail.hidden = false;
		elements.detailTitle.textContent = `Layout analysis ${report.inspectionId ?? '—'}`;
		const phase6 = report.phase6 ?? {};
		const layout = phase6.layout ?? {};
		const summary = layout.summary ?? {};
		elements.detailMeta.textContent = metricLine([
			`status: ${report.status ?? 'unknown'}`,
			`page: ${layout.url ?? '—'}`,
			`elements: ${summary.elements ?? 0}`,
			`CSS properties: ${summary.properties ?? 0}`,
			`findings: ${summary.findings ?? 0}`,
			`defects: ${summary.defects ?? 0}`,
			report.finishedAt ? `finished: ${fmtTimestamp(report.finishedAt)}` : null,
		]);

		elements.detailBody.textContent = '';

		const sections = [
			['Computed CSS properties', layout.computedCss],
			['Bounding rectangles', layout.boundingRects],
			['Layout analysis', layout.layoutAnalysis],
			['Overlapping elements', layout.overlap],
			['Overflow & clipping', layout.overflow],
			['Flexbox inspection', layout.flexbox],
			['Grid inspection', layout.grid],
			['Responsive validation', phase6.responsive],
			['Scroll analysis', layout.scroll],
			['Z-index & stacking', layout.stacking],
			['Font & text rendering', layout.fontText],
			['Layout shift monitoring', phase6.layoutShift],
			['Visual screenshot comparison', phase6.visual ?? layout.visual],
			['Edge-specific rendering differences', phase6.edgeSpecific ?? layout.edgeSpecific],
			['Resize observer', phase6.resizeObserver],
			['Layout defect report', layout.defectReport ?? layout.defects],
		];
		for (const [title, data] of sections) {
			elements.detailBody.append(renderSection(title, data));
		}
	}

	/** One metric/summary section; honest 'no data in this report' note. */
	function renderSection(title, data) {
		const section = doc.createElement('div');
		section.className = 'elv-section';
		const heading = doc.createElement('h5');
		heading.textContent = title;
		section.append(heading);
		if (data === null || data === undefined) {
			const p = doc.createElement('p');
			p.className = 'elv-empty';
			p.textContent = 'No data recorded for this section in this report.';
			section.append(p);
			return section;
		}
		if (typeof data !== 'object') {
			const p = doc.createElement('p');
			p.className = 'elv-line';
			p.textContent = String(data);
			section.append(p);
			return section;
		}
		// Object → compact metric lines + bounded lists.
		const metrics = [];
		const lists = [];
		for (const [key, value] of Object.entries(data)) {
			if (value === null || value === undefined) continue;
			if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') metrics.push(`${key}: ${value}`);
			else if (Array.isArray(value)) lists.push([key, value]);
			else if (typeof value === 'object') metrics.push(`${key}: ${summarizeObject(value)}`);
		}
		if (metrics.length) {
			const p = doc.createElement('p');
			p.className = 'elv-line';
			p.textContent = metricLine(metrics);
			section.append(p);
		}
		for (const [key, list] of lists) {
			const count = doc.createElement('p');
			count.className = 'elv-line';
			count.textContent = `${key}: ${list.length} item${list.length === 1 ? '' : 's'}`;
			section.append(count);
			const ul = doc.createElement('ul');
			ul.className = 'elv-list';
			for (const item of list.slice(0, 10)) {
				const li = doc.createElement('li');
				li.textContent = typeof item === 'string' ? item : summarizeObject(item);
				ul.append(li);
			}
			if (list.length > 10) {
				const li = doc.createElement('li');
				li.textContent = `… ${list.length - 10} more (use the findings table for full pagination)`;
				ul.append(li);
			}
			section.append(ul);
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

	/** Run a new analysis (ACTION roles only). */
	async function runAnalysis() {
		if (!state.sessionId) {
			notice('Select an Edge session first.', 'fail');
			return;
		}
		if (!canAnalyze()) {
			notice('Layout analysis is limited to owner/admin/developer roles.', 'fail');
			return;
		}
		busyOn();
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/layout-analysis`, { method: 'POST', body: {} });
			notice(`Layout analysis ${payload?.status ?? 'completed'} — ${payload?.inspectionId ?? '—'}`, payload?.status === 'completed' || payload?.status === 'partially-completed' ? 'ok' : 'fail');
			if (payload?.viewportSkips?.length) {
				notice(`Completed with ${payload.viewportSkips.length} viewport skip(s): ${payload.viewportSkips.map((s) => s?.viewport ? `${s.viewport.width}x${s.viewport.height}` : 'unknown').join(', ')}`, 'neutral');
			}
			await loadAnalyses();
			if (payload?.inspectionId) await openAnalysis(payload.inspectionId);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'analysis failed');
			notice(`Layout analysis failed: ${detail}`, 'fail');
		} finally {
			busyOff();
		}
	}

	function onFilterCategory(value) {
		state.filterCategory = value || null;
		state.pagination.offset = 0;
		if (state.current?.id) loadFindings();
	}

	function onFilterStatus(value) {
		state.filterStatus = value || null;
		state.pagination.offset = 0;
		if (state.current?.id) loadFindings();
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
		void loadAnalyses();
	});
	elements.refresh.addEventListener('click', () => {
		void (async () => { await loadSessions(); await loadAnalyses(); })();
	});
	elements.run.addEventListener('click', () => { void runAnalysis(); });
	if (elements.filterCategory) elements.filterCategory.addEventListener('change', () => onFilterCategory(elements.filterCategory.value));
	if (elements.filterStatus) elements.filterStatus.addEventListener('change', () => onFilterStatus(elements.filterStatus.value));
	if (elements.pagerPrev) elements.pagerPrev.addEventListener('click', () => page(-1));
	if (elements.pagerNext) elements.pagerNext.addEventListener('click', () => page(1));

	// Role gating: non-ACTION roles never see an enabled run button.
	if (!canAnalyze()) elements.run.disabled = true;

	void (async () => {
		await loadSessions();
		await loadAnalyses();
	})();

	return {
		refresh: async () => { await loadSessions(); await loadAnalyses(); },
		openAnalysis: (id) => openAnalysis(id),
	};
}
