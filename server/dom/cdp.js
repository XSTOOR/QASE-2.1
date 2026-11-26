/**
 * CDP connection manager for the DOM Inspection Engine (Phase 3.1).
 *
 * A thin, pooled service over the QA engine's existing Playwright bridge:
 * it never launches a browser — it borrows the bridge's pages, asks each
 * page's context for a DevTools session (one cached per page), wraps `send`
 * with structured error codes, gates honestly on Chromium (CDP is a
 * Chromium protocol), and disposes every session at run end.
 *
 * Deviation note: the request cites a completed "Phase 2 CDP Connection
 * Manager" — no such module exists in this tree; this module is that
 * foundation.
 */
import { createOperationalLogger } from '../operationalLogger.js';

const logger = createOperationalLogger({ component: 'dom-engine' });

export const DOM_CDP_CODES = Object.freeze({
	UNAVAILABLE: 'DOM_CDP_UNAVAILABLE',
	COMMAND_FAILED: 'DOM_CDP_COMMAND_FAILED',
});

/**
 * @param {object} bridge  the QA engine browser layer (server/qa/browser.js
 *                         createQaBrowser result): `engine`, `openPage`, …
 */
export function createCdpManager({ bridge }) {
	const sessions = new Map(); // page -> { cdp, detached }
	let disposed = false;

	const ensure = () => {
		if (disposed) throw Object.assign(new Error('The CDP manager was disposed.'), { code: DOM_CDP_CODES.UNAVAILABLE });
		if (!bridge) throw Object.assign(new Error('The CDP manager needs the run browser bridge.'), { code: DOM_CDP_CODES.UNAVAILABLE });
	};

	/** True when the run's engine can speak CDP (Chromium only, honestly). */
	const available = () => Boolean(bridge && bridge.engine === 'chromium');

	/**
	 * Acquires (and caches) the CDP session for a page the bridge already
	 * opened. Returns { page, session, send } where `send` is bound to the
	 * page, or { page, error, send } with an honest skipped wrapper when the
	 * engine is not Chromium. Never launches a browser.
	 */
	async function session(page) {
		ensure();
		if (!available()) {
			const error = Object.assign(new Error(`CDP needs Chromium; this run uses ${bridge.engine}.`), { code: DOM_CDP_CODES.UNAVAILABLE });
			return { page, error, send: async () => skipped('CDP needs Chromium') };
		}
		let entry = sessions.get(page);
		if (!entry || entry.detached) {
			const cdp = await openSession(page);
			entry = sessions.get(page);
			if (!entry) return { page, error: cdp, send: async () => ({ status: 'failed', reason: 'The CDP session could not be opened.', code: DOM_CDP_CODES.UNAVAILABLE }) };
		}
		return { page, session: entry.cdp, send: (command, params) => send(page, command, params) };
	}

	async function openSession(page) {
		try {
			const cdp = await page.context().newCDPSession(page);
			sessions.set(page, { cdp, detached: false });
			page.once('close', () => {
				const entry = sessions.get(page);
				if (entry) { entry.detached = true; entry.cdp.detach().catch(() => {}); sessions.delete(page); }
			});
			return null;
		} catch (error) {
			return Object.assign(new Error(`The CDP session could not be opened: ${String(error?.message).split('\n')[0].slice(0, 200)}`), { code: DOM_CDP_CODES.UNAVAILABLE });
		}
	}

	/** Command wrapper: one place that turns CDP failures into coded results. */
	async function send(page, command, params) {
		ensure();
		if (!available()) return skipped('CDP needs Chromium');
		let entry = sessions.get(page);
		if (!entry || entry.detached) {
			const failure = await openSession(page);
			if (failure) return { status: 'failed', reason: failure.message, code: failure.code };
			entry = sessions.get(page);
		}
		try {
			const result = await entry.cdp.send(command, params);
			return { status: 'completed', result };
		} catch (error) {
			// Navigation destroyed the session: drop it so the next send re-opens.
			const fatal = /destroyed|detached|Target closed|Session closed|Cannot find/i.test(String(error?.message));
			if (fatal) { entry.detached = true; sessions.delete(page); }
			return { status: 'failed', reason: `CDP ${command} failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, code: fatal ? DOM_CDP_CODES.UNAVAILABLE : DOM_CDP_CODES.COMMAND_FAILED };
		}
	}

	const skipped = reason => ({ status: 'skipped', reason });

	/** Disposes every cached session (double-dispose is a no-op). */
	async function dispose() {
		if (disposed) return;
		disposed = true;
		for (const entry of [...sessions.values()]) entry.cdp.detach().catch(() => {});
		sessions.clear();
	}

	return Object.freeze({ session, send, available, dispose, size: () => sessions.size });
}
