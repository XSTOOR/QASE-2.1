#!/usr/bin/env node
/**
 * PROMPT B Phase 6 (#25020/#25215) — one-command FULL execution of the Edge
 * DOM E2E validation engine against the REAL installed Microsoft Edge.
 *
 * Runs the complete suite (85 scenario rows, all 14 phases incl. the
 * real-Edge orchestration checks E2E-ORC-002/003), writes the raw result
 * JSON and the consolidated report to /workspace/docs/edge-e2e/data/, and
 * prints an honest status summary (counts per status — no success %).
 *
 * Usage: QASE_BROWSER_TESTS=1 node edge-e2e-full.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const here = process.cwd();
const outDir = join(here, '..', 'docs', 'edge-e2e', 'data');
mkdirSync(outDir, { recursive: true });

const { runEdgeE2eValidationSuite } = await import('./edgeE2eValidation/runner.js');
const { E2E_SCENARIO_ROWS } = await import('./edgeE2eValidation/registry.js');
const { buildE2eValidationReport, classifyProductionReadiness } = await import('./edgeE2eValidation/report.js');

console.log(`[edge-e2e-full] starting full suite: ${E2E_SCENARIO_ROWS.length} scenario rows, gate QASE_BROWSER_TESTS=${process.env.QASE_BROWSER_TESTS ?? '(unset)'}`);
const t = Date.now();
let result;
try {
result = await runEdgeE2eValidationSuite({ env: process.env, log: (m) => console.log(`[edge-e2e-full] ${m}`) });
} catch (error) {
console.error(`[edge-e2e-full] SUITE CRASHED: ${error?.stack ?? error}`);
process.exitCode = 1;
}

if (!result) process.exit(process.exitCode ?? 1);

// ── Real-Edge orchestration checks (E2E-ORC-002/003) — now executed by the
// runner itself; this fallback only fills any row the runner left unrecorded
// (e.g. module load failure).
try {
	const { startScenarioPages } = await import('./edgeE2eValidation/scenarioPages.js');
	const { checkWiredModuleServicesRealEdge, checkRealOrchestratedRun } = await import('./edgeE2eValidation/checks/orchestrationRealEdge.js');
	const pages = await startScenarioPages();
	const targetUrl = pages.baseUrl + '/normal';
	const byId = Object.fromEntries(result.scenarios.map(s => [s.id, s]));
	for (const [id, fn] of [
		['E2E-ORC-002', checkWiredModuleServicesRealEdge],
		['E2E-ORC-003', checkRealOrchestratedRun],
	]) {
		const row = byId[id];
		if (!row || row.evidence) continue; // already recorded by the runner
		const t0 = Date.now();
		try {
			const out = await fn({ targetUrl });
			Object.assign(row, out, { durationMs: Date.now() - t0 });
		} catch (error) {
			row.status = 'Error';
			row.reason = String(error?.message ?? error).slice(0, 400);
			row.evidence = null;
		}
	}
	await pages.close().catch(() => {});
} catch (error) {
	console.error(`[edge-e2e-full] real-Edge orchestration checks could not run: ${error?.message ?? error}`);
}

// Recount after any ORC-002/003 updates.
const counts = {};
for (const s of result.scenarios) counts[s.status] = (counts[s.status] ?? 0) + 1;
result.counts = counts;
result.finishedAt = new Date().toISOString();
result.durationMs = Date.now() - t;

const report = buildE2eValidationReport(result);
const readiness = classifyProductionReadiness(report);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

writeFileSync(join(outDir, `run-${stamp}.json`), JSON.stringify(result, null, 2));
writeFileSync(join(outDir, 'latest-run.json'), JSON.stringify(result, null, 2));
writeFileSync(join(outDir, 'latest-report.json'), JSON.stringify(report, null, 2));
writeFileSync(join(outDir, 'latest-readiness.json'), JSON.stringify(readiness, null, 2));

console.log('──[ Edge E2E full-run result ]──');
console.log(`durationMs: ${result.durationMs}`);
console.log(`scenarios:  ${result.scenarios.length}/${E2E_SCENARIO_ROWS.length}`);
console.log('counts per status (no success % by design):');
for (const [status, n] of Object.entries(result.counts).sort()) console.log(`  ${status.padEnd(20)} ${n}`);
console.log('browser:');
console.log(`  userAgent: ${result.browser.userAgent ?? '(none)'}`);
console.log(`  executablePath: ${result.browser.registryEntry?.executablePath ?? '(none)'}`);
console.log('phase validation statuses:');
for (const p of report.phases) {
if (p.totalChecks === 0) continue;
console.log(`  ${p.phaseId} ${String(p.phaseName).padEnd(42)} ${p.validationStatus.padEnd(38)} ${p.passedChecks}/${p.totalChecks} passed`);
}
const failed = result.scenarios.filter(s => ['Failed', 'Error', 'Timed Out'].includes(s.status));
console.log(`failed/error scenarios: ${failed.length}`);
for (const f of failed) console.log(`  ${f.id} ${f.status}: ${String(f.reason ?? '').slice(0, 160)}`);
const inconclusive = result.scenarios.filter(s => s.status === 'Inconclusive');
if (inconclusive.length) {
console.log(`inconclusive scenarios: ${inconclusive.length}`);
for (const s of inconclusive) console.log(`  ${s.id}: ${String(s.reason ?? '').slice(0, 160)}`);
}
console.log('readiness:', JSON.stringify(readiness, null, 2));
console.log(`[edge-e2e-full] outputs: docs/edge-e2e/data/{latest-run,latest-report,latest-readiness}.json + run-${stamp}.json`);
