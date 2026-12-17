/**
 * WCAG criterion mapping (Phase 6, Requirement 12).
 *
 * Curated STATIC tables:
 *  - SC_LEVELS: the SCs this engine cites, with title/level/principle —
 *    drawn from the published WCAG 2.0/2.1/2.2 success-criterion lists.
 *  - RULE_TO_CRITERIA: custom rule id → criteria (subset of SC_LEVELS).
 *
 * Only rules with a real mapping emit criteria; unmapped rules carry
 * wcag: [] + a note — never an invented reference. Axe results keep their
 * OWN wcag arrays (parsed from their tags via criteriaFromAxeTags) — QASE
 * never invents or overrides them; discrepancies are reported as notes.
 *
 * NO_CONFORMANCE_CLAIM is the disclaimer every report carries: this engine
 * reports accessibility FINDINGS, not conformance. No full-conformance
 * claims, ever.
 */

export const WCAG_PRINCIPLES = [
	{ id: 1, name: 'perceivable' },
	{ id: 2, name: 'operable' },
	{ id: 3, name: 'understandable' },
	{ id: 4, name: 'robust' }
];

/** Every SC this engine may cite, with its true metadata. */
export const SC_LEVELS = {
	'1.1.1': { title: 'Non-text Content', level: 'A', principle: 'perceivable' },
	'1.3.1': { title: 'Info and Relationships', level: 'A', principle: 'perceivable' },
	'1.3.5': { title: 'Identify Input Purpose', level: 'AA', principle: 'perceivable' },
	'1.4.3': { title: 'Contrast (Minimum)', level: 'AA', principle: 'perceivable' },
	'1.4.10': { title: 'Reflow', level: 'AA', principle: 'perceivable' },
	'1.4.11': { title: 'Non-text Contrast', level: 'AA', principle: 'perceivable' },
	'1.4.12': { title: 'Text Spacing', level: 'AA', principle: 'perceivable' },
	'1.4.13': { title: 'Content on Hover or Focus', level: 'AA', principle: 'perceivable' },
	'2.1.1': { title: 'Keyboard', level: 'A', principle: 'operable' },
	'2.1.2': { title: 'No Keyboard Trap', level: 'A', principle: 'operable' },
	'2.4.1': { title: 'Bypass Blocks', level: 'A', principle: 'operable' },
	'2.4.2': { title: 'Page Titled', level: 'A', principle: 'operable' },
	'2.4.3': { title: 'Focus Order', level: 'A', principle: 'operable' },
	'2.4.4': { title: 'Link Purpose (In Context)', level: 'A', principle: 'operable' },
	'2.4.6': { title: 'Headings and Labels', level: 'AA', principle: 'operable' },
	'2.4.7': { title: 'Focus Visible', level: 'AA', principle: 'operable' },
	'2.4.11': { title: 'Focus Not Obscured (Minimum)', level: 'AA', principle: 'operable' },
	'3.1.1': { title: 'Language of Page', level: 'A', principle: 'understandable' },
	'3.2.2': { title: 'On Input', level: 'A', principle: 'understandable' },
	'3.3.1': { title: 'Error Identification', level: 'A', principle: 'understandable' },
	'3.3.2': { title: 'Labels or Instructions', level: 'A', principle: 'understandable' },
	'3.3.3': { title: 'Error Suggestion', level: 'AA', principle: 'understandable' },
	'4.1.2': { title: 'Name, Role, Value', level: 'A', principle: 'robust' },
	'4.1.3': { title: 'Status Messages', level: 'AA', principle: 'robust' }
};

/** Custom-rule → criteria mapping (fully enriched at module load).
 *
 * Curation rule for ADVISORY rules (classify.js marks them informational /
 * best_practice — never violation claims):
 *  - Rules with a REAL SC relationship keep their criterion (e.g.
 *    headings.level_jump ↔ 1.3.1, images.decorative_unmarked ↔ 1.1.1,
 *    landmarks.duplicate_ambiguous_nav ↔ 1.3.1) — the SC names the related
 *    criterion; the classification carries the "not a failure" honesty.
 *  - Rules with NO single SC that could be cited without inventing a
 *    reference map to [] (names.duplicate_ambiguous, aria.redundant_with_native,
 *    headings.section_without_heading, landmarks.incorrectly_nested).
 * This split is deliberate, not an inconsistency.
 *
 * POLICY on empty vs non-empty criteria: rules marked with `[]` are
 * best-practice observations where no single SC claims the finding. Advisory
 * rules that DO relate to a specific SC (e.g. headings.level_jump → 1.3.1)
 * cite it — the citation describes the related criterion, NOT a confirmed
 * failure of it (classification stays informational/best_practice).
 */
