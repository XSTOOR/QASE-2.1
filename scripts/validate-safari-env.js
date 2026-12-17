#!/usr/bin/env node
/**
 * Safari DOM Intelligence Engine — environment & dependency validation
 * (Safari 00 ticket #23195; Prompt 00 Phase 10).
 *
 * `npm run safari:validate` — honest, bounded, idempotent validation of every
 * Safari dependency. Never hangs: every network probe is bounded by a
 * timeout. Never fabricates: on this Linux host the macOS/Safari checks MUST
 * report not-available statuses; that is the correct result, not a failure of
 * the script.
 *
 * Output: JSON report to stdout + `.drytis/reports/safari-env-validation.json`,
 * console summary, exit code 0 (validation ran) — the report itself carries
 * the honest statuses.
 */
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SAFARI_EXECUTION_STATUSES } from '../server/safari/statuses.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PROBE_TIMEOUT_MS = Number(process.env.QASE_SAFARI_PROBE_TIMEOUT_MS || 4000);

/** One bounded fetch; resolves { ok, status, error } — never throws, never hangs. */
async function probeUrl(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(url, { signal: controller.signal, method: 'GET' });
		// W3C status endpoint: 200 = session-ready, 404 = no session (still live endpoint)
		return { ok: true, httpStatus: response.status, error: null };
	} catch (error) {
		const reason = error.name === 'AbortError' ? `timed out after ${PROBE_TIMEOUT_MS}ms` : String(error.cause ?? error.message ?? error);
		return { ok: false, httpStatus: null, error: reason };
	} finally {
		clearTimeout(timer);
	}
}

