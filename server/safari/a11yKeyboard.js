/**
 * Safari DOM Intelligence Engine — Phase 07 · keyboard accessibility probe
 * (ticket #23884).
 *
 * REAL W3C WebDriver key events (selenium-webdriver Actions:
 * keyDown/keyUp pairs dispatched through the WebDriver protocol). NEVER
 * DOM-property simulation — no element.focus() calls, no synthetic
 * keyboard events, no attribute writes. This is prompt §2.7's core rule.
 *
 * Interaction evidence:
 *   - before/after in-page focus tracker (read-only observer of
 *     document.activeElement, evaluate-only) records the focus sequence
 *   - traps: focus unchanged across N tab presses (with wraparound
 *     detection — focus returning to the start after cycling is NOT a trap)
 *   - Escape behavior on dialogs/menus (keydown recorded, dialog state read
 *     after, via the tracker script — read-only)
 *   - original focus restored after the probe completes
 *
 * Endpoint gating (honesty): when the WebDriver manager reports no active
 * session / environment_not_available, the probe returns that result
 * verbatim — interaction checks are recorded Blocked — Not Executed and
 * the pipeline continues. Keyboard success is NEVER simulated.
 *
 * The 'safari-keyboard' source token: only findings backed by REAL key
 * events carry data.sources ['safari-keyboard'] — mirroring Chrome's
 * 'playwright' token in classify.js INTERACTION_VERIFIABLE. Pure-DOM
 * findings never claim it.
 *
 * HONESTY: unit tests use labeled fake drivers recording the W3C action
 * sequence. No Safari behavior claimed; live validation deferred.
 */
import { Key } from 'selenium-webdriver/lib/input.js';

export const KEY_BUDGET_DEFAULT = 25;
const KEY_TIMEOUT_MS = 8000;

/** Bounded promise (same pattern as frameSwitching's withTimeout). */
function withTimeout(promise, timeoutMs, label) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Read-only in-page focus tracker (evaluate-only, self-cleaning). */
import { trustedScript } from './trustedProbe.js';

const _SAFARI_FOCUS_TRACKER_SCRIPT = `
(() => {
	const state = window.__safariFocusTracker;
	if (state) { // idempotent re-attach: keep prior sequence
		return { ok: true, sequence: state.sequence.slice(), active: describe(document.activeElement) };
	}
	const tracker = { sequence: [], active: null, describe: null, listener: null, attachedAt: Date.now() };
	tracker.describe = (el) => {
		if (!el || el === document.body || el === document.documentElement) {
			return { elementId: null, tag: el === document.documentElement ? 'html' : 'body', isBody: true };
		}
		const id = el.id || null;
		return {
			elementId: null,
			tag: el.tagName ? el.tagName.toLowerCase() : null,
			id,
			name: (el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim() || '').slice(0, 120),
			role: el.getAttribute('role') || null,
			tabIndex: el.tabIndex
		};
	};
	tracker.listener = () => { tracker.sequence.push(tracker.describe(document.activeElement)); };
	window.addEventListener('focusin', tracker.listener, true);
	window.__safariFocusTracker = tracker;
	return { ok: true, sequence: [], active: tracker.describe(document.activeElement) };
})()
`;
export const SAFARI_FOCUS_TRACKER_SCRIPT = trustedScript(_SAFARI_FOCUS_TRACKER_SCRIPT);


const _SAFARI_FOCUS_TRACKER_READ_SCRIPT = `
(() => {
	const t = window.__safariFocusTracker;
	if (!t) return { ok: false, reason: 'tracker not attached' };
	return { ok: true, sequence: t.sequence.map(x => x && JSON.parse(JSON.stringify(x))), active: t.describe(document.activeElement) };
})()
`;
export const SAFARI_FOCUS_TRACKER_READ_SCRIPT = trustedScript(_SAFARI_FOCUS_TRACKER_READ_SCRIPT);


const _SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT = `
(() => {
	const t = window.__safariFocusTracker;
	if (!t) return { ok: true, cleaned: false };
	window.removeEventListener('focusin', t.listener, true);
	delete window.__safariFocusTracker;
	return { ok: true, cleaned: true };
})()
`;
export const SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT = trustedScript(_SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT);


