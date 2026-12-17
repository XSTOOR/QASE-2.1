/**
 * Classification & severity (Phase 6, Requirement 15 + §3).
 *
 * Five classes:
 *   verified_violation — the engine reproduced the failure condition
 *     directly through real interaction (Playwright focus walk, in-page
 *     verification). Only the 'playwright' source can earn this.
 *   potential_violation — a strong static signal that needs human
 *     judgement (axe rule fired, custom check detected a pattern).
 *   best_practice       — not a WCAG failure; improves accessibility.
 *   informational       — structural observations (advisory), no defect claim.
 *   inconclusive        — evidence insufficient (axe "incomplete").
 *
 * Severity is derived from ACTUAL user impact (which users are blocked and
 * how badly), not from a tool's impact label alone. The axe impact label is
 * ONE input: it can raise severity but never lower it below the reasoned
 * impact floor. Provisional severities from detectors are also inputs: a
 * more-severe provisional is never silently downgraded.
 */

const CLASSES = ['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/**
 * Impact-based severity per rule — reasoned from what the failure does to a
 * real keyboard/screen-reader user, independent of any tool's label.
 */
const RULE_IMPACT_SEVERITY = {
	// A keyboard trap fully blocks a keyboard-only user: they cannot escape.
	'keyboard.trap': { severity: 'critical', reason: 'Keyboard-only users cannot escape the element — page fully blocked for them.' },
	// Focus escaping a modal sends blind users into invisible content.
	'focus.modal_escape': { severity: 'high', reason: 'Blind users tab into invisible background content while the dialog is open.' },
	// An element that cannot be focused blocks keyboard operation of that control.
	'keyboard.no_focus': { severity: 'high', reason: 'The control cannot be operated by keyboard at all — impact-based severity.' },
	// No visible focus: keyboard users are lost (operable but disorienting).
	'focus.indicator_missing': { severity: 'medium', reason: 'Keyboard users cannot see where focus is.' },
	// Unnamed interactive control: unusable for screen-reader users at that control.
	'names.interactive_unnamed': { severity: 'high', reason: 'Screen-reader users hit an unnamed control they cannot identify.' },
	'names.button_unnamed': { severity: 'high', reason: 'Screen-reader users hit an unnamed button they cannot identify.' },
	'names.input_unlabeled': { severity: 'high', reason: 'Blind users cannot tell what to type into the field.' },
	'images.image_control_unnamed': { severity: 'high', reason: 'The image control is unnamed for assistive technology.' },
	'interactive.nonsemantic_control': { severity: 'high', reason: 'Assistive technology gets no role for an interactive element.' },
	// Content loss, not operation loss.
	'images.alt_missing': { severity: 'medium', reason: 'Content of the image is lost to blind users.' },
	'images.alt_filename': { severity: 'medium', reason: 'Filename alt text conveys no meaning.' },
	'images.decorative_unmarked': { severity: 'low', reason: 'Redundant noise for screen-reader users.' },
	// Structural: navigation efficiency, not access.
	'landmarks.no_main': { severity: 'low', reason: 'Navigation efficiency loss; content still reachable.' },
	'landmarks.missing_main': { severity: 'low', reason: 'Navigation efficiency loss; content still reachable.' },
	'landmarks.duplicate_main': { severity: 'low', reason: 'Ambiguous structure for screen-reader navigation.' },
	'landmarks.duplicate_ambiguous_nav': { severity: 'low', reason: 'Ambiguous structure for screen-reader navigation.' },
	'landmarks.invalid_role': { severity: 'medium', reason: 'Assistive tech reads a wrong landmark structure.' },
	'headings.no_main_heading': { severity: 'low', reason: 'No page outline anchor; advisory.' },
	'headings.empty': { severity: 'medium', reason: 'A heading exists but carries no text — broken outline entry.' },
	'headings.level_jump': { severity: 'low', reason: 'Advisory: skipped heading levels degrade the outline but do not block.' },
	'headings.styling_only': { severity: 'low', reason: 'Advisory: visual-only heading is not structural.' },
	'headings.section_without_heading': { severity: 'low', reason: 'Advisory.' },
	// Forms.
	'forms.field_unlabeled': { severity: 'high', reason: 'Blind users cannot complete the form confidently.' },
	'forms.label_for_broken': { severity: 'medium', reason: 'Label exists but is not programmatically tied to the field.' },
	'forms.label_unassociated': { severity: 'medium', reason: 'Label text is present but not associated.' },
	'forms.required_not_indicated': { severity: 'low', reason: 'Users discover required-ness only on submit.' },
	'forms.error_not_associated': { severity: 'high', reason: 'Blind users submit and get errors they cannot find.' },
	// ARIA validity.
	'aria.invalid_role': { severity: 'medium', reason: 'Assistive tech reads an invalid role.' },
	'aria.invalid_value': { severity: 'medium', reason: 'Assistive tech reads an invalid state/property value.' },
	'aria.broken_reference': { severity: 'medium', reason: 'Referenced node missing — name/description is lost.' },
	'aria.state_contradicts_element': { severity: 'medium', reason: 'Machine-readable state contradicts reality.' },
	'aria.hidden_on_interactive': { severity: 'high', reason: 'An interactive element is hidden from assistive tech but still operable.' },
	'aria.required_attribute_missing': { severity: 'medium', reason: 'Role without its required attributes gives incomplete semantics.' },
	'aria.redundant_with_native': { severity: 'low', reason: 'Redundant ARIA on native semantics — advisory.' },
	// Names.
	'names.aria_labelledby_broken': { severity: 'high', reason: 'The accessible name is lost via a broken reference.' },
	'names.aria_describedby_broken': { severity: 'low', reason: 'The description is lost via a broken reference.' },
	'names.duplicate_ambiguous': { severity: 'low', reason: 'Ambiguity for voice-control users.' },
	// Dialogs (Phase 1 #25085 — record-based; Escape behavior rules live in focus.js).
	'dialog.name_missing': { severity: 'medium', reason: 'Screen-reader users hear "dialog" with no context for what it is.' },
	'dialog.close_control_missing': { severity: 'medium', reason: 'Users without an Escape-capable input mode may be unable to leave the dialog.' },
	'dialog.escape_no_dismiss': { severity: 'medium', reason: 'Escape does not dismiss the open dialog; keyboard users are stuck.' },
	'dialog.focus_not_restored': { severity: 'medium', reason: 'After the dialog closes, keyboard users are dropped to the page root.' },
	'dialog.escape_ineffective': { severity: 'high', reason: 'A real Escape press left the dialog open — keyboard users are stuck.' },
	// Native contrast (Phase 1 #25085).
	'contrast.text_insufficient': { severity: 'medium', reason: 'Users with low vision or in bright environments may not be able to read the text.' }
};

/** Rules whose findings are advisory (never defect claims). */
const ADVISORY_RULES = new Set(['headings.level_jump', 'headings.styling_only', 'headings.section_without_heading', 'landmarks.incorrectly_nested', 'names.duplicate_ambiguous', 'aria.redundant_with_native', 'images.decorative_unmarked', 'landmarks.duplicate_ambiguous_nav', 'contrast.placeholder_unmeasured', 'contrast.disabled_text_advisory']);

/**
 * Rules whose findings are honestly inconclusive (evidence insufficient):
 * the check could NOT evaluate and says so — a defect claim would be
 * fabricated. Safari's contrast engine emits these (background_uncertain);
 * the QA-native port keeps the same semantics.
 */
const INCONCLUSIVE_RULES = new Set(['contrast.background_uncertain']);

/** Rules that count as best-practice improvements, not defects. */
const BEST_PRACTICE_RULES = new Set(['landmarks.no_main', 'landmarks.missing_main', 'landmarks.duplicate_main', 'headings.no_main_heading', 'forms.required_not_indicated', 'interactive.disabled_not_announced', 'interactive.state_announcement_mismatch', 'focus.skip_link_missing', 'dialog.modal_state_unmarked', 'dialog.background_interactive_active']);

/** Rules where real interaction can upgrade to verified_violation. */
const INTERACTION_VERIFIABLE = new Set(['keyboard.trap', 'focus.modal_escape', 'dialog.escape_no_dismiss']);

const IMPACT_TO_SEVERITY = { critical: 'critical', serious: 'high', moderate: 'medium', minor: 'low' };
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

/** lower rank = more severe. */
export function priorityOf(severity) {
	return SEVERITY_RANK[severity] ?? 4;
}

function moreSevere(a, b) {
	return SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b;
}

/**
 * Classify + severity-assign a list of findings (returns new array).
 * Each finding gains: classification, severity, severityReason.
 */
export function classifyFindings(findings) {
	return (findings ?? []).map(f => {
		if (!f) return f;
		const ruleId = f.data?.ruleId ?? f.rule;
		const sources = f.data?.sources ?? ['custom'];
		const axeStatus = f.data?.axeStatus;
		const isAxe = sources.includes('axe');
		// 'playwright' = Chrome engine real-key evidence; 'edge-playwright' =
		// the same real Playwright key events delivered by the Edge Phase 07
		// orchestrator (additive token — Chrome/Safari behavior unchanged).
		const interacted = sources.includes('playwright') || sources.includes('edge-playwright');
		// After a cross-source merge, the strongest evidence owns the claim:
		// a finding BOTH axe and playwright saw is verified by the
		// interaction evidence — axe's tag set never downgrades a verified
		// observation back to "possible". The single-source axe path (no
		// playwright) below still yields only potential_violation.
		const axeOnly = isAxe && !interacted;

		// --- classification ---
		let classification;
		if (isAxe && axeStatus === 'incomplete' && !interacted) {
			classification = 'inconclusive';
		} else if (INCONCLUSIVE_RULES.has(ruleId)) {
			// The check could not evaluate (uncertain evidence); never a claim.
			classification = 'inconclusive';
		} else if (axeOnly) {
			// axe cannot verify context/intent — always potential.
			classification = 'potential_violation';
		} else if (ADVISORY_RULES.has(ruleId)) {
			classification = 'informational';
		} else if (BEST_PRACTICE_RULES.has(ruleId)) {
			classification = 'best_practice';
		} else if (interacted && INTERACTION_VERIFIABLE.has(ruleId)) {
			classification = 'verified_violation';
		} else {
			// A static/custom check claiming verified without real interaction
			// is downgraded honestly — the source does not support the claim.
			classification = 'potential_violation';
		}

		// --- severity ---
		const reasoned = RULE_IMPACT_SEVERITY[ruleId];
		const provisional = f.severity;
		let severity;
		let severityReason;
		if (classification === 'inconclusive' || classification === 'informational' || classification === 'best_practice') {
			// Advisory classes: never critical/high. Cap without raising.
			const claimed = provisional ?? reasoned?.severity ?? 'low';
			severity = ['critical', 'high'].includes(claimed) ? 'medium' : claimed;
			severityReason = 'Advisory classification caps severity at medium.';
		} else {
			// Defect claims: reasoned impact floor. A MORE-severe provisional
			// severity is kept (never silently downgraded); a less-severe one
			// loses to the reasoned floor.
			severity = reasoned?.severity ?? 'medium';
			severityReason = `User impact-based severity: ${reasoned?.reason ?? 'default medium — rule not in the impact table.'}`;
			if (provisional && priorityOf(provisional) < priorityOf(severity)) {
				severity = provisional;
				severityReason += ` Provisional ${provisional} kept: it is more severe than the reasoned floor — never silently downgraded.`;
			}
			// axe impact label is an input only — never an override that LOWERS.
			const axeImpact = f.data?.axeImpact;
			if (axeImpact && IMPACT_TO_SEVERITY[axeImpact]) {
				if (priorityOf(IMPACT_TO_SEVERITY[axeImpact]) < priorityOf(severity)) {
					severity = IMPACT_TO_SEVERITY[axeImpact];
					severityReason += ` axe impact ${axeImpact} raised it (input only).`;
				} else {
					severityReason += ` axe impact ${axeImpact} is an input only, never an override.`;
				}
			}
		}

		return { ...f, classification, severity, severityReason };
	});
}

// --- Back-compat single-finding API (earlier scaffolding/tests) ---
// The engine uses classifyFindings directly (it preserves severityReason);
// these wrappers serve older call sites that need one field.

export function severityFor(finding) {
	const [out] = classifyFindings([finding]);
	return out?.severity ?? 'medium';
}

export function classifyFor(finding) {
	const [out] = classifyFindings([finding]);
	return out?.classification ?? 'inconclusive';
}

export { CLASSES, SEVERITIES };