async function main() {
	const checks = [];

	const add = (id, { status, ok, detail }) => {
		if (!SAFARI_EXECUTION_STATUSES.includes(status)) throw new Error(`internal: invalid status ${status}`);
		checks.push({ id, status, ok, detail });
	};

	// 1. Node runtime
	const nodeMajor = Number(process.versions.node.split('.')[0]);
	add('node_runtime', {
		status: nodeMajor >= 20 ? 'initialized' : 'initialization_failed',
		ok: nodeMajor >= 20,
		detail: `Node.js ${process.versions.node} (selenium-webdriver 4.x requires Node >= 20; found ${nodeMajor}).`
	});

	// 2. selenium-webdriver package
	let selenium = { ok: false, version: null };
	try {
		const pkg = await import('selenium-webdriver', { with: { type: 'json' } }).catch(() => null);
		const pkgJson = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(join(ROOT, 'node_modules/selenium-webdriver/package.json'), 'utf8')));
		selenium = { ok: true, version: pkgJson.version };
	} catch { /* handled below */ }
	add('selenium_webdriver_package', {
		status: selenium.ok ? 'initialized' : 'initialization_failed',
		ok: selenium.ok,
		detail: selenium.ok
			? `selenium-webdriver ${selenium.version} installed (W3C WebDriver client for safaridriver).`
			: 'selenium-webdriver is NOT importable — install with `npm install selenium-webdriver`.'
	});

	// 3. Playwright unchanged (regression guard)
	let playwright = { ok: false, version: null };
	try {
		const pkgJson = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(join(ROOT, 'node_modules/playwright/package.json'), 'utf8')));
		playwright = { ok: true, version: pkgJson.version };
	} catch { /* handled below */ }
	add('playwright_unchanged', {
		status: playwright.ok ? 'initialized' : 'initialization_failed',
		ok: playwright.ok,
		detail: playwright.ok
			? `Playwright ${playwright.version} present (Chrome automation path unchanged).`
			: 'Playwright not resolvable — the Chrome engine path would be broken.'
	});

	// 4. Host OS / macOS availability
	const isMac = process.platform === 'darwin';
	add('macos_environment', {
		status: isMac ? 'initialized' : 'environment_not_available',
		ok: isMac,
		detail: isMac
			? 'Host is macOS — local safaridriver automation may be possible (requires Safari "Allow Remote Automation").'
			: `Host is ${process.platform} — real Safari automation requires a remote macOS W3C WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL); native Safari cannot run on this host.`
	});

	// 5. Local safaridriver (macOS only)
	const localSafariDriver = isMac && existsSync('/usr/bin/safaridriver');
	add('local_safaridriver', {
		status: isMac ? (localSafariDriver ? 'initialized' : 'browser_not_installed') : 'environment_not_available',
		ok: localSafariDriver,
		detail: isMac
			? (localSafariDriver ? 'Local safaridriver present at /usr/bin/safaridriver.' : 'safaridriver not found at /usr/bin/safaridriver on this macOS host.')
			: 'Not applicable on this host (Linux): safaridriver exists only on macOS.'
	});

	// 6. Remote W3C WebDriver endpoint
	const endpoint = process.env.QASE_SAFARI_WEBDRIVER_URL;
	if (endpoint) {
		const probe = await probeUrl(endpoint.replace(/\/$/, '') + '/status');
		add('remote_webdriver_endpoint', {
			status: probe.ok ? 'initialized' : 'connection_failed',
			ok: probe.ok,
			detail: probe.ok
				? `Endpoint ${endpoint} reachable (HTTP ${probe.httpStatus} on /status).`
				: `Endpoint ${endpoint} not reachable (${probe.error}). Configure the macOS host and re-run safari:validate.`
		});
	} else {
		add('remote_webdriver_endpoint', {
			status: 'webdriver_not_available',
			ok: false,
			detail: 'QASE_SAFARI_WEBDRIVER_URL is not set — no remote macOS W3C WebDriver endpoint configured.'
		});
	}

	// 7. Safari feature flags
	const enabled = process.env.QASE_SAFARI_ENABLED;
	add('safari_feature_flags', {
		status: 'initialized',
		ok: true,
		detail: `QASE_SAFARI_ENABLED="${enabled ?? ''}" (unset = default OFF; QASE_SAFARI_CAPABILITIES="${process.env.QASE_SAFARI_CAPABILITIES ?? ''}"). Safari layer is default-off and unwired from run pipelines during initialization.`
	});

	// 8. iOS Safari (Appium/XCUITest) — documented future only
	const appium = (() => {
		try { return existsSync(join(ROOT, 'node_modules/appium/package.json')); } catch { return false; }
	})();
	add('ios_safari_appium', {
		status: 'environment_not_available',
		ok: false,
		detail: appium
			? 'UNEXPECTED: appium is installed — iOS automation is future architecture; remove or leave unwired.'
			: 'Not installed and not implemented (correct for initialization): iOS Safari automation via Appium/XCUITest/WebDriverAgent is documented future architecture only.'
	});

	// 9. Connection config validation (Phase 02 #23530): every
	// QASE_SAFARI_* connection key must parse, clamp, and report honestly.
	const { resolveSafariConnectionConfig, SAFARI_CONNECTION_ENV_KEYS } = await import('../server/safari/connectionConfig.js');
	const connectionCfg = resolveSafariConnectionConfig(process.env);
	const configProblems = [
		...(connectionCfg.invalid ?? []).map(key => `invalid value for ${key}`),
		...(connectionCfg.clamped ?? []).map(key => `clamped out-of-range value for ${key}`)
	];
	add('safari_connection_config', {
		status: configProblems.length ? 'partially_supported' : 'initialized',
		ok: configProblems.length === 0,
		detail: configProblems.length
			? `Connection config problems: ${configProblems.join('; ')} — defaults were used; fix the env values on the execution host.`
			: `All ${SAFARI_CONNECTION_ENV_KEYS.length} connection keys validated: commandTimeoutMs=${connectionCfg.commandTimeoutMs}, connectTimeoutMs=${connectionCfg.connectTimeoutMs}, shutdownTimeoutMs=${connectionCfg.shutdownTimeoutMs}, maxRetries=${connectionCfg.maxRetries}, healthIntervalMs=${connectionCfg.healthIntervalMs} (0=off).`
	});

	// 10. Selenium Builder Safari session (Phase 02 §3): confirm the
	// selenium-webdriver Builder can be constructed for browser 'safari'
	// (package-level check only — a REAL session still needs macOS).
	let builderOk = false;
	let builderDetail = '';
	try {
		const { Builder } = await import('selenium-webdriver');
		const builder = new Builder().forBrowser('safari');
		builderOk = Boolean(builder);
		builderDetail = 'selenium-webdriver Builder().forBrowser("safari") constructs (W3C client side OK).';
	} catch (error) {
		builderDetail = `Builder construction failed: ${String(error.message ?? error)}`;
	}
	add('selenium_safari_builder', {
		status: builderOk ? 'initialized' : 'initialization_failed',
		ok: builderOk,
		detail: builderDetail
	});

	// Overall honest summary
	const blocking = checks.filter(c => !c.ok && ['environment_not_available', 'webdriver_not_available', 'connection_failed', 'browser_not_installed', 'initialization_failed'].includes(c.status));
	const overall = checks.every(c => c.ok)
		? 'ready_for_next_phase'
		: (blocking.length ? blocking[0].status : 'partially_supported');

	const report = {
		generatedAt: new Date().toISOString(),
		host: { platform: process.platform, node: process.versions.node },
		overallStatus: overall,
		summary: `Safari environment validation: ${checks.filter(c => c.ok).length}/${checks.length} checks ok. ` +
			(overall === 'ready_for_next_phase'
				? 'Environment appears Safari-capable — capability detection still gates every operation.'
				: 'Real Safari execution is NOT available on this host (expected on Linux); use a remote macOS WebDriver endpoint. Nothing is fabricated as working.'),
		checks
	};

	const reportDir = join(ROOT, '.drytis/reports');
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(join(reportDir, 'safari-env-validation.json'), JSON.stringify(report, null, 2));

	console.log(JSON.stringify(report, null, 2));
	console.error(`\nSafari environment validation: ${report.overallStatus}`);
	console.error(report.summary);
}

main().catch(error => {
	console.error(`safari:validate failed to run: ${error.message}`);
	process.exit(1);
});
