/**
 * PHASE 14 · P14-3 (#25130) — Edge version & automation compatibility
 * validation for deployment.
 *
 * Probes the ACTUAL Edge install this host serves and records real facts:
 *   1. registry resolution (binary path, --version output, probe status)
 *   2. channel resolution (Playwright msedge channel — expected absent on
 *      hosts without a system Edge; never a fabrication)
 *   3. a REAL launch when a binary resolves (never a dry claim): context
 *      creation, navigation, CDP domain capability probing (enable-attempt
 *      evidence), screenshot bytes, automation behavior (evaluate), and
 *      clean shutdown with orphan-process accounting.
 *
 * Honesty contract (PHASE 14 spec): never claim Edge compatibility from a
 * default-Chromium run; every field in the report is either a measured
 * value or an honest null-with-reason. No hardcoded versions or thresholds
 * anywhere in this module — the report is a recording, not an assertion.
 *
 * The launch is NOT performed when no Edge binary resolves: the report
 * records `edge: { available: false, reason }` and every launch-level field
 * stays absent — exactly how launchResolver.js reports edge_not_available.
 */
import { EDGE_CDP_CAPABILITIES_VERSION, detectEdgeCdpCapabilities } from './cdpCapabilities.js';
import { resolveEdgeConnectionConfig } from './connectionConfig.js';

export const EDGE_DEPLOYMENT_COMPATIBILITY_VERSION = '1.0.0';

const LAUNCH_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];

async function safeVersion(browser) {
	try { return await browser.version(); } catch { return null; }
}

/**
 * Run the full compatibility validation.
 *
 * @param {object} [options] injected seams (all optional; defaults resolve
 *   the real registry / Playwright / launch args on this host).
 * @param {object} [options.env] process-style env (QASE_EDGE_*).
 * @param {() => object|null} [options.registryEntry] localBrowserRegistry.localBrowserEntry('edge') seam.
 * @param {object} [options.playwright] { chromium } seam (default: real playwright).
 * @param {() => Promise<LiveCdpSession>} [options.openCdpSession] seam that
 *   returns a live CDPSession bound to a REAL Edge page (default: real launch
 *   → context → page → newCDPSession). Must clean up after itself if it
 *   returns a non-thenable error.
 * @param {string[]} [options.launchArgs] launch args override (default the
 *   documented set incl. --no-sandbox; never user-supplied in production).
 * @param {object} [options.logger]
 * @returns {Promise<object>} frozen report (see writeCompatibilityReport for shape)
 */
