/**
 * Keyboard navigation testing (Phase 6, Requirement 8).
 * Controlled, passive, bounded: a Tab/Shift-Tab walk that records the focus
 * sequence, trap detection, focusable-coverage of visible interactive
 * elements, and Enter/Space activation on NON-destructive controls only.
 * Destructive-looking controls are skipped with a recorded reason; Escape is
 * deliberately never pressed (it can dismiss live UI state) and that
 * limitation is recorded per run.
 */
import { a11yFinding } from './finding.js';
import { sanitizeEvidenceText, sanitizeA11yHtml } from './htmlSanitize.js';

const MAX_TAB = 40;
const MAX_SHIFT_TAB = 40;
const TRAP_REPETITIONS = 3;

/** Focus digests collected per key press via in-page evaluation. */
const FOCUS_PROBE = () => {
	const el = document.activeElement;
	if (!el || el === document.body) return { body: true, url: location.href };
	const r = el.getBoundingClientRect();
	return {
		tag: el.tagName.toLowerCase(),
		id: el.id || null,
		role: el.getAttribute('role'),
		name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60),
		href: el.tagName === 'A' ? el.getAttribute('href') : null,
		focusable: el.tabIndex !== -1,
		url: location.href,
		rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
	};
};

/**
 * Focus the i-th interactive element (same query+filter as INTERACTIVE_PROBE —
 * keep the two in sync). Lets activation keys reach their actual target.
 */
const FOCUS_BY_INDEX = (i) => {
	const els = Array.from(document.querySelectorAll('a, button, [role], [tabindex], input, select, textarea'))
		.filter(el => {
			if (el.getAttribute('aria-hidden') === 'true') return false;
			const style = window.getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0;
		});
	if (els[i]) els[i].focus();
	return Boolean(els[i]);
};

/** Interactive element inventory for focus-coverage analysis. */
const INTERACTIVE_PROBE = () => Array.from(document.querySelectorAll('a, button, [role], [tabindex], input, select, textarea'))
	.filter(el => {
		if (el.getAttribute('aria-hidden') === 'true') return false;
		const style = window.getComputedStyle(el);
		if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	})
	.map(el => ({
		tag: el.tagName.toLowerCase(), id: el.id || null,
		role: el.getAttribute('role'),
		name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
		cursor: window.getComputedStyle(el).cursor,
		semantics: [
			el.tagName === 'A' && el.getAttribute('href') ? 'link' : null,
			el.getAttribute('type'), el.getAttribute('name'),
			(el.textContent || '').trim().toLowerCase().slice(0, 40)
		].filter(Boolean)
	}));

/** Destructive-looking semantics — NEVER activated during passive testing. */
const DESTRUCTIVE_PATTERN = /submit|payment|pay\b|delete|remove|confirm|checkout|purchase|buy|sign\s?out|log\s?out|cancel|order|transfer|withdraw/i;

function isDestructive(entry) {
	return DESTRUCTIVE_PATTERN.test([entry.semantics, entry.name, entry.type, entry.tag].flat().filter(Boolean).join(' '));
}

/**
 * Bounded keyboard walk. Records the focus sequence, detects traps
 * (same element focused across ≥3 consecutive presses) and reports
 * interactive elements that never received focus.
 */