function enrich(entries) {
	return entries.map(({ version, sc }) => {
		const meta = SC_LEVELS[sc];
		return { version, sc, title: meta?.title, level: meta?.level, principle: meta?.principle };
	});
}

export const RULE_TO_CRITERIA = enrichTable({
	// --- Names (Req 2) ---
	'names.interactive_unnamed': [{ version: '2.0', sc: '4.1.2' }],
	'names.button_unnamed': [{ version: '2.0', sc: '4.1.2' }],
	'names.input_unlabeled': [
		{ version: '2.0', sc: '3.3.2' },
		{ version: '2.0', sc: '1.3.1' }
	],
	'names.aria_labelledby_broken': [{ version: '2.0', sc: '1.3.1' }],
	'names.aria_describedby_broken': [{ version: '2.0', sc: '1.3.1' }],
	'names.duplicate_ambiguous': [], // best-practice finding; no single SC claims it

	// --- Images alt text (Req 3) ---
	'images.alt_missing': [{ version: '2.0', sc: '1.1.1' }],
	'images.alt_filename': [{ version: '2.0', sc: '1.1.1' }],
	'images.decorative_unmarked': [{ version: '2.0', sc: '1.1.1' }],
	'images.image_control_unnamed': [{ version: '2.0', sc: '4.1.2' }],

	// --- Forms / labels (Req 4) ---
	'forms.field_unlabeled': [
		{ version: '2.0', sc: '3.3.2' },
		{ version: '2.0', sc: '1.3.1' }
	],
	'forms.label_for_broken': [{ version: '2.0', sc: '1.3.1' }],
	'forms.label_unassociated': [{ version: '2.0', sc: '1.3.1' }],
	'forms.required_not_indicated': [{ version: '2.0', sc: '3.3.2' }],
	'forms.error_not_associated': [
		{ version: '2.0', sc: '3.3.1' },
		{ version: '2.0', sc: '1.3.1' }
	],

	// --- Headings (Req 5) ---
	'headings.empty': [{ version: '2.0', sc: '1.3.1' }],
	'headings.level_jump': [{ version: '2.0', sc: '1.3.1' }],
	'headings.styling_only': [{ version: '2.0', sc: '1.3.1' }],
	'headings.no_main_heading': [{ version: '2.0', sc: '1.3.1' }],
	'headings.section_without_heading': [], // best practice, no direct SC

	// --- Landmarks / structure (Req 6) ---
	'landmarks.no_main': [
		{ version: '2.0', sc: '1.3.1' },
		{ version: '2.0', sc: '2.4.1' }
	],
	'landmarks.missing_main': [
		{ version: '2.0', sc: '1.3.1' },
		{ version: '2.0', sc: '2.4.1' }
	],
	'landmarks.duplicate_main': [{ version: '2.0', sc: '1.3.1' }],
	'landmarks.duplicate_ambiguous_nav': [{ version: '2.0', sc: '1.3.1' }],
	'landmarks.invalid_role': [{ version: '2.0', sc: '1.3.1' }],
	'landmarks.incorrectly_nested': [], // structural best practice

	// --- ARIA (Req 7) ---
	'aria.invalid_role': [{ version: '2.0', sc: '4.1.2' }],
	'aria.invalid_value': [{ version: '2.0', sc: '4.1.2' }],
	'aria.broken_reference': [{ version: '2.0', sc: '1.3.1' }],
	'aria.state_contradicts_element': [{ version: '2.0', sc: '4.1.2' }],
	'aria.hidden_on_interactive': [
		{ version: '2.0', sc: '4.1.2' },
		{ version: '2.0', sc: '1.3.1' }
	],
	'aria.redundant_with_native': [], // prefer native HTML — best practice
	'aria.required_attribute_missing': [{ version: '2.0', sc: '4.1.2' }],

	// --- Keyboard (Req 8) ---
	'keyboard.trap': [{ version: '2.0', sc: '2.1.2' }],
	'keyboard.no_focus': [{ version: '2.0', sc: '2.1.1' }],

	// --- Focus management (Req 9) ---
	'focus.indicator_missing': [{ version: '2.0', sc: '2.4.7' }],
	'focus.modal_escape': [{ version: '2.0', sc: '2.4.3' }],

	// --- Interactive elements (Req 10) ---
	'interactive.nonsemantic_control': [{ version: '2.0', sc: '4.1.2' }],
	'interactive.no_accessible_role': [{ version: '2.0', sc: '4.1.2' }],
	'interactive.disabled_not_announced': [{ version: '2.0', sc: '4.1.2' }],
	'interactive.state_announcement_mismatch': [{ version: '2.0', sc: '4.1.2' }],

	// --- Navigation / link purpose (Edge Phase 07 + Safari extension checks) ---
	'navigation.link_name_missing': [{ version: '2.0', sc: '2.4.4' }],
	'navigation.link_name_ambiguous': [], // best practice; context may satisfy 2.4.4
	'navigation.link_name_generic': [{ version: '2.0', sc: '2.4.4' }], // advisory: related criterion cited, context may satisfy it
	'navigation.menu_button_state_missing': [{ version: '2.0', sc: '4.1.2' }],
	'navigation.menu_pattern_forced': [],
	'navigation.skip_link_missing': [{ version: '2.0', sc: '2.4.1' }],

	// --- Dialogs (Safari/Edge extension checks) ---
	'dialog.name_missing': [{ version: '2.0', sc: '4.1.2' }],
	'dialog.modal_state_unmarked': [{ version: '2.0', sc: '4.1.2' }],
	'dialog.close_control_missing': [{ version: '2.0', sc: '2.4.6' }],
	'dialog.background_interactive_active': [{ version: '2.0', sc: '2.4.3' }],
	'dialog.escape_ineffective': [{ version: '2.0', sc: '2.1.2' }],

	// --- Contrast (Safari/Edge extension checks) ---
	'contrast.text_insufficient': [{ version: '2.0', sc: '1.4.3' }],
	'contrast.background_uncertain': [], // inconclusive — no ratio claimed
	'contrast.placeholder_unmeasured': [], // inconclusive — no ratio claimed
	'contrast.disabled_text_advisory': [] // advisory only
});

