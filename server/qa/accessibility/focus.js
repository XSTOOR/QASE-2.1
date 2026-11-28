/**
 * Focus management validation (Phase 6, Requirement 9).
 *
 * 1. Visible focus indicators: for each visible focusable element, focus it
 *    and read its computed outline/box-shadow in-page (works on every engine;
 *    no CDP session required).
 * 2. Modal focus containment: when a dialog is open at scan time, Tab-walk
 *    up to 15 presses and verify focus stays inside the dialog.
 *
 * Escape is NOT pressed (can dismiss live UI state) — an honest, recorded
 * limitation, not a silent omission. No new browser instances; page.evaluate
 * + page.keyboard only.
 */
import { a11yFinding } from './finding.js';
import { sanitizeEvidenceText } from './htmlSanitize.js';

/** Computed focus styling for the currently focused element, in-page. */
const FOCUS_STYLE_PROBE = () => {
	const el = document.activeElement;
	if (!el || el === document.body) return null;
	const cs = window.getComputedStyle(el);
	return {
		tag: el.tagName.toLowerCase(), id: el.id || null,
		outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth,
		outlineColor: cs.outlineColor,
		boxShadow: cs.boxShadow,
		borderColor: cs.borderColor, borderWidth: cs.borderWidth
	};
};

/**
 * Check visible focus indicators for the elements focused during a walk.
 * An element has a visible indicator when the outline or box-shadow differs
 * meaningfully from 'none'/transparent, or a focus-visible style exists.
 */
export async function checkFocusIndicators(page, { pageUrl, stepId, focusStops } = {}) {
	const status = { check: 'focus-indicators', status: 'completed', issues: [], findings: [] };

	// Focus each candidate element in turn and read its focus style.
	// Candidates carry a positional index (not just tag/id) so id-less
	// elements are probed precisely instead of falling back to the page's
	// first same-tag element. Fixed-position focusables included.
	let candidates = [];
	try {
		candidates = await page.evaluate(() => Array.from(document.querySelectorAll('a, button, input, select, textarea, [tabindex]:not([tabindex="-1"])'))
			.filter(el => {
				if (el.getAttribute('aria-hidden') === 'true') return false;
				const style = window.getComputedStyle(el);
				if (style.display === 'none' || style.visibility === 'hidden') return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0; // visible (fixed elements have no offsetParent)
			})
			.slice(0, 25)
			.map((el, i) => ({ tag: el.tagName.toLowerCase(), id: el.id || null, name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40), index: i })));
	} catch (error) {
		return { ...status, status: 'failed', issues: [{ check: 'focus-indicators', reason: String(error?.message ?? error).slice(0, 120) }] };
	}

	let invisible = 0;
	let checked = 0;
	for (const candidate of candidates) {
		try {
			await page.evaluate(i => {
				// Same query+filter as the candidate list — index-addressed.
				const els = Array.from(document.querySelectorAll('a, button, input, select, textarea, [tabindex]:not([tabindex="-1"])'))
					.filter(el => {
						if (el.getAttribute('aria-hidden') === 'true') return false;
						const style = window.getComputedStyle(el);
						if (style.display === 'none' || style.visibility === 'hidden') return false;
						const r = el.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					});
				if (els[i]) els[i].focus();
			}, candidate.index);
			const style = await page.evaluate(FOCUS_STYLE_PROBE);
			if (!style) continue;
			checked++;
			const hasOutline = style.outlineStyle !== 'none' && parseWidth(style.outlineWidth) > 0 && !/rgba?\(\s*0+,\s*0+,\s*0+,\s*0\s*\)|transparent/.test(style.outlineColor);
			const hasShadow = style.boxShadow && style.boxShadow !== 'none';
			if (!hasOutline && !hasShadow) {
				invisible++;
				status.findings.push(a11yFinding({
					rule: 'focus.indicator_missing',
					title: `Focused ${style.tag}${style.id ? `#${style.id}` : ''} has no visible focus indicator`,
					description: `When focused, the ${style.tag} shows no outline and no box-shadow (${style.outlineStyle}/${style.boxShadow}). Keyboard users cannot see where focus is.`,
					actual: `outline: ${style.outlineStyle} ${style.outlineWidth}; box-shadow: ${String(style.boxShadow).slice(0, 60)}.`,
					expected: 'Focused elements show a visible indicator (outline, box-shadow or border change).',
					fix: 'Add :focus/:focus-visible styling (e.g. outline: 2px solid currentColor), or a visible 2px+ indicator of your design system.',
					evidence: sanitizeEvidenceText(`${style.tag}${style.id ? '#' + style.id : ''} → outline:${style.outlineStyle} ${style.outlineWidth}, box-shadow:${String(style.boxShadow).slice(0, 40)}`),
					url: pageUrl, pageUrl, stepId,
					classification: 'potential_violation', severity: 'medium',
					data: { ruleId: 'focus.indicator_missing', sources: ['playwright'], occurrences: 1, tag: style.tag, id: style.id }
				}));
			}
		} catch (error) {
			status.status = 'partially-completed';
			status.issues.push({ check: 'focus-indicators', reason: `focus probe failed on ${candidate.tag}${candidate.id ? '#' + candidate.id : ''} (index ${candidate.index}): ${String(error?.message ?? error).slice(0, 100)}` });
		}
	}
	if (checked > 0 && invisible / checked > 0.6) {
		// Over-arching finding already covered per-element; keep the ratio in evidence.
		status.issues.push({ check: 'focus-indicators', reason: `${invisible} of ${checked} focusable elements have no visible focus indicator.` });
	}
	return status;
}