export async function runKeyboardWalk(page, { pageUrl, stepId } = {}) {
	const status = { check: 'keyboard', status: 'completed', issues: [], findings: [] };
	const stops = [];
	const skipped = [];

	const pressAndProbe = async (key, count) => {
		for (let i = 0; i < count; i++) {
			try {
				await page.keyboard.press(key);
				// Async focus traps re-focus on a timer — settle before probing.
				await page.waitForTimeout(50);
				const digest = await page.evaluate(FOCUS_PROBE);
				stops.push({ key, digest });
			} catch (error) {
				status.status = 'partially-completed';
				status.issues.push({ check: 'keyboard-walk', reason: `key press failed: ${String(error?.message ?? error).slice(0, 120)}` });
				return;
			}
			// Early stop when the walk cycles (first element repeats after progress).
			if (stops.length > 8 && i > 2) {
				const first = JSON.stringify(stops[0].digest);
				const current = JSON.stringify(stops[stops.length - 1].digest);
				if (first === current) break;
			}
		}
	};

	await pressAndProbe('Tab', MAX_TAB);
	await pressAndProbe('Shift+Tab', MAX_SHIFT_TAB);

	// --- Trap detection: same element focused across N consecutive presses ---
	const runLength = (arr) => {
		let best = 1, cur = 1;
		for (let i = 1; i < arr.length; i++) {
			cur = JSON.stringify(arr[i]) === JSON.stringify(arr[i - 1]) ? cur + 1 : 1;
			best = Math.max(best, cur);
		}
		return best;
	};
	const forward = stops.filter(s => s.key === 'Tab').map(s => s.digest);
	// Body-parking at the end of the walk is normal (nothing left to focus),
	// never a trap. Only repeated focus on a REAL element is a trap.
	const realForward = forward.filter(d => !d.body);
	if (realForward.length >= TRAP_REPETITIONS && runLength(realForward) >= TRAP_REPETITIONS) {
		const offending = realForward[realForward.length - 1];
		status.findings.push(a11yFinding({
			rule: 'keyboard.trap',
			title: 'Keyboard trap: focus does not move past an element',
			description: `Pressing Tab ${runLength(forward)} times in a row kept focus on the same ${describe(offending)}. A keyboard-only user cannot escape this element.`,
			actual: `Focus stuck on ${describe(offending)} for ${runLength(forward)} consecutive Tab presses.`,
			expected: 'Tab moves focus forward through all interactive elements.',
			fix: 'Remove the focus trap (focus-return loop in a keydown handler) or provide an escape (Escape key / documented shortcut).',
			evidence: sanitizeEvidenceText(`Focus sequence: ${forward.map(d => describe(d)).join(' → ')}`, 600),
			url: pageUrl, pageUrl, stepId,
			classification: 'verified_violation', severity: 'critical',
			data: { ruleId: 'keyboard.trap', sources: ['playwright'], occurrences: 1, sequence: forward.map(d => describe(d)).slice(0, 40).map(s => sanitizeEvidenceText(s, 80)) }
		}));
	}

	// --- Interactive elements that never received focus ---
	// Only meaningful when the walk completed without a trap: if focus was
	// trapped, the walk never reached the rest of the page, so coverage
	// findings would all be false. The trap finding is the report.
	let inventory = [];
	if (!status.findings.some(f => f.rule === 'keyboard.trap')) {
		try {
			inventory = await page.evaluate(INTERACTIVE_PROBE);
		} catch (error) {
			status.status = 'partially-completed';
			status.issues.push({ check: 'keyboard-inventory', reason: String(error?.message ?? error).slice(0, 120) });
		}
		if (inventory.length) {
			const focusedKeys = new Set(stops.map(s => JSON.stringify(s.digest)));
			for (const entry of inventory) {
				const looksClickable = entry.cursor === 'pointer' || entry.role || ['a', 'button', 'input', 'select', 'textarea'].includes(entry.tag);
				if (!looksClickable) continue;
				const wasFocused = Array.from(focusedKeys).some(k => k.includes(`"tag":"${entry.tag}"`) && (entry.id ? k.includes(`"id":"${entry.id}"`) : true));
				if (!wasFocused) {
					status.findings.push(a11yFinding({
						rule: 'keyboard.no_focus',
						title: `Interactive ${entry.tag} cannot receive keyboard focus`,
						description: `A visible interactive ${entry.tag}${entry.role ? ` (role=${entry.role})` : ''}${entry.name ? ` "${entry.name}"` : ''} is never reached during the Tab walk. Keyboard-only users cannot activate it.`,
						actual: `${entry.tag} never received focus during ${forward.length} Tab presses.`,
						expected: 'All visible interactive elements are reachable by keyboard.',
						fix: 'Use a native focusable element (button/a/input) or add tabindex="0" and keyboard handlers.',
						evidence: sanitizeA11yHtml(`<${entry.tag}${entry.id ? ` id="${entry.id}"` : ''}${entry.role ? ` role="${entry.role}"` : ''}>`),
						url: pageUrl, pageUrl, stepId,
						classification: 'potential_violation', severity: 'high',
						data: { ruleId: 'keyboard.no_focus', sources: ['playwright'], occurrences: 1, tag: entry.tag, id: entry.id }
					}));
				}
			}
		}
	}

	// Evidence digests sanitized before storage (§7): describe() keeps only
	// tag/id/name; names are page text → redact emails/phones/tokens.
	return {
		...status,
		evidence: {
			stops: stops.slice(0, 80).map(s => ({ key: s.key, digest: { ...s.digest, name: s.digest?.name ? sanitizeEvidenceText(String(s.digest.name), 60) : s.digest?.name } })),
			skipped: skipped.map(s => ({ ...s, element: sanitizeEvidenceText(s.element, 80) }))
		}
	};
}

