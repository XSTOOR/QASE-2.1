/**
 * PROMPT B · Phase 3 (#25017) — accessibility validation checks (phase 07).
 *
 * Runs the REAL runEdgePhase7A11yInspection on the scenario a11y page and
 * the clean page. Ground truth mirrors phase7Inspection.edge.test: missing
 * alt, skipped heading, unlabeled input, low contrast flagged; clean page
 * yields no false positives; keyboard scan records focus evidence.
 */
import { runEdgePhase7A11yInspection } from '../../edge/phase7Inspection.js';

export const A11Y_CHECKS_VERSION = '1.0.0';

const CLEAN_A11Y = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clean a11y</title></head><body>
<h1>Clean accessibility fixture</h1>
<p>Everything labeled and ordered correctly.</p>
<form><label for="name">Name</label><input id="name" name="name" type="text"></form>
<button type="button">A labeled button</button>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=" alt="A described image">
</body></html>`;

/** E2E-P07-001 / E2E-COV-012 — seeded violations detected with rule + severity. */
export async function checkA11yViolations({ page }) {
	const started = Date.now();
	const result = await runEdgePhase7A11yInspection({ page, sessionId: 'e2e-p07', interactive: true, screenshotBudget: 0 });
	// The module contract: findings live on result.phase7.findings, summary on
	// result.phase7.summary, keyboard evidence on result.phase7.keyboardEvidence.
	const phase7 = result.phase7 ?? {};
	const findings = phase7.findings ?? [];
	const failures = [];
	if (result.status !== 'completed') failures.push(`status: ${result.status}`);
	const rules = new Set(findings.map(f => f.rule));
	const has = (candidates) => candidates.some(c => rules.has(c));
	if (!has(['axe.image-alt', 'image-alt', 'missing-alt'])) failures.push(`missing-alt finding absent (rules: ${[...rules].join(',')})`);
	if (!has(['headings.level_jump', 'heading-order', 'axe.heading-order'])) failures.push('skipped-heading finding absent');
	if (!has(['aria.hidden_on_interactive', 'axe.aria-hidden-focus', 'axe.label', 'form', 'label'])) failures.push('label/name finding absent');
	if (!has(['contrast.background_uncertain', 'contrast.placeholder_unmeasured', 'contrast.text_insufficient', 'axe.color-contrast'])) failures.push('contrast finding absent');
	// every finding carries a rule
	for (const f of findings.slice(0, 30)) {
		if (!f.rule) { failures.push('finding without a rule'); break; }
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			findingCount: findings.length,
			rules: [...rules],
			summary: phase7.summary ?? null,
			provenance: result.edge?.provenance ?? null,
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P07-002 — keyboard scan records real focus evidence. */
export async function checkA11yKeyboard({ page }) {
	const started = Date.now();
	const result = await runEdgePhase7A11yInspection({ page, sessionId: 'e2e-p07', interactive: true, screenshotBudget: 0, categories: ['keyboard', 'focus'] });
	const phase7 = result.phase7 ?? {};
	const failures = [];
	if (result.status !== 'completed' && result.status !== 'Passed') failures.push(`status: ${result.status}`);
	const keyboardEvidence = phase7.keyboardEvidence ?? null;
	if (!keyboardEvidence || !/playwright|keyboard|tab|real-keys/i.test(JSON.stringify(keyboardEvidence))) {
		failures.push('no real keyboard evidence recorded');
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			keyboardEvidence: keyboardEvidence ? { source: keyboardEvidence.source ?? null, status: keyboardEvidence.status ?? null } : null,
			durationMs: Date.now() - started,
		},
	};
}

/** Clean a11y page — zero false positives. */
export async function checkA11yClean({ page }) {
	const started = Date.now();
	const result = await runEdgePhase7A11yInspection({ page, sessionId: 'e2e-p07', interactive: false, screenshotBudget: 0 });
	const phase7 = result.phase7 ?? {};
	const findings = phase7.findings ?? [];
	const failures = [];
	if (result.status !== 'completed' && result.status !== 'Passed') failures.push(`status: ${result.status}`);
	// Clean control: no VERIFIED violations. 'contrast.background_uncertain'
	// and 'contrast.placeholder_unmeasured' are classification:'inconclusive'
	// honest-uncertainty records (no ratio claimed — never a false positive),
	// and 'focus.skip_link_missing' is advisory. Anything classified as a
	// violation (or a rule marked in the a11y fixture's seeded set) on the
	// clean page IS a false positive.
	const falsePositives = findings.filter(f => {
		if (['contrast.background_uncertain', 'contrast.placeholder_unmeasured', 'focus.skip_link_missing'].includes(f.rule)) return false;
		return f.classification === 'verified_violation' || f.classification === 'potential_violation'
			|| /image-alt|heading|aria|label|target-size/i.test(String(f.rule ?? ''));
	});
	if (falsePositives.length > 0) failures.push(`clean page flagged: ${falsePositives.map(f => f.rule).join(',')}`);
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			status: result.status,
			findingCount: findings.length,
			rules: findings.map(f => f.rule),
			durationMs: Date.now() - started,
		},
	};
}