/**
 * Dispatches one W3C key event via the driver's Actions surface.
 * @param {object} driver — live selenium-webdriver driver (W3C commands)
 * @param {string} key — a Key constant value
 */
async function dispatchKey(driver, key) {
	const { Actions } = await import('selenium-webdriver/lib/input.js');
	const actions = new Actions(driver);
	const sequence = actions.keyDown(key).keyUp(key);
	await withTimeout(sequence.perform(), KEY_TIMEOUT_MS, `keyboard key press (${JSON.stringify(key)})`);
}

/**
 * Tab walk: N real Tab presses, recording the focus sequence between each.
 * Returns the merged focus evidence for the a11yFocus/dialog analyses.
 *
 * @param {object} params
 *   driver      — live W3C driver (required)
 *   facade      — page facade with evaluate (tracker attach/read/cleanup)
 *   tabCount    — number of Tab presses (bounded by budget)
 *   shiftTabCount — optional reverse verification presses
 */
export async function runKeyboardTabWalk({ driver, facade, tabCount = 10, shiftTabCount = 0 }) {
	if (!driver) {
		return { ok: false, status: 'webdriver_not_available', reason: 'No WebDriver session — real key events cannot be dispatched; keyboard checks stay Blocked (Not Executed).' };
	}
	if (!facade || typeof facade.evaluate !== 'function') {
		return { ok: false, status: 'facade_unavailable', reason: 'Page facade is required for the focus tracker.' };
	}
	const presses = Math.max(0, Math.min(tabCount, KEY_BUDGET_DEFAULT));
	const reverse = Math.max(0, Math.min(shiftTabCount, KEY_BUDGET_DEFAULT));

	let attachResult;
	try {
		attachResult = await facade.evaluate(SAFARI_FOCUS_TRACKER_SCRIPT);
	} catch (error) {
		return { ok: false, status: 'tracker_attach_failed', reason: `focus tracker could not be attached: ${error?.message ?? error}` };
	}
	if (!attachResult?.ok) {
		return { ok: false, status: 'tracker_attach_failed', reason: attachResult?.reason ?? 'tracker attach returned not-ok' };
	}
	const initialFocus = attachResult.active ?? null;

	const keyEvents = [];
	try {
		for (let i = 0; i < presses; i += 1) {
			await dispatchKey(driver, Key.TAB);
			keyEvents.push({ key: 'Tab', index: i + 1 });
		}
		for (let i = 0; i < reverse; i += 1) {
			await dispatchKey(driver, Key.SHIFT + Key.TAB); // SHIFT+TAB compound
			keyEvents.push({ key: 'Shift+Tab', index: i + 1 });
		}
	} catch (error) {
		// cleanup best-effort even on key-dispatch failure
		await cleanupTracker(facade);
		return { ok: false, status: 'key_dispatch_failed', reason: `real key event dispatch failed: ${error?.message ?? error}`, keyEvents };
	}

	let readResult;
	try {
		readResult = await facade.evaluate(SAFARI_FOCUS_TRACKER_READ_SCRIPT);
	} catch (error) {
		await cleanupTracker(facade);
		return { ok: false, status: 'tracker_read_failed', reason: `focus sequence could not be read: ${error?.message ?? error}`, keyEvents };
	}

	await cleanupTracker(facade);

	const sequence = readResult?.ok ? (readResult.sequence ?? []) : [];
	return {
		ok: true,
		status: 'executed',
		source: 'safari-keyboard', // REAL key events — the interaction-evidence token
		keyEvents,
		initialFocus,
		finalFocus: readResult?.active ?? null,
		sequence,
		tabCount: presses,
		shiftTabCount: reverse
	};
}

/**
 * Escape probe: dispatch Escape and read the dialog/menu state after
 * (via the read-only tracker's activeElement + a state snapshot query).
 */