/**
 * Activation testing (Enter/Space) on VISIBLE, NON-destructive
 * controls only. Escape is deliberately not pressed (it can dismiss
 * live UI state); see the per-run issues[] entry. Destructive-looking
 * semantics are skipped and recorded.
 */
export async function runActivationChecks(page, { pageUrl, stepId } = {}) {
	const status = { check: 'keyboard-activation', status: 'completed', issues: [], findings: [] };
	const skipped = [];

	let inventory = [];
	try {
		inventory = await page.evaluate(INTERACTIVE_PROBE);
	} catch (error) {
		return { ...status, status: 'failed', issues: [{ check: 'keyboard-activation', reason: String(error?.message ?? error).slice(0, 120) }] };
	}

	// Test at most 3 non-destructive interactive elements, Enter AND Space
	// (the two activation keys). Escape is deliberately NOT pressed: on live
	// pages it can dismiss open UI state — recorded as an honest limitation
	// per run, not a silent omission.
	status.issues.push({ check: 'keyboard-activation', reason: 'Escape key not tested (can dismiss live UI state); Enter+Space only.' });
	const candidates = inventory.filter(e => ['button', 'a'].includes(e.tag) || e.role === 'button');
	const tested = [];
	for (const entry of candidates) {
		if (tested.length >= 3) break;
		if (isDestructive(entry)) {
			skipped.push({ element: describe(entry), reason: 'skipped-destructive' });
			continue;
		}
		// Focus the actual target so keys reach it, not document.body.
		// Only mark as tested when focus succeeded — a focus-failed target
		// is reported via issues[], not counted as exercised.
		let focused = false;
		try {
			focused = await page.evaluate(FOCUS_BY_INDEX, inventory.indexOf(entry));
		} catch (error) {
			status.status = 'partially-completed';
			status.issues.push({ check: 'keyboard-activation', reason: `focus attempt on ${describe(entry)} failed: ${String(error?.message ?? error).slice(0, 100)}` });
		}
		if (!focused) {
			status.status = 'partially-completed';
			status.issues.push({ check: 'keyboard-activation', reason: `target ${describe(entry)} could not be focused; keys would land on body — not tested.` });
			continue;
		}
		tested.push(entry);
		for (const key of ['Enter', 'Space']) {
			try {
				const before = await page.evaluate(FOCUS_PROBE);
				await page.keyboard.press(key);
				await page.waitForTimeout(150);
				const after = await page.evaluate(() => ({ url: location.href, activeTag: document.activeElement?.tagName?.toLowerCase() }));
				// Detect a full navigation — record it as evidence (allowed for links).
				if (after.url !== before.url && typeof before.url === 'string') {
					status.issues.push({ check: 'keyboard-activation', reason: `${key} on ${describe(entry)} navigated (expected link behavior, recorded passively).` });
				}
			} catch (error) {
				status.status = 'partially-completed';
				status.issues.push({ check: 'keyboard-activation', reason: `${key} activation on ${describe(entry)} failed: ${String(error?.message ?? error).slice(0, 120)}` });
			}
		}
	}
	// Elements we deliberately did not touch (beyond the 3-control bound):
	for (const entry of candidates.slice(3)) {
		if (isDestructive(entry)) skipped.push({ element: describe(entry), reason: 'skipped-destructive' });
	}

	// Evidence digests are sanitized before storage (§7: no raw page text).
	return {
		...status,
		evidence: {
			tested: tested.map(e => sanitizeEvidenceText(describe(e), 80)),
			skipped: skipped.map(s => ({ ...s, element: sanitizeEvidenceText(s.element, 80) }))
		}
	};
}

function describe(digest) {
	if (!digest || digest.body) return 'body';
	const idPart = digest.id ? `#${digest.id}` : '';
	const namePart = digest.name ? ` "${String(digest.name).slice(0, 30)}"` : '';
	return `${digest.tag}${idPart}${namePart}`;
}
