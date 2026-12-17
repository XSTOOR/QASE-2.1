/**
 * Phase 02 · ticket #22410 — bounded recovery guidance for the browser layer.
 *
 * Small on purpose: the real bounded-retry machinery already lives in the CDP
 * connection manager (reconnectSession / recreateSession, budget + backoff) and
 * in the health monitor's status vocabulary. What the engines lacked is a
 * single honest answer to "an operation just failed on a page — is a bounded
 * recovery available, and what should the operation be marked?"
 *
 * RECOVERABLE only when ALL hold:
 *   - the browser-level health is not terminal (closed/failed/disconnected);
 *   - the page is still open and belongs to this run's browser;
 *   - the failure is transport-level (CDP timeout/detached/disconnected),
 *     NOT a page-level logic error and NEVER a destructive operation.
 * A recovered session is a NEW session, never a continuation: the caller gets
 * {continued: false} and the CDP budget is enforced by the manager itself.
 */
import { HEALTH_STATUS } from './browserHealth.js';
import { CDP_ERROR_CODES } from './cdp/errors.js';

const RECOVERABLE_HEALTH = new Set([HEALTH_STATUS.CONNECTED, HEALTH_STATUS.RECONNECTING, HEALTH_STATUS.UNRESPONSIVE]);
const RECOVERABLE_CDP_CODES = new Set([
	CDP_ERROR_CODES.TIMEOUT,
	CDP_ERROR_CODES.DETACHED,
	CDP_ERROR_CODES.DISCONNECTED
]);

/**
 * @param {object} options
 * @param {object} options.browser        createQaBrowser result (health, cdp, pages).
 * @param {Error}  options.error          The failure to classify.
 * @param {object} [options.page]         The page the operation ran on (optional).
 * @param {boolean} [options.destructive] True when the operation was destructive.
 */
export function classifyRecovery({ browser, error, page, destructive = false }) {
	if (!browser) throw new TypeError('classifyRecovery requires the run browser.');
	const health = browser.health?.snapshot?.();
	const cdpStatus = browser.cdp?.getConnectionStatus?.();

	const verdict = (recoverable, reason, action) => ({ recoverable, reason, action, healthStatus: health?.status ?? null, cdpStatus: cdpStatus ?? null, continued: false });

	if (destructive) return verdict(false, 'destructive operations are never auto-retried', 'mark-failed');
	if (!health) return verdict(false, 'no health monitor attached', 'mark-failed');
	if (health.status === HEALTH_STATUS.CLOSED) return verdict(false, 'browser closed', 'mark-failed');
	if (health.status === HEALTH_STATUS.FAILED) return verdict(false, 'browser failed', 'mark-failed');
	if (health.status === HEALTH_STATUS.DISCONNECTED) return verdict(false, 'browser disconnected', 'mark-blocked');
	if (!RECOVERABLE_HEALTH.has(health.status)) return verdict(false, `browser health ${health.status}`, 'mark-failed');

	if (page) {
		if (page.isClosed?.()) return verdict(false, 'page closed', 'mark-failed');
		if (browser.pages && !browser.pages().includes(page)) return verdict(false, 'page not owned by this run browser', 'mark-failed');
	}

	const code = error?.code;
	if (code && !RECOVERABLE_CDP_CODES.has(code)) return verdict(false, `non-transport failure (${code})`, 'mark-failed');
	if (!code && !/timed? ?out|detached|disconnect|closed/i.test(String(error?.message ?? ''))) return verdict(false, 'non-transport failure', 'mark-failed');

	if (page && browser.cdp?.reconnectSession) {
		return verdict(true, 'transport-level failure on an open owned page — bounded CDP recovery available', 'reconnect-cdp-session');
	}
	return verdict(false, 'no page/session to recover', 'mark-inconclusive');
}

/**
 * Executes the bounded recovery the classification allowed. Never throws;
 * a failed recovery degrades to {recovered: false} so the engine marks the
 * operation failed/blocked rather than retrying forever.
 */
export async function attemptRecovery({ browser, page }) {
	try {
		if (!browser?.cdp?.reconnectSession || !page) return { recovered: false, reason: 'no recovery path', continued: false };
		if (page.isClosed?.()) return { recovered: false, reason: 'page closed', continued: false };
		const summary = await browser.cdp.reconnectSession(page);
		const status = summary?.status ?? null;
		if (status === 'connected') return { recovered: true, status, sessionId: summary?.id ?? null, continued: false };
		return { recovered: false, status, reason: summary?.reason ?? 'session not connected after bounded retry', continued: false };
	} catch (error) {
		return { recovered: false, reason: String(error?.message ?? error).slice(0, 300), continued: false };
	}
}