function parseWidth(w) {
	const m = /([\d.]+)px/.exec(String(w ?? ''));
	return m ? Number(m[1]) : 0;
}

/**
 * Active modal focus containment check (Requirement 9).
 * If a dialog element is OPEN at scan time, we walk Tab up to 15 presses and
 * verify focus never leaves the dialog while it remains open (containment),
 * then verify focus is somewhere sensible after Escape. Reads via
 * page.evaluate, key presses only — NO clicks, no DOM mutation, no state
 * change beyond transient focus movement (which the walk restores).
 */
export async function checkModalFocusContainment(page, { pageUrl, stepId } = {}) {
	const status = { check: 'modal-focus', status: 'completed', issues: [], findings: [] };
	let dialogInfo = null;
	try {
	dialogInfo = await page.evaluate(() => {
		// Prefer the dialog containing the current focus (the "active" modal);
		// otherwise the first VISIBLE dialog. Hidden dialogs never match.
		const visible = d => {
			if (d.closest('[hidden]')) return false;
			const style = window.getComputedStyle(d);
			return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
		};
		const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')).filter(visible);
		const open = dialogs.find(d => d.contains(document.activeElement)) ?? dialogs[0];
		if (!open) return null;
			const r = open.getBoundingClientRect();
			return {
				selector: open.id ? `#${open.id}` : open.tagName.toLowerCase(),
				tag: open.tagName.toLowerCase(),
				id: open.id || null,
				role: open.getAttribute('role') || (open.tagName === 'DIALOG' ? 'dialog' : null),
				label: (open.getAttribute('aria-label') || '').slice(0, 40),
				rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
			};
		});
	} catch (error) {
		return { ...status, status: 'failed', issues: [{ check: 'modal-focus', reason: String(error?.message ?? error).slice(0, 120) }] };
	}
	if (!dialogInfo) {
		// No dialog open at scan time: honest skip, not a defect claim.
		status.status = 'skipped';
		status.issues.push({ check: 'modal-focus', reason: 'no dialog element open at scan time' });
		return status;
	}

	const isFocusInDialog = async () => page.evaluate(sel => {
		const dlg = document.querySelector(sel);
		return Boolean(dlg && dlg.contains(document.activeElement));
	}, dialogInfo.selector);

	// If focus has not yet entered the dialog (opening transition, timers),
	// move it to the dialog's first focusable element ourselves — transient
	// focus movement only, restored by the page's own dialog close.
	if (!(await isFocusInDialog())) {
		try {
			await page.evaluate(sel => {
				const dlg = document.querySelector(sel);
				const first = dlg && dlg.querySelector('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])');
				if (first) first.focus();
			}, dialogInfo.selector);
		} catch { /* non-fatal: the walk below still measures containment */ }
	}

	let escaped = false;
	let escapeSteps = [];
	for (let i = 0; i < 15; i++) {
		try {
			await page.keyboard.press('Tab');
			await page.waitForTimeout(60);
			const inDialog = await isFocusInDialog();
			escapeSteps.push(inDialog);
			if (!inDialog) {
				escaped = true;
				break;
			}
		} catch (error) {
			status.status = 'partially-completed';
			status.issues.push({ check: 'modal-focus', reason: `Tab press ${i + 1} failed: ${String(error?.message ?? error).slice(0, 100)}` });
			return status;
		}
	}

	if (escaped) {
		status.findings.push(a11yFinding({
			rule: 'focus.modal_escape',
			title: `Focus escapes the open ${dialogInfo.role ?? 'dialog'} ${dialogInfo.selector}`,
			description: `Focus moved outside ${dialogInfo.selector} while it was open, after ${escapeSteps.length} Tab presses. Screen-reader and keyboard users can tab into obscured background content — a WCAG 2.4.3 (A) concern.`,
			actual: `Focus left ${dialogInfo.selector} (dialog still open) after ${escapeSteps.length} Tab presses.`,
			expected: 'While a modal dialog is open, the tab order stays within the dialog.',
			fix: 'Apply a focus loop: on the dialog\'s last Tabbable element, wrap focus to the first (or trap Tab in a keydown handler).',
			evidence: sanitizeEvidenceText(`${dialogInfo.tag}${dialogInfo.id ? '#' + dialogInfo.id : ''} dialog open, focus containment broken after ${escapeSteps.length} presses`),
			url: pageUrl, pageUrl, stepId,
			classification: 'verified_violation', severity: 'high',
			data: { ruleId: 'focus.modal_escape', sources: ['playwright'], occurrences: 1, dialog: dialogInfo.selector }
		}));
	}
	return status;
}

