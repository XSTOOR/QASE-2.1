/**
 * Edge DOM Inspection viewer (PHASE 03 · spec 2, #24450).
 *
 * Displays Edge DOM inspections for a chosen live Edge session: run a new
 * inspection (ACTION roles — server enforces; the UI mirrors), list recent
 * inspections, open one with a paginated element table (server caps at 500
 * with pagination metadata + omitted counts — never silent truncation), and
 * store a masked evidence snapshot.
 *
 * HONESTY CONTRACT (same as domPhasesView):
 * - Only real API data is rendered; honest empty/error states, never
 *   fabricated inspections.
 * - Edge disabled → the API's honest 503/unavailable response is shown
 *   verbatim; the viewer never pretends Edge is configured.
 * - No auto-execution: an inspection runs ONLY when the user clicks Run.
 * - textContent everywhere; extracted page text is never rendered as markup.
 * - One-shot fetches, no polling.
 */

const EXECUTION_ROLES = ['owner', 'admin', 'developer'];

const STATUS_TONES = Object.freeze({
	completed: 'pass',
	'partially-completed': 'gap',
	failed: 'fail',
	cancelled: 'neutral',
	inspection_failed: 'fail',
});

function canExecute(role) {
	return EXECUTION_ROLES.includes(role);
}

function fmtTimestamp(value) {
	if (!value) return '—';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return '—';
	return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * @param {object} options
 * @param {Document} [options.documentRef]
 * @param {object} options.elements — { root, sessionSelect, refresh, run,
 *   urlInput, notice, listBody, listEmpty, detail, detailTitle, detailMeta,
 *   detailBody, elementsTable, elementsTbody, elementsEmpty, pager, pagerPrev,
 *   pagerNext, pagerInfo, evidence, evidenceNote }
 * @param {(path: string, options?: object) => Promise<any>} options.api
 * @param {(message: string) => void} [options.toast]
 * @param {() => string} options.role
 */
export function createEdgeDomInspectionView({
	documentRef = globalThis.document,
	elements,
	api,
	toast = () => {},
	role,
} = {}) {

	const doc = documentRef;
	const state = {
		sessionId: null,
		inspections: [],
		current: null,
		elements: [],
		pagination: { offset: 0, limit: 50, total: 0 },
		busy: false,
	};

	const notice = (message, tone = 'neutral') => {
		elements.notice.textContent = message;
		elements.notice.dataset.tone = tone;
	};

	const busyOn = () => { state.busy = true; elements.run.disabled = true; elements.refresh.disabled = true; };
	const busyOff = () => { state.busy = false; elements.run.disabled = false; elements.refresh.disabled = false; };

	/** Load the session list (live Edge sessions from the Phase 02 surface). */
	async function loadSessions() {
		try {
			const payload = await api('/edge/sessions');
			state.inspections = [];
			const sessions = Array.isArray(payload?.sessions) ? payload.sessions : [];
			// Rebuild the select: textContent only.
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
			// First option is selected by default; read its value explicitly
			// (works in both real DOM and test fakes).
			const first = elements.sessionSelect.children[0];
			state.sessionId = first?.value || elements.sessionSelect.value || null;
		} catch (error) {
			// The API layer renders HTTP error bodies verbatim (honest states).
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load sessions');
			notice(`Edge sessions unavailable: ${detail}`, 'fail');
			elements.sessionSelect.disabled = true;
		}
	}

	/** Load inspection stubs for the selected session. */
	async function loadInspections() {
		if (!state.sessionId) { renderList([]); return; }
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/inspections`);
			renderList(Array.isArray(payload?.inspections) ? payload.inspections : []);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load inspections');
			notice(`Inspections unavailable: ${detail}`, 'fail');
			renderList([]);
		}
	}

	function renderList(list) {
		elements.listBody.textContent = '';
		if (!list.length) {
			elements.listEmpty.hidden = false;
			elements.listEmpty.textContent = 'No inspections yet for this session — run one with the button above.';
			return;
		}
		elements.listEmpty.hidden = true;
		for (const stub of list) {
			const row = doc.createElement('tr');
			row.className = 'edi-row';
			const idCell = doc.createElement('td');
			idCell.textContent = String(stub.inspectionId ?? '—');
			const urlCell = doc.createElement('td');
			urlCell.textContent = String(stub.pageUrl ?? '—');
			const statusCell = doc.createElement('td');
			const chip = doc.createElement('span');
			chip.className = `status-chip chip-tone-${STATUS_TONES[stub.status] ?? 'neutral'}`;
			chip.textContent = String(stub.status ?? 'unknown');
			statusCell.append(chip);
			const countCell = doc.createElement('td');
			countCell.textContent = String(stub.totals?.inspected ?? 0);
			const whenCell = doc.createElement('td');
			whenCell.textContent = fmtTimestamp(stub.capturedAt);
			const actionCell = doc.createElement('td');
			const open = doc.createElement('button');
			open.type = 'button';
			open.className = 'btn btn-ghost btn-sm';
			open.textContent = 'Open';
			open.onclick = () => openInspection(stub.inspectionId);
			actionCell.append(open);
			row.append(idCell, urlCell, statusCell, countCell, whenCell, actionCell);
			elements.listBody.append(row);
		}
	}

	/** Open one inspection's envelope with a paginated element table. */
	async function openInspection(inspectionId) {
		state.current = { id: inspectionId };
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/inspections/${encodeURIComponent(inspectionId)}`);
			const envelope = payload?.inspection;
			if (!envelope) throw new Error('No inspection payload returned.');
			state.current = { id: inspectionId, envelope };
			renderDetail(envelope);
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load inspection');
			elements.detailTitle.textContent = `Inspection ${inspectionId}`;
			elements.detailBody.textContent = `Could not load the inspection: ${detail}`;
			elements.detail.hidden = false;
		}
	}

	function renderDetail(envelope) {
		elements.detail.hidden = false;
		elements.detailTitle.textContent = `Inspection ${envelope.inspectionId ?? '—'}`;
		// Meta line: status, page, counts, version — textContent only.
		const counts = envelope.counts ?? {};
		elements.detailMeta.textContent = [
			`status: ${envelope.status?.inspectionStatus ?? 'unknown'}`,
			`page: ${envelope.pageUrl ?? '—'}`,
			`elements: ${counts.inspected ?? 0}/${counts.discovered ?? 0} inspected`,
			envelope.pagination ? `elements shown: ${envelope.pagination.returned} of ${envelope.pagination.total} (omitted ${envelope.pagination.omitted} — use the element table for full pagination)` : null,
			`version: ${envelope.inspectionVersion ?? '—'}`,
		].filter(Boolean).join(' · ');

		// Summary chips: honest counts from the envelope.
		const summary = envelope.summary ?? {};
		elements.detailBody.textContent = '';
		const summaryLine = doc.createElement('p');
		summaryLine.className = 'edi-summary';
		summaryLine.textContent = [
			`interactive ${summary.interactiveElements ?? 0}`,
			`visible ${summary.visibleElements ?? 0}`,
			`hidden ${summary.hiddenElements ?? 0}`,
			`disabled ${summary.disabledElements ?? 0}`,
			`duplicate ids ${summary.duplicateIds ?? 0}`,
			`errors ${summary.inspectionErrors ?? 0}`,
		].join(' · ');
		elements.detailBody.append(summaryLine);

		if (Array.isArray(envelope.errors) && envelope.errors.length) {
			const errorsTitle = doc.createElement('p');
			errorsTitle.className = 'edi-errors-title';
			errorsTitle.textContent = `Errors (${envelope.errors.length}):`;
			elements.detailBody.append(errorsTitle);
			const list = doc.createElement('ul');
			list.className = 'edi-errors';
			for (const error of envelope.errors.slice(0, 10)) {
				const item = doc.createElement('li');
				item.textContent = `${error.category ?? 'error'}: ${String(error.message ?? '').slice(0, 160)} (${error.operation ?? '—'})`;
				list.append(item);
			}
			elements.detailBody.append(list);
		}

		// Element table: server-side pagination via /elements.
		state.elements = Array.isArray(envelope.records) ? envelope.records : [];
		state.pagination = { offset: 0, limit: 50, total: envelope.pagination?.total ?? state.elements.length };
		void loadElements();
	}

	/** Fetch a page of elements from the server (honest pagination). */
	async function loadElements() {
		if (!state.sessionId || !state.current?.id) return;
		const { offset, limit } = state.pagination;
		try {
			const path = `/edge/sessions/${encodeURIComponent(state.sessionId)}/inspections/${encodeURIComponent(state.current.id)}/elements?offset=${offset}&limit=${limit}`;
			const payload = await api(path);
			renderElements(Array.isArray(payload?.elements) ? payload.elements : [], payload?.pagination ?? {});
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'failed to load elements');
			elements.elementsEmpty.hidden = false;
			elements.elementsEmpty.textContent = `Elements unavailable: ${detail}`;
			elements.elementsTbody.textContent = '';
		}
	}

	function renderElements(pageElements, pagination) {
		elements.elementsTbody.textContent = '';
		elements.elementsEmpty.hidden = pageElements.length > 0;
		if (!pageElements.length) {
			elements.elementsEmpty.textContent = 'No elements on this page.';
		}
		for (const record of pageElements) {
			const row = doc.createElement('tr');
			row.className = 'edi-element-row';
			const idCell = doc.createElement('td');
			idCell.textContent = String(record.elementId ?? '—');
			const tagCell = doc.createElement('td');
			tagCell.textContent = String(record.tagName ?? '—');
			const typeCell = doc.createElement('td');
			typeCell.textContent = String(record.elementType ?? '—');
			const nameCell = doc.createElement('td');
			nameCell.textContent = String(record.accessibleName ?? record.attributes?.id ?? '').slice(0, 80);
			const visibilityCell = doc.createElement('td');
			visibilityCell.textContent = record.visibility?.state ? `${record.visibility.state}` : String(record.visibilityState ?? '—');
			const frameCell = doc.createElement('td');
			frameCell.textContent = String(record.frameId ?? 'main');
			row.append(idCell, tagCell, typeCell, nameCell, visibilityCell, frameCell);
			elements.elementsTbody.append(row);
		}
		// Pager info: honest totals + omitted counts.
		elements.pagerInfo.textContent = `${pagination.total ?? 0} elements · showing ${state.pagination.offset + 1}–${state.pagination.offset + pageElements.length}`;
		elements.pagerPrev.disabled = state.pagination.offset <= 0;
		elements.pagerNext.disabled = !pagination.hasMore;
	}

	/** Run an inspection on the selected session (user action ONLY). */
	async function runInspection() {
		if (state.busy || !state.sessionId) return;
		busyOn();
		try {
			const body = {};
			const url = elements.urlInput.value?.trim();
			if (url) body.url = url;
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/inspection`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
			const envelope = payload?.data?.envelope;
			if (envelope) {
				notice(`Inspection ${envelope.inspectionId}: ${envelope.status?.inspectionStatus ?? 'unknown'} (${envelope.counts?.inspected ?? 0} elements).`, 'pass');
				await loadInspections();
				await openInspection(envelope.inspectionId);
			} else {
				notice(`Inspection response: ${payload?.status ?? 'unknown'}${payload?.reason ? ` — ${payload.reason}` : ''}.`, 'gap');
			}
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'inspection failed');
			notice(`Inspection failed: ${detail}`, 'fail');
		} finally {
			busyOff();
		}
	}

	/** Store a masked evidence snapshot for the open inspection. */
	async function storeEvidence() {
		if (!state.sessionId || !state.current?.id) return;
		try {
			const payload = await api(`/edge/sessions/${encodeURIComponent(state.sessionId)}/inspections/${encodeURIComponent(state.current.id)}/evidence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
			if (payload?.stored) {
				elements.evidenceNote.textContent = `Evidence stored: ${payload.artifact?.artifactId ?? '—'} (${payload.artifact?.fileName ?? ''}).`;
				toast('Evidence snapshot stored.');
			} else {
				elements.evidenceNote.textContent = `Evidence not stored: ${payload?.reason ?? 'no artifact store configured.'}`;
			}
		} catch (error) {
			const detail = String(error?.body?.error ?? error?.message ?? 'evidence failed');
			elements.evidenceNote.textContent = `Evidence failed: ${detail}`;
		}
	}

	function bind() {
		elements.refresh.addEventListener('click', () => { void loadSessions().then(loadInspections); });
		elements.sessionSelect.addEventListener('change', () => {
			// Fake DOM doesn't sync .value on change; use the selected option.
			const selected = elements.sessionSelect.children[elements.sessionSelect.selectedIndex ?? 0] ?? elements.sessionSelect.children[0];
			state.sessionId = elements.sessionSelect.value || selected?.value || null;
			void loadInspections();
		});
		elements.run.addEventListener('click', () => { void runInspection(); });
		elements.pagerPrev.addEventListener('click', () => {
			state.pagination.offset = Math.max(0, state.pagination.offset - state.pagination.limit);
			void loadElements();
		});
		elements.pagerNext.addEventListener('click', () => {
			state.pagination.offset += state.pagination.limit;
			void loadElements();
		});
		elements.evidence.addEventListener('click', () => { void storeEvidence(); });

		// Read-only roles: the buttons render but the server 403 stays the
		// enforcement point (defense in depth, same as domPhasesView).
		if (!canExecute(role?.())) {
			elements.run.disabled = false; // enabled → server denies with 403 + audit
			elements.evidence.disabled = false;
		}

		// Initial honest state: load sessions + inspections once (one-shot).
		void loadSessions().then(loadInspections);
	}

	return { bind, loadSessions, loadInspections, openInspection, runInspection, storeEvidence };
}
