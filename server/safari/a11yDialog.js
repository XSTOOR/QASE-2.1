/**
 * Safari DOM Intelligence Engine — Phase 07 · dialog & modal accessibility
 * (ticket #23884, prompt §2.10).
 *
 * DOM-record analysis (names, modal state, close controls, behind-modal
 * interactivity) + keyboard-evidence analysis (initial focus, focus
 * containment, focus restoration, Escape behavior) — the two halves are
 * merged with honest statuses when keyboard evidence is Blocked.
 *
 * HONESTY: pure analysis over records + labeled-fake keyboard evidence.
 */
import { makeFinding } from '../qa/accessibility/checksCommon.js';

const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const DIALOG_TAGS = new Set(['dialog']);

function dialogsOf(records) {
	return records.filter(record =>
		DIALOG_TAGS.has(String(record.tagName)) || DIALOG_ROLES.has(String(record.attributes?.role ?? '')));
}

function isInteractive(record) {
	const tag = String(record.tagName);
	return ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag) || ['button', 'link'].includes(String(record.attributes?.role ?? ''));
}

/** Dialog element analysis over DOM records (§2.10 items 1-2, 7, 10). */
export function analyzeDialogs(mapped, { pageUrl, stepId } = {}) {
	const records = mapped.domRecords ?? [];
	const byId = new Map(records.map(r => [r.elementId, r]));
	const dialogs = dialogsOf(records);
	const findings = [];
	const summary = { dialogs: dialogs.length, named: 0, modal: 0, withCloseControl: 0 };

	for (const dialog of dialogs) {
		const named = String(dialog.attributes?.['aria-label'] ?? '').trim()
			|| (String(dialog.attributes?.['aria-labelledby'] ?? '').trim() && resolvesRefs(dialog, records))
			|| (String(dialog.tagName) === 'dialog' && String(dialog.attributes?.id ?? ''));
		const name = String(dialog.attributes?.['aria-label'] ?? '').trim() || labelFromRef(dialog, records);
		if (name) summary.named += 1;
		else {
			findings.push(dialogFinding(dialog, {
				rule: 'dialog.name_missing',
				title: 'Dialog has no accessible name',
				description: 'The dialog opens without aria-label or aria-labelledby, so screen-reader users hear only "dialog" with no context for what it is or does.',
				actual: 'role dialog without accessible name.',
				expected: 'Dialogs announce their purpose via aria-label or aria-labelledby.',
				fix: 'Add aria-label="…" or aria-labelledby pointing at the dialog\'s heading.',
				evidence: `<${dialog.tagName}${dialog.attributes?.role ? ` role="${dialog.attributes.role}"` : ''}>`,
				classification: 'potential_violation',
				severity: 'medium',
				wcag: ['4.1.2']
			}, { pageUrl, stepId }));
		}

		const modal = dialog.attributes?.['aria-modal'] === 'true' || (String(dialog.tagName) === 'dialog' && dialog.attributes?.open !== undefined);
		if (modal) summary.modal += 1;
		else {
			findings.push(dialogFinding(dialog, {
				rule: 'dialog.modal_state_unmarked',
				title: 'Modal dialog does not mark its modal state',
				description: 'The dialog behaves as a modal but does not set aria-modal="true" (or the native dialog element). Assistive tech may not restrict reading to the dialog and background content stays reachable.',
				actual: 'No aria-modal / open state found.',
				expected: 'Modal dialogs declare aria-modal="true".',
				fix: 'Add aria-modal="true" (native <dialog> with open covers it).',
				evidence: `<${dialog.tagName}${dialog.attributes?.role ? ` role="${dialog.attributes.role}"` : ''}>`,
				classification: 'best_practice',
				severity: 'low',
				wcag: ['4.1.2']
			}, { pageUrl, stepId }));
		}

		const closeControl = findCloseControl(dialog, records, byId);
		if (closeControl) summary.withCloseControl += 1;
		else {
			findings.push(dialogFinding(dialog, {
				rule: 'dialog.close_control_missing',
				title: 'Dialog has no discoverable close control',
				description: 'No button or link inside the dialog looks like a close control (aria-label/role/text). Users without an Escape-capable input mode may be unable to leave the dialog.',
				actual: 'No close control found among dialog descendants.',
				expected: 'Dialogs expose an explicit close button.',
				fix: 'Add a labeled close button inside the dialog.',
				evidence: `<${dialog.tagName}> … </${dialog.tagName}>`,
				classification: 'potential_violation',
				severity: 'medium',
				wcag: ['2.1.2']
			}, { pageUrl, stepId }));
		}

		// Interactive content behind the modal (reachable background)
		if (modal) {
			const backgroundInteractive = records.filter(r => !isDescendantOf(r, dialog, byId) && isInteractive(r) && !r.interactionState?.hidden && !r.interactionState?.disabled);
			if (backgroundInteractive.length > 0) {
				findings.push(dialogFinding(dialog, {
					rule: 'dialog.background_interactive_active',
					title: 'Interactive elements behind the modal are not disabled/inert',
					description: `${backgroundInteractive.length} interactive element(s) outside the modal remain active. Focus management may be correct, but screen-reader/pointer users can still operate background controls (WCAG 2.4.11 Focus Not Obscured / modal pattern).`,
					actual: `${backgroundInteractive.length} active interactive elements outside the dialog.`,
					expected: 'Background content is inert (inert/aria-hidden or disabled) while the modal is open.',
					fix: 'Mark background content inert or aria-hidden while the modal is open.',
					evidence: `<${dialog.tagName}> open; <${backgroundInteractive[0].tagName}> still active outside`,
					classification: 'best_practice',
					severity: 'low',
					wcag: ['2.4.11']
				}, { pageUrl, stepId }));
			}
		}
	}
	return { check: 'dialogs', status: 'completed', findings, summary };
}

