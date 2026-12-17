/**
 * Accessibility scan orchestration engine (Phase 6, §8 / Req 1–15 wiring).
 *
 * createAccessibilityEngine(deps).scan(page, { url, stepId, ... }) runs the
 * 12-step pipeline over ONE page in ONE already-open QA-scoped Playwright page:
 *   1. settle (bounded wait for network/DOM quiet)
 *   2. a11yTree          (CDP getFullAXTree + ariaSnapshot)
 *   3. domInventory      (Phase 3 extractDomHierarchy)
 *   4. elementMap join   (AX nodes ↔ DOM records)
 *   5. static checks     (names, images, forms, headings, landmarks, aria, interactive)
 *   6. axe scan          (local injection, configurable tags)
 *   7. keyboard + focus  (bounded Tab walk, activation, focus indicators)
 *   8. WCAG mapping      (curated table)
 *   9. dedupe            (fingerprint merge across sources)
 *  10. classification    (verified/potential/best-practice/info/inconclusive + severity)
 *  11. report build      (§4 audit record)
 *  12. return            { candidates, tested, evidence, report }
 *
 * Scan statuses: completed | partially-completed | failed | skipped (+reason).
 * A scan is 'completed' only when EVERY enabled check completed; any partial
 * check makes the SCAN 'partially-completed' with recorded reasons — an
 * incomplete scan is never reported as successful.
 */
import { inspectAccessibilityTree, findDomElementsMissingFromAxTree } from './a11yTree.js';
import { extractDomHierarchy } from '../../dom/extract.js';
import { buildDomJoinIndex } from './elementMap.js';
import { checkNames } from './names.js';
import { checkImages } from './images.js';
import { checkForms } from './forms.js';
import { checkHeadings } from './headings.js';
import { checkLandmarks } from './landmarks.js';
import { checkAria } from './aria.js';
import { checkInteractive } from './interactive.js';
import { runAxeScan, resolveAxeTags } from './axe.js';
import { runKeyboardWalk, runActivationChecks } from './keyboard.js';
import { checkFocusIndicators, checkModalFocusContainment } from './focus.js';
import { checkContrast } from './contrast.js';
import { checkDialogs } from './dialog.js';
import { wcagFor, crossCheckWcag } from './wcag.js';
import { classifyFindings } from './classify.js';
import { consolidateFindings, a11yFindingFingerprint } from './dedupe.js';
import { pageSignature, createSignatureStore, resolveScanFrequency } from './signatures.js';
import { buildAuditReport } from './report.js';
import { toCandidateInput } from './finding.js';

const SCAN_CHECKS = ['a11y-tree', 'dom-inventory', 'element-map', 'names', 'images', 'forms', 'headings', 'landmarks', 'aria', 'interactive', 'contrast', 'dialogs', 'axe', 'keyboard', 'focus', 'report'];

const STATUS_RANK = { completed: 0, 'partially-completed': 1, failed: 2, skipped: 3 };

/**
 * @param {object} deps injectable for tests:
 *   { cdp (Phase 2 manager), projectId, runId, signatureStore, env, logger,
 *     settle (default bounded wait), axeEnabled, keyboardEnabled, focusEnabled,
 *     staticChecksEnabled, persistScan (async fn receiving the report) }
 */
