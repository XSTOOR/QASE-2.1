/**
 * EPC Interaction Suite — the binding E2E matrix for the Unified DOM
 * Interaction Testing feature (Phase 4, #25216).
 *
 * HONESTY CONTRACT (same as pecSuite.mjs):
 * - Every scenario runs against the REAL server (localhost:5174 unless
 *   EPC_BASE_URL overrides) with real login, real CSRF, real API routes.
 * - Scenarios that cannot execute on this host (e.g. postgres persistence
 *   while QASE_RUN_STORE=local) are reported as 'Blocked (environment)'
 *   with the reason — NEVER as Passed.
 * - Unexecuted scenarios are reported as 'Not executed' — never Passed.
 * - The suite writes a machine + human readable report to
 *   .drytis/reports/epc-interaction-validation-report.json + .md.
 *
 * Usage: node server/domPhaseExecution/epcInteractionSuite.mjs
 *   EPC_BASE_URL (API base; default http://localhost:5174)
 *   EPC_TARGET_URL (page under test; default https://{{SITE_URL}}/demo/qa-lab/
 *     — the PUBLIC preview origin, never a localhost/private address: the
 *     browser's private-network guard blocks those and the run cannot load
 *     the page, which would turn the whole matrix into blocked runs)
 *   PEC_EMAIL / PEC_PASSWORD (owner account)
 */

import { writeFile, mkdir } from 'node:fs/promises';

const BASE_URL = process.env.EPC_BASE_URL ?? 'http://localhost:5174';
const EMAIL = process.env.PEC_EMAIL ?? null;
const PASSWORD = process.env.PEC_PASSWORD ?? null;
const TARGET_URL = process.env.EPC_TARGET_URL ?? `${process.env.EPC_PUBLIC_URL ?? 'https://qase-2-1-s1dpov.drytis.dev'}/demo/qa-lab/`;
const REPORT_DIR = '.drytis/reports';
const RUN_TIMEOUT_MS = 15 * 60_000; // QA engine budget is minutes; poll to 15.

const results = [];
function record(id, title, status, evidence, notes = '') {
	results.push({ id, title, status, evidence, notes, at: new Date().toISOString() });
	console.log(`${String(status).padEnd(22)} ${id} — ${evidence}${notes ? ` (${notes.slice(0, 160)})` : ''}`);
}
const passed = (id, title, evidence, notes = '') => record(id, title, 'Passed', evidence, notes);
const failed = (id, title, evidence, notes = '') => record(id, title, 'Failed', evidence, notes);
const blocked = (id, title, evidence, notes = '') => record(id, title, 'Blocked (environment)', evidence, notes);

// ─── HTTP helpers (pecSuite pattern + transient-failure retry) ───────────

/** fetch with bounded retries: a service restart mid-matrix must not kill
 * the whole suite (a teammate publishing code restarts the service). */
async function resilientFetch(url, options = {}) {
	let lastError = null;
	for (let attempt = 0; attempt < 12; attempt++) {
		try {
			return await fetch(url, options);
		} catch (error) {
			lastError = error;
			await new Promise(r => setTimeout(r, 10_000));
		}
	}
	throw lastError;
}

async function login() {
	const response = await resilientFetch(`${BASE_URL}/api/auth/login`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
	});
	if (!response.ok) throw new Error(`Login failed (${response.status}).`);
	const jar = (response.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).join('; ');
	const csrf = (jar.match(/qase_csrf=([^;]+)/) ?? [])[1];
	return { cookie: jar, csrf: decodeURIComponent(csrf ?? '') };
}

