/**
 * CDP error classification for the DOM Engine connection layer.
 *
 * Errors are plain objects (thrown as structured CdpError values), carrying a
 * stable code, human message, the run/session identity and the page target.
 * The codes let callers tell connection problems (retry/reconnect territory)
 * from command problems (report and move on) from capability gaps (honest
 * "unsupported" results that never fail a run) from timeouts (bounded, never
 * an indefinite wait).
 */

export const CDP_ERROR_CODES = Object.freeze({
	/** No CDP on this browser (non-Chromium engine or remote farm context). */
	UNSUPPORTED: 'cdp.unsupported',
	/** The page does not belong to this run's browser (cross-run isolation). */
	NOT_OWNED: 'cdp.not_owned',
	/** Page or context is already closed. */
	CLOSED: 'cdp.closed',
	/** The command or domain is not supported by this Chromium build. */
	COMMAND_UNSUPPORTED: 'cdp.command_unsupported',
	/** CDP command failed (protocol error, e.g. a bad node handle). */
	COMMAND_FAILED: 'cdp.command_failed',
	/** CDP command did not answer within the configured timeout. */
	TIMEOUT: 'cdp.timeout',
	/** The CDP session detached (browser closed page target, crash). */
	DETACHED: 'cdp.detached',
	/** Browser/connection lost; recoverable while the page is still alive. */
	DISCONNECTED: 'cdp.disconnected',
	/** Recoverable failure exhausted its retry budget. */
	FAILED: 'cdp.failed'
});

/** Connection states for a per-page CDP session. */
export const CDP_STATUS = Object.freeze({
	INITIALIZING: 'initializing',
	CONNECTED: 'connected',
	DISCONNECTED: 'disconnected',
	RECONNECTING: 'reconnecting',
	FAILED: 'failed',
	CLOSED: 'closed'
});

/**
 * Builds a structured CDP error. Always `code` + `message`; identity fields
 * are attached when known so logs and callers can correlate.
 */
export function cdpError(code, message, { runId, targetId, cause, retriable, reason } = {}) {
	const error = Object.assign(new Error(message), { code, runId, targetId });
	if (cause !== undefined) error.cause = cause;
	if (retriable !== undefined) error.retriable = Boolean(retriable);
	if (reason !== undefined) error.reason = reason;
	return error;
}

/** True when the thrown value is one of ours (carries a CDP code). */
export function isCdpError(error) {
	return Boolean(error) && typeof error.code === 'string' && error.code.startsWith('cdp.');
}

/** Maps a raw session/browser failure to a classified CdpError. */
export function classifyCdpFailure(error, context = {}) {
	const message = String(error?.message ?? error ?? '');
	// Remote (connectOverCDP) contexts reject newCDPSession outright.
	if (/newCDPSession|not supported|only.*Chromium/i.test(message)) {
		return cdpError(CDP_ERROR_CODES.DETACHED, 'CDP session detached: ' + message.split('\n')[0].slice(0, 300), { ...context, retriable: false });
	}
	if (/closed|Target closed|Session closed|browser.*disconnected/i.test(message)) {
		return cdpError(CDP_ERROR_CODES.DISCONNECTED, 'CDP connection lost: ' + message.split('\n')[0].slice(0, 300), { ...context, retriable: true });
	}
	return cdpError(CDP_ERROR_CODES.COMMAND_FAILED, 'CDP command failed: ' + message.split('\n')[0].slice(0, 300), { ...context, retriable: false });
}

/** The structured "unsupported capability" RESULT (not an exception). */
export function unsupportedResult(reason) {
	return Object.freeze({ unsupported: true, reason: String(reason).slice(0, 300) });
}