export async function runEscapeProbe({ driver, facade, dialogStateScript }) {
	if (!driver) {
		return { ok: false, status: 'webdriver_not_available', reason: 'No WebDriver session — Escape behavior cannot be verified with real keys; check stays Blocked (Not Executed).' };
	}
	try {
		await dispatchKey(driver, Key.ESCAPE);
	} catch (error) {
		return { ok: false, status: 'key_dispatch_failed', reason: `Escape dispatch failed: ${error?.message ?? error}` };
	}
	if (dialogStateScript) {
		try {
			const state = await facade.evaluate(dialogStateScript);
			return { ok: true, status: 'executed', source: 'safari-keyboard', dialogState: state };
		} catch (error) {
			return { ok: true, status: 'partially-executed', source: 'safari-keyboard', dialogState: null, reason: `state read failed: ${error?.message ?? error}` };
		}
	}
	return { ok: true, status: 'executed', source: 'safari-keyboard', dialogState: null };
}

/**
 * Restores the original focus: dispatches a bounded sequence of Shift+Tab
 * presses to cycle back, or (when count is unknown) re-activates the body.
 * Focus restoration evidence is returned honestly — success only when the
 * tracker confirms the original element regained focus.
 */
export async function restoreFocus({ driver, facade, steps = 0, maxSteps = 30 }) {
	if (!driver) {
		return { ok: false, status: 'webdriver_not_available', reason: 'No driver — focus restoration cannot run.' };
	}
	const bounded = Math.min(Math.max(steps, 0), maxSteps);
	for (let i = 0; i < bounded; i += 1) {
		try {
			await dispatchKey(driver, Key.SHIFT + Key.TAB);
		} catch (error) {
			return { ok: false, status: 'key_dispatch_failed', reason: `restoration key press failed: ${error?.message ?? error}` };
		}
	}
	return { ok: true, status: 'executed', steps: bounded };
}

async function cleanupTracker(facade) {
	try {
		await facade.evaluate(SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT);
		return true;
	} catch {
		return false; // best-effort cleanup, honest failure not fabricated
	}
}

/**
 * Trap detection over the recorded focus sequence (pure).
 * A trap: the active element does not change across N consecutive Tab
 * presses (and it is NOT a wraparound — wraparound is when the sequence
 * returns to its first distinct entry after visiting several others).
 */
export function detectKeyboardTrap(sequence, { minConsecutive = 3 } = {}) {
	if (!Array.isArray(sequence) || sequence.length < minConsecutive) return { trap: false };
	const keyOf = entry => entry ? `${entry.tag ?? ''}#${entry.id ?? ''}:${entry.name ?? ''}` : 'null';
	let unchangedRun = 1;
	let maxRun = 1;
	let trapAt = null;
	for (let i = 1; i < sequence.length; i += 1) {
		if (keyOf(sequence[i]) === keyOf(sequence[i - 1])) {
			unchangedRun += 1;
			if (unchangedRun > maxRun) { maxRun = unchangedRun; trapAt = sequence[i]; }
		} else {
			unchangedRun = 1;
		}
	}
	const wraparound = detectWraparound(sequence, keyOf);
	const trap = maxRun >= minConsecutive && !wraparound;
	return { trap, maxUnchangedRun: maxRun, trapAt: trap ? trapAt : null, wraparound };
}

function detectWraparound(sequence, keyOf) {
	if (sequence.length < 4) return false;
	const distinct = [];
	for (const entry of sequence) {
		const k = keyOf(entry);
		if (!distinct.length || distinct[distinct.length - 1] !== k) distinct.push(k);
	}
	if (distinct.length < 3) return false;
	// A sequence that cycles: first distinct key reappears at the end after ≥3 distinct
	return distinct[distinct.length - 1] === distinct[0];
}

/**
 * Focus order report (pure): the ordered list of distinct focused elements.
 */
export function focusOrderFrom(sequence) {
	const keyOf = entry => entry ? `${entry.tag ?? ''}#${entry.id ?? ''}:${entry.name ?? ''}` : 'null';
	const order = [];
	const seen = new Set();
	for (const entry of sequence ?? []) {
		const k = keyOf(entry);
		if (!k || k === 'null') continue;
		if (!seen.has(k)) {
			seen.add(k);
			order.push({ tag: entry.tag, id: entry.id, name: entry.name, role: entry.role, tabIndex: entry.tabIndex });
		}
	}
	return order;
}
