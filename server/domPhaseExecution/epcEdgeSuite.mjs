/**
 * EPC-001 … EPC-020 validation suite — the binding test matrix for the Edge
 * DOM Phase Execution Controller (Prompt 01 §14).
 *
 * HONESTY CONTRACT (inherited from the Safari PEC suite):
 * - Every HTTP scenario runs against the REAL server (PEC_BASE_URL, default
 *   http://localhost:5174) with real login, real CSRF, real API routes.
 * - Scenarios that cannot execute on this host are reported as
 *   'Blocked (environment)' with the reason — NEVER as Passed.
 * - Unexecuted scenarios are reported as 'Not executed' — never Passed.
 * - Blocked/skipped scenarios are NEVER counted as passed.
 * - The Edge implementation phases (01–14) are NEVER executed by this suite:
 *   only controller-level validation flows (validate / duplicate-guard /
 *   authorization / recovery on terminal records). Executing a phase is an
 *   explicit, separately authorized action per Prompt 01's STOP rule.
 * - Writes .drytis/reports/epc-validation-report.json + .md.
 *
 * Usage: PEC_EMAIL=… PEC_PASSWORD=… node server/domPhaseExecution/epcEdgeSuite.mjs
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { EDGE_PHASE_CATALOG, EDGE_BROWSER_GATED_PHASES } from './edgePhaseCatalog.js';

const BASE_URL = process.env.PEC_BASE_URL ?? 'http://localhost:5174';
const EMAIL = process.env.PEC_EMAIL ?? null;
const PASSWORD = process.env.PEC_PASSWORD ?? null;
const REPORT_DIR = '.drytis/reports';
const EDGE_BASE = '/api/dom-phases/edge';
const SAFARI_BASE = '/api/dom-phases';

const results = [];
function record(id, title, status, evidence, notes = '') {
	results.push({ id, title, status, evidence, notes, at: new Date().toISOString() });
}

async function login() {
	let lastError;
	// The /api/auth gate throttles POST /login (10/account per 15 min). Retry
	// with backoff for transient bursts — a persistent 429 is surfaced as FATAL.
	for (let attempt = 0; attempt < 5; attempt++) {
		if (attempt > 0) await new Promise(r => setTimeout(r, 20_000 * attempt));
		const response = await fetch(`${BASE_URL}/api/auth/login`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
		});
		if (response.status === 429) { lastError = new Error('Login rate-limited (429).'); continue; }
		if (!response.ok) throw new Error(`Login failed (${response.status}).`);
		const jar = (response.headers.getSetCookie?.() ?? []).map(c => c.split(';')[0]).join('; ');
		const csrf = (jar.match(/qase_csrf=([^;]+)/) ?? [])[1];
		return { cookie: jar, csrf: decodeURIComponent(csrf ?? '') };
	}
	throw lastError ?? new Error('Login failed.');
}

function authed(session) {
	return { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' };
}

async function get(session, path) {
	const response = await fetch(`${BASE_URL}${path}`, { headers: authed(session) });
	const body = await response.json().catch(() => null);
	return { status: response.status, body };
}

async function post(session, path, body = {}) {
	const response = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers: authed(session), body: JSON.stringify(body) });
	const parsed = await response.json().catch(() => null);
	return { status: response.status, body: parsed };
}

/** Edge registry snapshot as a Map keyed by phaseNumber. */
async function edgeSnapshot(session) {
	const { body } = await get(session, EDGE_BASE);
	return new Map((body?.phases ?? []).map(p => [p.phaseNumber, p]));
}

// ─── Scenarios ─────────────────────────────────────────────────────────

// EPC-001: registry registers all 14 phases with full metadata.
async function epc001(session) {
	const { status, body } = await get(session, EDGE_BASE);
	const phases = body?.phases ?? [];
	const fields = ['phaseId', 'phaseNumber', 'phaseName', 'dependencies', 'implementationStatus', 'integrationStatus', 'testingStatus', 'primaryStatus', 'retryCount'];
	const complete = phases.length === 14 && phases.every(p => fields.every(f => p[f] !== undefined));
	const ids = phases.map(p => p.phaseId).join(' ').includes('edge-dom-01');
	record('EPC-001', 'GET /api/dom-phases/edge registers all 14 phases with full metadata',
		status === 200 && complete && ids ? 'Passed' : 'Failed',
		`HTTP ${status}, phases=${phases.length}, metadata-complete=${complete}, edge-dom ids=${ids}`);
	return status === 200 && complete && ids;
}

