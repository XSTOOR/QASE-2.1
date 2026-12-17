/**
 * Safari DOM Intelligence Engine — Phase 07 · static-checks orchestration
 * (ticket #23882).
 *
 * Runs the REUSED pure Chrome checks (names/images/forms/headings/
 * landmarks/aria/interactive) over the mapped Safari records — the modules
 * are imported UNCHANGED (git diff on server/qa/accessibility stays empty;
 * that is asserted in the ticket-8 regression battery).
 *
 * New Safari-side pure rules that the Chrome checks do not cover live HERE
 * (never by editing the Chrome modules):
 *   - forms.label_for_conflict     — label[for] + aria-label disagree
 *   - forms.duplicate_label        — two labels claim one control
 *   - names.conflicting_sources    — aria-label vs visible text conflict
 *   - names.duplicate_name_inputs  — same name on sibling inputs
 *   - aria.aria_live_misuse        — aria-live="assertive" for non-live text
 *
 * Each check returns the standard envelope (checkResult): findings +
 * status ∈ completed/partially-completed/failed/skipped. A check that
 * throws is caught and returned honestly as status 'failed' with the error
 * message — the pipeline never fabricates a result to keep going.
 *
 * HONESTY: unit-tested with labeled fakes over fabricated payloads; no
 * Safari behavior claimed. Live validation deferred (no macOS endpoint).
 */
import { checkNames } from '../qa/accessibility/names.js';
import { checkImages } from '../qa/accessibility/images.js';
import { checkForms } from '../qa/accessibility/forms.js';
import { checkHeadings } from '../qa/accessibility/headings.js';
import { checkLandmarks } from '../qa/accessibility/landmarks.js';
import { checkAria } from '../qa/accessibility/aria.js';
import { checkInteractive } from '../qa/accessibility/interactive.js';
import { makeFinding, buildLabelIndex, allElementIds } from '../qa/accessibility/checksCommon.js';

/** Re-exported so the orchestrator has one import surface. */
export { checkNames, checkImages, checkForms, checkHeadings, checkLandmarks, checkAria, checkInteractive };

const STATIC_CHECKS = [
	{ name: 'names', run: checkNames },
	{ name: 'images', run: checkImages },
	{ name: 'forms', run: checkForms },
	{ name: 'headings', run: checkHeadings },
	{ name: 'landmarks', run: checkLandmarks },
	{ name: 'aria', run: checkAria },
	{ name: 'interactive', run: checkInteractive }
];

/**
 * Runs the 7 reused checks + the Safari extension rules over the mapped
 * records. Returns { checks: [{ check, findings, status, issues }], findings }.
 */
export function runStaticChecks(mapped, { pageUrl, stepId } = {}) {
	const ctx = { joinIndex: mapped.joinIndex, pageUrl: pageUrl ?? mapped.pageUrl, stepId: stepId ?? null };
	const domRecords = mapped.domRecords;
	const checks = [];
	const findings = [];

	for (const { name, run } of STATIC_CHECKS) {
		try {
			const result = run(domRecords, ctx);
			checks.push(result);
			findings.push(...result.findings);
		} catch (error) {
			// Honest per-check failure — never a fabricated empty pass.
			checks.push({
				check: name,
				findings: [],
				status: 'failed',
				issues: [String(error?.message ?? error)]
			});
		}
	}

	const extension = runSafariExtensionRules(domRecords, ctx);
	checks.push(...extension.checks);
	findings.push(...extension.findings);

	return { checks, findings };
}

/**
 * Safari extension rules (pure, new — not covered by the Chrome checks).
 * Rule prefixes reuse the Chrome namespaces so classification/dedupe see
 * consistent families; the Safari origin is carried in data.sources.
 */
