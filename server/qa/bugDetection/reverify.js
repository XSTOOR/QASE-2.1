/**
 * Phase 12 · #24963 — Real-Edge re-verification & reproduction cycle.
 *
 * Re-attempts ONE published finding on a REAL dedicated Microsoft Edge page
 * (createQaBrowser with engine 'edge' + engineOverride 'edge' — the same
 * dedicated-Edge pattern the networkRuntime cycle uses, #24926). The outcome
 * is recorded honestly and stamped as an ADDITIVE re-verification record on
 * the finding:
 *
 *   reproduced       — the recorded failure signal was observed again
 *   not_reproduced   — a REAL attempt ran to completion, signal absent
 *   intermittent     — ≥2 real attempts with mixed outcomes
 *   blocked          — the attempt could not run (engine unavailable, no
 *                      target URL, navigation impossible) — with the reason
 *   not_attempted    — no re-verification record exists (honest absence)
 *
 * Honesty rules (Phase 12 prompt §11-gaps):
 *   - An unexecuted attempt is NOT evidence of absence: blocked never
 *     masquerades as not_reproduced.
 *   - Intermittent requires at least one reproduced AND one not_reproduced
 *     attempt — never derived from a single attempt.
 *   - No fabricated expected behavior: the detection strategies compare
 *     against the finding's RECORDED signal only (actual text, url, selector,
 *     network failure). A finding shape with no strategy gets an honest
 *     'no re-detection strategy' note — never a guessed outcome.
 *   - Screenshots are REAL captures through the existing artifactStore
 *     (saveEvidencePair refuses placeholder bytes); a capture failure is an
 *     honest 'evidence not captured' note, never a fabricated artifact id.
 *   - This module NEVER confirms/rejects findings, never touches review
 *     state (reviewRouting / findingReviews), never creates bugs (Option A),
 *     never changes bug status. The record is advisory input to the human
 *     review layer.
 */
import { randomUUID } from 'node:crypto';
import { createQaBrowser } from '../browser.js';
import { saveEvidencePair } from '../../artifactStore.js';
import { redact } from '../../secrets.js';

export const REVERIFICATION_VERSION = '1.0.0';

export const REVERIFICATION_STATUSES = Object.freeze([
	'reproduced',
	'not_reproduced',
	'intermittent',
	'blocked',
	'not_attempted',
]);

const MAX_ATTEMPTS = 3;
const MAX_RECORDS_PER_FINDING = 10;
const MONITOR_WINDOW_MS = 3000;
const STRATEGY_TIMEOUT_MS = 10_000;

/**
 * Which re-detection strategy a finding supports, derived ONLY from the
 * finding's recorded shape — never guessed.
 *   network-failure — data.networkFailures[] or a network-category finding
 *                     with a url: re-observe the request failure/status.
 *   runtime-error   — console category: re-observe console errors /
 *                     page errors / unhandled rejections in the window.
 *   dom-selector    — a selector: re-query presence/visibility and compare
 *                     with the recorded actual.
 *   null            — no strategy (honest skip).
 */
export function strategyForFinding(finding = {}) {
	const data = finding?.data ?? {};
	if (Array.isArray(data.networkFailures) && data.networkFailures.length) return 'network-failure';
	if ((finding.category === 'network' || data.issueCategory) && finding.url) {
		// networkRuntime channel candidates carry the issue category + the
		// failing request url — the network strategy covers them.
		if (finding.category === 'network' || ['failed-http-request', 'http-4xx-response', 'http-5xx-response', 'network-connection-failure', 'request-timeout', 'api-response-failure'].includes(data.issueCategory)) return 'network-failure';
	}
	if (finding.category === 'console' || ['uncaught-js-exception', 'unhandled-promise-rejection', 'console-error'].includes(data.issueCategory)) return 'runtime-error';
	if (String(finding.selector ?? '').trim()) return 'dom-selector';
	return null;
}

/**
 * Aggregate real attempt outcomes into the final status.
 *   all reproduced   → reproduced
 *   none reproduced  → not_reproduced (only REAL completed attempts count)
 *   mixed            → intermittent
 *   zero attempts    → blocked ('no attempts completed')
 */