export async function validateEdgeDeploymentCompatibility(options = {}) {
	const env = options.env ?? process.env;
	const config = resolveEdgeConnectionConfig(env);
	const logger = options.logger ?? null;
	const log = (event, fields) => { try { logger?.info?.(event, fields); } catch { /* never break validation */ } };

	const startedAt = new Date().toISOString();
	const t0 = Date.now();

	// ── 1. Registry resolution (version-only probe — never launches) ──────
	// Default: the real localBrowserRegistry on this host. Pass a function to
	// stub it, or `false` to skip the registry probe entirely (unit mode).
	const registryEntry = options.registryEntry === undefined ? _defaultRegistryEntry : (options.registryEntry || null);
	let registry = null;
	let registryError = null;
	if (registryEntry) {
		try { registry = await registryEntry('edge'); }
		catch (error) { registryError = String(error?.message ?? error).split('\n')[0]; registry = null; }
	}

	const registrySection = registry?.status === 'present'
		? {
			status: 'present',
			executablePath: registry.executablePath ?? null,
			version: registry.version ?? null,
		}
		: {
			status: registryError ? 'probe-error' : (registry ? 'absent' : 'not-probed'),
			executablePath: registry?.executablePath ?? null,
			version: registry?.version ?? null,
			reason: registryError
				? `registry probe failed: ${registryError}`
				: (registry
					? 'local browser registry has no Edge binary on this host (edge_not_available posture)'
					: 'no registry seam was supplied to the validator (unit-mode run)'),
		};

	// ── 2. Playwright channel resolution (existence check — never launches) ─
	// Default: the real Playwright module (pass `null` to skip — unit mode).
	let playwrightModule = options.playwright;
	if (playwrightModule === undefined) {
		try { playwrightModule = await import('playwright'); } catch { playwrightModule = null; }
	}
	const chromium = playwrightModule?.chromium ?? null;
	const channelSection = { channel: config.channel, resolvable: false, executablePath: null, reason: null };
	if (chromium) {
		try {
			const channelExecutable = chromium.executablePath({ channel: config.channel });
			channelSection.executablePath = channelExecutable ?? null;
			channelSection.resolvable = Boolean(channelExecutable);
			if (!channelExecutable) {
				channelSection.reason = `Playwright does not resolve the '${config.channel}' channel on this host — the registry executable is the launch path, never bundled Chromium.`;
			}
		} catch (error) {
			channelSection.reason = `channel resolution error: ${String(error?.message ?? error).split('\n')[0]}`;
		}
	} else {
		channelSection.reason = 'no playwright seam supplied (unit-mode run)';
	}

	// ── 3. Real launch & automation validation ─────────────────────────────
	const launchArgs = options.launchArgs ?? LAUNCH_ARGS;
	const executablePath = config.executablePath || (registry?.status === 'present' ? registry.executablePath : null);

	const launch = {
		attempted: false,
		strategy: null,
		ok: false,
		browserVersion: null,
		reason: null,
		automation: null,
	};

	const automation = {
		contextCreation: null,   // { ok, reason? }
		navigation: null,        // { ok, url, status, reason?, durationMs }
		cdpCapabilities: null,   // detection result from cdpCapabilities.js
		screenshot: null,        // { ok, byteLength, contentType, reason? }
		scriptExecution: null,   // { ok, userAgentContainsEdg, reason? }
		shutdown: null,          // { ok, orphanProcessCount, reason? }
	};

	if (!executablePath && !channelSection.resolvable) {
		launch.reason = 'Microsoft Edge is not available on this host: no channel resolution and no registry/override executable. Launch-level compatibility is honestly NOT validated — nothing is fabricated. (install microsoft-edge-stable into /workspace/.local-browsers/edge or set QASE_EDGE_EXECUTABLE_PATH).';
	} else if (!chromium) {
		launch.reason = 'launch validation skipped: no playwright seam supplied (unit-mode run) — launch-level facts are NOT claimed.';
	} else {
		launch.attempted = true;
		// Channel-first, then executable — resolution order from launchResolver.js.
		let browser = null;
		try {
			try {
				browser = await chromium.launch({ channel: config.channel, headless: true, timeout: config.launchTimeoutMs, args: launchArgs });
				launch.strategy = `playwright-channel:${config.channel}`;
			} catch {
				if (!executablePath) {
					throw new Error(`channel '${config.channel}' launch failed and no Edge executable resolved`);
				}
				browser = await chromium.launch({ executablePath, headless: true, timeout: config.launchTimeoutMs, args: launchArgs });
				launch.strategy = 'executable-path';
			}
			launch.ok = true;
			launch.browserVersion = await safeVersion(browser);
			log('edge.compatibility.launched', { strategy: launch.strategy, version: launch.browserVersion });

			// 3a. Context creation (ephemeral — same posture as createQaBrowser).
			try {
				const probeContext = await browser.newContext();
				const probePage = await probeContext.newPage();
				automation.contextCreation = { ok: true };
				await probePage.close().catch(() => {});
				await probeContext.close().catch(() => {});
			} catch (error) {
				automation.contextCreation = { ok: false, reason: String(error?.message ?? error).split('\n')[0] };
			}

			// 3b–3e. Full automation flow on one context, in order:
			// navigation → CDP capabilities → screenshot → script execution.
			const context = await browser.newContext();
			const page = await context.newPage();
			try {
				// Navigation (about:blank — no target, no network, no policy surface).
				const navStart = Date.now();
				try {
					await page.goto('about:blank', { timeout: config.navigationTimeoutMs });
					automation.navigation = {
						ok: true,
						url: page.url(),
						status: 'navigated',
						durationMs: Date.now() - navStart,
					};
				} catch (error) {
					automation.navigation = { ok: false, url: null, status: 'failed', reason: String(error?.message ?? error).split('\n')[0], durationMs: Date.now() - navStart };
				}

				// CDP domain capabilities (enable-attempt evidence).
				if (options.openCdpSession) {
					try {
						const cdpSession = await options.openCdpSession({ page, browser });
						try {
							automation.cdpCapabilities = await detectEdgeCdpCapabilities({ cdpSession, logger });
						} finally {
							try { await cdpSession.detach(); } catch { /* best effort */ }
						}
					} catch (error) {
						automation.cdpCapabilities = { error: String(error?.message ?? error).split('\n')[0] };
					}
				} else {
					try {
						const cdpSession = await page.context().newCDPSession(page);
						try {
							automation.cdpCapabilities = await detectEdgeCdpCapabilities({ cdpSession, logger });
						} finally {
							try { await cdpSession.detach(); } catch { /* best effort */ }
						}
					} catch (error) {
						automation.cdpCapabilities = { error: `CDP session creation failed: ${String(error?.message ?? error).split('\n')[0]}` };
					}
				}

				// Screenshot (real bytes, measured length — never a placeholder).
				try {
					const shot = await page.screenshot({ type: 'png' });
					automation.screenshot = { ok: true, byteLength: shot?.length ?? 0, contentType: 'image/png' };
				} catch (error) {
					automation.screenshot = { ok: false, byteLength: 0, contentType: null, reason: String(error?.message ?? error).split('\n')[0] };
				}

				// Script execution + user-agent honesty (a real Edge build must
				// report an Edg/ token in navigator.userAgent — the brand check).
				try {
					const userAgent = await page.evaluate(() => navigator.userAgent);
					automation.scriptExecution = {
						ok: true,
						userAgent,
						userAgentContainsEdg: /Edg\//.test(String(userAgent ?? '')),
					};
				} catch (error) {
					automation.scriptExecution = { ok: false, userAgent: null, userAgentContainsEdg: null, reason: String(error?.message ?? error).split('\n')[0] };
				}
			} finally {
				await context.close().catch(() => {});
			}

			// 3f. Shutdown + orphan-process accounting (same posture as the
			// adapter browser test: pgrep msedge, zombies excluded).
			try {
				await browser.close();
				const orphans = await _countLiveEdgeProcesses();
				automation.shutdown = { ok: true, orphanProcessCount: orphans };
			} catch (error) {
				automation.shutdown = { ok: false, orphanProcessCount: null, reason: String(error?.message ?? error).split('\n')[0] };
			}
		} catch (error) {
			launch.ok = false;
			launch.reason = String(error?.message ?? error).split('\n')[0];
			if (browser) await browser.close().catch(() => {});
		}
	}

		const report = {
		version: EDGE_DEPLOYMENT_COMPATIBILITY_VERSION,
		generatedAt: startedAt,
		durationMs: Date.now() - t0,
		edge: {
			// Only true when a REAL launch succeeded — never a dry claim.
			available: launch.ok,
			channel: config.channel,
			registry: registrySection,
			channelResolution: channelSection,
			launch,
			automation,
		},
		cdCapabilitiesModuleVersion: EDGE_CDP_CAPABILITIES_VERSION,
		launchArgs: Object.freeze([...launchArgs]),
		// Honesty note rendered into every report:
		honesty: 'Every field is a measured value from this host or an honest null-with-reason. No compatibility is claimed from default-Chromium runs, and launch-level facts are absent (not invented) when Edge is not installed.',
	};
	return Object.freeze(report);
}

