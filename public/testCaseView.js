/**
 * Test Cases view (Phase 4): list, create, edit, delete, environment assignment,
 * and per-case run prefill. The UI is read-only for catalog data — environments
 * are picked from the existing environment list endpoint.
 *
 * All DOM text goes through textContent (XSS-safe). API calls use the shared
 * api() helper from app.js (auth + CSRF).
 */

/** Server-side pagination window for the case list. */
const PAGE_SIZE = 25;

export function testCaseSummary(cases) {
	if (!cases.length) return 'No test cases yet.';
	return `${cases.length} test case${cases.length === 1 ? '' : 's'}`;
}

/** Build the PATCH body for an environment assignment change. Returns null when nothing changed. */
export function environmentPatch(current, next) {
	const currentSet = new Set(current ?? []);
	const nextSet = new Set(next ?? []);
	const add = [...nextSet].filter((id) => !currentSet.has(id));
	const remove = [...currentSet].filter((id) => !nextSet.has(id));
	if (!add.length && !remove.length) return null;
	return { ...(add.length ? { addEnvironmentIds: add } : {}), ...(remove.length ? { removeEnvironmentIds: remove } : {}) };
}

/** Filter cases client-side by search term (case number + title + tags). */
export function matchesSearch(testCase, term) {
	if (!term) return true;
	const haystack = `${testCase.caseNumber} ${testCase.title} ${(testCase.tags ?? []).join(' ')}`.toLowerCase();
	return haystack.includes(term.toLowerCase());
}

import { createDeviceChipList } from './devicePicker.js';
import * as domGen from './domGenView.js';
import * as edgeGen from './edgeTestGenView.js';

/** Fallback target line when the legacy generation.element shape is absent. */
function domTargetLine(testCase) {
	const target = testCase.domTarget;
	if (!target) return null;
	const bits = [target.cssSelector, target.elementId ? `#${target.elementId}` : null, target.category].filter(Boolean);
	return bits.join(' · ') || null;
}

