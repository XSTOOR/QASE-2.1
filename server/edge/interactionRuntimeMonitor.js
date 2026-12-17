/**
 * Edge DOM Phase 08 · browser event & runtime monitor (ticket #24492).
 *
 * Attaches read-only Playwright listeners to a live Edge page and records
 * what the BROWSER actually did during an interaction step — console
 * errors, page errors (uncaught exceptions), network requests/failures,
 * dialogs, popups, crashes. Events are associated to test cases by the
 * interaction run service; this monitor never files findings on its own.
 *
 * Attribution discipline (Phase 08 request):
 *   - Every event records the page URL at capture time and the
 *     stepId/interactionId of the active step (when a step is running).
 *   - Third-party errors (scripts outside the tested origin) are recorded
 *     with party: 'external' and are NEVER counted against the app — the
 *     association layer decides, and unrelated third-party errors are not
 *     blamed on the application.
 *   - Dialogs and popups are observed, recorded, and DISMISSED with the
 *     safest handler (accept for alert/confirm/prompt unless the step
 *     needs otherwise; prompt answers are never invented — the step
 *     supplies one or the dialog is accepted empty).
 *   - Bounded buffers with honest dropped-event counters (nothing is
 *     silently truncated away).
 *
 * DOM change validation (§2.13) is served by the mutation recorder from
 * Phase 05 (server/edge/mutationRecorder.js over the shared in-page
 * recorder) — this monitor does NOT duplicate that machinery; it only
 * exposes hooks the run service uses to drain and diff.
 */
export const EDGE_RUNTIME_MONITOR_VERSION = '1.0.0';

const MAX_EVENTS = 1000;

function originOf(url) {
	try { return new URL(url).origin; } catch { return null; }
}

/**
 * Create the Edge runtime monitor.
 *
 * @param {object} options
 *   page    — live Playwright page from the Edge session layer (required)
 *   origin  — tested origin for first-party attribution (optional — falls
 *             back to the page's own origin)
 *   logger  — structured logger (optional)
 */