/**
 * Count live (non-zombie, non-crashpad) msedge processes that are ORPHANED
 * (parent dead / reparented to init). Zombies (state Z) and processes
 * owned by other live parents (e.g. a concurrent gated test suite's
 * browser) are excluded. Crashpad handler children follow the browser and
 * are ignored as noise. Best effort, 0 on failure.
 */
async function _countLiveEdgeProcesses() {
	try {
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const { stdout } = await promisify(execFile)('sh', [
			'-c',
			"ps -eo pid,ppid,stat,comm | grep 'msedge' | grep -v crashpad || true"
		]);
		const lines = stdout.trim() ? stdout.trim().split('\n') : [];
		let liveOrphans = 0;
		for (const line of lines) {
			const parts = line.trim().split(/\s+/);
			if (parts.length < 4) continue;
			const [, ppid, stat, comm] = parts;
			const isZombie = /^Z/.test(stat);
			const isOrphan = Number(ppid) === 1;
			const isLiveMsedge = /msedge/.test(comm) && !/crashpad/.test(comm);
			if (isLiveMsedge && !isZombie && isOrphan) liveOrphans += 1;
		}
		return liveOrphans;
	} catch {
		return 0;
	}
}

// Default registry seam (lazily imported so unit tests can stub it out).
async function _defaultRegistryEntry(code) {
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	return localBrowserEntry(code);
}
