/**
 * Edge E2E Validation view — PROMPT B Phase 5 (#25019/#25126).
 *
 * The browser surface for the Edge DOM E2E Validation Engine: scenario
 * registry, latest full-suite report (phase-wise results, compatibility,
 * failed scenario details, readiness classification), and a diagnostic
 * run trigger wired to /api/edge-e2e-validation.
 *
 * HONESTY CONTRACT (mirrors the routes' and the runner's):
 * - Only real API data renders. No run yet → the honest empty state
 *   ('no report yet'), never a fabricated summary.
 * - Readiness classification comes from the server only.
 * - No success percentage is ever displayed: counts per status only
 *   (completed/total style, mirroring the runner's progress model).
 * - Every rendered string goes through textContent; no HTML injection.
 * - Nothing auto-runs: opening the view only reads. The run button is
 *   explicit and its 202 is reported as 'started', not 'passed'.
 * - 401/403/404 responses surface as their server messages.
 */

const EDGE_E2E_VALIDATION_VIEW_VERSION = '1.0.0';

const READINESS_TONES = Object.freeze({
	'Production Ready': 'pass',
	'Ready with Limitations': 'pass',
	'Partially Ready': 'gap',
	'Not Ready': 'fail',
});

const SCENARIO_TONES = Object.freeze({
	'Passed': 'pass',
	'Failed': 'fail',
	'Error': 'fail',
	'Timed Out': 'fail',
	'Blocked': 'gap',
	'Skipped': 'neutral',
	'Inconclusive': 'neutral',
	'Not Supported': 'neutral',
	'Cancelled': 'neutral',
});

let mounted = null;

export function ensureEdgeE2eValidationView() {
	if (mounted) return mounted;
	const host = document.getElementById('edge-e2e-validation');
	if (!host) return null;
	mounted = createEdgeE2eValidationView(host);
	return mounted;
}

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined && text !== null) node.textContent = String(text);
	return node;
}

function chip(text, tone) {
	const node = el('span', `chip chip-${tone ?? 'neutral'}`, text);
	return node;
}

