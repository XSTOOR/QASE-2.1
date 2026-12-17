#!/usr/bin/env node
/**
 * PHASE 14 · P14-3 (#25130) — Edge deployment compatibility report generator.
 *
 * `node scripts/edge-compatibility-report.mjs` — runs the real validation
 * (server/edge/deploymentCompatibility.js) against THIS host and writes:
 *   - docs/edge-deployment/compatibility-report.md   (human report)
 *   - .drytis/reports/edge-compatibility.json        (machine record)
 *
 * The report is a RECORDING: every value written is measured on this host or
 * an honest null-with-reason. No thresholds, no hardcoded versions, no
 * claimed compatibility when Edge is absent. Exit code 0 always (the report
 * carries the honest status); use the JSON for gating decisions.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const { validateEdgeDeploymentCompatibility } = await import('../server/edge/deploymentCompatibility.js');

const report = await validateEdgeDeploymentCompatibility({ env: process.env });

// ── Machine record ─────────────────────────────────────────────────────────
const reportDir = join(ROOT, '.drytis/reports');
mkdirSync(reportDir, { recursive: true });
writeFileSync(join(reportDir, 'edge-compatibility.json'), JSON.stringify(report, null, 2));

// ── Human report ───────────────────────────────────────────────────────────
const edge = report.edge;
const reg = edge.registry;
const chan = edge.channelResolution;
const launch = edge.launch;
const auto = edge.automation;

function fmtMs(ms) { return typeof ms === 'number' ? `${ms} ms` : 'n/a'; }
function yesNo(v) { return v === true ? 'yes' : v === false ? 'no' : 'n/a'; }
function outcome(field, label) {
	if (!field) return `| ${label} | not run | — |`;
	const ok = field.ok === true;
	return `| ${label} | ${ok ? '✓ verified' : field.ok === false ? '✗ failed' : 'n/a'} | ${field.reason ?? (ok ? 'measured this session' : '')} |`;
}

const notClaimedBlock = launch.ok
	? [
		`- Compatibility facts hold for **this host's binary (${reg.version ?? 'unknown version'}) only** — other Edge versions are not claimed.`,
		'- Performance is not measured here (see the Phase 14 benchmark report when produced).',
		'- No branded Chrome/Safari behavior is claimed by this report.',
	].join('\n')
	: [
		'- No Edge automation capability is claimed: no binary resolved on this host.',
		'- The absence itself is the honest result (edge_not_available posture mirrored from launchResolver.js).',
	].join('\n');

const md = `# Edge Deployment Compatibility Report

Generated ${report.generatedAt} · validation v${report.version} · duration ${fmtMs(report.durationMs)} · host Node ${process.versions.node} (${process.platform})

${report.honesty}

## 1. Edge binary resolution

| Probe | Result |
|---|---|
| Registry status | **${reg.status}**${reg.reason ? ` — ${reg.reason}` : ''} |
| Registry executable | ${reg.executablePath ?? '—'} |
| Registry version (binary --version) | ${reg.version ?? '—'} |
| Playwright channel \`${chan.channel}\` | ${chan.resolvable ? `resolvable (${chan.executablePath})` : `not resolvable${chan.reason ? ` — ${chan.reason}` : ''}`} |
| Explicit override (QASE_EDGE_EXECUTABLE_PATH) | ${process.env.QASE_EDGE_EXECUTABLE_PATH ? process.env.QASE_EDGE_EXECUTABLE_PATH : 'unset'} |

## 2. Real launch

${launch.attempted
	? `A **real Microsoft Edge launch was attempted** (strategy \`${launch.strategy}\`)${launch.ok ? ' and **succeeded**' : ' and **failed**'}.
- browser.version(): ${launch.browserVersion ?? 'not resolved'}${launch.reason ? `\n- failure: ${launch.reason}` : ''}`
	: `**Not attempted — Edge is not available on this host.** ${launch.reason ?? ''} Launch-level compatibility facts are honestly absent from this report; nothing below this section is claimed.`}

## 3. Automation behavior (measured, this session)

${launch.ok ? `| Behavior | Status | Evidence |
|---|---|---|
${outcome(auto.contextCreation, 'Context + page creation')}
${outcome(auto.navigation, `Navigation (about:blank) — ${auto.navigation?.durationMs ?? 'n/a'} ms`)}
${outcome(auto.screenshot, `Screenshot capture (${auto.screenshot?.byteLength ?? 0} bytes png)`)}
${outcome(auto.scriptExecution, 'Script execution (page.evaluate)')}
${auto.scriptExecution ? `| User agent brand check (Edg/ token) | ${auto.scriptExecution.userAgentContainsEdg === true ? '✓ verified' : auto.scriptExecution.userAgentContainsEdg === false ? '✗ NOT an Edg/ user agent — Chromium substitution suspected' : 'n/a'} | \`${String(auto.scriptExecution.userAgent).slice(0, 160)}\` |` : ''}
${outcome(auto.shutdown, `Shutdown + orphan accounting (${auto.shutdown?.orphanProcessCount ?? 'n/a'} live orphans)`)}`
	: 'Skipped — no successful launch.'}

## 4. CDP domain capabilities (enable-attempt evidence)

${launch.ok && auto.cdpCapabilities && !auto.cdpCapabilities.error
	? `Detector v${report.cdCapabilitiesModuleVersion}: ${auto.cdpCapabilities.supported.length} supported, ${auto.cdpCapabilities.unsupported.length} unsupported (of ${Object.keys(auto.cdpCapabilities.domains).length} probed).

- Supported: ${auto.cdpCapabilities.supported.join(', ') || '—'}
- Unsupported (honest records): ${auto.cdpCapabilities.unsupported.join(', ') || '—'}`
	: launch.ok && auto.cdpCapabilities?.error
		? `CDP capability detection failed: ${auto.cdpCapabilities.error}`
		: 'Skipped — no successful launch.'}

## 5. Deployment posture

- Launch args used: \`${report.launchArgs.join(' ')}\` (fixed set — no user-supplied args; the \`--no-sandbox\` decision is documented in docs/edge-security/launch-args-decision.md).
- Edge in the production image: see docs/edge-deployment/installation.md — this report validates the **validation host**, and deployment manifests must provide the binary (volume mount) for the same facts to hold there.
- Channel strategy resolution order: Playwright channel → registry/override executable → honest \`edge_not_available\`. Never a Chromium substitution (pinned by tests).

## 6. What was NOT claimed

${notClaimedBlock}
`;

mkdirSync(join(ROOT, 'docs/edge-deployment'), { recursive: true });
writeFileSync(join(ROOT, 'docs/edge-deployment/compatibility-report.md'), md);

console.log(`Edge compatibility report written: docs/edge-deployment/compatibility-report.md`);
console.log(`JSON record: .drytis/reports/edge-compatibility.json`);
console.log(`Edge available on this host: ${edge.available} (launch ${launch.attempted ? 'attempted' : 'not attempted'})`);