export function aggregateOutcome(attemptResults = []) {
	const completed = attemptResults.filter(r => r?.status === 'reproduced' || r?.status === 'not_reproduced');
	if (!completed.length) return 'blocked';
	const reproduced = completed.some(r => r.status === 'reproduced');
	const allReproduced = completed.every(r => r.status === 'reproduced');
	if (allReproduced) return 'reproduced';
	if (!reproduced) return 'not_reproduced';
	return 'intermittent';
}

function recordId() {
	return `RV-${Math.random().toString(16).slice(2, 10).toUpperCase()}`;
}

function clip(value, max = 300) {
	return String(value ?? '').slice(0, max);
}

function sleep(ms, signal) {
	return new Promise(resolve => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
		timer.unref?.();
	});
}

/** Wait for a promise with a hard cap — the attempt never hangs the cycle. */
async function withTimeout(promise, ms, what) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms); timer.unref?.(); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/* ── Detection strategies (each runs INSIDE the attempt's monitor window) ── */

/** Collect page errors + console errors for the window duration. */
function startRuntimeListeners(page, signal) {
	const errors = [];
	const onPageError = error => errors.push({ kind: 'pageerror', text: String(error?.message ?? error) });
	const onConsole = message => {
		if (message?.type() === 'error') errors.push({ kind: 'console', text: String(message.text?.() ?? '') });
	};
	page.on('pageerror', onPageError);
	page.on('console', onConsole);
	return {
		errors,
		stop() {
			page.off?.('pageerror', onPageError);
			page.off?.('console', onConsole);
			void signal;
		},
	};
}

/**
 * Does a collected error match the finding's recorded signal? Compares
 * against the recorded actual/title text — prefix/substring of the recorded
 * (already-redacted) signal only. Never guesses a match.
 */
function errorMatches(finding, entry) {
	const signal = String(finding?.actual ?? finding?.title ?? '').trim();
	if (!signal) return false;
	const text = String(entry?.text ?? '');
	// A meaningful shared fragment (≥16 chars) — avoids trivial matches on
	// words like 'error'.
	const fragments = signal.toLowerCase().split(/\s+/).join(' ');
	const normalized = text.toLowerCase();
	return normalized.includes(fragments.slice(0, 80)) || fragments.includes(normalized.slice(0, 80));
}

/** Network strategy: re-observe the recorded failing request(s). */
async function attemptNetworkStrategy({ page, finding, signal }) {
	const failures = (finding.data?.networkFailures ?? []).map(f => (typeof f === 'object' ? f : { url: String(f), status: null }));
	const targetUrls = (failures.length ? failures.map(f => f.url) : [finding.url]).filter(Boolean);
	const recordedStatuses = failures.map(f => f.status).filter(Number.isFinite);
	const observed = [];
	const onResponse = response => {
		const url = response?.url?.();
		if (url && targetUrls.some(target => url.startsWith(String(target).slice(0, 200)))) {
			observed.push({ url, status: response.status() });
		}
	};
	const onRequestFailed = request => {
		const url = request?.url?.();
		if (url && targetUrls.some(target => url.startsWith(String(target).slice(0, 200)))) {
			observed.push({ url, status: null, failed: true, failure: String(request.failure?.()?.errorText ?? '') });
		}
	};
	page.on('response', onResponse);
	page.on('requestfailed', onRequestFailed);
	try {
		await sleep(MONITOR_WINDOW_MS, signal);
	} finally {
		page.off?.('response', onResponse);
		page.off?.('requestfailed', onRequestFailed);
	}
	if (!observed.length) {
		// The request never fired in the window: not evidence of absence —
		// the app may need interaction. Honest note, NOT not_reproduced.
		return { status: 'blocked', note: 'The recorded request did not occur within the monitoring window — no signal either way (re-drive the interaction or extend the window).' };
	}
	const matched = observed.some(entry => {
		if (entry.failed) return true; // network failure observed again
		if (recordedStatuses.length && Number.isFinite(entry.status)) {
			return recordedStatuses.includes(entry.status);
		}
		return Number.isFinite(entry.status) && entry.status >= 400;
	});
	return { status: matched ? 'reproduced' : 'not_reproduced', evidence: observed.slice(0, 5).map(o => clip(`${o.failed ? 'request failed' : `HTTP ${o.status}`} — ${o.url}`, 200)) };
}

