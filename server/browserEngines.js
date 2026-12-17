/**
 * Multi-browser engine registry.
 *
 * Chromium is the primary engine and runs unchanged. Firefox runs headless
 * natively. Playwright's WPE headless WebKit build segfaults in containers
 * without a GPU/display (null-ip crash inside libWPEWebKit during view
 * creation — microsoft/playwright#13875, #42940); the bundled GTK MiniBrowser
 * works under Xvfb, so WebKit resolves to that executable when a display is
 * available.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';

export const ENGINE_IDS = ['chromium', 'firefox', 'webkit', 'edge'];

const registry = [
	{ id: 'chromium', label: 'Chromium (Chrome)', available: true, reason: null },
	{ id: 'firefox', label: 'Firefox', available: true, reason: null },
	{ id: 'webkit', label: 'WebKit (Safari engine)', available: true, reason: null },
	// UCB-04 (#24463): Edge as a FIRST-CLASS engine id. It launches the
	// branded Microsoft Edge binary via the Chromium engine type (the same
	// branded-binary mechanism the environment path already used) — never
	// bundled Chromium relabeled as Edge. Availability is the REAL local
	// registry probe; unavailable → honest reason, callers fall back only
	// when they explicitly choose to.
	{ id: 'edge', label: 'Microsoft Edge (branded binary)', available: true, reason: null }
];

let xvfb = null; // { proc, display, ready }

/** The PID written in an X lock file, if any. (webkitLaunch.test contract) */
function lockPid(lockPath) {
	try { return Number(readFileSync(lockPath, 'utf8').trim()) || undefined; } catch { return undefined; }
}

