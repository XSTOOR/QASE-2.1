/**
 * Oracles: observation channels for outcome validation (Phase 7.3).
 *
 * An oracle answers ONE question: "what changed, if anything, in channel X
 * between before and after?" — it never decides pass/fail by itself. The
 * dispatched → observable → functional three-way distinction lives here:
 * a click that dispatches but changes nothing is OBSERVABLE-equal, and the
 * verdict layer (validation.js) turns that into failed-non-responsive ONLY
 * when an expectation existed.
 */

/**
 * Navigation oracle: URL change, and whether it was a same-document
 * (pushState/hash) route change or a real document navigation. Content
 * updates without navigation are valid functional results — that's the
 * content oracle's job, not a navigation failure.
 */
export function navigationOracle(before, after) {
	const beforeUrl = before?.url ?? null;
	const afterUrl = after?.url ?? null;
	if (!afterUrl) return { changed: false, kind: 'unknown', from: beforeUrl, to: afterUrl };
	if (beforeUrl === afterUrl) return { changed: false, kind: 'none', from: beforeUrl, to: afterUrl };
	const sameOrigin = (() => { try { return new URL(beforeUrl).origin === new URL(afterUrl).origin; } catch { return false; } })();
	return { changed: true, kind: sameOrigin ? 'same-origin' : 'cross-origin', from: beforeUrl, to: afterUrl };
}

/**
 * Content oracle: text of the element (and its subtree) changed.
 * Uses the interaction evidence's before/after element snapshots.
 */
export function contentOracle(before, after) {
	const beforeText = normalizeText(before?.text);
	const afterText = normalizeText(after?.text);
	return { changed: beforeText !== afterText, before: beforeText?.slice(0, 200), after: afterText?.slice(0, 200) };
}

function normalizeText(value) {
	return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * ARIA state oracle: expanded/checked/selected/hidden/active changes.
 */
export function ariaStateOracle(before, after) {
	const states = ['expanded', 'checked', 'selected', 'disabled', 'hidden', 'invalid'];
	const changes = {};
	let changed = false;
	for (const state of states) {
		const a = before?.aria?.[state];
		const b = after?.aria?.[state];
		if (a !== undefined && b !== undefined && a !== b) { changes[state] = { from: a, to: b }; changed = true; }
	}
	return { changed, changes };
}

/**
 * Focus oracle: did document.activeElement move to (or away from) the
 * element under test? Works on the page-snapshot strings the actor records.
 */
export function focusOracle(before, after, { elementSelector } = {}) {
	const target = String(elementSelector ?? '');
	const wasOn = target ? String(before?.activeElement ?? '').includes(target.replace(/^#/, '')) : false;
	const isOn = target ? String(after?.activeElement ?? '').includes(target.replace(/^#/, '')) : false;
	const moved = String(before?.activeElement ?? '') !== String(after?.activeElement ?? '');
	if (target && wasOn && !isOn) return { changed: true, direction: 'left', moved };
	if (target && !wasOn && isOn) return { changed: true, direction: 'arrived', moved };
	if (moved) return { changed: true, direction: 'moved-elsewhere', moved };
	return { changed: false, direction: 'none', moved: false };
}

/**
 * Console/network oracle: errors recorded by the page log during the
 * interaction window. The QA browser's log capture supplies the events.
 */
export function errorsOracle(logEvents = []) {
	const consoleErrors = logEvents.filter(e => e?.type === 'console' && /error/i.test(String(e?.level ?? e?.severity ?? ''))).map(e => String(e.text ?? '').slice(0, 200));
	const pageErrors = logEvents.filter(e => e?.type === 'pageerror').map(e => String(e.message ?? e.text ?? '').slice(0, 200));
	const failedRequests = logEvents.filter(e => e?.type === 'requestfailed' || (e?.type === 'response' && e?.status >= 400)).map(e => `${e?.method ?? ''} ${e?.url ?? ''} ${e?.status ?? e?.failure ?? ''}`.trim().slice(0, 200));
	return {
		changed: consoleErrors.length + pageErrors.length + failedRequests.length > 0,
		consoleErrors, pageErrors, failedRequests,
	};
}

/**
 * Form validation message channel: finds validation messages associated
 * with a field. Distinguishes browser-native constraint validation
 * (validity states) from custom JS messages, never conflating them.
 */
export function formValidationOracle({ fieldValidity = {}, messageShown = null, messageAssociated = false, nativeValidity = null } = {}) {
	const native = nativeValidity ?? deriveNative(fieldValidity);
	return {
		changed: Boolean(messageShown) || !native.valid,
		native: { valid: native.valid, failedConstraints: native.failedConstraints },
		custom: messageShown ? { text: String(messageShown).slice(0, 200), associated: Boolean(messageAssociated) } : null,
	};
}

function deriveNative(fieldValidity = {}) {
	// ValidityState semantics: a constraint key is TRUE when violated.
	const failedConstraints = Object.entries(fieldValidity).filter(([, value]) => value === true).map(([key]) => key);
	return { valid: failedConstraints.length === 0, failedConstraints };
}

/**
 * Aggregated observation: combines the channels into the evidence the
 * verdict layer consumes. `dispatched` comes from the actor's record.
 */
export function observeOutcome({ dispatched, channels = {} }) {
	const observable = Object.entries(channels).filter(([, value]) => value?.changed === true).map(([name]) => name);
	return {
		dispatched: Boolean(dispatched),
		observableChanged: observable.length > 0,
		changedChannels: observable,
		channels,
	};
}
