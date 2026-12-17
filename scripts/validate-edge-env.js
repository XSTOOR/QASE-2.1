#!/usr/bin/env node
/**
 * Edge DOM Intelligence Engine — environment & configuration validation
 * (Edge Prompt 00, ticket #24333; mirrors scripts/validate-safari-env.js).
 *
 * `npm run edge:validate` — honest, bounded, idempotent validation of the
 * Edge foundation. Never fabricates: on this Linux host the Playwright
 * 'msedge' channel is expected to be unavailable (no system Edge install)
 * and the local browser registry executable is the working path — the
 * report states exactly which strategy serves, or why Edge is BLOCKED.
 *
 * Output: JSON report to stdout + `.drytis/reports/edge-env-validation.json`,
 * console summary, exit code 0 (validation ran) — the report carries the
 * honest statuses.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

async function main() {
	const checks = [];
	const add = (id, { status, ok, detail }) => {
		checks.push({ id, status, ok, detail });
	};

	// 1. Node runtime
	const nodeMajor = Number(process.versions.node.split('.')[0]);
	add('node_runtime', {
		status: nodeMajor >= 22 ? 'ok' : 'failed',
		ok: nodeMajor >= 22,
		detail: `Node.js ${process.versions.node} (QASE engines require Node >= 22).`
	});

	// 2. Playwright present and version-stable (regression guard)
	let playwrightVersion = null;
	try {
		playwrightVersion = JSON.parse(readFileSync(join(ROOT, 'node_modules/playwright/package.json'), 'utf8')).version;
	} catch { /* handled below */ }
	add('playwright_package', {
		status: playwrightVersion ? 'ok' : 'failed',
		ok: Boolean(playwrightVersion),
		detail: playwrightVersion
			? `Playwright ${playwrightVersion} present (msedge channel + executablePath launch both supported).`
			: 'Playwright not resolvable — the Chrome engine path would be broken.'
	});

	// 3. Edge connection config validation (strict catalogue)
	const { resolveEdgeConnectionConfig, EDGE_CONNECTION_ENV_KEYS } = await import('../server/edge/connectionConfig.js');
	const cfg = resolveEdgeConnectionConfig(process.env);
	const configProblems = [
		...(cfg.invalid ?? []).map(key => `invalid value: ${key}`),
		...(cfg.clamped ?? []).map(key => `clamped out-of-range value for ${key}`),
	];
	add('edge_connection_config', {
		status: configProblems.length ? 'warning' : 'ok',
		ok: configProblems.length === 0,
		detail: configProblems.length
			? `Config problems: ${configProblems.join('; ')} — defaults were used; fix the env values on the execution host.`
			: `All ${EDGE_CONNECTION_ENV_KEYS.length} Edge keys validated: channel=${cfg.channel}, launchTimeoutMs=${cfg.launchTimeoutMs}, maxConcurrent=${cfg.maxConcurrent}, headless=${cfg.headless} (reused QASE_HEADLESS), enabled=${cfg.enabled}.`
	});

	// 4. Edge feature flag state
	add('edge_feature_flags', {
		status: 'ok',
		ok: true,
		detail: `QASE_EDGE_ENABLED="${process.env.QASE_EDGE_ENABLED ?? ''}" (unset = default OFF; the Edge layer is default-off and unwired from run pipelines during initialization).`
	});

	// 5. Explicit executable override, if configured
	if (cfg.executablePath) {
		add('edge_executable_override', {
			status: existsSync(cfg.executablePath) ? 'ok' : 'blocked',
			ok: existsSync(cfg.executablePath),
			detail: existsSync(cfg.executablePath)
				? `QASE_EDGE_EXECUTABLE_PATH resolves: ${cfg.executablePath}.`
				: `QASE_EDGE_EXECUTABLE_PATH set but the file does not exist: ${cfg.executablePath}.`
		});
	}

	// 6. Local browser registry Edge entry (version-only probe — never launches)
	const { localBrowserEntry } = await import('../server/localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge').catch(() => null);
	if (registry?.status === 'present') {
		add('edge_registry_binary', {
			status: 'ok',
			ok: true,
			detail: `Real Microsoft Edge binary present: ${registry.executablePath} (version ${registry.version ?? 'unknown'}).`
		});
	} else {
		add('edge_registry_binary', {
			status: 'blocked',
			ok: false,
			detail: `No Edge binary in the local browser registry (${registry ? `status: ${registry.status}` : 'registry probe failed'}). Real-Edge validation remains BLOCKED until Microsoft Edge is installed (e.g. extract the microsoft-edge-stable .deb into /workspace/.local-browsers/edge).`
		});
	}

	// 7. Playwright msedge channel resolution (cheap existence check — does NOT launch)
	let channelCheck = { ok: false, detail: '' };
	try {
		const { chromium } = await import('playwright');
		const executable = chromium.executablePath({ channel: cfg.channel });
		channelCheck = {
			ok: Boolean(executable) && existsSync(executable),
			detail: executable && existsSync(executable)
				? `Playwright resolves the '${cfg.channel}' channel: ${executable}.`
				: `Playwright does not resolve the '${cfg.channel}' channel on this host (expected on Linux without a system Edge install) — the adapter falls back to the real Edge executable from the registry, never to bundled Chromium.`,
		};
	} catch (error) {
		channelCheck = { ok: false, detail: `Channel resolution error: ${String(error?.message ?? error).split('\n')[0]}` };
	}
	add('edge_playwright_channel', {
		status: channelCheck.ok ? 'ok' : 'blocked',
		ok: channelCheck.ok,
		detail: channelCheck.detail
	});

	// Overall honest summary
	const edgeAvailable = checks.find(c => c.id === 'edge_registry_binary')?.ok === true
		|| checks.find(c => c.id === 'edge_executable_override')?.ok === true;
	const anyFailed = checks.some(c => !c.ok && (c.status === 'failed' || c.status === 'blocked'));
	const overall = !edgeAvailable && anyFailed
		? 'blocked'
		: (checks.some(c => !c.ok) ? 'partially_completed' : 'completed');

	const report = {
		generatedAt: new Date().toISOString(),
		host: { platform: process.platform, node: process.versions.node, playwright: playwrightVersion },
		overallStatus: overall,
		summary: `Edge environment validation: ${checks.filter(c => c.ok).length}/${checks.length} checks ok. ` +
			(edgeAvailable
				? 'Real Microsoft Edge is available on this host (registry/override executable). Launch-level validation happens in the browser-gated suite (QASE_RUN_BROWSER_TESTS=1).'
				: 'Real Microsoft Edge is NOT available on this host — real-Edge validation is BLOCKED. Nothing is fabricated as working; bundled Chromium is never substituted.'),
		checks
	};

	const reportDir = join(ROOT, '.drytis/reports');
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(join(reportDir, 'edge-env-validation.json'), JSON.stringify(report, null, 2));

	console.log(JSON.stringify(report, null, 2));
	console.error(`\nEdge environment validation: ${report.overallStatus}`);
	console.error(report.summary);
}

main().catch(error => {
	console.error(`edge:validate failed to run: ${error.message}`);
	process.exit(1);
});