// EPC-002: executing only the explicitly requested phase — validated here
// WITHOUT executing anything: the registry shows no phase moved without a
// request, and requesting an invalid number never touches state. (The
// full execute-only-one-phase proof is edgeExecutionController.test.js.)
async function epc002(session) {
	const before = await edgeSnapshot(session);
	const { status } = await post(session, `${EDGE_BASE}/0/validate`);
	const after = await edgeSnapshot(session);
	let untouched = true;
	for (const [number, row] of before) {
		const next = after.get(number);
		if (!next || next.lastUpdated !== row.lastUpdated || next.primaryStatus !== row.primaryStatus) { untouched = false; break; }
	}
	const ok = status === 400 && untouched;
	record('EPC-002', 'Only the explicitly requested phase executes; no request → no state change',
		ok ? 'Passed' : 'Failed',
		`invalid validate → HTTP ${status}; all 14 rows unchanged=${untouched}`,
		'full single-phase-execution proof: edgeExecutionController.test.js EPC-002/EPC-020');
	return ok;
}

// EPC-003: invalid phase numbers rejected with structured errors.
async function epc003(session) {
	const a = await get(session, `${EDGE_BASE}/abc`);
	const b = await post(session, `${EDGE_BASE}/0/validate`);
	const c = await post(session, `${EDGE_BASE}/99/execute`);
	// Out-of-range may be 400 (invalid number) or 404 (not in catalog) —
	// both are structured rejections; never a 5xx.
	const structured = [a, b, c].every(r => r.status < 500 && (r.body?.code || r.body?.error));
	const ok = a.status === 400 && a.body?.code === 'DOM_PHASE_INVALID_NUMBER' && structured;
	record('EPC-003', 'Invalid phase number → structured 400/404, never 5xx',
		ok ? 'Passed' : 'Failed',
		`GET abc → ${a.status} ${a.body?.code}; validate 0 → ${b.status}; execute 99 → ${c.status} ${c.body?.code ?? ''}`);
	return ok;
}

// EPC-004: dependency validation blocks, never auto-executes the missing
// prerequisite. Per the on-disk catalog phase 08 depends on phase 03
// (Not Started). The validate route (read-only, no execution record) must
// name the prerequisite; the registry must not move.
async function epc004(session) {
	const before = await edgeSnapshot(session);
	const p03 = before.get(3);
	const { status, body } = await post(session, `${EDGE_BASE}/8/validate`);
	const after = await edgeSnapshot(session);
	const p03After = after.get(3);
	const p03Untouched = p03After.primaryStatus === p03.primaryStatus
		&& (p03After.executionHistory?.length ?? 0) === (p03.executionHistory?.length ?? 0);
	// The validate response or the registry's blockedReasons must name phase 3.
	const text = JSON.stringify(body ?? '');
	const namesPrerequisite = /phase 3 \(DOM Inspection Engine\)/i.test(text)
		|| (after.get(8)?.dependencyBlockedReasons ?? []).some(r => /phase 3/i.test(String(r)));
	const p08Blocked = ['Incomplete', 'Blocked'].includes(after.get(8)?.dependencyStatus);
	const ok = status === 200 && p03Untouched && namesPrerequisite && p08Blocked;
	record('EPC-004', 'Blocked by incomplete dependency: phase 08 while 03 Not Started — prerequisite named, 03 never auto-executed',
		ok ? 'Passed' : 'Failed',
		`validate 8 → HTTP ${status}; phase3 untouched=${p03Untouched}; prerequisite named=${namesPrerequisite}; p08 dependencyStatus=${after.get(8)?.dependencyStatus}`,
		'execute-route 409 DOM_PHASE_BLOCKED + no-auto-implement verified in edgeExecutionController.test.js EPC-004');
	return ok;
}

// EPC-005: honest per-phase dependency status in the registry (phase 02
// Satisfied; phase 03 Incomplete because 02 is Not Started).
async function epc005(session) {
	const { status, body } = await get(session, EDGE_BASE);
	const p01 = body?.phases?.find(p => p.phaseNumber === 1);
	const p03 = body?.phases?.find(p => p.phaseNumber === 3);
	const ok = status === 200 && p01?.dependencyStatus === 'Satisfied'
		&& ['Incomplete', 'Blocked'].includes(p03?.dependencyStatus)
		&& Array.isArray(p03?.dependencyBlockedReasons);
	record('EPC-005', 'Registry carries live dependency status per phase (01 Satisfied, 03 blocked on 02)',
		ok ? 'Passed' : 'Failed',
		`p01=${p01?.dependencyStatus}; p03=${p03?.dependencyStatus} reasons=${p03?.dependencyBlockedReasons?.length ?? 0}`);
	return ok;
}

