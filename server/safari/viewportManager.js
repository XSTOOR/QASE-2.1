/**
 * Safari CSS & Layout Analysis — Phase 06 · viewport manager
 * (ticket #23872).
 *
 * Sets/restores the Safari window rect via the WebDriver
 * set-window-rect command through webDriverManager.execute (the generic
 * bounded runner — phase 02 established no command allowlist). Honest
 * failure when the command is unsupported by the remote endpoint or the
 * session is not connected.
 *
 * NOTE: viewport profiles are TESTING profiles, not real-device
 * guarantees (spec 2.9 honesty rule).
 */
import { safariResult } from './errors.js';
import { createSafariLogger } from './logging.js';

/** Creates the Safari viewport manager. */
export function createSafariViewportManager(options = {}) {
	const webDriverManager = options.webDriverManager ?? null;
	const logger = options.logger ?? createSafariLogger();
	let savedRect = null;

	if (!webDriverManager) {
		throw Object.assign(new Error('createSafariViewportManager requires a webDriverManager.'), { code: 'VIEWPORT_MANAGER_NO_DRIVER' });
	}

	/**
	 * Sets the viewport (window rect) to {width, height}. Returns the
	 * honest result; never fabricates success.
	 */
	async function setViewport({ width, height } = {}) {
		const w = Math.floor(Number(width));
		const h = Math.floor(Number(height));
		if (!Number.isInteger(w) || !Number.isInteger(h) || w < 200 || h < 200) {
			return safariResult('failed', { reason: `Invalid viewport dimensions ${width}x${height}: width/height must be integers ≥ 200.` });
		}
		const result = await webDriverManager.execute('set-window-rect', (driver) => driver.manage().window().setRect({ width: w, height: h }));
		if (result.status !== 'initialized' && result.ok === false) {
			return safariResult('partially_supported', {
				reason: `set-window-rect failed: ${result.reason ?? 'command rejected by the remote WebDriver'} — viewport change NOT applied`,
				data: result.data ?? null,
			});
		}
		return safariResult('initialized', { data: { width: w, height: h } });
	}

	/** Reads the current window rect (for restore). */
	async function getViewport() {
		const result = await webDriverManager.execute('get-window-rect', (driver) => driver.manage().window().getRect());
		if (result.status !== 'initialized' && result.ok === false) {
			return safariResult('partially_supported', { reason: `get-window-rect failed: ${result.reason ?? 'command rejected'}` });
		}
		const rect = result?.data?.value ?? result?.value ?? null;
		if (!rect || typeof rect.width !== 'number') {
			return safariResult('partially_supported', { reason: 'get-window-rect returned no usable rect — viewport state unknown' });
		}
		return safariResult('initialized', { data: { value: rect } });
	}

	/** Saves the current rect so restore() can return to it. */
	async function save() {
		const result = await getViewport();
		if (result.status === 'initialized' && result.data?.value) {
			savedRect = { ...result.data.value };
			return safariResult('initialized', { data: { value: savedRect } });
		}
		return result;
	}

	/** Restores the previously saved rect (no-op when none saved). */
	async function restore() {
		if (!savedRect) {
			return safariResult('initialized', { data: { restored: false, reason: 'no saved rect to restore' } });
		}
		const result = await webDriverManager.execute('set-window-rect', (driver) => driver.manage().window().setRect({ ...savedRect }));
		savedRect = null;
		if (result.status !== 'initialized' && result.ok === false) {
			return safariResult('partially_supported', { reason: `restore failed: ${result.reason ?? 'command rejected'} — viewport may be left at the validation size` });
		}
		return safariResult('initialized', { data: { restored: true } });
	}

	return { setViewport, getViewport, save, restore };
}