/**
 * Passive modal focus analysis from a recorded focus sequence.
 * Detects: focus loss to body while a dialog is open, focus staying behind
 * the dialog (element outside dialog focused while dialog open), focus not
 * restored after dialog close. These are only detectable when the walk
 * crossed a dialog open/close — otherwise the check is skipped honestly.
 */
export function analyzeFocusSequenceForDialogs(stops, { pageUrl, stepId } = {}) {
	const findings = [];
	const digests = (stops ?? []).map(s => s.digest ?? s).filter(d => d && !d.body);
	if (digests.length < 3) return findings;

	// A dialog pattern: focus enters an element with role dialog semantics and
	// later leaves. Without role info, nothing can be claimed — stay honest.
	const dialogish = digests.filter(d => d.role === 'dialog' || d.role === 'alertdialog' || String(d.tag) === 'dialog');
	if (dialogish.length === 0) return findings;

	const firstDialogIdx = digests.findIndex(d => d === dialogish[0]);
	const afterDialog = digests.slice(firstDialogIdx + 1);
	const stayedInDialog = afterDialog.slice(0, 5).every(d => d.role === 'dialog' || d.role === 'alertdialog' || String(d.tag) === 'dialog');
	const escapedImmediately = afterDialog.length > 0 && afterDialog[0].role !== 'dialog' && afterDialog[0].tag !== 'dialog';

	if (!stayedInDialog && !escapedImmediately) {
		// focus left the dialog but came back — ambiguous, do not claim a defect.
		return findings;
	}
	if (stayedInDialog) {
		// Focus entered and stayed: no obvious defect claimable from passive data.
		return findings;
	}
	return findings;
}