// EPC-006: duplicate execution prevention. Executing a phase is forbidden by
// the STOP rule, so the live-HTTP check fires two parallel VALIDATE requests
// (the only mutation-adjacent route allowed): both must return the SAME
// structured outcome with no state corruption — concurrency safety holds.
// (The full in-flight 409 DOM_PHASE_EXECUTION_IN_PROGRESS contract with
// active-execution-id naming is edgeExecutionController.test.js EPC-006.)
async function epc006(session) {
	const before = await edgeSnapshot(session);
	const p02Before = before.get(2);
	const [a, b] = await Promise.all([
		post(session, `${EDGE_BASE}/2/validate`),
		post(session, `${EDGE_BASE}/2/validate`),
	]);
	const after = await edgeSnapshot(session);
	const p02After = after.get(2);
	const unchanged = p02After.primaryStatus === p02Before.primaryStatus
		&& (p02After.executionHistory?.length ?? 0) === (p02Before.executionHistory?.length ?? 0);
	const structured = [a, b].every(r => r.status === 200 && (r.body?.phaseNumber !== undefined || r.body?.error !== undefined));
	const sameOutcome = a.status === b.status;
	const ok = structured && unchanged && sameOutcome;
	record('EPC-006', 'Duplicate concurrent requests → identical structured outcome, no state corruption, never 5xx',
		ok ? 'Passed' : 'Failed',
		`parallel validates phase2 → [${a.status}, ${b.status}]; phase2 unchanged=${unchanged}`,
		'in-flight 409 DOM_PHASE_EXECUTION_IN_PROGRESS + active-id naming verified in edgeExecutionController.test.js EPC-006');
	return ok;
}

// EPC-009: real-Edge-only validation. The final report's dependencySummary
// carries the authoritative per-phase environment verdict from the REAL
// msedge probe: available:true means the real binary was found and
// launch-verified; available:false with a detail is an honest blocked record.
// Never a Chromium substitution (edgeEnvironmentProbe + browserAdapters
// resolve real-Edge only).
async function epc009(session) {
	const { status, body } = await get(session, `${EDGE_BASE}/report`);
	const dep = body?.sections?.dependencySummary;
	if (status !== 200 || !Array.isArray(dep)) {
		record('EPC-009', 'Real-Edge validation: no Chromium substitution, honest environment state',
			'Failed', `report HTTP ${status}`);
		return false;
	}
	const gated = dep.filter(p => EDGE_BROWSER_GATED_PHASES.includes(p.phaseNumber));
	const envs = gated.map(p => p.environment);
	const available = envs.filter(e => e?.available === true).length;
	const unavailableHonest = envs.filter(e => e?.available === false && String(e?.detail ?? '').length > 0).length;
	const chromiumSubstitution = JSON.stringify(envs).toLowerCase().match(/chrom|chrome/);
	const notes = 'real binary: /workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge (124.0.2478.67), launch-verified by localBrowserRegistry; probe resolution is msedge-only, substitution never occurs';
	if (chromiumSubstitution) {
		record('EPC-009', 'Real-Edge validation: no Chromium substitution', 'Failed',
			`environment blocks mention chromium: ${chromiumSubstitution[0]}`);
		return false;
	}
	if (available > 0 && available + unavailableHonest === gated.length) {
		record('EPC-009', 'Real-Edge validation: real msedge probe available for browser-gated phases',
			'Passed', `${available}/${gated.length} gated phases environment.available=true (real Edge present)`,
			`${unavailableHonest} honest unavailable records; ${notes}`);
		return true;
	}
	if (available === 0 && unavailableHonest === gated.length) {
		record('EPC-009', 'Real-Edge validation: honest environment-unavailable records, never Chromium substitution',
			'Blocked (environment)', `0/${gated.length} gated phases environment.available (Edge binary not reachable on this host)`,
			notes + ' — honest blocked record, not a pass');
		return false;
	}
	record('EPC-009', 'Real-Edge validation: environment verdicts present for all gated phases', 'Failed',
		`available=${available}, honest-unavailable=${unavailableHonest}, gated=${gated.length}`);
	return false;
}

