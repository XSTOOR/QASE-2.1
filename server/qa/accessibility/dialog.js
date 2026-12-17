/**
 * Dialog & modal accessibility — DOM record analysis (full-a11y plan Phase 1,
 * #25085). Port of the Safari Phase 07 dialog static analysis
 * (server/safari/a11yDialog.js §2.10 items 1-2, 7, 10) onto the QA engine's
 * DOM records, so every visible dialog on the page is audited for:
 *   - accessible name (aria-label / aria-labelledby resolving refs)
 *   - modal state marking (aria-modal / native <dialog open>)
 *   - a discoverable close control among descendants
 *   - interactive content behind the modal staying active
 *
 * BEHAVIORAL checks (focus containment, Escape dismissal, focus restoration)
 * are NOT in this module — they live in focus.js checkModalFocusContainment +
 * probeEscapeBehavior (Phase 07.C), which press real keys against an OPEN
 * dialog only. This module is PURE record analysis: it never presses a key
 * and never opens a dialog, so Escape never reaches a dialog the run did not
 * open itself (the QA engine's non-destructive rule, keyboard.js header).
 *
 * HONESTY: same rules as the Safari original — no name is claimed from a
 * broken aria-labelledby reference; close-control detection is textual and
 * recorded as such in the finding data.
 */
import { makeFinding, isHiddenFromAt, isInteractiveRecord } from './checksCommon.js';

const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const DIALOG_TAGS = new Set(['dialog']);

function dialogsOf(records) {
	return records.filter(record =>
		DIALOG_TAGS.has(String(record.tagName)) || DIALOG_ROLES.has(String(record.attributes?.role ?? record.aria?.role ?? '')));
}

/** Dialog element analysis over DOM records (§2.10 items 1-2, 7, 10). */
export function checkDialogs(domRecords, { joinIndex, pageUrl, stepId } = {}) {
	const byId = new Map(domRecords.map(r => [r.elementId, r]));
	const allDialogs = dialogsOf(domRecords);
	const dialogs = allDialogs.filter(dialog => !isHiddenFromAt(dialog));
	const hiddenDialogs = allDialogs.length - dialogs.length;
	const findings = [];
	const summary = { dialogs: dialogs.length, named: 0, modal: 0, withCloseControl: 0 };
	const issues = [];
	if (hiddenDialogs > 0) issues.push(`${hiddenDialogs} hidden dialog(s) skipped.`);

	for (const dialog of dialogs) {
		const name = String(dialog.attributes?.['aria-label'] ?? '').trim() || labelFromRef(dialog, domRecords);
		if (name) summary.named += 1;
		else {
			findings.push(dialogFinding(dialog, {
				rule: 'dialog.name_missing',
				title: 'Dialog has no accessible name',
				description: 'The dialog exposes no aria-label or aria-labelledby, so screen-reader users hear only "dialog" with no context for what it is or does.',
				actual: 'role dialog without accessible name.',
				expected: 'Dialogs announce their purpose via aria-label or aria-labelledby.',
				fix: 'Add aria-label="…" or aria-labelledby pointing at the dialog\'s heading.',
				evidence: `<${dialog.tagName}${dialog.attributes?.role ? ` role="${dialog.attributes.role}"` : ''}>`,
				classification: 'potential_violation',
				severity: 'medium'
			}, { joinIndex, pageUrl, stepId }));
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
				severity: 'low'
			}, { joinIndex, pageUrl, stepId }));
		}

		const closeControl = findCloseControl(dialog, byId);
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
				severity: 'medium'
			}, { joinIndex, pageUrl, stepId }));
		}

		// Interactive content behind the modal (reachable background)
		if (modal) {
			const backgroundInteractive = domRecords.filter(r =>
				!isHiddenFromAt(r) &&
				!isDescendantOf(r, dialog, byId) &&
				isInteractiveRecord(r) &&
				!r.interactionState?.disabled);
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
					severity: 'low'
				}, { joinIndex, pageUrl, stepId }));
			}
		}
	}

	return {
		check: 'dialogs',
		status: issues.length ? 'partially-completed' : 'completed',
		issues,
		findings,
		summary
	};
}

function findCloseControl(dialog, byId) {
	const descendants = collectDescendants(dialog, byId);
	return descendants.find(r =>
		isInteractiveRecord(r) && /close|dismiss|cancel|✕|×|x/i.test(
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

function dialogFinding(record, fields, { joinIndex, pageUrl, stepId }) {
	return makeFinding(record, { ...fields, joinIndex, pageUrl, stepId, data: { sources: ['custom'] } });
}