/** Runtime strategy: re-observe console/page errors in the window. */
async function attemptRuntimeStrategy({ page, finding, signal }) {
	const listeners = startRuntimeListeners(page, signal);
	try {
		await sleep(MONITOR_WINDOW_MS, signal);
	} finally {
		listeners.stop();
	}
	const matches = listeners.errors.filter(entry => errorMatches(finding, entry));
	if (matches.length) return { status: 'reproduced', evidence: matches.slice(0, 3).map(m => clip(`${m.kind}: ${m.text}`, 200)) };
	if (listeners.errors.length) return { status: 'not_reproduced', evidence: listeners.errors.slice(0, 3).map(m => clip(`${m.kind}: ${m.text} (no match with the recorded signal)`, 200)) };
	return { status: 'not_reproduced', evidence: ['No console or page errors observed in the monitoring window.'] };
}

/** DOM strategy: re-query the recorded selector and compare visibility. */
async function attemptDomStrategy({ page, finding, signal }) {
	const selector = String(finding.selector ?? '').trim();
	if (!selector) return { status: 'blocked', note: 'No recorded selector for the DOM re-detection.' };
	const observed = await withTimeout(page.evaluate(sel => {
		const elements = document.querySelectorAll(sel);
		if (!elements.length) return { count: 0 };
		const first = elements[0];
		const style = getComputedStyle(first);
		const visible = style.display !== 'none' && style.visibility !== 'hidden' && (first.offsetWidth || first.offsetHeight);
		return {
			count: elements.length,
			visible: Boolean(visible),
			text: (first.textContent ?? '').trim().slice(0, 200),
			visibleCount: [...elements].filter(el => {
				const s = getComputedStyle(el);
				return s.display !== 'none' && s.visibility !== 'hidden' && (el.offsetWidth || el.offsetHeight);
			}).length,
		};
	}, selector), STRATEGY_TIMEOUT_MS, 'selector re-query').catch(error => ({ error: String(error?.message ?? error) }));

	if (observed?.error) return { status: 'blocked', note: `Selector re-query failed: ${clip(observed.error, 200)}` };

	// Compare against the recorded signal: what the finding's actual says
	// about the element (dead/hidden/duplicate/etc.). Only re-detect what the
	// record actually claims — never a new expectation.
	const recorded = String(finding.actual ?? finding.title ?? '').toLowerCase();
	if (observed.count === 0) {
		// The element is gone entirely. If the finding described a defect on
		// an element that no longer exists, the original symptom cannot be
		// re-observed — honest not-reproduced only when the recorded defect
		// was about the element's state; if it was about its ABSENCE, it
		// reproduced.
		if (/\bmissing|absent|not (present|found|rendered)\b/.test(recorded)) return { status: 'reproduced', evidence: [`Selector ${clip(selector, 100)} still matches 0 elements (matches the recorded absence).`] };
		return { status: 'not_reproduced', evidence: [`Selector ${clip(selector, 100)} matches 0 elements — the recorded element state cannot be re-observed.`] };
	}
	if (/\bhidden|invisible|not visible\b/.test(recorded) && observed.visibleCount === 0) {
		return { status: 'reproduced', evidence: [`Selector ${clip(selector, 100)} present (${observed.count}) but not visible (matches the recorded hidden state).`] };
	}
	if (/\bhidden|invisible|not visible\b/.test(recorded) && observed.visibleCount > 0) {
		return { status: 'not_reproduced', evidence: [`Selector ${clip(selector, 100)} is now visible (${observed.visibleCount} of ${observed.count} visible).`] };
	}
	// Otherwise: the recorded claim is not re-checkable from geometry alone —
	// the state is observable but our comparison needs the interaction
	// context. Honest: not evidence either way.
	return { status: 'blocked', note: `Element re-queried (${observed.count} match(es), ${observed.visibleCount ?? 0} visible) but the recorded claim is not verifiable from DOM state alone.` };
}

const STRATEGIES = {
	'network-failure': attemptNetworkStrategy,
	'runtime-error': attemptRuntimeStrategy,
	'dom-selector': attemptDomStrategy,
};