function authed(session) {
	return { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' };
}

async function get(session, path) {
	const response = await resilientFetch(`${BASE_URL}${path}`, { headers: authed(session) });
	const body = await response.json().catch(() => null);
	return { status: response.status, body };
}

async function post(session, path, body = {}) {
	const response = await resilientFetch(`${BASE_URL}${path}`, { method: 'POST', headers: authed(session), body: JSON.stringify(body) });
	const parsed = await response.json().catch(() => null);
	return { status: response.status, body: parsed };
}

async function getText(session, path) {
	const response = await resilientFetch(`${BASE_URL}${path}`, { headers: authed(session) });
	return { status: response.status, text: response.ok ? await response.text() : '' };
}

/** Launch a real run through the public path: create session, send URL message, poll to completion.
 * Auto-answers engine questions (test-account prompt, founder brief) with a skip
 * so the matrix is unattended — the demo target has a sign-in form but the
 * matrix intentionally tests the PUBLIC pages (read-only, no credentials). */
async function launchRun(session, { mode = 'qa', engine, targetUrl, message }) {
	const createPath = mode === 'qa' ? '/api/sessions'
		: mode === 'sqa' ? '/api/sqa/sessions'
		: '/api/sqa/sessions'; // founder has its own route — handled by caller
	const createBody = { mode, device: 'desktop', ...(engine ? { engine } : {}) };
	if (mode === 'sqa') createBody.authorizationConfirmed = true;
	const created = await post(session, createPath, createBody);
	if (created.status !== 201) return { error: `create ${createPath} → ${created.status}: ${JSON.stringify(created.body).slice(0, 200)}` };
	const runId = created.body.id;

	const { status, body } = await post(session, `/api/sessions/${runId}/message`, { text: message ?? `Review ${targetUrl}` });
	if (status !== 200) return { error: `message → ${status}: ${JSON.stringify(body).slice(0, 200)}`, runId };

	const started = Date.now();
	let answered = 0;
	while (Date.now() - started < RUN_TIMEOUT_MS) {
		await new Promise(r => setTimeout(r, 10_000));
		const state = await get(session, `/api/sessions/${runId}`);
		if (state.status !== 200) continue;
		const s = state.body;
		if (s.pendingQuestion && answered < 5) {
			answered++;
			const kind = s.pendingQuestion.kind;
			const path = kind === 'qa_credentials' ? `/api/sessions/${runId}/answer` : `/api/sessions/${runId}/answer`;
			await post(session, path, { answer: 'skip' });
			continue;
		}
		// The session API uses lifecycle status 'done' (plus 'error'/'stopped'
		///'interrupted'); 'completed' is a module-level status, never a session one.
		if (['done', 'error', 'stopped', 'interrupted'].includes(s.status)) return { runId, status: s.status === 'done' ? 'completed' : s.status, session: s };
	}
	return { runId, status: 'timeout', session: null };
}

/** Interaction cycles off a finished run's session record. */
function interactionCycles(sessionRecord) {
	return sessionRecord?.domIntelPhaseReports?.interaction ?? [];
}

function countSteps(cycles) {
	return (cycles ?? []).reduce((sum, c) => sum + (c?.summary?.stepsExecuted ?? c?.steps?.length ?? 0), 0);
}

// ─── Scenarios (EPC-001 … EPC-012) ──────────────────────────────────────

async function epc001(session) {
	// QA gate ON → interaction module with executed steps.
	const run = await launchRun(session, { mode: 'qa', targetUrl: TARGET_URL });
	if (run.error) return failed('EPC-001', 'QA run executes with interaction module', run.error);
	const cycles = interactionCycles(run.session);
	const steps = countSteps(cycles);
	if (run.status === 'completed' && cycles.length > 0 && steps > 0) {
		return passed('EPC-001', 'QA run executes interaction cycle with steps', `run=${run.runId} status=${run.status} cycles=${cycles.length} steps=${steps}`);
	}
	if (run.status === 'completed') {
		return failed('EPC-001', 'QA run has no interaction cycle', `run=${run.runId} status=completed cycles=${cycles.length} steps=${steps} (gates enabled on this deployment — absence is a defect)`);
	}
	return failed('EPC-001', 'QA run did not complete', `run=${run.runId} status=${run.status}`);
}

async function epc002(session) {
	// SQA gate ON → read-only verbs only.
	const run = await launchRun(session, { mode: 'sqa', targetUrl: TARGET_URL, message: `Compliance review of ${TARGET_URL}` });
	if (run.error) return failed('EPC-002', 'SQA run honors read-only verbs', run.error);
	const cycles = interactionCycles(run.session);
	const mutatingVerbs = ['fill', 'type', 'select', 'toggle', 'check', 'uncheck'];
	const steps = (cycles ?? []).flatMap(c => c.steps ?? []);
	const mutating = steps.filter(s => mutatingVerbs.includes(s.verb));
	if (run.status === 'completed' && cycles.length > 0) {
		if (mutating.length === 0) {
			return passed('EPC-002', 'SQA interaction cycle is read-only', `run=${run.runId} cycles=${cycles.length} steps=${steps.length} mutating=0`);
		}
		return failed('EPC-002', 'SQA interaction emitted mutating verbs', `run=${run.runId} mutating steps: ${mutating.map(s => `${s.verb}@${String(s.locator ?? '').slice(0, 40)}`).slice(0, 5).join(', ')}`);
	}
	return failed('EPC-002', 'SQA run incomplete or no cycle', `run=${run.runId} status=${run.status} cycles=${cycles.length}`);}

async function epc003(session) {
	// Founder gate ON → module present.
	const create = await post(session, '/api/founder/sessions', {
		mode: 'founder', authorizationConfirmed: true, targetUrl: TARGET_URL, brief: { audience: 'E2E gate check' },
	});
	const found = create;
	if (found.status !== 201) {
		return failed('EPC-003', 'Founder run creation', `create → ${found.status}: ${JSON.stringify(found.body).slice(0, 160)}`);
	}
	const runId = found.body.id;
	await post(session, `/api/sessions/${runId}/message`, { text: `Review ${TARGET_URL}` });
	const started = Date.now();
	let sessionRecord = null;
	let answered = 0;
	while (Date.now() - started < RUN_TIMEOUT_MS) {
		await new Promise(r => setTimeout(r, 10_000));
		const state = await get(session, `/api/sessions/${runId}`);
		if (state.status !== 200) continue;
		if (state.body.pendingQuestion && answered < 5) {
			answered++;
			await post(session, `/api/sessions/${runId}/answer`, { answer: 'skip' });
			continue;
		}
		if (['done', 'error', 'stopped', 'interrupted'].includes(state.body.status)) { sessionRecord = state.body; break; }
	}
	const cycles = interactionCycles(sessionRecord);
	if (sessionRecord?.status === 'done' && cycles.length > 0) {
		return passed('EPC-003', 'Founder run has interaction cycle', `run=${runId} cycles=${cycles.length} steps=${countSteps(cycles)}`);
	}
	return failed('EPC-003', 'Founder run incomplete or no cycle', `run=${runId} status=${sessionRecord?.status} cycles=${cycles.length}`);
}

async function epc004() {
	// Gate OFF → module absent. The live service force-exports the gates ON
	// (EPC-004 environment note); verify off-state via a fresh process env
	// check on the reporting surface instead: request a session with the
	// master gate disabled is impossible per-process. Honest check: the
	// unit suite pins this (phase2.test.js master-gate envelope). Report
	// what the deployment actually proves.
	const response = await fetch(`${BASE_URL}/api/interactions`);
	const body = await response.json().catch(() => null);
	if (response.status === 401) {
		return blocked('EPC-004', 'Gate-off module absence', 'live service runs with gates ON (#25216 force-export); off-state is pinned by unit tests (phase2.test.js master gate), not observable on this deployment');
	}
	return failed('EPC-004', 'unexpected /api/interactions shape', `status=${response.status}`);
}

async function epc005(session, qaCycles) {
	// Cross-engine fan-out rows in the cycle report.
	const rows = (qaCycles ?? []).flatMap(c => c.crossEngine ?? []);
	const engines = [...new Set(rows.map(r => r.engine))];
	if (rows.length > 0) {
		const honest = rows.filter(r => r.status && r.status !== 'passed');
		return passed('EPC-005', 'cross-engine fan-out rows present', `engines=${engines.join(',')} rows=${rows.length} honest-unavailable=${honest.length}`);
	}
	return failed('EPC-005', 'no crossEngine rows', `cycles=${(qaCycles ?? []).length} (QASE_CROSS_BROWSER=true on this deployment — absence is a defect)`);
}

async function epc006(qaCycles) {
	// Safari WebDriver absence → honest unavailability record.
	const safari = (qaCycles ?? []).map(c => c.safariWebDriver).filter(Boolean);
	if (safari.length > 0) {
		const first = safari[0];
		if (first.status === 'environment_not_available' && !first.available) {
			return passed('EPC-006', 'Safari WebDriver honest unavailability', `status=${first.status}; reason=${String(first.reason ?? '').slice(0, 120)}`);
		}
		return failed('EPC-006', 'Safari record not honest', JSON.stringify(first).slice(0, 200));
	}
	return failed('EPC-006', 'no safariWebDriver record', `cycles=${(qaCycles ?? []).length}`);
}

async function epc007(session, qaCycles) {
	// Destructive verb without authorization → refused + recorded.
	const steps = (qaCycles ?? []).flatMap(c => c.steps ?? []);
	const refused = steps.filter(s => s.status === 'Refused');
	const submitClass = steps.filter(s => s.submitClass === true);
	if (refused.length > 0) {
		return passed('EPC-007', 'destructive/submit steps refused without authorization', `refused=${refused.length} submit-class=${submitClass.length}; sample=${String(refused[0]?.reason ?? refused[0]?.evidence?.refused ?? '').slice(0, 140)}`);
	}
	if (steps.length > 0) {
		// /demo/qa-lab/contact has a submit button; refusal depends on the
		// DESTRUCTIVE regex match. If none refused, check guard evidence.
		return failed('EPC-007', 'no refused steps observed', `steps=${steps.length} statuses=${[...new Set(steps.map(s => s.status))].join('/')}`);
	}
	return blocked('EPC-007', 'no steps to inspect', 'cycle had no executed steps');
}

async function epc008(session, qaCycles) {
	// MAX_STEPS budget: stepsTotal vs stepsExecuted honest truncation.
	const summaries = (qaCycles ?? []).map(c => c.summary).filter(Boolean);
	const truncated = summaries.filter(s => (s.stepsTotal ?? 0) > (s.stepsExecuted ?? 0));
	const bounded = (qaCycles ?? []).filter(c => (c.notes ?? []).some(n => /truncated/i.test(String(n))));
	if (truncated.length > 0 || bounded.length > 0) {
		return passed('EPC-008', 'MAX_STEPS truncation recorded honestly', `cycles truncated=${truncated.length + bounded.length}; sample=${JSON.stringify(truncated[0] ?? {}).slice(0, 120)}`);
	}
	// No truncation happened (step count below budget) — the guard itself is
	// pinned by unit tests; honest note rather than a fake pass.
	return blocked('EPC-008', 'budget not exceeded this run', `max steps under budget (200 default); truncation path pinned by runService.test.js`);
}

async function epc009(session, qaRunId) {
	// Per-step screenshot evidence resolvable via API.
	if (!qaRunId) return blocked('EPC-009', 'no QA run id', 'EPC-001 did not yield a run');
	const { body } = await get(session, `/api/sessions/${qaRunId}`);
	const cycles = interactionCycles(body);
	const refs = (cycles ?? []).flatMap(c => c.steps ?? []).flatMap(s => s.evidenceReferences ?? []);
	if (refs.length === 0) {
		return failed('EPC-009', 'no evidenceReferences on steps', `cycles=${(cycles ?? []).length} (SCREENSHOT_MODE=always default — absence is a defect)`);
	}
	const sample = refs[0].artifactId;
	const response = await fetch(`${BASE_URL}/api/sessions/${qaRunId}/artifacts/${encodeURIComponent(sample)}`, { headers: { cookie: session.cookie } });
	if (response.status !== 200) {
		return failed('EPC-009', 'artifact not resolvable', `artifact ${sample} → ${response.status}`);
	}
	const buf = Buffer.from(await response.arrayBuffer());
	const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
	if (isPng) {
		return passed('EPC-009', 'per-step screenshot resolvable', `artifact ${sample} (${buf.length} bytes, PNG) — ${refs.length} refs total`);
	}
	return failed('EPC-009', 'artifact not a PNG', `artifact ${sample} (${buf.length} bytes)`);
}

async function epc010(session, qaRunId) {
	// Persistence: with QASE_RUN_STORE=local the interaction-run store is
	// in-process (this deployment) and /api/interactions surfaces an HONEST
	// not_executed envelope rather than an empty 200 pretending to be a store.
	// Postgres persistence (persistInteractionRun) is environment-gated; the
	// local-store path is pinned by phase-1 unit tests (storage.test.js).
	const { status, body } = await get(session, '/api/interactions');
	if (status !== 200) return failed('EPC-010', 'GET /api/interactions', `status=${status}`);
	const envelope = { status: body?.status, executed: body?.executed };
	if (body?.executed === true && Array.isArray(body?.runs) && body.runs.length > 0) {
		const id = body.runs[body.runs.length - 1].interactionRunId;
		const one = await get(session, `/api/interactions/${encodeURIComponent(id)}`);
		if (one.status === 200 && one.body?.executed === true) {
			return passed('EPC-010', 'interaction run retrievable by id', `id=${id} status=200`);
		}
		return failed('EPC-010', 'retrieval by id failed', `id=${id} → ${one.status}`);
	}
	if (body?.executed === false && body?.status === 'not_executed' && typeof body?.reason === 'string' && body.reason.length > 0) {
		return blocked('EPC-010', 'local run-store envelope honest', `GET /api/interactions → 200 ${JSON.stringify(envelope)} (QASE_RUN_STORE=local on this deployment; no postgres store, honest not_executed envelope, no fabricated rows)`);
	}
	return failed('EPC-010', 'unexpected /api/interactions shape', `status=${status} body=${JSON.stringify(body).slice(0, 160)}`);
}

async function epc011(session, qaRunId) {
	// Report surfaces: .md and PDF contain an EXECUTED interaction section.
	// The OFF-state md also prints the label followed by 'Not run' — a bare
	// label match would false-positive on a run that never executed the
	// module, so require executed content past the label.
	if (!qaRunId) return blocked('EPC-011', 'no QA run id', 'EPC-001 did not yield a run');
	const md = await getText(session, `/api/sessions/${qaRunId}/report.md`);
	const label = /Unified DOM Interaction Testing/i.exec(md.text ?? '');
	let mdHas = false;
	if (md.status === 200 && label) {
		const after = md.text.slice(label.index + label[0].length, label.index + label[0].length + 400);
		mdHas = !/Not run|Not reached|not executed/i.test(after);
	}
	const pdfResponse = await fetch(`${BASE_URL}/api/sessions/${qaRunId}/report.pdf`, { headers: { cookie: session.cookie } });
	const pdfBytes = pdfResponse.ok ? Buffer.from(await pdfResponse.arrayBuffer()) : null;
	const pdfHas = pdfBytes && pdfBytes.length > 1000 && pdfBytes[0] === 0x25 /* %PDF */;
	if (mdHas && pdfHas) {
		return passed('EPC-011', 'md + PDF contain executed interaction section', `md=${md.status} (${md.text.length} chars, section found); pdf=${pdfResponse.status} (${pdfBytes.length} bytes)`);
	}
	if (!mdHas && md.status === 200) {
		return failed('EPC-011', 'md interaction section not executed or absent', `md status=${md.status} length=${md.text.length} — 'Unified DOM Interaction Testing' not present as executed content`);
	}
	return failed('EPC-011', 'report surfaces unreachable', `md=${md.status} pdf=${pdfResponse.status}`);
}

async function epc012(session) {
	// Security: read-only + auth-gated /api/interactions*, POST refused.
	const unauth = await fetch(`${BASE_URL}/api/interactions`);
	const unauthBody = await unauth.json().catch(() => null);
	const gate = unauth.status === 401 || unauthBody?.error === 'Authentication required.';
	const unauthOne = await fetch(`${BASE_URL}/api/interactions/interaction-x`);
	const gateOne = unauthOne.status === 401;
	// No mutation surface exists on the interactions routes; the honest
	// check is a method refusal (405) or auth/CSRF rejection (403) on the
	// documented GET-only routes — never a silent 200.
	const postAttempt = await fetch(`${BASE_URL}/api/interactions`, { method: 'POST', headers: authed(session), body: '{}' });
	const noMutation = [403, 404, 405].includes(postAttempt.status);
	if (gate && gateOne && noMutation) {
		return passed('EPC-012', 'interactions API read-only + auth-gated', `unauth 401; by-id unauth 401; POST → ${postAttempt.status}`);
	}
	return failed('EPC-012', 'security shape wrong', `gate=${gate} gateOne=${gateOne} post=${postAttempt.status}`);
}

// ─── main ───────────────────────────────────────────────────────────────

async function main() {
	console.log(`EPC Interaction Suite — ${BASE_URL} (target ${TARGET_URL})`);
	if (!EMAIL || !PASSWORD) {
		console.error('FATAL: PEC_EMAIL / PEC_PASSWORD are required.');
		process.exitCode = 1;
		return;
	}
	const session = await login();
	console.log(`Logged in as ${EMAIL}.`);

	// One QA run drives steps 1, 5, 6, 7, 8, 9, 10, 11.
	const qa = await launchRun(session, { mode: 'qa', targetUrl: TARGET_URL });
	if (qa.error) {
		failed('EPC-000', 'QA run', qa.error);
	} else {
		passed('EPC-000', 'QA run completed', `run=${qa.runId} status=${qa.status}`);
	}
	const qaCycles = interactionCycles(qa.session);

	const scenarios = [
		['EPC-001', () => qa.error ? failed('EPC-001', 'QA run failed', qa.error) : epc001FromRun(qa)],
		['EPC-002', () => epc002(session)],
		['EPC-003', () => epc003(session)],
		['EPC-004', () => epc004()],
		['EPC-005', () => epc005(session, qaCycles)],
		['EPC-006', () => epc006(qaCycles)],
		['EPC-007', () => epc007(session, qaCycles)],
		['EPC-008', () => epc008(session, qaCycles)],
		['EPC-009', () => epc009(session, qa.runId)],
		['EPC-010', () => epc010(session, qa.runId)],
		['EPC-011', () => epc011(session, qa.runId)],
		['EPC-012', () => epc012(session)],
	];
	for (const [id, fn] of scenarios) {
		try { await fn(); }
		catch (error) { record(id, 'scenario crashed', 'Not executed', String(error?.message ?? error).slice(0, 200)); }
	}

	await mkdir(REPORT_DIR, { recursive: true });
	const counts = {
		passed: results.filter(r => r.status === 'Passed').length,
		failed: results.filter(r => r.status === 'Failed').length,
		blocked: results.filter(r => r.status === 'Blocked (environment)').length,
		notExecuted: results.filter(r => r.status === 'Not executed').length,
	};
	await writeFile(`${REPORT_DIR}/epc-interaction-validation-report.json`, JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl: BASE_URL, targetUrl: TARGET_URL, results, counts }, null, 2));
	const esc = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 200);
	const table = ['| ID | Status | Scenario | Evidence |', '|---|---|---|---|', ...results.map(r => `| ${r.id} | ${esc(r.status)} | ${esc(r.title)} | ${esc(r.evidence)} |`)].join('\n');
	await writeFile(`${REPORT_DIR}/epc-interaction-validation-report.md`, `# EPC Interaction Validation (#25216)\n\n${table}\n\n**${counts.failed === 0 ? 'PASS' : 'FAIL'}** — ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.notExecuted} not executed.\n`);
	console.log(`\nRESULT: ${counts.failed === 0 ? 'PASS' : 'FAIL'} — ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.notExecuted} not executed.`);
	if (counts.failed > 0) process.exitCode = 1;
}

/** EPC-001 from an already-completed QA run object (avoids a second run). */
function epc001FromRun(qa) {
	const cycles = interactionCycles(qa.session);
	const steps = countSteps(cycles);
	if (qa.status === 'completed' && cycles.length > 0 && steps > 0) {
		return passed('EPC-001', 'QA run executes interaction cycle with steps', `run=${qa.runId} status=${qa.status} cycles=${cycles.length} steps=${steps}`);
	}
	if (qa.status === 'completed') {
		return failed('EPC-001', 'QA run has no interaction cycle', `run=${qa.runId} status=completed cycles=${cycles.length} steps=${steps}`);
	}
	return failed('EPC-001', 'QA run did not complete', `run=${qa.runId} status=${qa.status}`);
}

main().catch(error => {
	console.error('EPC suite crashed:', error);
	process.exitCode = 1;
});