function enrichTable(table) {
	const out = {};
	for (const [rule, entries] of Object.entries(table)) {
		out[rule] = enrich(entries);
	}
	return out;
}

/** Attached to every report: this is not a conformance claim. */
export const NO_CONFORMANCE_CLAIM = {
	code: 'no-conformance-claim',
	disclaimer: 'These are accessibility findings from automated testing. They are NOT a certification, NOT a VPAT, and NOT a WCAG conformance claim. Automated testing covers only a subset of WCAG success criteria.'
};

/**
 * Parse an axe-core tag into a criterion tuple. Real axe tag shapes:
 *  - version tags: 'wcag2a', 'wcag21aa', 'wcag22aa' (no SC — not criteria)
 *  - criterion tags: 'wcag412' (4.1.2), 'wcag1412' (1.4.12) — digits only;
 *    the level is a property of the criterion, NOT encoded in the tag.
 * Returns null for non-WCAG tags — never guessed.
 */
export function parseAxeTag(tag) {
	const s = String(tag ?? '');
	let m = /^wcag(\d{3,4})$/.exec(s);
	if (m) {
		const raw = m[1];
		// 3 digits: X.Y.Z (412 → 4.1.2). 4 digits: X.Y.YZ (1412 → 1.4.12).
		let sc;
		if (raw.length === 3) sc = `${raw[0]}.${raw[1]}.${raw[2]}`;
		else if (raw.length === 4) sc = `${raw[0]}.${raw[1]}.${raw[2]}${raw[3]}`;
		else return null;
		return { sc, level: null, source: 'axe-tag' };
	}
	// Version tag: 'wcag2a' → version info only.
	m = /^wcag(2(?:0|1|2)?)(a{1,3})$/.exec(s);
	if (m) {
		const version = m[1] === '2' ? '2.0' : m[1].replace(/(\d)(\d)/, '$1.$2');
		return { version, sc: null, level: { a: 'A', aa: 'AA', aaa: 'AAA' }[m[2]] ?? null, source: 'axe-tag' };
	}
	return null;
}

/**
 * Turn a list of axe tags into criteria tuples. Known SCs resolve metadata
 * (title/level/principle) from SC_LEVELS; unknown SC-shaped tags are kept
 * with level null and reported in notes — never silently guessed.
 * @returns {{ wcag: object[], notes: string[] }}
 */