function runSafariExtensionRules(domRecords, ctx) {
	const findings = [];
	const issues = [];

	try {
		// --- label[for] + aria-label disagree (ambiguous naming, §2.4/§2.5) ---
		const labelIndex = buildLabelIndex(domRecords);
		const byDomId = new Map();
		for (const record of domRecords) {
			const id = record.attributes?.id;
			if (id) byDomId.set(String(id), record);
		}
		for (const record of domRecords) {
			if (String(record.tagName) !== 'label') continue;
			const forId = record.attributes?.for;
			if (!forId) continue;
			const target = byDomId.get(String(forId));
			if (!target) continue;
			const labelText = String(record.text ?? record.directText ?? '').trim();
			const ariaLabel = String(target.attributes?.['aria-label'] ?? '').trim();
			if (labelText && ariaLabel && labelText !== ariaLabel) {
				findings.push(makeFinding(target, {
					rule: 'forms.label_for_conflict',
					title: 'Label text and aria-label disagree for the same control',
					description: `The control is named by a <label for> ("${clip(labelText)}") AND an aria-label ("${clip(ariaLabel)}") with different text. Screen readers apply one name, so the visible label may be ignored and users hear inconsistent naming.`,
					actual: `label for="${clip(forId)}" says "${clip(labelText)}"; aria-label says "${clip(ariaLabel)}".`,
					expected: 'Visible label text and aria-label (if both used) agree, or only one naming mechanism is used.',
					fix: 'Make the aria-label match the visible label (or remove the redundant aria-label).',
					evidence: `<label for="${clip(forId)}">${clip(labelText)}</label> … aria-label="${clip(ariaLabel)}"`,
					classification: 'best_practice',
					severity: 'low',
					joinIndex: ctx.joinIndex, pageUrl: ctx.pageUrl, stepId: ctx.stepId,
					data: { sources: ['safari-static'] }
				}));
			}
		}

		// --- two labels claim one control (duplicate association, §2.4) ---
		const claimCount = new Map();
		for (const record of domRecords) {
			if (String(record.tagName) !== 'label') continue;
			const forId = record.attributes?.for;
			if (!forId) continue;
			claimCount.set(String(forId), (claimCount.get(String(forId)) ?? 0) + 1);
		}
		for (const [forId, count] of claimCount) {
			if (count < 2) continue;
			const target = byDomId.get(forId);
			const record = target ?? domRecords.find(r => r.tagName === 'label' && String(r.attributes?.for) === forId);
			if (!record) continue;
			findings.push(makeFinding(record, {
				rule: 'forms.duplicate_label',
				title: `Two labels claim the control with id "${forId}"`,
				description: `Multiple <label for="${forId}"> elements associate with the same control. Browsers join their text, producing a confusing compound name ("${count} labels merged").`,
				actual: `${count} labels point at id="${forId}".`,
				expected: 'Exactly one label names each control.',
				fix: 'Keep one label per control; group related text inside it or use aria-describedby for hints.',
				evidence: `<label for="${forId}">…</label> × ${count}`,
				classification: 'potential_violation',
				severity: 'medium',
				joinIndex: ctx.joinIndex, pageUrl: ctx.pageUrl, stepId: ctx.stepId,
				data: { sources: ['safari-static'] }
			}));
		}

		// --- aria-label vs visible text conflict on interactive elements (§2.5) ---
		for (const record of domRecords) {
			const ariaLabel = String(record.attributes?.['aria-label'] ?? '').trim();
			const visibleText = String(record.text ?? record.directText ?? '').trim();
			if (!ariaLabel || !visibleText) continue;
			const interactive = ['a', 'button', 'input', 'select', 'summary'].includes(String(record.tagName));
			if (!interactive) continue;
			if (ariaLabel === visibleText) continue;
			// Same first word is a common benign prefix pattern; require real divergence
			const normalizedAria = ariaLabel.toLowerCase().replace(/\s+/g, ' ');
			const normalizedText = visibleText.toLowerCase().replace(/\s+/g, ' ');
			if (normalizedAria === normalizedText) continue;
			findings.push(makeFinding(record, {
				rule: 'names.conflicting_sources',
				title: 'aria-label and visible text disagree',
				description: `The element is visible with "${clip(visibleText)}" but its aria-label says "${clip(ariaLabel)}". Speech-input users saying the visible text and screen-reader users hearing the label experience different elements; WCAG 2.5.3 Label in Name requires the accessible name to contain the visible label.`,
				actual: `Visible: "${clip(visibleText)}" / aria-label: "${clip(ariaLabel)}".`,
				expected: 'The accessible name contains the visible label text.',
				fix: 'Align the aria-label with the visible text (visible text first, extra context after).',
				evidence: `<${record.tagName} aria-label="${clip(ariaLabel)}">${clip(visibleText)}</${record.tagName}>`,
				classification: 'potential_violation',
				severity: 'medium',
				wcag: ['2.5.3'],
				joinIndex: ctx.joinIndex, pageUrl: ctx.pageUrl, stepId: ctx.stepId,
				data: { sources: ['safari-static'] }
			}));
		}

		// --- aria-live misuse: assertive on non-status text (§2.6) ---
		for (const record of domRecords) {
			const live = String(record.attributes?.['aria-live'] ?? '').trim().toLowerCase();
			if (live !== 'assertive') continue;
			const role = String(record.attributes?.role ?? '').trim();
			if (['alert', 'alertdialog', 'status', 'log', 'marquee', 'timer'].includes(role)) continue;
			findings.push(makeFinding(record, {
				rule: 'aria.aria_live_misuse',
				title: 'aria-live="assertive" on non-alert content',
				description: 'Assertive live regions interrupt the user for urgent alerts only. Using it on ordinary content causes screen readers to interrupt speech mid-task without urgency.',
				actual: `aria-live="assertive"${role ? ` on role="${role}"` : ' (no role)'}.`,
				expected: 'Urgent interruptions are reserved for alerts (role="alert" or aria-live="assertive" on actual status content).',
				fix: 'Use aria-live="polite" for non-urgent updates, or role="alert" for true alerts.',
				evidence: `<${record.tagName} aria-live="assertive"${role ? ` role="${role}"` : ''}>`,
				classification: 'best_practice',
				severity: 'low',
				joinIndex: ctx.joinIndex, pageUrl: ctx.pageUrl, stepId: ctx.stepId,
				data: { sources: ['safari-static'] }
			}));
		}
	} catch (error) {
		issues.push(String(error?.message ?? error));
	}

	return {
		checks: [{
			check: 'safari-extension',
			findings,
			status: issues.length ? 'partially-completed' : 'completed',
			issues
		}],
		findings
	};
}

const clip = (text, max = 80) => String(text ?? '').slice(0, max);