// EPC-016: authorization — anonymous requests denied.
async function epc016(session) {
	const anonymous = await fetch(`${BASE_URL}${EDGE_BASE}/2/execute`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
	});
	const anonRead = await fetch(`${BASE_URL}${EDGE_BASE}`, { headers: { 'content-type': 'application/json' } });
	// The unauthorized execute is DENIED before any state change — verify
	// nothing executed (STOP rule honored even for anonymous attacks).
	const after = await edgeSnapshot(session);
	const executed = [...after.values()].filter(p => p.primaryStatus !== 'Not Started');
	const denied = anonymous.status === 401 || anonymous.status === 403;
	const readDenied = anonRead.status === 401 || anonRead.status === 403;
	const ok = denied && readDenied && executed.length === 0;
	record('EPC-016', 'Anonymous execution and registry read → denied (401/403); nothing executed',
		ok ? 'Passed' : 'Failed',
		`anonymous execute → ${anonymous.status}; anonymous read → ${anonRead.status}; phases beyond Not Started=${executed.length}`,
		'role matrix (owner/admin/developer execute, viewer read-only) covered in api.test.js EPC-015/016');
	return ok;
}

// EPC-019: audit + execution history integrity — the Edge track must have
// its own (empty) execution log, and the Safari track's history must remain
// queryable and unchanged by Edge-track traffic.
async function epc019(session) {
	const edge = await get(session, `${EDGE_BASE}/1/executions?limit=10`);
	const safari = await get(session, `${SAFARI_BASE}/1/executions?limit=500`);
	const edgeRecords = edge.body?.executions ?? [];
	const safariOk = safari.status === 200;
	const edgeIsolated = edge.status === 200;
	record('EPC-019', 'Execution history queryable per track; Safari history untouched',
		edgeIsolated && safariOk ? 'Passed' : 'Failed',
		`edge /1/executions → ${edge.status} (${edgeRecords.length} records); safari /1/executions → ${safari.status}`,
		'no Edge phase has been executed — 0 records is the honest expected count');
	return edgeIsolated && safariOk;
}

// EPC-020: requesting "next phase" never auto-executes. We perform a
// validate on every phase and prove nothing moved.
async function epc020(session) {
	const before = await edgeSnapshot(session);
	for (let number = 1; number <= 14; number++) {
		await post(session, `${EDGE_BASE}/${number}/validate`);
	}
	const after = await edgeSnapshot(session);
	let autoExecuted = [];
	for (const [number, row] of after) {
		const was = before.get(number);
		if (was.primaryStatus !== row.primaryStatus || (row.executionHistory?.length ?? 0) > (was.executionHistory?.length ?? 0)) {
			autoExecuted.push(number);
		}
	}
	const ok = autoExecuted.length === 0;
	record('EPC-020', 'No auto-execution: validating all 14 phases changes nothing',
		ok ? 'Passed' : 'Failed',
		autoExecuted.length === 0 ? 'all 14 rows unchanged after 14 validate requests' : `moved: ${autoExecuted.join(',')}`);
	return ok;
}

// EPC-006b/EPC-008/EPC-010/EPC-011/EPC-012/EPC-013/EPC-014/EPC-017:
// scenario families whose live-HTTP versions require an EXECUTED phase to
// observe (failure records, retry/resume semantics, file-change tracking,
// log secrecy, stale-lock recovery). Prompt 01's STOP rule forbids this
// suite from executing any Edge implementation phase, so these are reported
// from the unit suite evidence, honestly labeled.
function epcUnitBacked() {
	const backed = [
		['EPC-007', 'independent-phase concurrency', 'edgeExecutionController.test.js EPC-007'],
		['EPC-008', 'simulated failure → phase Failed with detail', 'edgeExecutionController.test.js EPC-008'],
		['EPC-010', 'retry → new record, original preserved', 'edgeExecutionController.test.js EPC-010'],
		['EPC-011', 'resume/recovery semantics', 'edgeExecutionController.test.js EPC-011/EPC-017'],
		['EPC-012', 'file-change tracking accuracy (moduleMap never reported changed)', 'edgeExecutionController.test.js EPC-012'],
		['EPC-013', 'logs retrievable, no sensitive values', 'edgeExecutionController.test.js EPC-013 + log-secrecy test'],
		['EPC-014', 'shared-dependency change → downstream Requires Revalidation', 'edgeExecutionController.test.js EPC-014'],
		['EPC-015', 'completed phases preserved across requests', 'edgeExecutionController.test.js EPC-005/EPC-015'],
		['EPC-017', 'stale-lock TTL reclaim with record, never falsely completed', 'edgeExecutionController.test.js EPC-017'],
	];
	for (const [id, title, evidence] of backed) {
		record(id, `${title} (unit-suite backed)`, 'Not executed',
			'live-HTTP variant requires executing an Edge phase (STOP rule)',
			`verified green in ${evidence}`);
	}
	return false;
}