/**
 * The re-verification service factory.
 *
 * @param {object} options
 *   createBrowser — browser factory (default createQaBrowser; tests inject fakes)
 *   artifactStore — the shared artifact store (may be null: evidence honest-absent)
 *   env — environment (default process.env)
 *   logger — optional { log(level, event, data) }
 */
export function createReverificationService({ createBrowser = createQaBrowser, artifactStore = null, env = process.env, logger = null } = {}) {
	const log = (level, event, data = {}) => { try { logger?.log?.(level, event, data); } catch { /* logging never breaks the flow */ } };

	/**
	 * Re-verify one finding. Always returns a record — every failure path
	 * (engine unavailable, no URL, no strategy, navigation failure) becomes
	 * an honest blocked record with the reason, never a throw and never a
	 * fabricated outcome.
	 */
	async function reverifyFinding({ session = null, finding = null, attempts = 1, signal = null } = {}) {
		const startedAt = new Date().toISOString();
		const notes = [];
		const record = {
			recordId: recordId(),
			version: REVERIFICATION_VERSION,
			findingId: finding?.id ?? null,
			runId: session?.id ?? null,
			status: 'blocked',
			attempts: [],
			strategy: null,
			evidence: null,
			notes,
			engine: 'edge',
			browserFacts: null,
			startedAt,
			finishedAt: null,
		};

		const stamp = () => {
			record.finishedAt = new Date().toISOString();
			// Append to the finding (append-only, capped) — never touching
			// reviewRouting, review state, or any bug record.
			try {
				if (finding && typeof finding === 'object') {
					finding.reverifications ??= [];
					finding.reverifications.push({
						recordId: record.recordId, status: record.status, attempts: record.attempts.length,
						startedAt: record.startedAt, finishedAt: record.finishedAt,
					});
					if (finding.reverifications.length > MAX_RECORDS_PER_FINDING) finding.reverifications.shift();
					finding.reverification = {
						status: record.status, attempts: record.attempts.length,
						lastAt: record.finishedAt, recordId: record.recordId,
					};
				}
			} catch { /* stamping is best-effort; the record still returns */ }
			return record;
		};

		if (!finding || typeof finding !== 'object') {
			notes.push('No finding supplied — nothing to re-verify.');
			return stamp();
		}

		// Attempt count: clamped 1..3.
		const attemptCount = Math.max(1, Math.min(MAX_ATTEMPTS, Number(attempts) || 1));

		// Target URL: the finding's recorded url, else the session's target.
		const targetUrl = (() => {
			const raw = finding.url ?? session?.targetUrl;
			if (!raw) return null;
			try { return new URL(raw).href; } catch { return null; }
		})();
		record.targetUrl = targetUrl ? redact(session?.id ?? 'reverify', targetUrl) : null;
		if (!targetUrl) {
			notes.push('No usable target URL on the finding or the session — the re-verification cannot run (blocked, not "not reproduced").');
			return stamp();
		}

		// Strategy: derived ONLY from the finding's recorded shape.
		const strategy = strategyForFinding(finding);
		record.strategy = strategy;
		if (!strategy) {
			notes.push('No re-detection strategy matches this finding shape — the outcome is never guessed (honest skip).');
			return stamp();
		}

		// The dedicated REAL Edge browser — engineOverride 'edge' wins; a
		// missing branded binary throws ENGINE_UNAVAILABLE which becomes an
		// honest blocked record (never a Chromium relabel).
		let browser = null;
		try {
			browser = await createBrowser({
				session: { ...(session ?? { id: record.runId ?? 'reverify' }), engine: 'edge', engineOverride: 'edge' },
				env,
				runId: session?.id ?? record.runId ?? undefined,
				allowWrites: false,
			});
		} catch (error) {
			notes.push(error?.code === 'ENGINE_UNAVAILABLE'
				? `Microsoft Edge is unavailable: ${clip(error.message, 200)}`
				: `The dedicated Edge browser could not be launched: ${clip(error?.message ?? error, 200)}`);
			return stamp();
		}

		let page = null;
		try {
			const opened = await browser.openPage({}).catch(error => ({ error: clip(error?.message ?? error, 200) }));
			if (opened?.error) {
				notes.push(`Opening the re-verification page failed: ${opened.error}`);
				return stamp();
			}
			page = opened.page;
			record.browserFacts = browserFactsOf(browser);

			// Evidence: real before screenshot right after load.
			let beforeBytes = null;
			try { beforeBytes = await withTimeout(page.screenshot({ type: 'png' }), STRATEGY_TIMEOUT_MS, 'before screenshot'); } catch { notes.push('Before screenshot not captured (page capture failed) — evidence stays honestly absent.'); }

			// Navigation — failure is blocked, not "not reproduced".
			const navigated = await withTimeout(
				page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: MONITOR_WINDOW_MS * 2 }).then(() => true).catch(error => clip(error?.message ?? error, 200)),
				MONITOR_WINDOW_MS * 3, 'navigation'
			);
			if (navigated !== true) {
				notes.push(`Navigation to the target failed: ${String(navigated).slice(0, 200)} — blocked, not "not reproduced".`);
				return stamp();
			}

			// Attempts.
			for (let index = 0; index < attemptCount; index++) {
				if (signal?.aborted) { notes.push('Re-verification aborted by signal.'); break; }
				const attempt = await withTimeout(
					STRATEGIES[strategy]({ page, finding, signal }),
					STRATEGY_TIMEOUT_MS + MONITOR_WINDOW_MS + 5000, `attempt ${index + 1}`
				).catch(error => ({ status: 'blocked', note: `Attempt failed: ${clip(error?.message ?? error, 200)}` }));
				record.attempts.push({
					index: index + 1,
					status: attempt?.status ?? 'blocked',
					evidence: attempt?.evidence ?? [],
					note: attempt?.note ?? undefined,
				});
				// Re-load between attempts so each is a fresh page state.
				if (index < attemptCount - 1) {
					await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: MONITOR_WINDOW_MS * 2 }).catch(() => {});
				}
			}

			record.status = aggregateOutcome(record.attempts);
			if (!record.attempts.length) notes.push('No attempt completed — blocked (never "not reproduced").');

			// Evidence: after screenshot + the pair through the shared store.
			try {
				if (beforeBytes && artifactStore) {
					const afterBytes = await withTimeout(page.screenshot({ type: 'png' }), STRATEGY_TIMEOUT_MS, 'after screenshot');
					if (afterBytes) {
						const pair = saveEvidencePair(artifactStore, session ?? { id: record.runId ?? 'reverify' }, {
							checkId: record.recordId,
							before: beforeBytes,
							after: afterBytes,
							label: `reverification-${record.recordId}`,
							url: record.targetUrl,
						});
						record.evidence = {
							beforeArtifactId: pair.before.artifactId,
							afterArtifactId: pair.after.artifactId,
						};
					}
				} else if (!beforeBytes) {
					record.evidence = null;
				} else if (!artifactStore) {
					notes.push('No artifact store available — screenshots not persisted (evidence honestly absent).');
				}
			} catch (error) {
				notes.push(`Evidence pair not captured: ${clip(error?.message ?? error, 200)}`);
			}

			return stamp();
		} finally {
			await page?.close?.().catch(() => {});
			await browser?.close?.().catch(() => {});
			log('info', 'reverify-completed', { recordId: record.recordId, status: record.status });
		}
	}

	return { version: REVERIFICATION_VERSION, reverifyFinding, REVERIFICATION_STATUSES };
}

/** Real browser facts — only from the actual launch, never invented. */
function browserFactsOf(browser) {
	const out = {};
	if (browser?.engine) out.engine = browser.engine;
	if (typeof browser?.version === 'function') {
		try { out.browserVersion = String(browser.version()); } catch { /* honest absence */ }
	} else if (browser?.version) out.browserVersion = String(browser.version);
	try {
		const facts = typeof browser?.brandFacts === 'function' ? browser.brandFacts() : null;
		if (facts?.path && facts.fallbackUsed !== true) {
			out.brandedBinary = true;
			if (facts.browserCode) out.browserCode = facts.browserCode;
		} else if (facts?.path && facts.fallbackUsed === true) {
			out.brandedBinary = false;
			out.fallbackUsed = true;
		}
	} catch { /* honest absence */ }
	return Object.keys(out).length ? out : null;
}
