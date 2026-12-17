/**
 * Edge DOM Intelligence Engine — PROMPT 00 initialization runner (live).
 *
 * Executes runEdgeInitialization() against the REAL host environment:
 * real config (QASE_EDGE_ENABLED must be set "true"), real launch resolver,
 * real capability + CDP detection, artifact-report writing. Honest output —
 * BLOCKED when Edge is unavailable, never simulated success.
 *
 * Usage: node scripts/run-edge-initialization.js
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const reportDir = '/workspace/.drytis/reports';
const reportFile = path.join(reportDir, 'edge-00-initialization.json');

async function main() {
	const { resolveEdgeConnectionConfig } = await import('../server/edge/connectionConfig.js');
	const config = resolveEdgeConnectionConfig(process.env);

	if (!config.enabled) {
		console.error('QASE_EDGE_ENABLED is not "true" — the Edge layer is default-off. Honest exit: BLOCKED (not simulated).');
		console.error('Re-run with: QASE_EDGE_ENABLED=true node scripts/run-edge-initialization.js');
		process.exitCode = 2;
		return;
	}

	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../server/localBrowserRegistry.js');
	const { createEdgeLaunchResolver } = await import('../server/edge/launchResolver.js');
	const { runEdgeInitialization } = await import('../server/edge/initialization.js');

	const registry = await localBrowserEntry('edge');
	const resolver = createEdgeLaunchResolver({
		configResolver: () => config,
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry: async () => registry,
	});

	const report = await runEdgeInitialization({
		env: process.env,
		launcher: resolver,
		playwrightVersion: (await import('playwright/package.json', { with: { type: 'json' } })).default.version,
		saveReport: async (r) => {
			await fs.mkdir(reportDir, { recursive: true });
			await fs.writeFile(reportFile, JSON.stringify(r, null, 2));
			return 'edge-00-initialization.json';
		},
	});

	console.log(`Edge initialization: ${report.status} (${report.executionId})`);
	for (const step of report.steps) {
		console.log(`  [${step.status}] ${step.stepId} — ${step.reason ?? 'ok'}`);
	}
	console.log(`Report written to ${reportFile}`);
	if (report.status !== 'COMPLETED') process.exitCode = 1;
}

main().catch(error => {
	console.error(`Initialization runner crashed: ${error?.message ?? error}`);
	process.exitCode = 1;
});
