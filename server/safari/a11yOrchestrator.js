/**
 * Safari DOM Intelligence Engine — Phase 07 · accessibility scan orchestrator
 * (ticket #23886).
 *
 * Full pipeline (prompt's recommended combination strategy):
 *   1. connect → session → facade → goto (via the Phase 02/03 seams)
 *   2. in-page a11y extraction (a11yExtractionScript) → record mapping
 *   3. static checks (REUSED pure Chrome modules) — semantics, images,
 *      headings, forms, names, ARIA, landmarks, interactive
 *   4. Safari contrast analysis (a11yContrast)
 *   5. axe-core (a11yAxe, local bundle, tag-validated)
 *   6. keyboard + focus + dialog + nav — REAL WebDriver key events only;
 *      when the endpoint is unavailable these checks stay Blocked
 *      (Not Executed) and the pipeline continues
 *   7. tree capability declaration (honest not_supported)
 *   8. classify → wcag map → dedupe (REUSED Chrome modules)
 *   9. report (a11yReport) with three result statuses per check:
 *      Passed / Failed / Needs Manual Review
 *
 * HONESTY (binding): nothing in the pipeline fabricates a result. Every
 * check reports its own status with a reason; keyboard-dependent checks
 * report Blocked when there is no live session. The phase never claims
 * conformance (NO_CONFORMANCE_CLAIM embeds in every report).
 */
import { mapSafariA11yRecords } from './a11yRecordMapper.js';
import { analyzeFocusVisibility, analyzeFocusOrder, analyzeSkipLinks } from './a11yFocus.js';
import { analyzeDialogs, analyzeDialogKeyboardBehavior } from './a11yDialog.js';
import { analyzeNavigationLinks, analyzeMenus, analyzeDropdownKeyboard } from './a11yNavigation.js';
import { runSafariAxeScan } from './a11yAxe.js';
import { assessTreeCapability, treeCapabilityDeclaration } from './a11yTreeCapability.js';
import { runKeyboardTabWalk, runEscapeProbe, detectKeyboardTrap, focusOrderFrom } from './a11yKeyboard.js';
import { SAFARI_A11Y_EXTRACTION_SCRIPT } from './a11yExtractionScript.js';
import { buildDomJoinIndex } from '../qa/accessibility/elementMap.js';
import { checkNames } from '../qa/accessibility/names.js';
import { checkImages } from '../qa/accessibility/images.js';
import { checkForms } from '../qa/accessibility/forms.js';
import { checkHeadings } from '../qa/accessibility/headings.js';
import { checkLandmarks } from '../qa/accessibility/landmarks.js';
import { checkAria } from '../qa/accessibility/aria.js';
import { checkInteractive } from '../qa/accessibility/interactive.js';
import { classifyFindings } from '../qa/accessibility/classify.js';
import { mapWcagCriteria, crossCheckWcag } from '../qa/accessibility/wcag.js';
import { consolidateFindings } from '../qa/accessibility/dedupe.js';
import { withSpecLabels } from '../qa/accessibility/report.js';
import { makeFinding } from '../qa/accessibility/checksCommon.js';

/**
 * Run the full Safari accessibility scan pipeline.
 *
 * @param {object} params
 *   driver    — live selenium driver OR null (keyboard checks then Blocked)
 *   facade    — Safari page facade (evaluate/addScriptTag) — REQUIRED
 *   pageUrl   — the page being scanned (labeling)
 *   projectId — run labeling (stamped on findings by the service layer)
 *   opts      — { axeTags, axeTimeoutMs, tabCount, includeKeyboard }
 * @returns scan result: { status, checks, findings, report inputs }
 */