export function createAccessibilityEngine(deps = {}) {
	const {
		cdp = null,
		projectId = '',
		runId = '',
		signatureStore = createSignatureStore(),
		env = process.env,
		logger = console,
		axeEnabled = env.QASE_A11Y_AXE !== 'false',
		keyboardEnabled = env.QASE_A11Y_KEYBOARD !== 'false',
		focusEnabled = env.QASE_A11Y_FOCUS !== 'false',
		contrastEnabled = env.QASE_A11Y_CONTRAST !== 'false',
		dialogsEnabled = env.QASE_A11Y_DIALOG !== 'false',
		staticChecksEnabled = true,
		persistScan = null
	} = deps;

	const frequency = resolveScanFrequency(env.QASE_A11Y_SCAN_EVERY);
	const axeTags = resolveAxeTags(env.QASE_A11Y_AXE_TAGS);
	const scope = `${projectId}:${runId}`;

	/**
	 * Run one accessibility scan on an open page.
	 * @returns scan record: { scanId, url, status, reason?, checks, findings,
	 *   candidates, tested, evidence, report, durationMs }
	 */
	async function scan(page, { url, stepId, stepBoundary = false, interactive = true } = {}) {
		const startedAt = Date.now();
		const scanId = `a11y-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const checks = new Map(SCAN_CHECKS.map(name => [name, { name, status: 'not-run', issues: [] }]));
		const evidence = [];
		let tested = 0;
		let findings = [];

		const mark = (name, status, issues = []) => {
			const entry = checks.get(name) ?? { name, status: 'not-run', issues: [] };
			entry.status = STATUS_RANK[status] > STATUS_RANK[entry.status] || entry.status === 'not-run' ? status : entry.status;
			entry.issues.push(...issues);
			return entry;
		};

		try {
			// --- 0. Rescan control (before anything expensive) ---
			// Signature needs the inventory; a cheap pre-pass gathers
			// interactive identity via evaluate so unchanged pages skip
			// the whole pipeline. (The signature itself uses the joined
			// inventory only when a scan runs.)
				let preSignature = null;
				try {
					const pre = await page.evaluate(() => {
						const identity = el => {
							const aria = (n, a) => n.getAttribute?.(a) ?? '';
							return [el.tagName.toLowerCase(), (aria(el, 'role') || el.getAttribute('role') || '').toLowerCase(), el.id ?? '', `${aria(el, 'aria-label')}|${aria(el, 'aria-labelledby')}|${aria(el, 'aria-describedby')}|${aria(el, 'aria-expanded')}|${aria(el, 'tabindex')}`].join('|');
						};
						const interactive = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role],[tabindex]:not([tabindex="-1"]),[onclick]')].filter(el => {
							const r = el.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						});
						return {
							// Structured records — the identity string is
							// display only; the signature uses these (with
							// aria values) so skips are aria-sensitive.
							records: interactive.map(el => {
								const aria = (n, a) => n.getAttribute?.(a) ?? '';
								return {
									tagName: el.tagName.toLowerCase(),
									id: el.id ?? '',
									aria: {
										role: (aria(el, 'role') || el.getAttribute('role') || '').toLowerCase(),
										label: aria(el, 'aria-label'),
										labelledby: aria(el, 'aria-labelledby'),
										describedby: aria(el, 'aria-describedby'),
										expanded: aria(el, 'aria-expanded')
									},
									attributes: { tabindex: aria(el, 'tabindex') },
									inputType: (el.getAttribute('type') ?? '').toLowerCase(),
									computed: { cursor: window.getComputedStyle(el).cursor }
								};
							}),
							headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6').length,
							landmarks: document.querySelectorAll('header,nav,main,aside,footer,[role=banner],[role=navigation],[role=main],[role=complementary],[role=contentinfo],[role=search],[role=form],[role=region]').length
						};
					});
					preSignature = pageSignature(pre.records, { headingCount: pre.headings, landmarkCount: pre.landmarks });
			} catch {
				// pre-signature is best-effort; failure never blocks the scan
			}

			const decision = frequency.mode === 'always'
				? { rescan: true, reason: 'frequency-always' }
				: signatureStore.shouldRescan({
					scope, url,
					signature: preSignature ?? '',
					stepBoundary,
					axeRuleSet: axeEnabled ? axeTags : null,
					// 'every N' mode: force a rescan every N scans even when
					// the page signature is unchanged.
					everyN: frequency.mode === 'every' ? frequency.n : 0
				});
			if (!decision.rescan && frequency.mode !== 'always' && preSignature) {
				const report = {
					scanId, url, stepId,
					status: 'skipped',
					reason: decision.reason,
					findings: [], counts: {}, checks: {}, skippedAt: new Date().toISOString(), durationMs: Date.now() - startedAt
				};
				mark('a11y-tree', 'skipped', [{ check: 'scan', reason: decision.reason }]);
				// A skipped attempt still ticks the every-N counter (the
				// counter measures attempts since the last rescan).
				signatureStore.countScan(scope, url);
				return { ...report, candidates: [], tested: 0, evidence: [`Accessibility scan skipped: ${decision.reason}.`], report };
			}

			// --- 1. settle ---
			await settle(page);

			// --- 2. a11y tree ---
			const tree = await inspectAccessibilityTree(page, cdp);
			mark('a11y-tree', treeStatusOf(tree), tree.issues);
			// Per-source sub-statuses (cdpAxTree / ariaSnapshot) ride along so
			// consumers can report CDP capability honestly without re-probing.
			{
				const entry = checks.get('a11y-tree');
				if (entry && tree.statuses) entry.statuses = { ...tree.statuses };
				if (entry && tree.sources) entry.sources = [...tree.sources];
			}
			tested += tree.counts.normalizedNodes + tree.counts.snapshotNodes;
			if (tree.sources.length) evidence.push(`a11y tree: ${tree.sources.join('+')} (${tree.counts.cdpNodes} CDP nodes, ${tree.counts.snapshotNodes} snapshot nodes).`);

			// --- 3. DOM inventory (Phase 3) ---
			let domRecords = [];
			try {
				const extraction = await extractDomHierarchy(page, {});
				domRecords = Array.isArray(extraction) ? extraction : (extraction?.records ?? []);
				mark('dom-inventory', 'completed');
				tested += domRecords.length;
				evidence.push(`DOM inventory: ${domRecords.length} records.`);
			} catch (error) {
				mark('dom-inventory', 'failed', [{ check: 'dom-inventory', reason: String(error?.message ?? error).slice(0, 160) }]);
				// Without DOM records the static checks cannot run honestly.
				mark('names', 'skipped', [{ check: 'names', reason: 'DOM inventory unavailable.' }]);
				for (const name of ['images', 'forms', 'headings', 'landmarks', 'aria', 'interactive', 'element-map', 'contrast', 'dialogs']) mark(name, 'skipped', [{ check: name, reason: 'DOM inventory unavailable.' }]);
			}

			// --- 4. join + DOM-missing-from-AX analysis ---
			const joinIndex = buildDomJoinIndex(domRecords);
			if (domRecords.length) {
				mark('element-map', 'completed');
				const missing = findDomElementsMissingFromAxTree(tree.nodes, domRecords);
				if (missing.length) {
					evidence.push(`${missing.length} visible DOM elements missing from the AX tree (frame/shadow-DOM limitation).`);
				}
			}

			// --- 5. static checks (pure functions over the joined inventory) ---
			if (domRecords.length && staticChecksEnabled) {
				const staticRuns = [
					['names', checkNames], ['images', checkImages], ['forms', checkForms],
					['headings', checkHeadings], ['landmarks', checkLandmarks],
					['aria', checkAria], ['interactive', checkInteractive]
				];
				for (const [name, checkFn] of staticRuns) {
					try {
						const result = checkFn(domRecords, { joinIndex, pageUrl: url, stepId });
						findings.push(...result.findings);
						mark(name, result.status, result.issues);
						tested++;
					} catch (error) {
						mark(name, 'failed', [{ check: name, reason: String(error?.message ?? error).slice(0, 160) }]);
					}
				}
			}

			// --- 5b. native contrast (computed-style harvest + WCAG math) ---
			// Runs whenever DOM records exist (independent of staticChecksEnabled:
			// it probes the live page, not the record set). Disabled via
			// QASE_A11Y_CONTRAST=false.
			if (contrastEnabled) {
				if (domRecords.length) {
					try {
						const result = await checkContrast(domRecords, { page, joinIndex, pageUrl: url, stepId });
						findings.push(...result.findings);
						mark('contrast', result.status, result.issues);
						tested++;
						if (result.summary) evidence.push(`contrast: ${result.summary.evaluated} measured, ${result.summary.fail} below AA, ${result.summary.manualReview} manual review, ${result.summary.advisory} advisory.`);
					} catch (error) {
						mark('contrast', 'failed', [{ check: 'contrast', reason: String(error?.message ?? error).slice(0, 160) }]);
					}
				} else {
					mark('contrast', 'skipped', [{ check: 'contrast', reason: 'DOM inventory unavailable.' }]);
				}
			} else {
				mark('contrast', 'skipped', [{ check: 'contrast', reason: 'contrast disabled (QASE_A11Y_CONTRAST=false).' }]);
			}

			// --- 5c. dialog record analysis (pure; Escape behavior stays in
			//     focus.js where a real key press only happens on an open
			//     dialog). Disabled via QASE_A11Y_DIALOG=false.
			if (dialogsEnabled) {
				if (domRecords.length && staticChecksEnabled) {
					try {
						const result = checkDialogs(domRecords, { joinIndex, pageUrl: url, stepId });
						findings.push(...result.findings);
						mark('dialogs', result.status, result.issues);
						tested++;
						if (result.summary?.dialogs) evidence.push(`dialogs: ${result.summary.dialogs} dialog(s), ${result.summary.named} named, ${result.summary.modal} modal-marked, ${result.summary.withCloseControl} with close control.`);
					} catch (error) {
						mark('dialogs', 'failed', [{ check: 'dialogs', reason: String(error?.message ?? error).slice(0, 160) }]);
					}
				} else {
					const reason = domRecords.length ? 'static checks disabled.' : 'DOM inventory unavailable.';
					mark('dialogs', 'skipped', [{ check: 'dialogs', reason }]);
				}
			} else {
				mark('dialogs', 'skipped', [{ check: 'dialogs', reason: 'dialogs disabled (QASE_A11Y_DIALOG=false).' }]);
			}

			// --- 6. axe ---
			if (axeEnabled) {
				const axeResult = await runAxeScan(page, { pageUrl: url, stepId, tags: axeTags });
				findings.push(...axeResult.findings);
				mark('axe', axeResult.status, axeResult.issues ?? (axeResult.reason ? [{ check: 'axe', reason: axeResult.reason }] : []));
				tested++;
				// Phase 07.B: the REAL engine version lands on the check entry
				// so the scan result carries it for persistence (never invented).
				checks.set('axe', { ...checks.get('axe'), status: axeResult.status, axeVersion: axeResult.data?.axeVersion ?? null });
				tested++;
				if (axeResult.counts) evidence.push(`axe: ${axeResult.counts.violations} violation nodes, ${axeResult.counts.incomplete} incomplete, ${axeResult.counts.passes} rules passed (${axeResult.data?.axeVersion ?? 'axe'}).`);
				// Misconfiguration guard (carried WARN from axe review): a tag
				// set that runs zero rules is reported, never silent.
				if (axeResult.status === 'completed' && (axeResult.counts?.violations ?? 0) === 0 && (axeResult.counts?.passes ?? 0) === 0 && (axeResult.counts?.incomplete ?? 0) === 0) {
					mark('axe', 'partially-completed', [{ check: 'axe', reason: `axe ran zero rules for tags "${axeTags}" — possibly a misconfigured QASE_A11Y_AXE_TAGS value.` }]);
				}
			} else {
				mark('axe', 'skipped', [{ check: 'axe', reason: 'axe disabled (QASE_A11Y_AXE=false).' }]);
			}

			// --- 7. keyboard + focus (only when the page is interactive-usable) ---
			if (keyboardEnabled && interactive) {
				const walk = await runKeyboardWalk(page, { pageUrl: url, stepId });
				findings.push(...walk.findings);
				mark('keyboard', walk.status, walk.issues);
				tested++;
				const activation = await runActivationChecks(page, { pageUrl: url, stepId });
				findings.push(...activation.findings);
				if (activation.status !== 'completed') mark('keyboard', activation.status, activation.issues);
				if (activation.evidence?.skipped?.length) {
					evidence.push(`Activation skipped ${activation.evidence.skipped.length} destructive control(s) (${activation.evidence.skipped.map(s => s.reason).join(', ')}) — recorded, not tested.`);
				}
				if (focusEnabled) {
					const indicators = await checkFocusIndicators(page, { pageUrl: url, stepId, focusStops: walk.evidence?.stops });
					findings.push(...indicators.findings);
					mark('focus', indicators.status, indicators.issues);
					const modal = await checkModalFocusContainment(page, { pageUrl: url, stepId });
					findings.push(...modal.findings);
					if (modal.status !== 'completed' && modal.status !== 'skipped') mark('focus', modal.status, modal.issues);
				}
			} else {
				const reason = keyboardEnabled ? 'non-interactive step (static page state)' : 'keyboard disabled (QASE_A11Y_KEYBOARD=false)';
				mark('keyboard', 'skipped', [{ check: 'keyboard', reason }]);
				mark('focus', 'skipped', [{ check: 'focus', reason }]);
			}

			// --- 8. WCAG mapping (before dedupe: same-rule findings must
			//     carry identical SC sets so the fingerprint is stable) ---
			const wcagNotes = [];
			findings = findings.map(finding => {
				const { wcag, note } = wcagFor(finding);
				if (note) wcagNotes.push(note);
				return { ...finding, wcag };
			});
			if (wcagNotes.length) evidence.push(`${wcagNotes.length} finding rule(s) had no curated WCAG mapping — no criteria claimed for them.`);

			// --- 9. dedupe/consolidate across sources ---
			findings = consolidateFindings(findings, { projectId });

			// --- 10. classification + severity (evidence-based, axe impact one input).
			//     classifyFindings keeps severityReason so the report's per-finding
			//     detail explains WHY the severity was assigned.
			findings = classifyFindings(findings);
			// Post-classification, stamp each finding with its a11y fingerprint
			// so toCandidateInput can pin the QA merge key (data.key) to it —
			// verified violations then never produce duplicate bug reports.
			findings = findings.map(f => ({ ...f, fingerprint: a11yFindingFingerprint(f, projectId) }));
			const crossCheck = crossCheckWcag(findings);
			if (crossCheck.notes.length) evidence.push(`WCAG cross-check: ${crossCheck.notes.length} note(s) (discrepancies recorded, never overridden).`);

			// --- 11. report ---
			const checkEntries = {};
			for (const [name, entry] of checks) {
				const out = { status: entry.status, issues: entry.issues };
				// Additive sub-statuses (a11y-tree cdpAxTree/ariaSnapshot/sources)
				// ride along for consumers that report CDP capability honestly.
				if (entry.statuses) out.statuses = { ...entry.statuses };
				if (entry.sources) out.sources = [...entry.sources];
				if (entry.counts) out.counts = { ...entry.counts };
				checkEntries[name] = out;
			}
			const report = buildAuditReport({
				scanId, url, stepId, runId, projectId,
				checks: checkEntries,
				findings,
				evidence,
				treeCounts: tree.counts,
				domRecordCount: domRecords.length,
				signature: preSignature,
				durationMs: Date.now() - startedAt
			});

			mark('report', 'completed');
			const finalStatus = scanStatusOf(checks);
			if (report.status !== finalStatus) {
				// The report's own aggregate view must not disagree with the
				// engine's check statuses — rebuild the check entries with the
				// final 'report' status folded in so both agree.
				checkEntries.report = { status: 'completed', issues: [] };
				report.checks = checkEntries;
			}

			// remember for future rescan decisions. countScan ticks the
			// 'every N' counter for EVERY attempt on this page (skipped
			// ones included — the counter is reset by any forced rescan
			// in shouldRescan), so periodic re-verification of an
			// unchanged page still works.
			if (preSignature) signatureStore.rememberSignature(scope, url, preSignature);
			signatureStore.countScan(scope, url);
			signatureStore.rememberAxeRuleSet(scope, axeEnabled ? axeTags : null);

			const result = {
				scanId, url, stepId,
				status: finalStatus,
				reason: finalStatus === 'completed' ? undefined : aggregateReasons(checks),
				checks: checkEntries,
				findings,
				candidates: findings.map(toCandidateInput),
				tested,
				evidence: evidence.slice(0, 12),
				report,
				// Phase 07.B: persistence meta — the real axe version that ran
				// (null when axe did not run) and the tag set requested.
				axeVersion: axeEnabled ? (checkEntries.axe?.axeVersion ?? null) : null,
				ruleTags: axeEnabled ? axeTags : [],
				durationMs: Date.now() - startedAt
			};

			if (persistScan) {
				try {
					const persisted = await persistScan(result);
					// Phase 3 (#25116): surface the persistScan return (the
					// artifact id) on the scan result so consumers can link
					// the audit record without re-persisting.
					if (persisted != null) result.auditArtifactId = persisted;
				} catch (error) {
					logger.warn?.(`[a11y-engine] persistScan failed: ${String(error?.message ?? error).slice(0, 120)}`);
				}
			}
			return result;
		} catch (error) {
			// Whole-pipeline failure: honest 'failed', never a silent partial.
			const reason = String(error?.message ?? error).slice(0, 200);
			mark('a11y-tree', 'failed', [{ check: 'scan', reason }]);
			const failedReport = buildAuditReport({ scanId, url, stepId, runId, projectId, checks: {}, findings, evidence: [], treeCounts: {}, domRecordCount: 0, signature: null, durationMs: Date.now() - startedAt, failed: reason });
			// A failed scan is still a performed scan — its audit record is
			// persisted like any other (only SKIPPED scans persist nothing).
			if (persistScan) {
				try { await persistScan({ scanId, url, stepId, status: 'failed', reason, checks: Object.fromEntries([...checks].map(([name, entry]) => [name, { status: entry.status, issues: entry.issues }])), findings, candidates: [], tested, evidence: evidence.slice(0, 12), report: failedReport, durationMs: Date.now() - startedAt }); } catch (persistError) {
					logger.warn?.(`[a11y-engine] persistScan failed: ${String(persistError?.message ?? persistError).slice(0, 120)}`);
				}
			}
			return {
				scanId, url, stepId,
				status: 'failed',
				reason,
				checks: Object.fromEntries([...checks].map(([name, entry]) => [name, { status: entry.status, issues: entry.issues }])),
				findings, candidates: [], tested, evidence: evidence.slice(0, 12),
				report: failedReport
			};
		}
	}

	return { scan, signatureStore, axeTags, frequency };
}

/** Scan status from check statuses: any failed → failed; any partial →
 * partially-completed; all completed or (completed+skipped) → completed. */
function scanStatusOf(checks) {
	let sawCompleted = false;
	for (const entry of checks.values()) {
		if (entry.status === 'failed') return 'failed';
		if (entry.status === 'partially-completed') return 'partially-completed';
		if (entry.status === 'completed') sawCompleted = true;
	}
	return sawCompleted ? 'completed' : 'skipped';
}

function aggregateReasons(checks) {
	const reasons = [];
	for (const entry of checks.values()) {
		if (entry.status === 'partially-completed' || entry.status === 'failed') {
			const issue = entry.issues[0]?.reason ?? entry.status;
			reasons.push(`${entry.name}: ${String(issue).slice(0, 120)}`);
		}
	}
	return reasons.length ? reasons.join('; ').slice(0, 400) : undefined;
}

function treeStatusOf(tree) {
	const statuses = Object.values(tree.statuses ?? {});
	if (statuses.includes('failed')) return 'partially-completed';
	if (statuses.includes('unsupported') && statuses.includes('completed')) return 'completed';
	if (statuses.includes('completed')) return 'completed';
	return 'partially-completed';
}

/** Bounded settle: wait for network/DOM quiet, capped. */
async function settle(page, { maxMs = 4000 } = {}) {
	const deadline = Date.now() + maxMs;
	// Cheap quiet heuristic: two consecutive DOM-stable samples.
	let last = -1;
	while (Date.now() < deadline) {
		try {
			const count = await page.evaluate(() => document.querySelectorAll('*').length);
			if (count === last) return;
			last = count;
		} catch { return; }
		await page.waitForTimeout(250).catch(() => {});
	}
}
