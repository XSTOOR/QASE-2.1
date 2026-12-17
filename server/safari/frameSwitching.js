/**
 * Safari DOM Intelligence Engine — Phase 04 · Frame-switching service
 * (ticket #23653). W3C WebDriver frame context management for Safari.
 *
 * Wraps the standard WebDriver frame-switching commands on the selenium
 * driver exposed by the page facade's session (W3C: Switch To Frame / Parent
 * Frame / Default Content). SAFARI-SPECIFIC honesty:
 * - No CDP, no Chromium APIs, no Target.attach — W3C commands only.
 * - Frame availability is validated before switching (stale/released frames
 *   are reacquired via a bounded retry, then recorded honestly).
 * - Timeouts are configurable (QASE_SAFARI_FRAME_SWITCH_TIMEOUT_MS, default
 *   10000) and enforced with Promise.race — a slow/hung driver command can
 *   never wedge the inspection.
 * - The original context is ALWAYS restored in finally (defaultContent).
 * - One frame-switch failure NEVER aborts the inspection: runWithFrame
 *   isolates per-frame failures into honest result records.
 *
 * HONESTY: unit tests run against LABELED FAKES implementing the W3C
 * switchTo surface. Live Safari validation deferred until a real macOS
 * WebDriver endpoint exists (deviation authorized 2026-12-08).
 */

import { safariResult } from './errors.js';

const DEFAULT_SWITCH_TIMEOUT_MS = 10000;
const DEFAULT_STALE_RETRIES = 1;

export const FRAME_SWITCH_TIMEOUT_ENV = 'QASE_SAFARI_FRAME_SWITCH_TIMEOUT_MS';

function readTimeoutMs(env) {
	const raw = Number(env?.[FRAME_SWITCH_TIMEOUT_ENV] ?? NaN);
	return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_SWITCH_TIMEOUT_MS;
}

function withTimeout(promise, timeoutMs, label) {
	let timer = null;
	const timeout = new Promise(resolve => {
		timer = setTimeout(() => resolve(safariResult('initialization_failed', {
			reason: `frame switch timed out after ${timeoutMs}ms (${label})`
		})), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Extracts the W3C switchTo surface from a driver. Throws a clear TypeError when absent. */
function switchToOf(driver) {
	const switchTo = driver?.switchTo;
	if (!switchTo || typeof switchTo.frame !== 'function' || typeof switchTo.defaultContent !== 'function') {
		throw new TypeError('frameSwitching requires a WebDriver driver exposing W3C switchTo.frame/defaultContent');
	}
	return switchTo;
}

export function createFrameSwitchingService({ driver, env = {}, logger = null, timeoutMs = null, staleRetries = DEFAULT_STALE_RETRIES } = {}) {
	const effectiveTimeoutMs = timeoutMs ?? readTimeoutMs(env);
	const record = { switches: 0, timeouts: 0, staleRetried: 0, failures: 0 };
	const switchTo = switchToOf(driver);

	/** W3C switch to a frame (by id | element | index). */
	async function switchToFrame(frame) {
		record.switches += 1;
		return withTimeout(Promise.resolve().then(() => switchTo.frame(frame)), effectiveTimeoutMs, 'switchTo.frame');
	}

	/** W3C switch to the parent frame. */
	async function switchToParentFrame() {
		record.switches += 1;
		return withTimeout(Promise.resolve().then(() => switchTo.parentFrame?.() ?? switchTo.defaultContent()), effectiveTimeoutMs, 'switchTo.parentFrame');
	}

	/** W3C return to the main document context. */
	async function switchToDefaultContent() {
		record.switches += 1;
		return withTimeout(Promise.resolve().then(() => switchTo.defaultContent()), effectiveTimeoutMs, 'switchTo.defaultContent');
	}

	/**
	 * Stale-frame handling: a NoSuchFrameError / StaleElementReferenceError
	 * is retried once after a bounded reacquire (caller-supplied revalidate),
	 * then recorded as an honest failure.
	 */
	async function switchToFrameValidated(frame, { revalidate } = {}) {
		for (let attempt = 0; attempt <= staleRetries; attempt += 1) {
			if (typeof revalidate === 'function') {
				const stillThere = await revalidate();
				if (stillThere === false || stillThere?.ok === false) {
					record.failures += 1;
					return safariResult('initialization_failed', {
						reason: 'frame removed during inspection (stale frame reference)'
					});
				}
			}
			try {
				const raw = await switchToFrame(frame);
				// A timed-out switch resolves (does not throw) with a failure
				// result — propagate it verbatim, never launder into success.
				if (raw && typeof raw === 'object' && raw.ok === false) {
					record.timeouts += 1;
					return raw;
				}
				return safariResult('initialized', { data: { frame } });
			} catch (error) {
				if (isStaleFrameError(error) && attempt < staleRetries) {
					record.staleRetried += 1;
					continue;
				}
				record.failures += 1;
				if (isTimeoutResult(error)) return error;
				return safariResult('initialization_failed', {
					reason: `WebDriver frame-switch failure: ${describeError(error)}`
				});
			}
		}
		record.failures += 1;
		return safariResult('initialization_failed', { reason: 'frame switch exhausted retries' });
	}

	/**
	 * Runs `operation` inside a frame context and ALWAYS restores the
	 * original (default) content afterwards. Per-frame failure isolation:
	 * the operation's result is returned verbatim; a switch failure becomes
	 * an honest failure record — never an exception that kills the run.
	 */
	async function runWithFrame(frame, operation, { revalidate } = {}) {
		const switchResult = await switchToFrameValidated(frame, { revalidate });
		if (switchResult.ok !== true) return switchResult;
		try {
			const result = await operation();
			return result;
		} catch (error) {
			record.failures += 1;
			return safariResult('initialization_failed', {
				reason: `frame operation failed: ${describeError(error)}`
			});
		} finally {
			try {
				const restore = await switchToDefaultContent();
				if (restore && typeof restore === 'object' && restore.ok === false && logger?.warn) {
					logger.warn(`default-content restore timed out: ${restore.reason ?? 'unknown'}`);
				}
			} catch (error) {
				if (logger?.warn) logger.warn(`default-content restore failed: ${describeError(error)}`);
				record.failures += 1;
			}
		}
	}

	function stats() {
		return { ...record, timeoutMs: effectiveTimeoutMs, staleRetries };
	}

	return { switchToFrame, switchToParentFrame, switchToDefaultContent, switchToFrameValidated, runWithFrame, stats };
}

function isStaleFrameError(error) {
	const name = String(error?.name ?? '');
	const message = String(error?.message ?? '');
	return name === 'NoSuchFrameError'
		|| name === 'StaleElementReferenceError'
		|| /no such frame|stale element|frame.*not found/i.test(message);
}

function isTimeoutResult(error) {
	return Boolean(error) && typeof error === 'object' && error.ok === false
		&& /timed out/.test(String(error?.reason ?? ''));
}

function describeError(error) {
	return String(error?.message ?? error ?? 'unknown error').slice(0, 300);
}