export function createEdgeRuntimeMonitor({ page, origin, logger } = {}) {
	if (!page || typeof page.on !== 'function') {
		throw Object.assign(new Error('The Edge runtime monitor requires a live Playwright page.'), { code: 'EDGE_RUNTIME_NO_PAGE' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };

	const testedOrigin = origin ?? originOf(page.url?.() ?? '');
	const state = {
		events: [],
		dropped: 0,
		issues: [],
		pages: 0,
		dialogs: 0,
		popups: 0,
		consoleErrors: 0,
		pageErrors: 0,
		failedRequests: 0,
		crashes: 0,
	};
	const subscriptions = [];
	let activeStep = null;
	let closed = false;

	function listen(name, fn) {
		const wrapped = (...args) => {
			try { fn(...args); } catch (error) {
				if (!state.issues.includes('monitor handler failed')) state.issues.push('monitor handler failed');
				log.warn('edge-runtime.handler-failed', { event: name, error: String(error?.message ?? error) });
			}
		};
		page.on(name, wrapped);
		subscriptions.push([name, wrapped]);
	}

	function record(type, fields) {
		const event = {
			id: `rt-${state.events.length + 1}-${Date.now().toString(36)}`,
			type, ts: Date.now(),
			pageUrl: safeUrl(),
			stepId: activeStep?.stepId ?? null,
			interactionId: activeStep?.interactionId ?? null,
			...fields,
		};
		if (state.events.length >= MAX_EVENTS) {
			state.events.shift();
			state.dropped += 1;
		}
		state.events.push(event);
		return event;
	}

	function safeUrl() {
		try { return page.url(); } catch { return null; }
	}

	function isSameOrigin(url) {
		const target = originOf(url);
		return target != null && testedOrigin != null && target === testedOrigin;
	}

	listen('console', (message) => {
		const location = message.location?.() ?? {};
		const level = message.type?.() ?? 'log';
		const text = String(message.text?.() ?? '');
		const event = record('console', {
			level,
			text: text.slice(0, 500),
			source: location.url ?? null,
			line: location.lineNumber ?? null,
			party: isSameOrigin(location.url) ? 'first-party' : location.url ? 'external' : 'unknown',
		});
		if (level === 'error') state.consoleErrors += 1;
		return event;
	});

	listen('pageerror', (error) => {
		const message = String(error?.message ?? error ?? '');
		record('runtime-exception', {
			errorType: error?.name ?? 'Exception',
			message: message.slice(0, 500),
			party: 'first-party', // pageerror only fires for page scripts
		});
		state.pageErrors += 1;
	});

	listen('request', (request) => {
		const url = request.url?.() ?? '';
		record('network-request', {
			url: url.slice(0, 500),
			method: request.method?.() ?? null,
			resourceType: request.resourceType?.() ?? null,
			party: isSameOrigin(url) ? 'first-party' : 'external',
			state: 'pending',
		});
	});

	listen('requestfailed', (request) => {
		const url = request.url?.() ?? '';
		const failure = request.failure?.()?.errorText ?? 'transport failure';
		record('network-failure', {
			url: url.slice(0, 500),
			method: request.method?.() ?? null,
			resourceType: request.resourceType?.() ?? null,
			party: isSameOrigin(url) ? 'first-party' : 'external',
			error: failure,
		});
		state.failedRequests += 1;
	});

	listen('response', (response) => {
		const status = response.status?.() ?? null;
		if (status != null && status >= 400) {
			const url = response.url?.() ?? '';
			record('network-error-response', {
				url: url.slice(0, 500),
				status,
				party: isSameOrigin(url) ? 'first-party' : 'external',
			});
		}
	});

	listen('dialog', async (dialog) => {
		const type = dialog.type?.() ?? 'unknown';
		state.dialogs += 1;
		record('dialog', {
			dialogType: type,
			message: String(dialog.message?.() ?? '').slice(0, 300),
		});
		// Safest dismissal: accept. A prompt answer is never invented — a
		// step-supplied answer (activeStep.promptAnswer) is used when
		// present, otherwise the dialog is accepted empty.
		try {
			if (type === 'prompt' && activeStep?.promptAnswer != null) {
				await dialog.accept(activeStep.promptAnswer);
			} else {
				await dialog.accept().catch(() => dialog.dismiss());
			}
		} catch (error) {
			log.warn('edge-runtime.dialog-dismiss-failed', { type, error: String(error?.message ?? error) });
		}
	});

	listen('popup', (popupPage) => {
		state.popups += 1;
		const url = (() => { try { return popupPage.url?.() ?? null; } catch { return null; } })();
		record('popup', { url: url ? url.slice(0, 500) : null });
		// Popups are recorded, not adopted into the test flow; they are
		// closed immediately so no orphan page lingers.
		popupPage.close?.().catch(() => {});
	});

	listen('crash', () => {
		state.crashes += 1;
		record('crash', {});
	});

	listen('close', () => {
		closed = true;
	});

	state.pages += 1;

	/**
	 * Mark the active step (association scope). Returns a restore function.
	 * The run service calls this around every dispatched action so events
	 * land on the right test case.
	 */
	function beginStep({ stepId, interactionId, promptAnswer } = {}) {
		activeStep = { stepId, interactionId, promptAnswer };
		return () => { activeStep = null; };
	}

	/** Detach every listener (resource cleanup — no leaks). */
	function stop() {
		for (const [name, wrapped] of subscriptions) {
			try { page.off(name, wrapped); } catch { /* already gone */ }
		}
		subscriptions.length = 0;
	}

	/** Honest status snapshot. */
	function status() {
		return {
			monitorVersion: EDGE_RUNTIME_MONITOR_VERSION,
			attached: !closed && subscriptions.length > 0,
			pages: state.pages,
			counts: {
				consoleErrors: state.consoleErrors,
				pageErrors: state.pageErrors,
				failedRequests: state.failedRequests,
				dialogs: state.dialogs,
				popups: state.popups,
				crashes: state.crashes,
			},
			dropped: state.dropped,
			issues: [...state.issues],
			testedOrigin,
		};
	}

	/** Events for a step (association view, first-party by default). */
	function eventsFor(stepId, { includeExternal = false } = {}) {
		if (stepId == null) return []; // association requires a bound step
		return state.events.filter(event =>
			(event.stepId === stepId) && (includeExternal || event.party !== 'external'));
	}

	return {
		record, beginStep, stop, status, eventsFor,
		state: () => ({ events: [...state.events], dropped: state.dropped, issues: [...state.issues] }),
	};
}

/**
 * DOM change validation (§2.13) — association of recorded mutations to a
 * step and classification of change volume vs the step's expectations.
 * "Not every mutation is a defect": a step declares its expected change
 * profile ({ allowedAdded, allowedRemoved, allowedModified } bounds);
 * exceeding them surfaces a candidate finding for the run service —
 * never an auto bug.
 */
export function validateDomChangeVolume({ drained, expectation } = {}) {
	if (!drained || typeof drained !== 'object') {
		return { status: 'Inconclusive', reason: 'No mutation drain supplied — DOM change validation unavailable.' };
	}
	const mutations = Array.isArray(drained.mutations) ? drained.mutations.length : null;
	if (mutations == null) {
		return { status: 'Inconclusive', reason: 'Mutation drain has no mutation count — cannot validate DOM change volume.' };
	}
	if (expectation == null) {
		return { status: 'Inconclusive', reason: 'The step declares no expected DOM-change profile — mutations recorded but not classified (not every mutation is a defect).', mutations };
	}
	const profile = {
		added: expectation.allowedAdded, removed: expectation.allowedRemoved, modified: expectation.allowedModified,
	};
	const over = [];
	for (const [kind, allowed] of Object.entries(profile)) {
		if (allowed == null) continue;
		const actual = countKind(drained.mutations, kind);
		if (actual > allowed) over.push(`${kind}: ${actual} > allowed ${allowed}`);
	}
	if (over.length) {
		return { status: 'Failed', reason: `DOM change volume exceeded the step's expected profile — ${over.join('; ')}.`, mutations };
	}
	return { status: 'Passed', reason: 'DOM change volume within the step\'s expected profile.', mutations };
}

function countKind(mutations, kind) {
	if (!Array.isArray(mutations)) return 0;
	const suffix = kind.slice(0, -1); // added → add, removed → remove
	return mutations.filter(m => m?.mutationType === kind || m?.mutationType === suffix || m?.mutationType === `element-${kind}`).length;
}