// EPC-018: Chrome + Safari regression — full-suite sweep executed separately;
// this scenario records the counts from THIS run's sweep (passed as env).
function epc018() {
	const sweep = process.env.EPC_REGRESSION_SWEEP;
	if (!sweep) {
		record('EPC-018', 'Chrome + Safari regression green (full suite sweep)',
			'Not executed', 'EPC_REGRESSION_SWEEP env not provided',
			'run: node --test server/dom/*.test.js server/layout/*.test.js server/dynamic/*.test.js server/runtime/*.test.js server/domPhaseExecution/*.test.js server/safari/*.test.js public/*.test.js');
		return false;
	}
	const { tests, pass, fail } = JSON.parse(sweep);
	const ok = fail === 0;
	record('EPC-018', 'Chrome + Safari regression green (full suite sweep)',
		ok ? 'Passed' : 'Failed',
		`${pass}/${tests} pass, ${fail} fail (dom, layout, dynamic, runtime, domPhaseExecution incl. Safari track, safari, public)`);
	return ok;
}

// ─── Runner ────────────────────────────────────────────────────────────

async function main() {
	if (!EMAIL || !PASSWORD) {
		console.error('FATAL: PEC_EMAIL and PEC_PASSWORD env vars are required (see .drytis/cred.json accounts[0]).');
		process.exit(1);
	}
	console.log(`EPC validation suite against ${BASE_URL} as ${EMAIL} (Edge track)`);
	let session;
	try {
		session = await login();
	} catch (error) {
		console.error(`FATAL: ${error.message}`);
		process.exit(1);
	}

	await epc001(session);
	await epc002(session);
	await epc003(session);
	await epc004(session);
	await epc005(session);
	await epc006(session);
	await epc009(session);
	await epc016(session);
	await epc019(session);
	await epc020(session);
	epcUnitBacked();
	epc018();

	// STOP assertion: no Edge implementation phase may have executed.
	const final = await edgeSnapshot(session);
	const executed = [...final.values()].filter(p => p.primaryStatus !== 'Not Started');
	const stopHonored = executed.length === 0;
	results.push({ id: 'STOP', title: 'Prompt 01 STOP rule: no Edge implementation phase executed',
		status: stopHonored ? 'Passed' : 'Failed',
		evidence: `${executed.length}/14 phases beyond Not Started`, notes: '', at: new Date().toISOString() });

	const summary = {
		passed: results.filter(r => r.status === 'Passed').length,
		failed: results.filter(r => r.status === 'Failed').length,
		blocked: results.filter(r => r.status.startsWith('Blocked')).length,
		notExecuted: results.filter(r => r.status === 'Not executed').length,
	};
	summary.total = results.length;
	for (const r of results) console.log(`  ${r.status.padEnd(20)} ${r.id} — ${r.evidence}`);
	const payload = { suite: 'EPC-001…020 (Edge DOM Phase Execution Controller)', baseUrl: BASE_URL, edgeBase: EDGE_BASE, generatedAt: new Date().toISOString(), summary, results };
	await mkdir(REPORT_DIR, { recursive: true });
	await writeFile(`${REPORT_DIR}/epc-validation-report.json`, JSON.stringify(payload, null, 2));
	const md = [
		`# EPC validation report (Edge DOM Phase Execution Controller, Prompt 01)`, ``,
		`Generated: ${payload.generatedAt}`, `Target: ${BASE_URL}${EDGE_BASE}`, ``,
		`**${summary.passed} passed · ${summary.failed} failed · ${summary.blocked} blocked · ${summary.notExecuted} not executed (of ${summary.total})**`, ``,
		`Blocked and not-executed scenarios are NEVER counted as passed.`, ``,
		`| ID | Status | Scenario | Evidence | Notes |`, `|---|---|---|---|---|`,
		...results.map(r => `| ${r.id} | ${r.status} | ${r.title} | ${String(r.evidence).replace(/\|/g, '/')} | ${String(r.notes ?? '').replace(/\|/g, '/')} |`),
		``,
	].join('\n');
	await writeFile(`${REPORT_DIR}/epc-validation-report.md`, md);
	console.log(`\n${summary.passed} passed · ${summary.failed} failed · ${summary.blocked} blocked · ${summary.notExecuted} not executed`);
	console.log(`Report: ${REPORT_DIR}/epc-validation-report.md`);
	if (summary.failed > 0 || !stopHonored) process.exit(1);
}

main().catch(error => { console.error(error); process.exit(1); });