export function createTestCaseView({ api, toast, fail, elements, onStartRun, onQuickRun, onOpenRun, workflow, onPickerReady }) {
	const {
		dialog, navButton, list, search, source, form, formTitle, formDescription, formExpected,
		formSteps, formTags, deviceChips, addDeviceBtn, submitBtn, formCancel, closeButton, editorSummary
	} = elements;

	const state = { cases: [], environments: [], environmentsById: new Map(), lastRuns: new Map(), editing: null, search: '', source: '' };
	let searchTimer = null;

	if (!dialog) return { open() {} };

	function open() {
		dialog.showModal();
		void refresh();
	}
	if (navButton) navButton.addEventListener('click', open);
	if (closeButton) closeButton.addEventListener('click', () => dialog.close());
	if (elements.source) {
		elements.source.addEventListener('change', () => {
			state.source = elements.source.value;
			void refresh();
		});
	}
	async function refresh() {
		try {
			const sourceQuery = state.source ? `&source=${encodeURIComponent(state.source)}` : '';
			const [casePayload, envPayload, sessionPayload] = await Promise.all([
				api(`/test-cases?limit=500${sourceQuery}`),
				api('/environments?active=true&limit=1000'),
				api('/sessions?limit=100').catch(() => [])
			]);
			state.cases = Array.isArray(casePayload?.testCases) ? casePayload.testCases : [];
			state.environments = Array.isArray(envPayload?.environments) ? envPayload.environments : [];
			state.environmentsById = new Map(state.environments.map((e) => [e.envId, e]));
			const sessions = Array.isArray(sessionPayload) ? sessionPayload : [];
			state.lastRuns = workflow?.lastRunByCase ? workflow.lastRunByCase(sessions) : new Map();
		renderList();
		deviceList.set(state.environmentsById.size ? deviceList.ids.filter((id) => state.environmentsById.has(id)) : deviceList.ids);
		// Re-render chips so labels resolve once environments are known.
		deviceList.set(deviceList.ids);
	} catch (error) {
		fail(error);
	}
}

	function renderList() {
		if (!list) return;
		list.innerHTML = '';
		const term = state.search;
		const visible = state.cases.filter((c) => matchesSearch(c, term));
		if (editorSummary) editorSummary.textContent = `${visible.length} shown · ${state.cases.length} total`;
		if (!visible.length) {
			const row = document.createElement('tr');
			row.className = 'empty-row';
			const cell = document.createElement('td');
			cell.colSpan = 6;
			cell.textContent = term ? 'No test cases match your search.' : 'No test cases yet — create the first one below.';
			row.append(cell);
			list.append(row);
			return;
		}
		for (const testCase of visible.slice(0, PAGE_SIZE * 4)) {
		const row = document.createElement('tr');

		const number = document.createElement('td');
		number.textContent = testCase.caseNumber;
		const title = document.createElement('td');
		const titleMain = document.createElement('div');
		titleMain.className = 'tc-title-main';
		titleMain.textContent = testCase.title;
		if (testCase.source === 'auto') {
			const autoPill = document.createElement('span');
			autoPill.className = 'tc-auto-pill';
			autoPill.textContent = 'AUTO';
			const shortRun = typeof testCase.sourceRunId === 'string' && testCase.sourceRunId.length >= 8
				? testCase.sourceRunId.slice(0, 8) : '';
			autoPill.title = shortRun
				? `Generated by the agent from run ${shortRun}`
				: 'Generated by the agent from a QA run';
			titleMain.append(' ', autoPill);
		}
		title.append(titleMain);
		const gen = testCase.generation;
		if (gen) {
			const info = document.createElement('details');
			const summary = document.createElement('summary');
			summary.textContent = [gen.reviewStatus, gen.expectationSource, gen.stale ? 'Source changed' : ''].filter(Boolean).join(' · ');
			const body = document.createElement('div');
			for (const line of [testCase.sourceUrl, gen.element?.css ?? domTargetLine(testCase), gen.element?.xpath, 'Snapshot ' + gen.snapshotId, ...testCase.steps,
				testCase.expected || 'Expected result unresolved', 'Test data · ' + (gen.testData || 'None'), domGen.confidenceLine(testCase) || gen.confidence + ' confidence', gen.priority + ' priority',
				gen.reviewStatus === 'Approved' ? 'Manual execution required for the reviewed procedure.' : '', gen.specification ? 'Source test specification · ' + gen.specification : '',
				gen.method + (gen.model ? ' · ' + gen.model : ''), gen.duplicates ? gen.duplicates.kind + ' ' + (gen.duplicates.matches ?? []).join(', ') : '', ...(Array.isArray(gen.preconditions) ? gen.preconditions : [])].filter(Boolean)) {
				const p = document.createElement('div'); p.textContent = line; body.append(p);
			}
			// Phase 11 (#22677): honest warning block — confidence, duplicates,
			// risk, evidence — straight from the pipeline's persisted fields.
			const warnings = domGen.caseWarnings(testCase);
			if (warnings.length) {
				const warn = document.createElement('div');
				warn.className = 'tc-gen-warnings';
				for (const line of warnings) {
					const p = document.createElement('div'); p.textContent = line; p.className = 'tc-gen-warning'; warn.append(p);
				}
				body.append(warn);
			}
			// Transparent confidence rationale (array of lines from the pipeline).
			if (Array.isArray(gen.confidence?.rationale) && gen.confidence.rationale.length) {
				const rationale = document.createElement('details');
				const rSummary = document.createElement('summary');
				rSummary.textContent = 'Confidence rationale';
				const rBody = document.createElement('div');
				for (const line of gen.confidence.rationale.slice(0, 12)) {
					const p = document.createElement('div'); p.textContent = '· ' + String(line); rBody.append(p);
				}
				rationale.append(rSummary, rBody); body.append(rationale);
			}
			const source = document.createElement('button');
			source.type = 'button'; source.textContent = 'View source inspection';
			source.addEventListener('click', async () => {
				try {
					const evidence = await api('/test-cases/' + testCase.caseNumber + '/evidence');
					const pre = document.createElement('pre'); pre.textContent = JSON.stringify(evidence,null,2);
					source.replaceWith(pre);
				} catch (error) { fail(error); }
			});
			body.append(source);
			info.append(summary,body); title.append(info);
		}
		const desc = (testCase.description ?? '').trim();
		if (desc) {
			const descLine = document.createElement('div');
			descLine.className = 'tc-title-desc';
			descLine.textContent = desc.length > 120 ? desc.slice(0, 119) + '…' : desc;
			title.append(descLine);
		}
		// Device/OS/Browser detail lines (Phase 11 card fields)
		const envLines = workflow?.caseEnvLines ? workflow.caseEnvLines(testCase, state.environmentsById) : [];
		if (envLines.length) {
			const envLine = document.createElement('div');
			envLine.className = 'tc-title-envs';
			envLine.textContent = envLines.slice(0, 3).join(' | ') + (envLines.length > 3 ? ` (+${envLines.length - 3} more)` : '');
			title.append(envLine);
		}
		const envs = document.createElement('td');
		const platformLine = workflow?.platformsOf ? workflow.platformsOf(testCase, state.environmentsById) : [];
		envs.textContent = platformLine.length ? platformLine.join(', ') : '—';
		const lastRunCell = document.createElement('td');
		const lastRun = state.lastRuns.get(testCase.caseNumber);
		if (lastRun) {
			const when = document.createElement('div');
			when.textContent = relativeDate(lastRun.updatedAt ?? lastRun.createdAt);
			lastRunCell.append(when);
			const verdict = workflow?.caseStatus ? workflow.caseStatus(testCase, lastRun) : '—';
			const badge = document.createElement('span');
			badge.className = `tc-status tc-status-${verdict.toLowerCase().replace(/\s+/g, '-')}`;
			badge.textContent = verdict;
			lastRunCell.append(badge);
		} else {
			lastRunCell.textContent = 'Never';
		}
		const tags = document.createElement('td');
		tags.textContent = (testCase.tags ?? []).join(', ') || '—';
		const actions = document.createElement('td');

		const runBtn = document.createElement('button');
		runBtn.type = 'button';
		runBtn.className = 'btn btn-primary btn-sm tc-run';
		runBtn.textContent = 'Run';
		runBtn.disabled = !!gen && (gen.reviewStatus !== 'Ready for Execution' || gen.stale);
		runBtn.title = (testCase.environmentIds ?? []).length > 1
			? 'Choose where to run this test'
			: 'Start a QA run against this case';
		runBtn.addEventListener('click', () => {
			if (gen) dialog.close();
			if (workflow?.oneClickRun) workflow.oneClickRun(testCase);
			else onStartRun?.(testCase);
		});
			const editBtn = document.createElement('button');
			editBtn.type = 'button';
			editBtn.className = 'btn btn-ghost btn-sm';
			editBtn.textContent = 'Edit';
			editBtn.addEventListener('click', () => openEditor(testCase));
			const deleteBtn = document.createElement('button');
			deleteBtn.type = 'button';
			deleteBtn.className = 'btn btn-ghost btn-sm';
			deleteBtn.textContent = 'Delete';
			deleteBtn.addEventListener('click', () => void removeCase(testCase));

		actions.append(runBtn, ' ', editBtn, ' ', deleteBtn);
		if (gen && !gen.stale) for (const decision of ['approve','reject']) {
			const button = document.createElement('button'); button.type = 'button'; button.className = 'btn btn-ghost btn-sm';
			button.textContent = decision === 'approve' ? 'Approve for execution' : 'Reject';
			button.disabled = decision === 'approve' ? !testCase.expected || ['Approved','Ready for Execution'].includes(gen.reviewStatus) : gen.reviewStatus === 'Rejected';
			// Phase 11 (#22677): the approve flow mirrors the server contract —
			// demoted expectations cannot be approved; High/Destructive risk
			// requires an explicit acknowledgement before the request is sent.
			const action = decision === 'approve' ? domGen.approveAction(testCase) : null;
			if (action && !action.enabled) {
				button.disabled = true;
				button.title = action.reason || 'This case needs editing before approval.';
			}
			let riskAck = null;
			if (action?.needsRiskAck) {
				riskAck = document.createElement('input');
				riskAck.type = 'checkbox'; riskAck.id = `risk-ack-${testCase.caseNumber}`;
				button.disabled = true;
				button.title = action.reason;
				riskAck.addEventListener('change', () => { button.disabled = !riskAck.checked; });
			}
			button.onclick = async () => { try {
				await api('/test-cases/' + testCase.caseNumber + '/review', {method:'POST',body:JSON.stringify(domGen.reviewPayload(testCase, decision, riskAck?.checked === true))});
				await refresh();
			} catch (error) { fail(error); } };
			if (riskAck) {
				const label = document.createElement('label');
				label.htmlFor = riskAck.id;
				label.className = 'tc-risk-ack';
				label.textContent = 'I understand this is a High/Destructive-risk case and approve it with synthetic data only.';
				label.prepend(riskAck);
				actions.append(' ', label);
			}
			actions.append(button);
		}
		if (testCase.source === 'auto' && testCase.sourceRunId && onOpenRun) {
			const viewRunBtn = document.createElement('button');
			viewRunBtn.type = 'button';
			viewRunBtn.className = 'btn btn-ghost btn-sm';
			viewRunBtn.textContent = 'View run';
			viewRunBtn.title = 'Open the QA run this case was generated from';
			viewRunBtn.addEventListener('click', () => onOpenRun(testCase.sourceRunId));
			actions.append(' ', viewRunBtn);
		}
		row.append(number, title, envs, lastRunCell, tags, actions);
		list.append(row);
	}
}

function relativeDate(iso) {
	const at = Date.parse(iso ?? '');
	if (!Number.isFinite(at)) return '';
	const minutes = Math.round((Date.now() - at) / 60000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	return days === 1 ? 'yesterday' : `${days} days ago`;
}

	/** TEST ON DEVICES chip list (DX Phase 4) — replaces the Ctrl/Cmd multi-select. */
	const deviceList = createDeviceChipList({
		container: deviceChips,
		addBtn: addDeviceBtn,
		environmentsById: (id) => state.environmentsById.get(id),
		onChange: () => {}
	});

	function openEditor(testCase = null) {
		state.editing = testCase;
		form?.querySelector?.('[data-dom-case-data]')?.remove();
		if (testCase?.generation && form) {
			const label = document.createElement('label'); label.dataset.domCaseData = '1'; label.textContent = 'Synthetic test data';
			const input = document.createElement('input'); input.name = 'domTestData'; input.maxLength = 500; input.value = testCase.generation.testData ?? '';
			label.append(input); form.insertBefore(label, form.firstChild);
		}
		if (formTitle) formTitle.value = testCase?.title ?? '';
		if (formDescription) formDescription.value = testCase?.description ?? '';
		if (formExpected) formExpected.value = testCase?.expected ?? '';
		if (formSteps) formSteps.value = (testCase?.steps ?? []).join('\n');
		if (formTags) formTags.value = (testCase?.tags ?? []).join(', ');
		deviceList.set(testCase?.environmentIds ?? []);
		if (submitBtn) {
			submitBtn.textContent = testCase ? 'Save changes' : 'Create test case';
		}
		formTitle?.focus();
	}

	async function submit(event) {
		event.preventDefault();
		if (!submitBtn) return;
		const payload = {
			title: formTitle?.value ?? '',
			description: formDescription?.value ?? '',
			expected: formExpected?.value ?? '',
			steps: (formSteps?.value ?? '').split('\n').map((s) => s.trim()).filter(Boolean),
			tags: (formTags?.value ?? '').split(',').map((t) => t.trim()).filter(Boolean),
			environmentIds: deviceList.ids
		};
		submitBtn.disabled = true;
		submitBtn.textContent = 'Saving…';
		try {
			if (state.editing) {
				Object.assign(payload, environmentPatch(state.editing.environmentIds, deviceList.ids));
				if (state.editing.generation) Object.assign(payload, {version:state.editing.generation.version,testData:form.elements.domTestData.value});
				await api(`/test-cases/${state.editing.caseNumber}`, { method: 'PATCH', body: JSON.stringify(payload) });
				toast(`${state.editing.caseNumber} updated.`);
			} else {
				const created = await api('/test-cases', { method: 'POST', body: JSON.stringify(payload) });
				toast(`${created.caseNumber} created.`);
			}
			openEditor(null);
			await refresh();
		} catch (error) {
			fail(error);
		} finally {
			submitBtn.disabled = false;
			submitBtn.textContent = state.editing ? 'Save changes' : 'Create test case';
		}
	}

	async function removeCase(testCase) {
		if (!window.confirm(`Delete ${testCase.caseNumber}? Run history keeps the case number.`)) return;
		try {
			await api(`/test-cases/${testCase.caseNumber}`, { method: 'DELETE' });
			toast(`${testCase.caseNumber} deleted.`);
			await refresh();
		} catch (error) {
			fail(error);
		}
	}

	if (search) {
		search.addEventListener('input', () => {
			clearTimeout(searchTimer);
			searchTimer = setTimeout(() => {
				state.search = search.value.trim();
				renderList();
			}, 250);
		});
	}
	if (form) form.addEventListener('submit', submit);
	if (formCancel) formCancel.addEventListener('click', () => openEditor(null));

	// ── Phase 11 (#22677): DOM AI test-case generation dialog ──────────────
	// Scope = one completed run; category selection; honest progress; the
	// resulting cases land as Pending Review drafts in the same list.
	let genDialog = null;
	async function generateDomCases({ runId } = {}) {
		if (!genDialog) genDialog = createGenerationDialog();
		genDialog.open({ runId: runId ?? null });
	}

	function createGenerationDialog() {
		const dlg = document.createElement('dialog');
		dlg.className = 'modal tc-gen-dialog';
		dlg.setAttribute('aria-labelledby', 'tc-gen-title');
		const inner = document.createElement('div');
		inner.className = 'modal-inner';
		const header = document.createElement('header');
		header.className = 'modal-head';
		const headText = document.createElement('div');
		const titleEl = document.createElement('h2');
		titleEl.id = 'tc-gen-title';
		titleEl.textContent = 'Generate DOM test cases';
		const subtitle = document.createElement('p');
		subtitle.textContent = 'AI-generated cases from this run\u2019s DOM, a11y and interaction evidence. Every case starts as Pending Review — nothing executes without approval.';
		headText.append(titleEl, subtitle);
		const closeBtn = document.createElement('button');
		closeBtn.type = 'button'; closeBtn.className = 'btn btn-ghost btn-sm'; closeBtn.textContent = 'Close';
		closeBtn.addEventListener('click', () => dlg.close());
		header.append(headText, closeBtn);

		const body = document.createElement('div');
		body.className = 'modal-body';

		const runField = document.createElement('label');
		runField.className = 'field';
		const runSpan = document.createElement('span'); runSpan.textContent = 'Run';
		const runInput = document.createElement('input');
		runInput.type = 'text'; runInput.id = 'tc-gen-run'; runInput.placeholder = 'Run id (from the report view)'; runInput.maxLength = 64;
		runField.append(runSpan, runInput);

		// Phase 11 Edge (#24933): Edge-track toggle. ON = the Edge AI engine
		// (§14 job states, Edge categories, coverage view); OFF = the shared
		// Safari-era surface, unchanged.
		const trackLabel = document.createElement('label');
		trackLabel.className = 'tc-gen-preview-toggle';
		const trackBox = document.createElement('input');
		trackBox.type = 'checkbox'; trackBox.id = 'tc-gen-track-edge'; trackBox.checked = false;
		trackLabel.append(trackBox, ' Microsoft Edge track (Edge categories + job progress)');
		trackLabel.htmlFor = 'tc-gen-track-edge';

		const catLegend = document.createElement('div');
		catLegend.className = 'tc-gen-cat-legend';
		const catGrid = document.createElement('div');
		catGrid.className = 'tc-gen-cats';
		const checkboxes = [];
		let categoryLabels = domGen.CATEGORY_LABELS;
		const renderCategories = () => {
			categoryLabels = trackBox.checked ? edgeGen.EDGE_CATEGORY_LABELS : domGen.CATEGORY_LABELS;
			catLegend.textContent = trackBox.checked
				? 'Categories (leave all unchecked to generate all — Edge track adds network/runtime, Edge compatibility and high-risk workflows)'
				: 'Categories (leave all unchecked to generate all ten)';
			catGrid.innerHTML = '';
			checkboxes.length = 0;
			for (const [value, label] of Object.entries(categoryLabels)) {
				const box = document.createElement('input');
				box.type = 'checkbox'; box.value = value; box.checked = false; box.id = `tc-gen-cat-${value}`;
				const lbl = document.createElement('label');
				lbl.htmlFor = box.id; lbl.className = 'tc-gen-cat';
				lbl.append(box, ` ${label}`);
				catGrid.append(lbl);
				checkboxes.push(box);
			}
		};
		trackBox.addEventListener('change', renderCategories);
		renderCategories();

		// Phase 11 Stage 3 (#23992): staged-preview review. ON by default —
		// generation stages the batch for review and persists NOTHING until
		// the reviewer approves items and saves. Opting out keeps the legacy
		// direct-persist flow.
		const previewLabel = document.createElement('label');
		previewLabel.className = 'tc-gen-preview-toggle';
		const previewBox = document.createElement('input');
		previewBox.type = 'checkbox'; previewBox.id = 'tc-gen-preview'; previewBox.checked = true;
		previewLabel.append(previewBox, ' Review before saving (staged preview — only approved cases are saved)');
		previewLabel.htmlFor = 'tc-gen-preview';

		const status = document.createElement('p');
		status.className = 'tc-gen-status';
		status.textContent = '';
		status.setAttribute('aria-live', 'polite');

		const issuesBlock = document.createElement('details');
		issuesBlock.hidden = true;
		const issuesSummary = document.createElement('summary');
		issuesSummary.textContent = 'Issues from this generation';
		const issuesBody = document.createElement('div');
		issuesBody.className = 'tc-gen-issues';
		issuesBlock.append(issuesSummary, issuesBody);

		// Phase 11 Stage 3 (#23992): staged-batch review surface. Hidden until
		// a preview generation returns a batch; rebuilt on every review action
		// from the server's authoritative batchView response.
		const reviewBlock = document.createElement('div');
		reviewBlock.className = 'tc-gen-review';
		reviewBlock.hidden = true;
		let currentBatch = null; // server batchView shape

		const actions = document.createElement('div');
		actions.className = 'tc-form-actions';
		const goBtn = document.createElement('button');
		goBtn.type = 'button'; goBtn.className = 'btn btn-primary'; goBtn.textContent = 'Generate';
		goBtn.addEventListener('click', async () => {
			const runId2 = runInput.value.trim();
			if (!runId2) { status.textContent = 'Enter the run to generate from.'; return; }
			const selected = checkboxes.filter(b => b.checked).map(b => b.value);
			const request = trackBox.checked
				? edgeGen.edgeGenerationRequest(runId2, selected.length ? selected : edgeGen.EDGE_ALL_CATEGORIES, { preview: previewBox.checked })
				: domGen.generationRequest(runId2, selected.length ? selected : domGen.ALL_CATEGORIES);
			if (!request) { status.textContent = 'Select at least one category.'; return; }
			if (!trackBox.checked && previewBox.checked) request.preview = true;
			goBtn.disabled = true;
			goBtn.textContent = 'Generating\u2026';
			status.textContent = 'Collecting DOM evidence and generating cases\u2026 (this can take a minute)';
			issuesBlock.hidden = true;
			issuesBody.innerHTML = '';
			reviewBlock.hidden = true;
			reviewBlock.innerHTML = '';
			currentBatch = null;
			try {
				const result = await api('/test-cases/generate', { method: 'POST', body: JSON.stringify(request) });
				if ((result?.mode === 'dom-preview' || result?.mode === 'dom-edge-preview') && result.batch) {
					// Staged preview: nothing persisted yet — render the review surface.
					currentBatch = result.batch;
					status.textContent = domGen.stagedBatchSummary(result.batch) || 'Preview ready';
					// Edge track: show the §14 job-state ladder after the batch.
					if (result?.track === 'edge' && Array.isArray(result.progress) && result.progress.length) {
						const chip = edgeGen.jobStateChip(result.state);
						status.textContent += ` — ${chip.label}`;
					}
					if (result?.issues?.length) {
						issuesBlock.hidden = false;
						for (const issue of result.issues.slice(0, 20)) {
							const p = document.createElement('div');
							p.textContent = issue;
							issuesBody.append(p);
						}
					}
					renderReviewSurface();
					if (result?.track === 'edge') appendEdgeGenerationMeta(result);
					toast(`Preview staged — ${domGen.stagedBatchSummary(result.batch)}`, 'good');
				} else if (result?.mode === 'dom-edge') {
					// Edge non-preview: §14 job state + honest summary (no
					// execution results mixed in).
					const chip = edgeGen.jobStateChip(result.state);
					status.textContent = `${chip.label} — ${result.count ?? 0} case(s) generated.`;
					if (result?.issues?.length) {
						issuesBlock.hidden = false;
						for (const issue of result.issues.slice(0, 20)) {
							const p = document.createElement('div');
							p.textContent = issue;
							issuesBody.append(p);
						}
					}
					if ((result?.count ?? 0) > 0) await refresh();
					toast(status.textContent, result?.state === 'failed' ? 'bad' : 'good');
				} else {
					status.textContent = domGen.generationSummary(result);
					if (result?.issues?.length) {
						issuesBlock.hidden = false;
						for (const issue of result.issues.slice(0, 20)) {
							const p = document.createElement('div');
							p.textContent = issue;
							issuesBody.append(p);
						}
					}
					if ((result?.count ?? 0) > 0) await refresh();
					toast(domGen.generationSummary(result), result?.status === 'failed' ? 'bad' : 'good');
				}
			} catch (error) {
				status.textContent = 'Generation failed — see the issue list.';
				issuesBlock.hidden = false;
				const p = document.createElement('div');
				p.textContent = String(error?.message ?? error);
				issuesBody.append(p);
				fail(error);
			} finally {
				goBtn.disabled = false;
				goBtn.textContent = 'Generate';
			}
		});
		actions.append(goBtn);

		/**
		 * Phase 11 Edge (#24933/#24934): after an Edge generation, append the
		 * Edge generation metrics card (computeEdgeTestGenDashboard —
		 * generation-only counts, NEVER execution pass/fail) and the report
		 * download action (POST /api/test-cases/generate/edge/report returns
		 * the nine-section markdown from the job views + this batch).
		 */
		async function appendEdgeGenerationMeta(result) {
			const metaBlock = document.createElement('div');
			metaBlock.className = 'tc-gen-edge-meta';
			// Local element helper for the dashboard card renderer.
			const create = (tag, className, text) => {
				const node = document.createElement(tag);
				if (className) node.className = className;
				if (text) node.textContent = text;
				return node;
			};
			try {
				const { computeEdgeTestGenDashboard, appendEdgeTestGenDashboardCard } = await import('./edgeTestGenDashboard.js');
				// The dashboard computes from job-view-shaped data: build one
				// pseudo-view from the response's real fields (state, progress,
				// cases, coverage, duplicates from the batch's meta) — every
				// field comes from the actual response, nothing invented.
				const itemView = {
					state: result.state ?? null,
					coverage: result.coverage ?? null,
					cases: (result.batch?.items ?? []).map(item => ({
						category: item.record?.category ?? null,
						priority: item.record?.priority ?? null,
						reviewStatus: item.reviewStatus ?? 'pending_review',
						duplicate: item.meta?.duplicate ?? null,
					})),
					duplicates: (result.batch?.items ?? [])
						.filter(item => item.meta?.duplicate)
						.map(item => ({ kind: item.meta.duplicate.kind })),
				};
				const model = computeEdgeTestGenDashboard([itemView]);
				if (model) appendEdgeTestGenDashboardCard(metaBlock, create, model);
			} catch { /* dashboard is presentation-only — honest absence */ }
			const reportBtn = document.createElement('button');
			reportBtn.type = 'button'; reportBtn.className = 'btn btn-sm btn-ghost';
			reportBtn.textContent = 'Download Edge generation report';
			reportBtn.addEventListener('click', async () => {
				try {
					const reportResult = await api('/test-cases/generate/edge/report', {
						method: 'POST',
						body: JSON.stringify({
							runId: currentBatch?.runId ?? (runInput.value.trim() || 'unknown'),
							jobIds: result.jobId ? [result.jobId] : [],
							batchId: currentBatch?.batchId ?? null,
						}),
					});
					const markdown = String(reportResult?.markdown ?? reportResult?.report ?? '');
					if (!markdown) { toast('No report content was returned.', 'bad'); return; }
					const blob = new Blob([markdown], { type: 'text/markdown' });
					const link = document.createElement('a');
					link.href = URL.createObjectURL(blob);
					link.download = `edge-test-generation-${currentBatch?.batchId ?? 'report'}.md`;
					link.click();
					URL.revokeObjectURL(link.href);
					toast('Edge generation report downloaded', 'good');
				} catch (error) {
					fail(error);
				}
			});
			const row = document.createElement('div');
			row.className = 'tc-gen-review-bulk';
			row.append(reportBtn);
			metaBlock.append(row);
			reviewBlock.append(metaBlock);
		}

		/**
		 * Phase 11 Stage 3 (#23992): rebuild the staged-review surface from
		 * `currentBatch` (the server's authoritative batchView). Every review
		 * action re-fetches the batch state from the response and re-renders.
		 *
		 * Phase 11 Edge (#24933): when the batch's scope says track:'edge',
		 * the EDGE review surface renders — previewCard (the full 22-field
		 * view incl. browser, DOM element, selector, evidence, confidence and
		 * duplicate status) + caseActions gating + bulkActions, through the
		 * shared REST routes (review/bulk-review/save). The shared/Safari
		 * renderer is used verbatim for every other track — unchanged.
		 */
		const isEdgeBatch = () => currentBatch?.scope?.track === 'edge';
		function renderReviewSurface() {
			if (!currentBatch) { reviewBlock.hidden = true; reviewBlock.innerHTML = ''; return; }
			reviewBlock.hidden = false;
			reviewBlock.innerHTML = '';
			if (isEdgeBatch()) { renderEdgeReviewSurface(); return; }

			const header = document.createElement('div');
			header.className = 'tc-gen-review-head';
			const headLine = document.createElement('strong');
			headLine.textContent = 'Staged preview — review before saving';
			header.append(headLine);
			const sumLine = document.createElement('span');
			sumLine.className = 'tc-gen-review-summary';
			sumLine.textContent = domGen.stagedBatchSummary(currentBatch);
			header.append(sumLine);
			reviewBlock.append(header);

			if (currentBatch.saved) {
				const savedNote = document.createElement('p');
				savedNote.textContent = 'This batch was already saved.';
				reviewBlock.append(savedNote);
				return;
			}

			// Bulk review + save actions.
			const bulkRow = document.createElement('div');
			bulkRow.className = 'tc-gen-review-bulk';
			const pendingCount = currentBatch.counts?.pending ?? 0;
			const approveAllBtn = document.createElement('button');
			approveAllBtn.type = 'button'; approveAllBtn.className = 'btn btn-sm btn-ghost';
			approveAllBtn.textContent = `Approve all pending (${pendingCount})`;
			approveAllBtn.disabled = pendingCount === 0;
			approveAllBtn.addEventListener('click', () => postBulkReview('approve'));
			const rejectAllBtn = document.createElement('button');
			rejectAllBtn.type = 'button'; rejectAllBtn.className = 'btn btn-sm btn-ghost';
			rejectAllBtn.textContent = `Reject all pending (${pendingCount})`;
			rejectAllBtn.disabled = pendingCount === 0;
			rejectAllBtn.addEventListener('click', () => postBulkReview('reject'));
			bulkRow.append(approveAllBtn, rejectAllBtn);
			reviewBlock.append(bulkRow);

			// Per-item rows.
			const items = currentBatch.items ?? [];
			if (!items.length) {
				const empty = document.createElement('p');
				empty.textContent = 'No staged cases in this batch.';
				reviewBlock.append(empty);
				return;
			}
			const list = document.createElement('div');
			list.className = 'tc-gen-review-list';
			for (const item of items) {
				list.append(buildReviewRow(item));
			}
			reviewBlock.append(list);

			// Save action, gated by domGen.saveBatchAction.
			const save = domGen.saveBatchAction(currentBatch);
			const saveBtn = document.createElement('button');
			saveBtn.type = 'button'; saveBtn.className = 'btn btn-primary';
			saveBtn.textContent = save.label;
			saveBtn.disabled = !save.enabled;
			saveBtn.addEventListener('click', postSave);
			reviewBlock.append(saveBtn);
			if (save.note) {
				const note = document.createElement('p');
				note.className = 'tc-gen-review-note';
				note.textContent = save.note;
				reviewBlock.append(note);
			}
		}

		/**
		 * Phase 11 Edge (#24933): the Edge-track review surface. Renders each
		 * staged item from edgeGen.previewCard (the §9 full-field view) with
		 * per-case actions gated by edgeGen.caseActions (no auto-approve of
		 * low confidence/invalid; duplicates read-only; regenerate only for
		 * rejected/stale) and bulk actions gated by edgeGen.bulkActions.
		 * All decisions still go through the SHARED review routes — the Edge
		 * track adds presentation and gating, not a second API surface.
		 */
		function renderEdgeReviewSurface() {
			const header = document.createElement('div');
			header.className = 'tc-gen-review-head';
			const headLine = document.createElement('strong');
			headLine.textContent = 'Edge AI generation — staged preview (review before saving)';
			const sumLine = document.createElement('span');
			sumLine.className = 'tc-gen-review-summary';
			sumLine.textContent = domGen.stagedBatchSummary(currentBatch);
			header.append(headLine, sumLine);
			reviewBlock.append(header);

			if (currentBatch.saved) {
				const savedNote = document.createElement('p');
				savedNote.textContent = 'This batch was already saved.';
				reviewBlock.append(savedNote);
				return;
			}

			// Bulk actions (edgeGen gating: bulk approve excludes duplicates
			// and low-confidence; save needs at least one approved item).
			const bulk = edgeGen.bulkActions(currentBatch);
			const bulkRow = document.createElement('div');
			bulkRow.className = 'tc-gen-review-bulk';
			const bulkApprove = document.createElement('button');
			bulkApprove.type = 'button'; bulkApprove.className = 'btn btn-sm btn-ghost';
			bulkApprove.textContent = `Approve all approvable (${currentBatch.counts?.pending ?? 0})`;
			bulkApprove.disabled = !bulk.bulkApprove.enabled;
			if (bulk.bulkApprove.reason) bulkApprove.title = bulk.bulkApprove.reason;
			bulkApprove.addEventListener('click', () => postBulkReview('approve'));
			const bulkReject = document.createElement('button');
			bulkReject.type = 'button'; bulkReject.className = 'btn btn-sm btn-ghost';
			bulkReject.textContent = `Reject all pending (${currentBatch.counts?.pending ?? 0})`;
			bulkReject.disabled = !bulk.bulkReject.enabled;
			if (bulk.bulkReject.reason) bulkReject.title = bulk.bulkReject.reason;
			bulkReject.addEventListener('click', () => postBulkReview('reject'));
			bulkRow.append(bulkApprove, bulkReject);
			reviewBlock.append(bulkRow);

			const items = currentBatch.items ?? [];
			if (!items.length) {
				const empty = document.createElement('p');
				empty.textContent = 'No staged cases in this batch.';
				reviewBlock.append(empty);
				return;
			}
			const list = document.createElement('div');
			list.className = 'tc-gen-review-list';
			for (const item of items) list.append(buildEdgeReviewRow(item));
			reviewBlock.append(list);

			// Save — gated on approved items, same shared route.
			const save = domGen.saveBatchAction(currentBatch);
			const saveBtn = document.createElement('button');
			saveBtn.type = 'button'; saveBtn.className = 'btn btn-primary';
			saveBtn.textContent = save.label;
			saveBtn.disabled = !save.enabled;
			saveBtn.addEventListener('click', postSave);
			reviewBlock.append(saveBtn);
			if (save.note) {
				const note = document.createElement('p');
				note.className = 'tc-gen-review-note';
				note.textContent = save.note;
				reviewBlock.append(note);
			}
		}

		/**
		 * One staged EDGE item row — the §9 preview-card fields, all derived
		 * from the staged record (textContent only; XSS-safe by construction).
		 */
		function buildEdgeReviewRow(item) {
			const card = edgeGen.previewCard(item);
			const row = document.createElement('div');
			row.className = 'tc-gen-review-item tc-gen-review-item-edge';

			const top = document.createElement('div');
			top.className = 'tc-gen-review-item-top';
			const titleSpan = document.createElement('strong');
			titleSpan.textContent = card.title ?? `Case #${(item.index ?? 0) + 1}`;
			const catSpan = document.createElement('span');
			catSpan.className = 'tc-gen-review-cat';
			catSpan.textContent = card.categoryLabel ?? '';
			const browserSpan = document.createElement('span');
			browserSpan.className = 'tc-gen-review-cat';
			browserSpan.textContent = card.browser ?? '';
			const chip = domGen.stagedReviewChip(item);
			const chipSpan = document.createElement('span');
			chipSpan.className = `tc-chip tone-${chip.tone}`;
			chipSpan.textContent = chip.label;
			top.append(titleSpan, catSpan, browserSpan, chipSpan);
			row.append(top);

			// URL / priority / test data.
			const details = document.createElement('div');
			details.className = 'tc-gen-review-expected';
			details.textContent = [
				card.url ? `Page: ${card.url}` : null,
				card.priority ? `Priority: ${card.priority}` : null,
				card.testData ? `Test data: ${card.testData}` : null,
			].filter(Boolean).join(' · ');
			if (details.textContent) row.append(details);

			// Preconditions + steps.
			for (const pre of (card.preconditions ?? []).slice(0, 6)) {
				const p = document.createElement('div');
				p.className = 'tc-gen-review-step';
				p.textContent = `Pre: ${pre}`;
				row.append(p);
			}
			for (const step of (card.steps ?? []).slice(0, 8)) {
				const p = document.createElement('div');
				p.className = 'tc-gen-review-step';
				p.textContent = `· ${step}`;
				row.append(p);
			}
			if (card.expected) {
				const exp = document.createElement('div');
				exp.className = 'tc-gen-review-expected';
				exp.textContent = `Expected: ${typeof card.expected === 'string' ? card.expected : card.expected.text ?? ''}`;
				row.append(exp);
			}

			// DOM element + selector (§9: element reference is first-class).
			if (card.domElement?.selector || card.domElement?.elementId) {
				const dom = document.createElement('div');
				dom.className = 'tc-gen-review-conf';
				dom.textContent = `DOM: ${card.domElement.elementId ? `element ${card.domElement.elementId} · ` : ''}${card.domElement.selector ?? 'selector not recorded'}`;
				row.append(dom);
			}

			// Confidence (level + explanation + issues) — never auto-approve low.
			if (card.confidence?.level) {
				const conf = document.createElement('div');
				conf.className = 'tc-gen-review-conf';
				conf.textContent = `Confidence: ${card.confidence.level}${card.confidence.explanation ? ` — ${card.confidence.explanation}` : ''}`;
				row.append(conf);
			}
			for (const issue of (card.confidence?.issues ?? []).slice(0, 4)) {
				const w = document.createElement('div');
				w.className = 'tc-gen-warning';
				w.textContent = String(issue);
				row.append(w);
			}

			// Duplicate status (§8): exact duplicates are read-only.
			if (card.duplicate?.kind) {
				const dup = document.createElement('div');
				dup.className = 'tc-gen-warning';
				dup.textContent = `Duplicate: ${card.duplicate.kind}${card.duplicate.matches?.length ? ` — matches ${card.duplicate.matches.join(', ')}` : ''}`;
				row.append(dup);
			}

			// Actions — gated by edgeGen.caseActions.
			const actionsRow = document.createElement('div');
			actionsRow.className = 'tc-gen-review-actions';
			for (const action of edgeGen.caseActions(item)) {
				const decisionLabel = { approved: 'Approve', rejected: 'Reject' }[action.decision] ?? action.action;
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = `btn btn-sm ${action.action === 'review' && action.decision === 'approved' ? 'btn-primary' : 'btn-ghost'}`;
				btn.textContent = decisionLabel;
				btn.disabled = !action.enabled;
				if (action.reason) btn.title = action.reason;
				btn.addEventListener('click', () => {
					if (action.action === 'review') postReview(item.index, action.decision === 'approved' ? 'approve' : 'reject');
					else if (action.action === 'edit') postReview(item.index, 'needs_modification');
					else if (action.action === 'regenerate') regenerateEdgeCase(item);
					// viewElement/compare are read-only surfaces (honest note).
					else toast(`${action.action === 'viewElement' ? 'DOM element reference shown in the row above' : 'Existing case reference shown in the duplicate line'}`, 'info');
				});
				actionsRow.append(btn);
			}
			row.append(actionsRow);
			return row;
		}

		/**
		 * Regenerate one case (§9 action): a fresh Edge generation scoped to
		 * the case's category + page (a NEW job — never touches the approved
		 * cases or the current batch's decided items). Honest error surface.
		 */
		async function regenerateEdgeCase(item) {
			const category = item?.record?.category ?? null;
			const runId2 = currentBatch?.runId ?? runInput.value.trim();
			if (!category || !runId2) { toast('Cannot regenerate without a category and run.', 'bad'); return; }
			try {
				const request = edgeGen.edgeGenerationRequest(runId2, [category], { preview: true });
				const result = await api('/test-cases/generate', { method: 'POST', body: JSON.stringify(request) });
				if (result?.mode === 'dom-edge-preview' && result.batch) {
					currentBatch = result.batch;
					status.textContent = `Regenerated (category: ${category}) — new staged preview.`;
					renderReviewSurface();
					toast('Regeneration staged as a new preview', 'good');
				} else {
					status.textContent = `Regeneration returned no preview (${result?.state ?? 'unknown'}).`;
					toast(status.textContent, 'bad');
				}
			} catch (error) {
				status.textContent = `Regeneration failed — ${String(error?.message ?? error)}`;
				fail(error);
			}
		}

		/** One staged item row: title, category, chip, warnings, actions. */
		function buildReviewRow(item) {
			const row = document.createElement('div');
			row.className = 'tc-gen-review-item';
			const record = item.record ?? {};
			const top = document.createElement('div');
			top.className = 'tc-gen-review-item-top';
			const titleSpan = document.createElement('strong');
			titleSpan.textContent = record.title ?? `Case #${(item.index ?? 0) + 1}`;
			const catSpan = document.createElement('span');
			catSpan.className = 'tc-gen-review-cat';
			catSpan.textContent = record.category ? domGen.CATEGORY_LABELS[record.category] ?? record.category : '';
			const chip = domGen.stagedReviewChip(item);
			const chipSpan = document.createElement('span');
			chipSpan.className = `tc-chip tone-${chip.tone}`;
			chipSpan.textContent = chip.label;
			top.append(titleSpan, catSpan, chipSpan);
			row.append(top);

			// Expected result + steps preview (textContent only — XSS-safe).
			if (record.expected) {
				const exp = document.createElement('div');
				exp.className = 'tc-gen-review-expected';
				exp.textContent = `Expected: ${record.expected}`;
				row.append(exp);
			}
			for (const step of (record.steps ?? []).slice(0, 4)) {
				const p = document.createElement('div');
				p.className = 'tc-gen-review-step';
				p.textContent = `· ${step}`;
				row.append(p);
			}
			// Honest warnings from the pipeline fields (confidence/dupes/risk).
			for (const line of domGen.caseWarnings(record)) {
				const w = document.createElement('div');
				w.className = 'tc-gen-warning';
				w.textContent = line;
				row.append(w);
			}
			// Confidence line when the pipeline persisted one.
			const conf = domGen.confidenceLine(record);
			if (conf) {
				const c = document.createElement('div');
				c.className = 'tc-gen-review-conf';
				c.textContent = conf;
				row.append(c);
			}

			// Review actions — only while the item is still pending or
			// modified/clarified (the ladder allows re-decisions until saved).
			const actionsRow = document.createElement('div');
			actionsRow.className = 'tc-gen-review-actions';
			const status2 = item.reviewStatus ?? 'pending_review';
			const canDecide = ['pending_review', 'needs_modification', 'needs_clarification', 'duplicate_detected'].includes(status2);
			if (canDecide) {
				for (const [decision, label] of [['approve', 'Approve'], ['reject', 'Reject'], ['needs_modification', 'Needs modification'], ['needs_clarification', 'Needs clarification']]) {
					const btn = document.createElement('button');
					btn.type = 'button'; btn.className = `btn btn-sm ${decision === 'approve' ? 'btn-primary' : 'btn-ghost'}`;
					btn.textContent = label;
					btn.addEventListener('click', () => postReview(item.index, decision));
					actionsRow.append(btn);
				}
			} else if (status2 === 'approved' || status2 === 'rejected') {
				const decided = document.createElement('span');
				decided.className = 'tc-gen-review-decided';
				decided.textContent = status2 === 'approved' ? 'Approved — will be saved' : 'Rejected — will be dropped';
				actionsRow.append(decided);
			}
			row.append(actionsRow);
			return row;
		}

		async function postReview(index, decision) {
			try {
				const result = await api(`/test-cases/generate/batch/${encodeURIComponent(currentBatch.batchId)}/review`, { method: 'POST', body: JSON.stringify({ index, decision }) });
				if (result?.batch) { currentBatch = result.batch; status.textContent = domGen.stagedBatchSummary(currentBatch); renderReviewSurface(); }
			} catch (error) {
				// 409 (invalid transition) and 404 (expired batch) land here.
				status.textContent = String(error?.message ?? error);
				fail(error);
			}
		}

		async function postBulkReview(decision) {
			try {
				const result = await api(`/test-cases/generate/batch/${encodeURIComponent(currentBatch.batchId)}/bulk-review`, { method: 'POST', body: JSON.stringify({ decision }) });
				if (result?.batch) { currentBatch = result.batch; status.textContent = domGen.stagedBatchSummary(currentBatch); renderReviewSurface(); }
			} catch (error) {
				status.textContent = String(error?.message ?? error);
				fail(error);
			}
		}

		async function postSave() {
			try {
				const result = await api(`/test-cases/generate/batch/${encodeURIComponent(currentBatch.batchId)}/save`, { method: 'POST', body: JSON.stringify({}) });
				const created = Array.isArray(result?.created) ? result.created.length : 0;
				status.textContent = result?.note ?? `Saved ${created} approved case${created === 1 ? '' : 's'} to QASE.`;
				reviewBlock.hidden = true;
				reviewBlock.innerHTML = '';
				currentBatch = null;
				if (created > 0) await refresh();
				toast(`Saved ${created} approved case${created === 1 ? '' : 's'}`, 'good');
			} catch (error) {
				status.textContent = String(error?.message ?? error);
				fail(error);
			}
		}

		body.append(runField, trackLabel, catLegend, catGrid, previewLabel, status, issuesBlock, reviewBlock, actions);
		inner.append(header, body);
		dlg.append(inner);
		(document.body ?? dialog.parentElement).append(dlg);
		return {
			open({ runId } = {}) {
				if (runId) runInput.value = runId;
				if (typeof dlg.showModal === 'function') dlg.showModal();
			},
		};
	}

	return { open, refresh, deviceList, state, generateDomCases };
}