export function criteriaFromAxeTags(tags) {
	const wcag = [];
	const notes = [];
	for (const tag of tags ?? []) {
		const parsed = parseAxeTag(tag);
		if (!parsed || parsed.sc === null) continue; // version/non-WCAG tags are not criteria
		const known = SC_LEVELS[parsed.sc];
		if (known) {
			wcag.push({ version: '2.0', sc: parsed.sc, title: known.title, level: known.level, principle: known.principle, source: 'axe-tag' });
		} else {
			wcag.push({ version: '2.0', sc: parsed.sc, title: null, level: null, principle: null, source: 'axe-tag' });
			notes.push(`axe tag ${tag} references SC ${parsed.sc}, which is not in QASE's curated catalog — reported as unknown, never guessed.`);
		}
	}
	return { wcag, notes };
}

/**
 * Map findings to WCAG criteria in place (returns new array of enriched
 * findings; the curated table is deep-copied, never mutated).
 *  - Custom rules → curated criteria from RULE_TO_CRITERIA.
 *  - Axe rules keep their own wcag array (from criteriaFromAxeTags) —
 *    QASE never invents or overrides axe's own mapping.
 *  - Unmapped rules → wcag: [] + data.wcagNote.
 */
export function mapWcagCriteria(findings) {
	return (findings ?? []).map(f => {
		if (!f) return f;
		const ruleId = f.data?.ruleId ?? f.rule;
		if (ruleId?.startsWith('axe.')) {
			// Axe findings: keep their own wcag array if attached; otherwise
			// derive criteria from their own tags (criteriaFromAxeTags) —
				// QASE never invents or overrides axe's own mapping.
			if (Array.isArray(f.wcag) && f.wcag.length > 0) {
				return f;
			}
			const { wcag, notes } = criteriaFromAxeTags(f.data?.axeTags ?? []);
			return { ...f, wcag, data: { ...f.data, wcagNote: notes[0] } };
		}
		const curated = RULE_TO_CRITERIA[ruleId];
		if (!curated || curated.length === 0) {
			return { ...f, wcag: [], data: { ...f.data, wcagNote: `Rule ${ruleId} has no curated WCAG mapping — no criteria claimed.` } };
		}
		const wcag = curated.map(({ version, sc }) => {
			const meta = SC_LEVELS[sc] ?? {};
			return { version, sc, title: meta.title, level: meta.level, principle: meta.principle, source: 'curated' };
		});
		return { ...f, wcag };
	});
}

// --- Back-compat API used by earlier scaffolding/tests ---

export function wcagFor(finding) {
	const ruleId = finding?.data?.ruleId ?? finding?.rule;
	// Axe findings: derive criteria from their own tags (never curated).
	if (ruleId?.startsWith('axe.')) {
		if (Array.isArray(finding.wcag) && finding.wcag.length > 0) {
			return { wcag: finding.wcag, note: undefined };
		}
		const { wcag, notes } = criteriaFromAxeTags(finding?.data?.axeTags ?? []);
		return { wcag, note: notes[0] };
	}
	const [out] = mapWcagCriteria([finding]);
	return { wcag: out?.wcag ?? [], note: out?.data?.wcagNote };
}

export function crossCheckWcag(findings) {
	const notes = [];
	const wcag = [];
	for (const f of findings ?? []) {
		const ruleId = f?.data?.ruleId ?? f?.rule;
		if (!ruleId) continue;
		const curated = RULE_TO_CRITERIA[ruleId];
		if (curated && curated.length > 0) {
			wcag.push(...curated.map(c => ({ ...c, ruleId, source: 'curated' })));
		} else {
			notes.push(`Rule ${ruleId} has no curated WCAG mapping — no criteria claimed.`);
		}
		if (Array.isArray(f?.data?.axeTags)) {
			const fromTags = criteriaFromAxeTags(f.data.axeTags);
			for (const c of fromTags.wcag) {
				const covered = (curated ?? []).some(k => k.sc === c.sc);
				wcag.push({ ...c, ruleId });
				if (!covered) {
					notes.push(`axe tag wcag${c.sc.replace(/\./g, '')} on ${ruleId} is not covered by the curated table — recorded from axe's own metadata, not claimed by QASE.`);
				}
			}
			notes.push(...fromTags.notes.map(n => `${n} (rule ${ruleId})`));
		}
	}
	return { wcag, notes };
}