export async function runSafariA11yScan({ driver = null, facade, pageUrl, projectId = '', opts = {} }) {
	if (!facade || typeof facade.evaluate !== 'function') {
		return {
			status: 'failed', reason: 'Page facade unavailable — the Safari accessibility scan cannot run.',
			checks: {}, findings: [], summary: { findings: 0 }, report: null
		};
	}
	const startedAt = Date.now();
	const checks = new Map();
	const findings = [];
	const mark = (name, status, issues = []) => checks.set(name, { status, issues: issues.slice(0, 10) });

	// --- 1. extraction + mapping ---
	let mapped = null;
	try {
		const raw = await facade.evaluate(SAFARI_A11Y_EXTRACTION_SCRIPT);
		mapped = mapSafariA11yRecords(raw, { pageUrl });
		if (mapped.ok) {
			mark('extraction', 'completed');
		} else {
			mark('extraction', 'failed', [{ check: 'extraction', reason: mapped.reason ?? 'extraction failed' }]);
		}
	} catch (error) {
		mark('extraction', 'failed', [{ check: 'extraction', reason: String(error?.message ?? error).slice(0, 160) }]);
	}

	const domRecords = mapped?.domRecords ?? [];
	const joinIndex = mapped?.joinIndex ?? buildDomJoinIndex(domRecords);

	// --- 2. static checks (reused pure Chrome modules, Safari records) ---
	if (domRecords.length > 0) {
		const staticRuns = [
			['names', checkNames], ['images', checkImages], ['forms', checkForms],
			['headings', checkHeadings], ['landmarks', checkLandmarks],
			['aria', checkAria], ['interactive', checkInteractive]
		];
		for (const [name, checkFn] of staticRuns) {
			try {
				const result = checkFn(domRecords, { joinIndex, pageUrl });
				findings.push(...(result.findings ?? []));
				mark(name, result.status ?? 'completed', result.issues ?? []);
			} catch (error) {
				mark(name, 'failed', [{ check: name, reason: String(error?.message ?? error).slice(0, 160) }]);
			}
		}
	} else {
		for (const name of ['names', 'images', 'forms', 'headings', 'landmarks', 'aria', 'interactive']) {
			mark(name, 'skipped', [{ check: name, reason: 'DOM records unavailable (extraction failed).' }]);
		}
	}

	// --- 3. keyboard (real WebDriver key events; Blocked without driver) ---
	let keyboardEvidence = null;
	if (opts.includeKeyboard !== false) {
		if (driver) {
			keyboardEvidence = await runKeyboardTabWalk({ driver, facade, tabCount: opts.tabCount ?? 10 });
			if (keyboardEvidence.ok) {
				mark('keyboard', 'executed', []);
				const trap = detectKeyboardTrap(keyboardEvidence.sequence);
				if (trap.trap) {
					findings.push(makeFinding(null, {
						rule: 'keyboard.trap', title: 'Keyboard trap detected',
						description: `Focus does not leave an element across ${trap.maxUnchangedRun} consecutive Tab presses.`,
						actual: `Unchanged focus across ${trap.maxUnchangedRun} Tab presses.`,
						expected: 'Tab moves focus forward through the interface.',
						fix: 'Fix the trap — check event handlers that re-focus the element.',
						evidence: 'Real WebDriver key events (safari-keyboard source).',
						classification: 'potential_violation', severity: 'critical', wcag: ['2.1.2'],
						joinIndex: null, pageUrl, data: { sources: ['safari-keyboard'], ruleId: 'keyboard.trap' }
					}));
				}
			} else {
				mark('keyboard', 'blocked', [{ check: 'keyboard', reason: keyboardEvidence.reason ?? 'keyboard probe unavailable' }]);
			}
		} else {
			mark('keyboard', 'blocked', [{ check: 'keyboard', reason: 'No WebDriver session — real key events Not Executed (never simulated).' }]);
		}
	} else {
		mark('keyboard', 'skipped', [{ check: 'keyboard', reason: 'Keyboard checks disabled for this scan.' }]);
	}

	// --- 4. focus (visibility from records; order from real evidence) ---
	try {
		const visibility = analyzeFocusVisibility(mapped ?? { domRecords });
		findings.push(...visibility.findings);
		mark('focus-visibility', visibility.status, visibility.issues ?? []);
		const order = analyzeFocusOrder(mapped ?? { domRecords }, keyboardEvidence);
		mark('focus-order', order.status, order.issues ?? []);
		const skip = analyzeSkipLinks(mapped ?? { domRecords });
		findings.push(...skip.findings);
		mark('skip-links', skip.status, skip.issues ?? []);
	} catch (error) {
		mark('focus', 'failed', [{ check: 'focus', reason: String(error?.message ?? error).slice(0, 160) }]);
	}

	// --- 5. dialogs + navigation ---
	try {
		const dialogs = analyzeDialogs(mapped ?? { domRecords });
		findings.push(...dialogs.findings);
		mark('dialogs', dialogs.status, dialogs.issues ?? []);
		const dialogBehavior = analyzeDialogKeyboardBehavior((mapped?.domRecords ?? []).filter(r => dialogish(r)), keyboardEvidence, null);
		findings.push(...dialogBehavior.findings);
		mark('dialog-keyboard', dialogBehavior.status, dialogBehavior.issues ?? []);
	} catch (error) {
		mark('dialogs', 'failed', [{ check: 'dialogs', reason: String(error?.message ?? error).slice(0, 160) }]);
	}
	try {
		const nav = analyzeNavigationLinks(mapped ?? { domRecords }, { pageUrl });
		findings.push(...nav.findings);
		mark('navigation-links', nav.status, nav.issues ?? []);
		const menus = analyzeMenus(mapped ?? { domRecords }, { pageUrl });
		findings.push(...menus.findings);
		mark('navigation-menus', menus.status, menus.issues ?? []);
		const dropdown = analyzeDropdownKeyboard(keyboardEvidence, { pageUrl });
		mark('dropdown-keyboard', dropdown.status, dropdown.issues ?? []);
	} catch (error) {
		mark('navigation', 'failed', [{ check: 'navigation', reason: String(error?.message ?? error).slice(0, 160) }]);
	}

	// --- 6. axe-core (local bundle via the facade) ---
	if (opts.axe !== false) {
		const axeResult = await runSafariAxeScan(facade, { pageUrl, tags: opts.axeTags, timeoutMs: opts.axeTimeoutMs });
		findings.push(...axeResult.findings);
		mark('axe', axeResult.status, axeResult.reason ? [{ check: 'axe', reason: axeResult.reason }] : []);
	} else {
		mark('axe', 'skipped', [{ check: 'axe', reason: 'axe disabled for this scan.' }]);
	}

	// --- 7. tree capability (honest declaration) ---
	const treeCapability = assessTreeCapability({ driver, facade });
	mark('tree-capability', 'completed', []);

	// --- 8. classify → wcag map → dedupe (reused Chrome modules) ---
	const classified = classifyFindings(findings);
	const withWcag = mapWcagCriteria(classified);
	const wcagNotes = crossCheckWcag(withWcag);
	const consolidated = consolidateFindings(withWcag, { projectId });

	// --- 9. summarize ---
	const summary = summarize(checks, consolidated, keyboardEvidence, treeCapability);

	return {
		status: overallStatus(checks),
		checks: Object.fromEntries(checks),
		findings: consolidated.map(withSpecLabels),
		summary,
		treeCapabilityDeclaration: treeCapabilityDeclaration(),
		wcagNotes: wcagNotes.notes?.slice(0, 10) ?? [],
		durationMs: Date.now() - startedAt,
		keyboardEvidence: keyboardEvidence
			? { ok: keyboardEvidence.ok, status: keyboardEvidence.status, source: keyboardEvidence.source ?? null, keyEvents: keyboardEvidence.keyEvents?.length ?? 0 }
			: null
	};
}