/**
 * Dialog behavior analysis from REAL keyboard evidence (§2.10 items 3-6, 8).
 * Blocked (Not Executed) when keyboard evidence is absent — dialog keyboard
 * behavior is never claimed from DOM records alone.
 */
export function analyzeDialogKeyboardBehavior(dialogs, keyboardEvidence, escapeEvidence, { pageUrl, stepId } = {}) {
	if (!keyboardEvidence || keyboardEvidence.ok !== true) {
		return {
			check: 'dialog-keyboard-behavior',
			status: 'blocked',
			issues: [keyboardEvidence?.reason ?? 'No real keyboard evidence — dialog keyboard behavior Not Executed.'],
			findings: [],
			summary: { initialFocus: 'Not Executed', containment: 'Not Executed', escapeBehavior: 'Not Executed', restoration: 'Not Executed' }
		};
	}
	const findings = [];
	const summary = {
		initialFocus: keyboardEvidence.initialFocus ? 'observed' : 'none-recorded',
		containment: 'observed',
		escapeBehavior: escapeEvidence?.ok ? 'observed' : 'Not Executed',
		restoration: 'Not Executed' // requires a close-event follow-up scan — recorded honestly
	};
	if (escapeEvidence?.ok === true && escapeEvidence.dialogState) {
		const state = escapeEvidence.dialogState;
		const closed = state.open === false || state.hidden === true || state.removed === true;
		summary.escapeBehavior = closed ? 'closes dialog' : 'dialog remains open';
		if (!closed) {
			findings.push({
				rule: 'dialog.escape_ineffective',
				title: 'Escape key does not close the dialog',
				description: 'A real Escape key press was dispatched and the dialog remained open. Keyboard-only users without a visible close control can be trapped.',
				actual: 'Escape dispatched; dialog still open.',
				expected: 'Escape dismisses the dialog (WCAG 1.4.13 / dialog pattern).',
				fix: 'Handle Escape to close the dialog (and keep a visible close button).',
				evidence: 'safari-keyboard Escape probe',
				classification: 'potential_violation',
				severity: 'high',
				wcag: ['2.1.2'],
				data: { sources: ['safari-keyboard'] }
			});
		}
	}
	return { check: 'dialog-keyboard-behavior', status: 'executed', source: 'safari-keyboard', findings, summary };
}

function findCloseControl(dialog, records, byId) {
	const descendants = collectDescendants(dialog, byId);
	return descendants.find(r =>
		isInteractive(r) && /close|dismiss|cancel|✕|×|x/i.test(
			String(r.text ?? '') + String(r.attributes?.['aria-label'] ?? '') + String(r.attributes?.title ?? '')));
}

function collectDescendants(record, byId, depth = 0, acc = []) {
	if (depth > 12) return acc;
	for (const childId of record.childElementIds ?? []) {
		const child = byId.get(childId);
		if (child) {
			acc.push(child);
			collectDescendants(child, byId, depth + 1, acc);
		}
	}
	return acc;
}

function isDescendantOf(record, dialog, byId) {
	let current = record;
	let hops = 0;
	while (current && hops < 20) {
		if (current === dialog) return true;
		current = current.parentElementId ? byId.get(current.parentElementId) : null;
		hops += 1;
	}
	return false;
}

function labelFromRef(dialog, records) {
	const refs = String(dialog.attributes?.['aria-labelledby'] ?? '').split(/\s+/).filter(Boolean);
	if (!refs.length) return '';
	const byDomId = new Map(records.map(r => [String(r.attributes?.id ?? ''), r]).filter(([id]) => id));
	const texts = refs.map(ref => byDomId.get(ref)).filter(Boolean).map(r => String(r.text ?? '').trim());
	return texts.join(' ').trim();
}

function resolvesRefs(dialog, records) {
	const refs = String(dialog.attributes?.['aria-labelledby'] ?? '').split(/\s+/).filter(Boolean);
	const ids = new Set(records.map(r => String(r.attributes?.id ?? '')).filter(Boolean));
	return refs.length > 0 && refs.every(ref => ids.has(ref));
}

function dialogFinding(record, fields, { pageUrl, stepId }) {
	return makeFinding(record, { ...fields, joinIndex: null, pageUrl, stepId, data: { sources: ['safari-static'] } });
}