/** True when the display's Xvfb process is alive (our child, or the PID in its lock file). */
export function displayAlive(lockPath, proc) {
	if (proc) return proc.exitCode === null && !proc.killed;
	const pid = lockPid(lockPath);
	if (!pid) return false;
	try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/**
 * Lazily start one Xvfb display for this process. Idempotent; kept as a plain
 * child process handle so it dies with the server (no nohup/&/disown).
 */
export async function ensureXvfb(display = ':77', { restart = false } = {}) {
	if (process.platform !== 'linux') return null;
	if (!/^:\d+$/.test(display)) return null;
	if (process.env.QASE_DISABLE_XVFB === 'true') return null;
	if (restart) {
		try { xvfb?.proc?.kill(); } catch { /* already gone */ }
		xvfb = null;
	}
	const lockPath = `/tmp/.X${display.replace(':', '')}-lock`;
	// #24397 stale-display hardening: after a container replacement the Xvfb
	// that created the lock/socket died, but BOTH files can linger. Only a
	// socket that ACCEPTS a connection proves a live X server. Anything else
	// is stale state: remove it and start a fresh display.
	const socketPath = `/tmp/.X11-unix/X${display.replace(':', '')}`;
	const probe = () => new Promise(resolve => {
		const socket = connect(socketPath);
		const finish = ok => { socket.destroy(); resolve(ok); };
		socket.setTimeout(400, () => finish(null));
		socket.on('connect', () => finish(true));
		socket.on('error', error => finish(['ENOENT', 'ECONNREFUSED'].includes(error.code) ? false : null));
	});
	// A PID can be recycled after a container restart. Give a starting server
	// time to bind, but only reuse a display that actually accepts connections.
	let socketAlive = await probe();
	if (socketAlive === false && displayAlive(lockPath)) {
		for (let i = 0; i < 10 && socketAlive === false; i++) {
			await new Promise(resolve => setTimeout(resolve, 100));
			socketAlive = await probe();
		}
	}
	if (socketAlive === null) return null; // Unknown ownership or a busy server. Leave its files alone.
	if (socketAlive) {
		if (xvfb?.display === display && xvfb.ready) return xvfb;
		xvfb = { proc: null, display, ready: true };
		return xvfb;
	}
	for (const stale of [lockPath, socketPath]) {
		try { rmSync(stale, { force: true }); } catch { /* best effort; spawn will fail honestly below */ }
	}
	return await new Promise(resolve => {
		let settled = false;
		const proc = spawn('Xvfb', [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
		// The display daemon must not hold the process open (test runner exits,
		// dev servers restart) — it stays alive only while the parent lives.
		proc.unref();
		const done = ok => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			xvfb = ok ? { proc, display, ready: true } : null;
			resolve(xvfb);
		};
		const timer = setTimeout(() => done(false), 4000);
		proc.on('exit', () => done(false));
		proc.on('error', () => done(false));
		setTimeout(async () => {
			if (!settled) done(await probe() === true && displayAlive(lockPath, proc));
		}, 1500);
	});
}

/**
 * Resolve an engine id to its playwright launcher. Returns
 * { id, type, launch: {...}, available, reason }.
 */
export async function resolveEngine(engineId = 'chromium', { platform = process.platform, exists = existsSync, ensureDisplay = ensureXvfb, localEntry = null } = {}) {
	const id = ENGINE_IDS.includes(engineId) ? engineId : 'chromium';
	if (id === 'chromium') {
		return { id, type: chromium, launch: {}, available: true, reason: null };
	}
	if (id === 'edge') {
		// UCB-04: the branded Microsoft Edge binary. The local registry probe
		// is the honest availability source; an injected localEntry (test or
		// pre-probed cache) short-circuits the disk probe.
		const entry = localEntry ?? await edgeRegistryEntry();
		if (!entry || entry.status !== 'present' || !entry.executablePath) {
			return { id, type: chromium, launch: {}, available: false, reason: 'The branded Microsoft Edge binary is not installed on this server.' };
		}
		return { id, type: chromium, launch: { executablePath: entry.executablePath }, available: true, reason: null, branded: true, browserCode: 'edge', detectedVersion: entry.version ?? null };
	}
	if (id === 'firefox') {
		// Headless Firefox launches natively; the only unavailable case is a
		// missing browser bundle (e.g. `playwright install firefox` not run).
		if (!exists(firefox.executablePath())) {
			return { id, type: firefox, launch: {}, available: false, reason: 'The Firefox browser bundle is not installed on this server.' };
		}
		return {
			id, type: firefox,
			// OCSP/CRLite revocation fetches can hang or fail in server
			// containers with restricted egress; Firefox then refuses
			// VALID certificates with SSL_ERROR_BAD_CERT_DOMAIN-style
			// interstitials (observed on www.drytis.com: Chromium and
			// openssl both verify the chain clean). Soft-fail revocation
			// is the browser default posture for exactly this reason —
			// an unreachable OCSP responder must not masquerade as a
			// revoked cert. Chain/signature/expiry validation stays on.
			launch: {
				firefoxUserPrefs: {
					'security.OCSP.require': false,
					'security.pki.crlite_mode': 1,
					'security.OCSP.enabled': 1
				}
			},
			available: true, reason: null
		};
	}
	// Ask Playwright for its platform/version-specific executable. A Windows
	// installation has Playwright.exe, not a Linux minibrowser-gtk directory.
	const executable = webkit.executablePath();
	const gtk = join(dirname(executable), 'minibrowser-gtk');
	const useGtk = platform === 'linux' && exists(join(gtk, 'MiniBrowser')) && exists(join(gtk, 'lib'));
	if (!useGtk) {
		return {
			id, type: webkit, launch: {}, available: exists(executable),
			reason: exists(executable) ? null : 'The WebKit browser bundle is not installed on this server. Run: npx playwright install webkit'
		};
	}
	// Retain the Linux/container WPE crash workaround only where GTK exists.
	const display = await ensureDisplay();
	if (!display?.ready) {
		return { id, type: webkit, launch: {}, available: false, reason: 'No display available for the WebKit (Safari engine) browser.' };
	}
	return {
		id,
		type: webkit,
		launch: {
			executablePath: join(gtk, 'MiniBrowser'),
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				LANG: process.env.LANG,
				DISPLAY: display.display,
				LD_LIBRARY_PATH: `${gtk}/lib:${gtk}/sys/lib${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`
			}
		},
		available: true,
		reason: null
	};
}

export function engineRegistry() {
	return registry.map(entry => ({ ...entry }));
}

/** Availability check used by the public registry endpoint. */
export async function engineRegistryResolved() {
	const resolved = [];
	for (const entry of registry) {
		const engine = await resolveEngine(entry.id);
		resolved.push({ id: entry.id, label: entry.label, available: engine.available, reason: engine.reason });
	}
	return resolved;
}

export function isEngineId(engineId) {
	return typeof engineId === 'string' && ENGINE_IDS.includes(engineId);
}

/** UCB-04: the local registry entry for the branded Edge binary (null when absent). */
async function edgeRegistryEntry() {
	try {
		const { localBrowserEntry } = await import('./localBrowserRegistry.js');
		return await localBrowserEntry('edge');
	} catch {
		return null;
	}
}