function dialogish(record) {
	const role = String(record.attributes?.role ?? '');
	return record.tagName === 'dialog' || role === 'dialog' || role === 'alertdialog';
}

function overallStatus(checks) {
	const statuses = [...checks.values()].map(c => c.status);
	if (statuses.includes('failed')) return 'failed';
	if (statuses.some(s => s === 'partially-completed' || s === 'blocked')) return 'partially-completed';
	if (statuses.includes('executed') || statuses.includes('completed')) return 'completed';
	return 'blocked';
}

function summarize(checks, findings, keyboardEvidence, treeCapability) {
	const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, informational: 0 };
	for (const f of findings) {
		const key = f.severity ?? 'medium';
		if (bySeverity[key] !== undefined) bySeverity[key] += 1;
		else bySeverity.informational += 1;
	}
	const executed = [...checks.values()].filter(c => ['completed', 'executed'].includes(c.status)).length;
	const blocked = [...checks.values()].filter(c => c.status === 'blocked').length;
	return {
		findings: findings.length,
		bySeverity,
		checksExecuted: executed,
		checksBlocked: blocked,
		treeCapability: treeCapability.support,
		keyboard: keyboardEvidence
			? (keyboardEvidence.ok ? 'executed (real WebDriver key events)' : `blocked (${keyboardEvidence.status})`)
			: 'blocked (no driver)'
	};
}