function createEdgeE2eValidationView(host) {
	const state = {
		scenarios: null,
		report: null,
		running: false,
		error: null,
	};

	const title = el('h2', 'view-title', 'Edge DOM E2E Validation');
	const subtitle = el('p', 'view-subtitle', 'End-to-end validation of the Edge DOM Intelligence Engine against the real Microsoft Edge browser — phase-wise results, evidence, and an honest readiness classification.');
	const container = el('div', 'edge-e2e-validation-body');
	host.replaceChildren(title, subtitle, container);

	async function api(path, init) {
		const res = await fetch(path, { headers: { 'accept': 'application/json' }, ...init });
		if (res.status === 401 || res.status === 403) {
			const body = await res.json().catch(() => null);
			throw new Error(body?.error ?? `Authentication required (${res.status}).`);
		}
		return res;
	}

	async function loadScenarios() {
		try {
			const res = await api('/api/edge-e2e-validation/scenarios');
			const body = await res.json();
			state.scenarios = body;
		} catch (error) {
			state.error = String(error?.message ?? error);
		}
	}

	async function loadReport() {
		try {
			const res = await api('/api/edge-e2e-validation/report');
			if (res.status === 404) {
				state.report = null;
				return;
			}
			state.report = await res.json();
		} catch (error) {
			state.error = String(error?.message ?? error);
		}
	}

	async function loadState() {
		try {
			const res = await api('/api/edge-e2e-validation/state');
			const body = await res.json();
			state.running = body.running === true;
		} catch { /* state surface is best-effort */ }
	}

	function render() {
		container.replaceChildren();

		if (state.error) {
			container.append(el('div', 'notice notice-error', state.error));
		}

		// ── Run control ──
		const runRow = el('div', 'edge-e2e-run-row');
		const runBtn = el('button', 'btn btn-primary', state.running ? 'Validation run in progress…' : 'Run full Edge E2E validation');
		runBtn.disabled = state.running;
		runBtn.addEventListener('click', async () => {
			runBtn.disabled = true;
			runBtn.textContent = 'Starting…';
			try {
				const res = await fetch('/api/edge-e2e-validation/run', { method: 'POST' });
				const body = await res.json().catch(() => null);
				if (res.status === 202) {
					state.running = true;
					state.error = null;
				} else {
					state.error = body?.error ?? `Run failed to start (${res.status}).`;
				}
			} catch (error) {
				state.error = String(error?.message ?? error);
			}
			render();
		});
		runRow.append(runBtn);
		if (state.running) runRow.append(el('span', 'muted', 'Running against the real Microsoft Edge browser — this takes several minutes.'));
		container.append(runRow);

		// ── Report ──
		const report = state.report;
		if (!report) {
			container.append(el('div', 'notice notice-info', 'No Edge E2E validation run has been executed yet. Run the validation to generate the first report.'));
		} else {
			const section = el('section', 'edge-e2e-report');
			// Summary — counts only, NO success percentage.
			const summaryRow = el('div', 'edge-e2e-summary');
			const counts = report.summary?.counts ?? {};
			for (const [status, count] of Object.entries(counts)) {
				summaryRow.append(chip(`${status}: ${count}`, SCENARIO_TONES[status] ?? 'neutral'));
			}
			summaryRow.append(el('span', 'muted', `of ${report.summary?.totalScenarios ?? '?'} scenarios`));
			section.append(summaryRow);

			// Readiness classification (server-computed).
			const readiness = report.productionReadiness ?? report.readiness ?? null;
			if (readiness) {
				const label = typeof readiness === 'string' ? readiness : (readiness.classification ?? readiness.status);
				const row = el('div', 'edge-e2e-readiness');
				row.append(el('strong', null, 'Production readiness: '));
				row.append(chip(label, READINESS_TONES[label] ?? 'neutral'));
				if (readiness.reason) row.append(el('span', 'muted', readiness.reason));
				section.append(row);
			}

			// Compatibility facts.
			const compat = report.compatibility;
			if (compat) {
				const row = el('div', 'edge-e2e-compat');
				row.append(el('span', null, `${compat.browserName ?? 'Browser'} ${compat.version ?? ''} · ${compat.channel ?? ''} · ${compat.os ?? ''}`));
				section.append(row);
			}

			// Phase-wise results.
			const phasesTitle = el('h3', 'section-title', 'Phase-wise results');
			section.append(phasesTitle);
			const list = el('div', 'edge-e2e-phases');
			for (const phase of report.phases ?? []) {
				const row = el('div', `edge-e2e-phase phase-${phase.validationStatus ?? 'unknown'}`.replace(/\s+/g, '-'));
				const name = el('span', 'phase-name', `${phase.phaseId ?? ''} ${phase.name ?? ''}`.trim());
				row.append(name);
				row.append(chip(phase.validationStatus ?? 'Unknown', phase.validationStatus === 'Passed' ? 'pass' : (phase.validationStatus === 'Failed' ? 'fail' : 'gap')));
				const counts = phase.counts ?? {};
				row.append(el('span', 'muted', Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no scenarios'));
				list.append(row);
			}
			section.append(list);

			// Failed scenarios (real reasons, never summarized away).
			const failed = (report.failedScenarios ?? []);
			if (failed.length) {
				section.append(el('h3', 'section-title', 'Failed scenarios'));
				for (const fail of failed) {
					const row = el('div', 'edge-e2e-failed');
					row.append(el('strong', null, `${fail.scenarioId ?? fail.id ?? ''} — ${fail.title ?? ''}`));
					if (fail.reason) row.append(el('div', 'fail-reason', fail.reason));
					if (fail.expected) row.append(el('div', 'muted', `expected: ${fail.expected}`));
					if (fail.actual) row.append(el('div', 'muted', `actual: ${fail.actual}`));
					section.append(row);
				}
			}
			container.append(section);
		}

		// ── Scenario registry (collapsible preview of what runs) ──
		if (state.scenarios) {
			const regSection = el('section', 'edge-e2e-registry');
			regSection.append(el('h3', 'section-title', `Scenario registry (${state.scenarios.total} scenarios)`));
			const regList = el('div', 'edge-e2e-registry-list');
			for (const row of state.scenarios.scenarios ?? []) {
				const line = el('div', 'edge-e2e-registry-row');
				line.append(el('code', null, row.id));
				line.append(el('span', null, row.title));
				if (row.needsBrowser) line.append(el('span', 'muted', ' · needs real Edge'));
				regList.append(line);
			}
			regSection.append(regList);
			container.append(regSection);
		}
	}

	async function load() {
		await Promise.all([loadScenarios(), loadReport(), loadState()]);
		render();
	}

	void load();

	return {
		version: EDGE_E2E_VALIDATION_VIEW_VERSION,
		load,
		refresh: load,
		onStreamEvent() { /* the validation run is polled via state, not SSE-driven */ },
	};
}
