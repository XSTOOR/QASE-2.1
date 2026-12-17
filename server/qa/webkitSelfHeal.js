/**
 * #24397 permanent resolution: WebKit system-library self-heal at server start.
 *
 * Root cause (Phase 1 RCA, /workspace/.drytis/reports/safari-load-rca.md):
 * the MiniBrowser (Safari engine-equivalent) needs ~60 system shared
 * libraries (libgstreamer*, libgtk-4, libflite, …) that live OUTSIDE the
 * persistent volume. The setup script reinstalls them on cold boot, but a
 * WARM container replacement (10-min idle) skips setup — the libs vanish
 * and every subsequent WebKit run fails with
 * "error while loading shared libraries: libgstreamer-1.0.so.0 …".
 *
 * This module probes the REAL launch path once at server start and, when the
 * failure is the missing-library class, reinstalls via
 * `npx playwright install-deps webkit` (apt) and re-probes. Bounded:
 * one attempt, generous timeout, never throws, always logs honestly.
 */
import { spawn } from 'node:child_process';

const PROBE_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 600_000;

function run(command, args, { timeoutMs } = {}) {
	return new Promise(resolve => {
		const child = spawn(command, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout.on('data', chunk => { out += chunk; });
		child.stderr.on('data', chunk => { out += chunk; });
		child.on('error', () => { clearTimeout(timer); resolve({ ok: false, out }); });
		child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, out }); });
	});
}

/**
 * Launch-probe the WebKit engine exactly the way a QA run does.
 * Returns { ok, error } — error.message is the REAL first line.
 */
async function probeWebKit(resolveEngine) {
	try {
		const entry = await resolveEngine('webkit');
		if (!entry.available) return { ok: false, error: new Error(entry.reason ?? 'engine unavailable') };
		const browser = await entry.type.launch(entry.launch);
		await browser.close();
		return { ok: true, error: null };
	} catch (error) {
		return { ok: false, error };
	}
}

const MISSING_LIB_PATTERN = /error while loading shared libraries|cannot open shared object file|No such file or directory/i;

/**
 * Self-heal, safe to call at every server start.
 * @param {object} deps injectable for tests: { resolveEngine, logger, runImpl }
 */
export async function webkitSelfHeal({ resolveEngine, logger = console, runImpl = run } = {}) {
	const first = await probeWebKit(resolveEngine);
	if (first.ok) {
		logger.log('[webkit-self-heal] WebKit launch probe OK — Safari engine-equivalent ready.');
		return { healed: false, ok: true };
	}
	const message = String(first.error?.message ?? first.error ?? '');
	logger.warn(`[webkit-self-heal] WebKit launch probe FAILED: ${message.split('\n')[0].slice(0, 200)}`);
	// Only self-heal the missing-library class — anything else (no display,
	// no bundle) is reported honestly, not masked.
	if (!MISSING_LIB_PATTERN.test(message)) {
		logger.warn('[webkit-self-heal] failure is not the missing-library class — reporting as-is, no repair attempted.');
		return { healed: false, ok: false, error: message.split('\n')[0] };
	}
	logger.warn('[webkit-self-heal] missing system libraries detected (container replacement wiped apt packages). Reinstalling webkit deps…');
	const attempts = [
		['sudo', ['npx', 'playwright', 'install-deps', 'webkit']],
		['npx', ['playwright', 'install-deps', 'webkit']],
		['sudo', ['apt-get', 'install', '-y', '-qq', 'libgstreamer1.0-0', 'libgstreamer-plugins-base1.0-0', 'libgstreamer-plugins-bad1.0-0', 'libgtk-4-1', 'libflite1', 'libjxl0.11', 'libmanette-0.2-0', 'libgraphene-1.0-0', 'libenchant-2-2', 'libharfbuzz-icu0', 'libhyphen0', 'libopus0', 'libsecret-1-0', 'libsoup-3.0-0', 'libwebkitgtk-6.0-4', 'libjavascriptcoregtk-6.0-1']]
	];
	for (const [command, args] of attempts) {
		const result = await runImpl(command, args, { timeoutMs: INSTALL_TIMEOUT_MS });
		if (result.ok) break;
		logger.warn(`[webkit-self-heal] ${command} ${args.join(' ')} failed: ${String(result.out).split('\n').slice(-2).join(' ').slice(0, 200)}`);
	}
	const second = await probeWebKit(resolveEngine);
	if (second.ok) {
		logger.log('[webkit-self-heal] WebKit launch probe OK after repair — Safari engine-equivalent restored.');
		return { healed: true, ok: true };
	}
	logger.warn(`[webkit-self-heal] repair did NOT restore WebKit: ${String(second.error?.message ?? second.error).split('\n')[0].slice(0, 200)} — runs will report browser_launch failures honestly.`);
	return { healed: false, ok: false, error: String(second.error?.message ?? second.error).split('\n')[0] };
}
