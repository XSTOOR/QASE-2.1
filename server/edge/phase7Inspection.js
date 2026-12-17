/**
 * Edge Phase 07 (#24486) — Accessibility Analysis Engine orchestrator.
 *
 * GAP-FILL of the EXISTING accessibility engines onto REAL Microsoft Edge
 * session pages — modules are reused verbatim, never duplicated:
 *
 *   createAccessibilityEngine (server/qa/accessibility/engine.js)
 *     → the 12-step Chrome pipeline (settle → CDP AX tree → DOM records →
 *       7 static checks → axe-core 4.14.1 → REAL keyboard walk + activation
 *       → focus indicators + modal containment → WCAG mapping → dedupe →
 *       classify → report). Needs ONLY a Playwright page + optional CDP
 *       {supported(), sendCommand(page, method, params, {timeoutMs})} —
 *       both are satisfied by an Edge pageForSession page and the CDP
 *       adapter below. FULL scans run this engine verbatim.
 *   runAxeScan (server/qa/accessibility/axe.js)
 *     → local axe.min.js injection (never CDN, never @axe-core/playwright).
 *   runKeyboardWalk / runActivationChecks (server/qa/accessibility/keyboard.js)
 *     → REAL page.keyboard.press Tab/Shift+Tab/Enter/Space on the Edge page;
 *       destructive controls skipped and recorded; Escape never pressed
 *       (documented limitation, recorded per run).
 *   analyzeContrast (server/safari/a11yContrast.js — PURE)
 *     → 4.5/3/3 thresholds, ancestor-walk background resolution, honest
 *       inconclusive when the background is undeterminable (never a
 *       fabricated ratio). Fed by the Safari in-page extraction script
 *       (plain DOM APIs — no Chromium dependency) so Edge records carry
 *       color/backgroundColor/fontSize/fontWeight.
 *   analyzeDialogs / analyzeNavigationLinks / analyzeMenus /
 *   analyzeFocusVisibility / analyzeSkipLinks (server/safari — PURE)
 *     → dialog/menu/navigation/skip-link analyses over the same mapped
 *       records (extension checks the Chrome engine does not run).
 *   classifyFindings / mapWcagCriteria / crossCheckWcag /
 *   consolidateFindings / a11yFindingFingerprint / buildAuditReport
 *     → shared classification (severity SEPARATE from WCAG level and axe
 *       impact), WCAG 2.1/2.2 mapping, dedupe, report. NO_CONFORMANCE_CLAIM
 *       preserved — never a WCAG certification claim.
 *
 * Edge-specific seams this orchestrator contributes (the ONLY new code):
 *   1. CDP adapter — bridges the Edge Phase 02 CDP session service
 *      (capability(area) + send(method, params)) to the Chrome a11y
 *      contract (supported() + sendCommand(page, method, params,
 *      {timeoutMs})). Accessibility domain capability is probed HONESTLY;
 *      unsupported is reported, never simulated.
 *   2. Scan plan — full scan (the Chrome engine + extensions) or an
 *      honest subset (categories / single check rerun) composing the SAME
 *      modules directly. Unexecuted checks are absent or marked
 *      not-requested — NEVER counted as passed.
 *   3. Per-finding screenshot evidence — REAL page.screenshot element
 *      clips (viewport rect) with a budget (QASE_A11Y_MAX_FINDING_SHOTS,
 *      default 5, bounded 0–25); beyond budget or capture failure → honest
 *      evidence line and NO artifact id. Never placeholders.
 *   4. 'edge-playwright' provenance token appended to interaction-backed
 *      findings (classify.js accepts it additively alongside 'playwright').
 */
import { createAccessibilityEngine } from '../qa/accessibility/engine.js';
import { inspectAccessibilityTree } from '../qa/accessibility/a11yTree.js';
import { extractDomHierarchy } from '../dom/extract.js';
import { buildDomJoinIndex } from '../qa/accessibility/elementMap.js';
import { checkNames } from '../qa/accessibility/names.js';
import { checkImages } from '../qa/accessibility/images.js';
import { checkForms } from '../qa/accessibility/forms.js';
import { checkHeadings } from '../qa/accessibility/headings.js';
import { checkLandmarks } from '../qa/accessibility/landmarks.js';
import { checkAria } from '../qa/accessibility/aria.js';
import { checkInteractive } from '../qa/accessibility/interactive.js';
import { runAxeScan, resolveAxeTags, validateAxeTags } from '../qa/accessibility/axe.js';
import { runKeyboardWalk, runActivationChecks } from '../qa/accessibility/keyboard.js';
import { checkFocusIndicators, checkModalFocusContainment } from '../qa/accessibility/focus.js';
import { mapWcagCriteria, crossCheckWcag } from '../qa/accessibility/wcag.js';
import { classifyFindings } from '../qa/accessibility/classify.js';
import { consolidateFindings, a11yFindingFingerprint } from '../qa/accessibility/dedupe.js';
import { withSpecLabels } from '../qa/accessibility/report.js';
import { analyzeContrast } from '../safari/a11yContrast.js';
import { analyzeDialogs } from '../safari/a11yDialog.js';
import { analyzeNavigationLinks, analyzeMenus } from '../safari/a11yNavigation.js';
import { analyzeFocusVisibility, analyzeSkipLinks } from '../safari/a11yFocus.js';
import { mapSafariA11yRecords } from '../safari/a11yRecordMapper.js';
import { SAFARI_A11Y_EXTRACTION_SCRIPT } from '../safari/a11yExtractionScript.js';
import { makeFinding as sharedMakeFinding } from '../qa/accessibility/checksCommon.js';

export const EDGE_PHASE7_INSPECTION_VERSION = '1.0.1';

/** Category ids accepted for subset scans (and the check-rerun form). */
export const EDGE_A11Y_CATEGORIES = Object.freeze([
	'semantic-html', // landmarks / semantic structure
	'images',
	'headings',
	'forms',
	'names',
	'aria',
	'interactive',
	'keyboard',
	'focus',
	'dialogs',
	'contrast',
	'tree',
	'axe',
	'navigation',
]);

const STATIC_CHECKS = {
	landmarks: checkLandmarks,
	images: checkImages,
	headings: checkHeadings,
	forms: checkForms,
	names: checkNames,
	aria: checkAria,
	interactive: checkInteractive,
};

const CATEGORY_TO_STATIC = {
	'semantic-html': 'landmarks',
	images: 'images',
	headings: 'headings',
	forms: 'forms',
	names: 'names',
	aria: 'aria',
	interactive: 'interactive',
};

const WCAG_LEVEL_TAGS = {
	A: 'wcag2a,wcag21a',
	AA: 'wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa',
	AAA: 'wcag2a,wcag2aa,wcag2aaa,wcag21a,wcag21aa,wcag21aaa,wcag22aa,wcag22aaa',
};

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const CLASSIFICATIONS = ['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'];

const DEFAULT_FINDING_SHOTS = 5;
const MAX_FINDING_SHOTS = 25;

/**
 * CDP adapter: bridges the Edge Phase 02 CDP session service
 * (capability(area) / send(method, params) → {ok, result|unsupported|reason})
 * to the Chrome a11y engine contract
 * (supported() → {supported, reason} / sendCommand(page, method, params, opts)).
 *
 * The Accessibility domain capability is probed HONESTLY — 'UNKNOWN' and
 * 'UNSUPPORTED' both report supported:false with the reason; the a11y tree
 * check then records `unsupported` (never simulated tree data).
 */
export function createEdgeA11yCdpAdapter(cdpService) {
	if (!cdpService || typeof cdpService.send !== 'function') return null;
	const supported = () => {
		try {
			const capability = typeof cdpService.capability === 'function'
				? cdpService.capability('Accessibility')
				: null;
			if (capability?.status === 'SUPPORTED') return { supported: true };
			return {
				supported: false,
				reason: capability?.reason
					?? `Edge CDP Accessibility capability is ${capability?.status ?? 'unavailable'}.`,
			};
		} catch (error) {
			return { supported: false, reason: String(error?.message ?? error).slice(0, 200) };
		}
	};
	const sendCommand = async (page, method, params, { timeoutMs } = {}) => {
		// The Edge CDP service applies its own bounded command timeout (default
		// 5000ms); a longer requested timeout is honored best-effort by the
		// upstream edgeCdpCommand budget — recorded honestly here either way.
		void timeoutMs; void page;
		let outcome;
		try {
			outcome = await cdpService.send(method, params ?? {});
		} catch (error) {
			return { error: { message: String(error?.message ?? error).slice(0, 300) } };
		}
		if (outcome?.ok === true) return outcome.result;
		if (outcome?.unsupported) return { unsupported: true, reason: outcome.reason };
		return { error: { message: String(outcome?.reason ?? 'CDP command failed.').slice(0, 300) } };
	};
	return { supported, sendCommand };
}

/** Resolve the axe tag set for a requested WCAG level (AA default, AAA explicit only). */
export function resolveEdgeA11yAxeTags({ axeTags = null, wcagLevel = null, env = process.env } = {}) {
	const asList = (tags) => String(tags).split(',').map(t => t.trim()).filter(Boolean);
	if (axeTags && axeTags.length) return asList(resolveAxeTags(axeTags.join(',')));
	if (env?.QASE_A11Y_AXE_TAGS) return asList(resolveAxeTags(env.QASE_A11Y_AXE_TAGS));
	const level = String(wcagLevel ?? 'AA').toUpperCase();
	const known = Object.keys(WCAG_LEVEL_TAGS);
	return asList(resolveAxeTags(WCAG_LEVEL_TAGS[known.includes(level) ? level : 'AA'] ?? WCAG_LEVEL_TAGS.AA));
}

/**
 * Validate the scan request: category subset and/or single check rerun.
 * @returns {{ok:true, categories:string[], check:string|null} | {ok:false, code, reason}}
 */
export function validateEdgeA11yScanRequest({ categories = null, check = null } = {}) {
	if (check) {
		const normalized = String(check).toLowerCase();
		if (!EDGE_A11Y_CATEGORIES.includes(normalized)) {
			return {
				ok: false,
				code: 'EDGE_PHASE7_INVALID_CHECK',
				reason: `Unknown a11y check "${check}". Known checks: ${EDGE_A11Y_CATEGORIES.join(', ')}.`,
			};
		}
		return { ok: true, categories: [normalized], check: normalized };
	}
	if (Array.isArray(categories) && categories.length) {
		const unknown = [];
		const normalized = [];
		for (const raw of categories) {
			const item = String(raw ?? '').toLowerCase().trim();
			if (!item) continue;
			if (!EDGE_A11Y_CATEGORIES.includes(item)) unknown.push(item);
			else if (!normalized.includes(item)) normalized.push(item);
		}
		if (unknown.length) {
			return {
				ok: false,
				code: 'EDGE_PHASE7_INVALID_CATEGORIES',
				reason: `Unknown a11y categories: ${unknown.join(', ')}. Known categories: ${EDGE_A11Y_CATEGORIES.join(', ')}.`,
			};
		}
		if (!normalized.length) {
			return { ok: false, code: 'EDGE_PHASE7_INVALID_CATEGORIES', reason: 'No valid a11y categories requested.' };
		}
		return { ok: true, categories: normalized, check: null };
	}
	return { ok: true, categories: [...EDGE_A11Y_CATEGORIES], check: null };
}

/** Appends the 'edge-playwright' provenance token to interaction-backed findings. */
export function tagEdgeProvenance(findings) {
	return (findings ?? []).map(f => {
		const sources = f?.data?.sources;
		if (Array.isArray(sources) && sources.includes('playwright') && !sources.includes('edge-playwright')) {
			return { ...f, data: { ...f.data, sources: [...sources, 'edge-playwright'] } };
		}
		return f;
	});
}

/** Retag the Safari-source tokens of reused pure modules to Edge provenance. */
function retagReusedSources(findings) {
	return (findings ?? []).map(f => {
		const sources = f?.data?.sources;
		if (!Array.isArray(sources)) return f;
		const mapped = sources.map(s => (s === 'safari-contrast' ? 'edge-contrast' : s === 'safari-static' ? 'edge-static' : s));
		if (mapped.join(',') === sources.join(',')) return f;
		return { ...f, data: { ...f.data, sources: mapped } };
	});
}

/**
 * Runs the FULL Phase 07 accessibility analysis on a live Edge session page:
 * the SHARED Chrome a11y engine (12-step pipeline) + the pure extension
 * checks (contrast, dialogs, navigation, skip-links) + per-finding
 * screenshot evidence.
 *
 * @param {object} options
 * @param {object} options.edgeLayer     Phase 02 layer facade (session lookup, attachCdp)
 * @param {string} options.sessionId     Edge session id
 * @param {object} [options.page]        direct page seam (tests); canonical entry is the session
 * @param {object} [options.runStore]    run store for the 'dom-inspection' commit (a11y scan)
 * @param {object} [options.session]     session record for the commit
 * @param {object} [options.env]         env (defaults process.env)
 * @param {object} [options.artifactStore] ART- evidence store for screenshots
 * @param {string} [options.projectId]   fingerprint scope
 * @param {string} [options.runId]       engine run id
 * @param {Array}  [options.categories]  subset scan (null/[] = full scan)
 * @param {string} [options.check]       single-check rerun
 * @param {Array}  [options.axeTags]     explicit axe tags (validated)
 * @param {string} [options.wcagLevel]   'A' | 'AA' (default) | 'AAA' (explicit only)
 * @param {number} [options.screenshotBudget] override QASE_A11Y_MAX_FINDING_SHOTS
 * @param {number} [options.timeoutMs]   axe timeout
 * @param {boolean}[options.cdp]         attach CDP opportunistically (default true)
 * @returns {Promise<object>} phase7 report {executed, status, inspectionId, phase7}
 */
export async function runEdgePhase7A11yInspection(options = {}) {
	const {
		edgeLayer = null, sessionId = null, page: pageSeam = null,
		runStore = null, session = null, env = process.env,
		artifactStore = null, projectId = '', runId = '',
		categories = null, check = null, axeTags = null, wcagLevel = null,
		screenshotBudget = null, timeoutMs = null,
		cdp = true, signal = null, interactive = true,
	} = options;
	const startedAt = new Date().toISOString();

	// --- request validation (honest failures, never silent defaults) ---
	const plan = validateEdgeA11yScanRequest({ categories, check });
	if (plan.ok !== true) return phase7Failure(plan.code, plan.reason);
	const tags = resolveEdgeA11yAxeTags({ axeTags, wcagLevel, env });
	const tagCheck = validateAxeTags(tags);
	if (tagCheck.valid !== true) {
		return phase7Failure('INVALID_AXE_TAGS',
			`axe tag set invalid (${tagCheck.reason ?? `unknown tags: ${tagCheck.unknown?.join(', ')}`}) — axe would run zero rules; refusing to scan dishonestly.`);
	}

	// --- session + page resolution (canonical: live Phase 02 session) ---
	let record = session ?? null;
	let page = pageSeam;
	if (edgeLayer && sessionId) {
		if (!record) {
			try { record = await edgeLayer.session(sessionId); } catch { record = null; }
		}
		if (!page) {
			try { page = await edgeLayer.pageForSession(sessionId); } catch { page = null; }
		}
	}
	if (!page) {
		return phase7Failure('SESSION_NOT_FOUND',
			`No live Edge session "${sessionId ?? '(none)'}" with a page to scan.`);
	}
	if (typeof page.evaluate !== 'function') {
		return phase7Failure('PAGE_UNUSABLE', 'The Edge session page does not expose evaluate — the a11y engine cannot run.');
	}
	const pageUrl = safePageUrl(page);

	// --- opportunistic CDP attach (a failure NEVER blocks the scan) ---
	let cdpService = null;
	if (cdp !== false && edgeLayer && sessionId) {
		const attached = await edgeLayer.attachCdp(sessionId).catch(() => null);
		cdpService = attached?.service ?? null;
	}
	const cdpAdapter = createEdgeA11yCdpAdapter(cdpService);

	try {
		const ctx = {
			page, pageUrl, sessionId, env, projectId, runId, tags,
			timeoutMs: timeoutMs ?? 20000, signal, interactive,
			cdpAdapter,
		};
		const isFull = plan.categories.length === EDGE_A11Y_CATEGORIES.length;
		const scan = isFull
			? await runFullScan(ctx)
			: await runSubsetScan(ctx, plan.categories);

		// --- merge findings, stamp provenance, screenshots, summary ---
		let findings = tagEdgeProvenance(scan.findings);
		const screenshots = await captureFindingScreenshots({
			page, findings, artifactStore, sessionId,
			budget: resolveScreenshotBudget({ screenshotBudget, env }),
		});
		findings = screenshots.findings;

		const status = overallStatusOf(scan.checks);
		const inspectionId = `edge-p7-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const report = {
			executed: !['skipped', 'blocked'].includes(status),
			inspectionId,
			scanId: scan.scanId ?? null,
			startedAt,
			finishedAt: new Date().toISOString(),
			status,
			...(scan.reason ? { reason: scan.reason } : {}),
			sessionId,
			url: pageUrl,
			edge: {
				provenance: 'real-microsoft-edge-playwright',
				...(record?.browserName ? { browserName: record.browserName } : {}),
				...(record?.browserVersion ? { browserVersion: record.browserVersion } : {}),
				...(record?.browserChannel ? { browserChannel: record.browserChannel } : {}),
				...(record?.edgeStrategy ? { edgeStrategy: record.edgeStrategy } : {}),
			},
			phase7: {
				reportVersion: EDGE_PHASE7_INSPECTION_VERSION,
				mode: isFull ? 'full' : (plan.check ? 'check-rerun' : 'categories'),
				...(plan.check ? { check: plan.check } : {}),
				...(isFull ? {} : { categories: plan.categories }),
				scan: {
					scanId: scan.scanId ?? null,
					url: pageUrl,
					status: scan.engineStatus ?? status,
					...(scan.axeVersion ? { axeVersion: scan.axeVersion } : {}),
					...(scan.ruleTags ? { ruleTags: scan.ruleTags } : {}),
					...(scan.engineReport ? { report: scan.engineReport } : {}),
				},
				checks: scan.checks,
				findings,
				summary: summarizeA11y(scan.checks, findings),
				treeCapability: treeCapabilityOf(scan.checks, cdpAdapter),
				wcagNotes: scan.wcagNotes ?? [],
				noConformanceClaim: 'These are accessibility findings from automated testing. They are NOT a certification, NOT a VPAT, and NOT a WCAG conformance claim. Automated testing covers only a subset of WCAG success criteria.',
				keyboardEvidence: scan.keyboardEvidence ?? null,
				screenshots,
			},
		};

		// --- honest runStore commit (Safari a11yService seam, Edge identity) ---
		if (runStore && typeof runStore.commit === 'function') {
			try {
				await runStore.commit(
					session ?? record ?? { id: sessionId ?? 'edge-session' },
					'dom-inspection',
					{
						kind: 'accessibility-scan',
						phase: 7,
						identity: { browser: 'Microsoft Edge', ...(record?.browserVersion ? { version: record.browserVersion } : {}) },
						inspectionId,
						scanId: scan.scanId ?? null,
						url: pageUrl,
						status,
						summary: report.phase7.summary,
						findings: findings.length,
						screenshots: screenshots.captured ?? 0,
					},
				);
			} catch { /* persistence failure never breaks the scan; report is the truth */ }
		}

		return report;
	} catch (error) {
		return phase7Failure('SCAN_FAILED', String(error?.message ?? error).split('\n')[0].slice(0, 300));
	}
}

/* ── FULL SCAN: the SHARED Chrome engine + pure extensions ─────────────── */

async function runFullScan(ctx) {
	const { page, pageUrl, env, projectId, runId, tags, timeoutMs, signal, interactive, cdpAdapter } = ctx;
	const engine = createAccessibilityEngine({
		cdp: cdpAdapter,
		projectId, runId,
		env,
		persistScan: null, // persistence is the orchestrator/runStore seam
	});
	const scan = await engine.scan(page, { url: pageUrl, stepId: 'edge-phase7', interactive });

	const ext = await runExtensionChecks(ctx, ['contrast', 'dialogs', 'navigation', 'navigation-generic-names']);
	const extFindings = finalizeFindings(retagReusedSources(ext.findings), { projectId });

	const checks = { ...scan.checks };
	for (const [name, result] of Object.entries(ext.checks)) checks[name] = result;

	return {
		scanId: scan.scanId,
		engineStatus: scan.status,
		reason: scan.reason,
		axeVersion: scan.axeVersion ?? null,
		ruleTags: scan.ruleTags ?? null,
		engineReport: scan.report ?? null,
		checks,
		findings: [...(scan.findings ?? []), ...extFindings],
		wcagNotes: scan.report?.wcagNotes?.slice(0, 10) ?? [],
		keyboardEvidence: keyboardEvidenceOf(scan.checks),
	};
}

/* ── SUBSET SCAN: the SAME modules composed directly (honest subset) ──── */

async function runSubsetScan(ctx, categories) {
	const { page, pageUrl, env, projectId, tags, timeoutMs, signal, interactive, cdpAdapter } = ctx;
	const checks = {};
	const findings = [];
	const stepId = 'edge-phase7';

	const wants = (name) => categories.includes(name);
	const axeEnabled = env?.QASE_A11Y_AXE !== 'false';
	const keyboardEnabled = env?.QASE_A11Y_KEYBOARD !== 'false';
	const focusEnabled = env?.QASE_A11Y_FOCUS !== 'false';

	// static checks share one DOM extraction (the engine's own record source)
	const staticWanted = Object.keys(CATEGORY_TO_STATIC).filter(wants);
	if (staticWanted.length) {
		let records = null;
		try {
			const extracted = await extractDomHierarchy(page, { limit: 20000 });
			records = extracted.records ?? [];
		} catch (error) {
			for (const category of staticWanted) {
				checks[checkNameOf(category)] = {
					status: 'failed',
					issues: [{ check: checkNameOf(category), reason: `DOM inventory unavailable: ${String(error?.message ?? error).slice(0, 160)}` }],
					findings: 0,
				};
			}
		}
		if (records) {
			const joinIndex = buildDomJoinIndex(records);
			for (const category of staticWanted) {
				const name = checkNameOf(category);
				try {
					const result = STATIC_CHECKS[CATEGORY_TO_STATIC[category]](records, { joinIndex, pageUrl, stepId });
					checks[name] = toCheckEntry(result);
					findings.push(...result.findings);
				} catch (error) {
					checks[name] = { status: 'failed', issues: [{ check: name, reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
				}
			}
		}
	}

	let walk = null;
	if (wants('keyboard')) {
		if (keyboardEnabled && interactive) {
			try {
				walk = await runKeyboardWalk(page, { pageUrl, stepId });
				checks['keyboard'] = toCheckEntry(walk);
				findings.push(...walk.findings);
				const activation = await runActivationChecks(page, { pageUrl, stepId });
				checks['keyboard-activation'] = toCheckEntry(activation);
				findings.push(...activation.findings);
			} catch (error) {
				checks['keyboard'] = { status: 'failed', issues: [{ check: 'keyboard', reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
			}
		} else {
			checks['keyboard'] = { status: 'skipped', issues: [{ check: 'keyboard', reason: `Keyboard checks disabled (QASE_A11Y_KEYBOARD=${env?.QASE_A11Y_KEYBOARD ?? 'unset'}${interactive ? '' : ' / non-interactive scan'}) — Not Executed, never counted as passed.` }], findings: 0 };
		}
	}

	if (wants('focus')) {
		if (focusEnabled) {
			try {
				const indicators = await checkFocusIndicators(page, { pageUrl, stepId, focusStops: walk?.evidence?.stops });
				checks['focus-visibility'] = toCheckEntry(indicators);
				findings.push(...indicators.findings);
			} catch (error) {
				checks['focus-visibility'] = { status: 'failed', issues: [{ check: 'focus-visibility', reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
			}
			try {
				const modal = await checkModalFocusContainment(page, { pageUrl, stepId });
				checks['focus-modal'] = toCheckEntry(modal);
				findings.push(...modal.findings);
			} catch (error) {
				checks['focus-modal'] = { status: 'failed', issues: [{ check: 'focus-modal', reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
			}
		} else {
			checks['focus'] = { status: 'skipped', issues: [{ check: 'focus', reason: 'Focus checks disabled (QASE_A11Y_FOCUS) — Not Executed, never counted as passed.' }], findings: 0 };
		}
	}

	if (wants('axe')) {
		if (axeEnabled) {
			try {
				const axe = await runAxeScan(page, { pageUrl, stepId, tags, timeoutMs });
				checks['axe'] = toCheckEntry(axe);
				findings.push(...axe.findings);
			} catch (error) {
				checks['axe'] = { status: 'failed', issues: [{ check: 'axe', reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
			}
		} else {
			checks['axe'] = { status: 'skipped', issues: [{ check: 'axe', reason: 'axe disabled (QASE_A11Y_AXE=false) — Not Executed, never counted as passed.' }], findings: 0 };
		}
	}

	if (wants('tree')) {
		try {
			const tree = await inspectAccessibilityTree(page, cdpAdapter);
			checks['a11y-tree'] = {
				status: tree.statuses?.cdpAxTree === 'completed' ? 'completed'
					: tree.statuses?.cdpAxTree === 'partially-completed' ? 'partially-completed'
						: tree.statuses?.cdpAxTree === 'failed' ? 'failed' : 'skipped',
				issues: (tree.issues ?? []).slice(0, 5),
				findings: (tree.issues ?? []).length,
				counts: tree.counts ?? {},
				statuses: tree.statuses ?? {},
				sources: tree.sources ?? [],
			};
		} catch (error) {
			checks['a11y-tree'] = { status: 'failed', issues: [{ check: 'a11y-tree', reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
		}
	}

	// extension checks (contrast/dialogs/navigation) share the mapped records
	const extWanted = ['contrast', 'dialogs', 'navigation'].filter(wants);
	if (extWanted.length) {
		const ext = await runExtensionChecks(ctx, extWanted);
		for (const [name, result] of Object.entries(ext.checks)) checks[name] = result;
		findings.push(...ext.findings);
	}

	const final = finalizeFindings(retagReusedSources(findings), { projectId });
	return {
		scanId: `a11y-edge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		engineStatus: null,
		reason: aggregateReasons(checks),
		axeVersion: checks.axe?.axeVersion ?? null,
		ruleTags: tags,
		engineReport: null,
		checks,
		findings: final,
		wcagNotes: [],
		keyboardEvidence: keyboardEvidenceOf(checks),
	};
}

/* ── EXTENSION CHECKS (pure modules the Chrome engine does not run) ───── */

async function runExtensionChecks(ctx, wanted = ['contrast', 'dialogs', 'navigation']) {
	const { page, pageUrl } = ctx;
	const checks = {};
	const findings = [];
	const stepId = 'edge-phase7';

	let mapped = null;
	let mappedFailure = null;
	if (wanted.length) {
		try {
			const payload = await page.evaluate(String(SAFARI_A11Y_EXTRACTION_SCRIPT));
			if (!payload || payload.ok !== true) {
				mappedFailure = `In-page a11y extraction returned no payload (${String(payload?.reason ?? 'ok:false').slice(0, 160)}).`;
			} else {
				mapped = mapSafariA11yRecords(payload, { pageUrl, stepId });
			}
		} catch (error) {
			mappedFailure = `In-page a11y extraction failed: ${String(error?.message ?? error).slice(0, 160)}`;
		}
	}

	const run = (name, fn) => {
		if (mappedFailure || !mapped) {
			checks[name] = { status: 'failed', issues: [{ check: name, reason: mappedFailure ?? 'Mapped records unavailable.' }], findings: 0 };
			return;
		}
		try {
			const result = fn(mapped, { pageUrl, stepId });
			checks[name] = toCheckEntry(result);
			findings.push(...result.findings);
		} catch (error) {
			checks[name] = { status: 'failed', issues: [{ check: name, reason: String(error?.message ?? error).slice(0, 160) }], findings: 0 };
		}
	};

	if (wanted.includes('contrast')) run('contrast', (m, c) => analyzeContrast(m, c));
	if (wanted.includes('dialogs')) run('dialogs', (m, c) => analyzeDialogs(m, c));
	if (wanted.includes('navigation') || wanted.includes('navigation-generic-names')) {
		run('navigation-links', (m, c) => analyzeNavigationLinks(m, c));
		run('navigation-generic-names', (m, c) => analyzeGenericLinkNames(m, c));
		if (wanted.includes('navigation')) {
			run('navigation-menus', (m, c) => analyzeMenus(m, c));
			run('skip-links', (m, c) => analyzeSkipLinks(m, c));
			run('focus-styles', (m, c) => analyzeFocusVisibility(m, c));
		}
	}
	return { checks, findings };
}

/**
 * Generic / meaningless link-text analysis (Edge seam — spec scenario 10).
 * Pure DOM-record analysis, same shape as the Safari navigation analyzers:
 * flags links whose ONLY text is a stop-word placeholder ("read more",
 * "click here", "here", "this", "details", "more", …) — the name exists
 * but communicates nothing about the destination. Advisory
 * (best_practice/low): WCAG 2.4.4 context-requirement is satisfied by
 * surrounding text in many real pages, so the finding recommends
 * disambiguation rather than claiming a violation. Never flags links
 * whose name includes ANY non-generic token.
 */
const GENERIC_LINK_TOKENS = new Set([
	'read more', 'read on', 'click here', 'click', 'here', 'this', 'that',
	'more', 'details', 'learn more', 'see more', 'info', 'link', 'go',
	'open', 'view', 'continue', 'next', 'previous', 'back'
]);

export function analyzeGenericLinkNames(mapped, { pageUrl, stepId } = {}) {
	const joinIndex = mapped.joinIndex ?? buildDomJoinIndex(mapped.domRecords ?? []);
	const records = mapped.domRecords ?? [];
	const findings = [];
	const summary = { links: 0, generic: 0 };

	for (const record of records) {
		if (String(record.tagName) !== 'a' || !String(record.attributes?.href ?? '').trim()) continue;
		summary.links += 1;
		const name = String(record.accessibleName ?? record.text ?? '').trim().toLowerCase();
		if (!name) continue; // nameless links → navigation.link_name_missing
		const tokens = name.split(/\s+/).filter(Boolean);
		// Generic if the WHOLE phrase is a known placeholder ("read more",
		// "click here", …) or every token is one ("go to", "see this").
		const isGeneric = GENERIC_LINK_TOKENS.has(name)
			|| (tokens.length > 0 && tokens.length <= 3 && tokens.every(t => GENERIC_LINK_TOKENS.has(t)));
		if (!isGeneric) continue;
		summary.generic += 1;
		findings.push(sharedMakeFinding(record, {
			rule: 'navigation.link_name_generic',
			title: 'Link text is generic and does not describe its destination',
			description: `"${name}" gives screen-reader users navigating a link list no indication of the destination, and voice-control users cannot reliably activate it by name.`,
			actual: `Link named "${name}".`,
			expected: 'Link text (or aria-label) identifies the destination or purpose.',
			fix: 'Add context to the link text, or a visually-hidden suffix / aria-label ("read more — <destination>").',
			evidence: `<a href="${String(record.attributes?.href ?? '').slice(0, 60)}">${name}</a>`,
			classification: 'best_practice',
			severity: 'low',
			wcag: ['2.4.4'],
			joinIndex, pageUrl, stepId,
			data: { genericName: name, href: String(record.attributes?.href ?? '') }
		}));
	}
	return { check: 'navigation-generic-names', status: 'completed', findings, summary };
}
export { GENERIC_LINK_TOKENS as GENERIC_LINK_TOKENS_EDGE };

/* ── shared helpers ─────────────────────────────────────────────────────── */

function checkNameOf(category) {
	return category === 'semantic-html' ? 'landmarks' : category;
}

function toCheckEntry(result) {
	return {
		status: String(result?.status ?? 'completed'),
		issues: (result?.issues ?? []).slice(0, 10),
		findings: (result?.findings ?? []).length,
		...(result?.summary ? { summary: result.summary } : {}),
		...(result?.axeVersion ? { axeVersion: result.axeVersion } : {}),
		...(result?.counts && !result?.summary ? { counts: result.counts } : {}),
	};
}

/** mapWcagCriteria → classifyFindings → consolidateFindings → fingerprint stamp. */
function finalizeFindings(rawFindings, { projectId }) {
	const mapped = mapWcagCriteria(rawFindings ?? []);
	const classified = classifyFindings(mapped);
	const consolidated = consolidateFindings(classified, { projectId });
	return consolidated.map(f => ({ ...f, fingerprint: f.fingerprint ?? a11yFindingFingerprint(f, projectId) }));
}

function overallStatusOf(checks) {
	const statuses = Object.values(checks ?? {}).map(c => String(c?.status ?? 'completed'));
	if (statuses.includes('failed')) return 'failed';
	if (statuses.some(s => s === 'partially-completed' || s === 'blocked')) return 'partially-completed';
	if (statuses.some(s => s === 'completed' || s === 'executed')) return 'completed';
	return 'skipped';
}

function aggregateReasons(checks) {
	const reasons = [];
	for (const [name, entry] of Object.entries(checks ?? {})) {
		if (['failed', 'partially-completed', 'blocked', 'skipped'].includes(entry?.status)) {
			const first = entry?.issues?.[0]?.reason;
			if (first) reasons.push(`${name}: ${String(first).slice(0, 80)}`);
		}
	}
	return reasons.length ? reasons.join('; ').slice(0, 400) : undefined;
}

function summarizeA11y(checks, findings) {
	const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, informational: 0 };
	const byClassification = Object.fromEntries(CLASSIFICATIONS.map(c => [c, 0]));
	let checksExecuted = 0;
	let checksBlocked = 0;
	for (const entry of Object.values(checks ?? {})) {
		const status = String(entry?.status ?? 'completed');
		if (['completed', 'executed'].includes(status)) checksExecuted += 1;
		else if (['blocked', 'skipped'].includes(status)) checksBlocked += 1;
	}
	let wcagViolations = 0;
	for (const f of findings ?? []) {
		const severity = SEVERITIES.includes(f?.severity) ? f.severity : 'informational';
		bySeverity[severity] += 1;
		if (CLASSIFICATIONS.includes(f?.classification)) byClassification[f.classification] += 1;
		if (['verified_violation', 'potential_violation'].includes(f?.classification)) wcagViolations += 1;
	}
	const wcagCriteria = new Set();
	for (const f of findings ?? []) for (const c of f?.wcag ?? []) if (c?.sc) wcagCriteria.add(`${c.version ?? '?'}:${c.sc}`);
	return {
		findings: (findings ?? []).length,
		bySeverity,
		byClassification,
		checksExecuted,
		checksBlocked,
		wcagViolations,
		wcagCriteriaCount: wcagCriteria.size,
	};
}

function treeCapabilityOf(checks, cdpAdapter) {
	const treeCheck = checks?.['a11y-tree'];
	if (!treeCheck && !(cdpAdapter?.supported?.())) {
		// The tree inspection never ran (no 'tree' category requested and no
		// CDP attach): honest not-requested — never a claim of support.
		return {
			engine: 'edge-cdp-accessibility',
			cdpAxTree: 'not-requested',
			ariaSnapshot: 'not-requested',
			supported: false,
			reason: 'Accessibility tree inspection not requested.',
		};
	}
	const cdpStatus = treeCheck?.statuses?.cdpAxTree ?? 'not-requested';
	const ariaStatus = treeCheck?.statuses?.ariaSnapshot ?? 'not-requested';
	return {
		engine: 'edge-cdp-accessibility',
		cdpAxTree: cdpStatus,
		ariaSnapshot: ariaStatus,
		supported: cdpStatus === 'completed' || cdpStatus === 'partially-completed',
		...(cdpStatus !== 'completed' && cdpStatus !== 'partially-completed'
			? { reason: cdpAdapter?.supported?.().reason ?? treeCheck?.issues?.[0]?.reason ?? 'CDP Accessibility domain unavailable — reported honestly, never simulated.' }
			: {}),
	};
}

function keyboardEvidenceOf(checks) {
	const keyboard = checks?.['keyboard'];
	if (!keyboard) return null;
	return {
		ok: ['completed', 'partially-completed'].includes(String(keyboard?.status)),
		status: keyboard?.status ?? null,
		source: 'playwright-real-keys',
		activation: checks?.['keyboard-activation'] ? {
			status: checks['keyboard-activation'].status ?? null,
			// Escape is deliberately never pressed (documented limitation).
			escapeTested: false,
		} : null,
	};
}

function resolveScreenshotBudget({ screenshotBudget, env }) {
	if (Number.isFinite(Number(screenshotBudget))) {
		return Math.max(0, Math.min(MAX_FINDING_SHOTS, Math.floor(Number(screenshotBudget))));
	}
	const raw = Number(env?.QASE_A11Y_MAX_FINDING_SHOTS);
	if (Number.isFinite(raw)) return Math.max(0, Math.min(MAX_FINDING_SHOTS, Math.floor(raw)));
	return DEFAULT_FINDING_SHOTS;
}

/**
 * Per-finding screenshot evidence — REAL page.screenshot element clips for
 * confirmed findings (verified/potential violations) sorted by severity,
 * within the budget. Beyond the budget or on capture failure the finding
 * gets an HONEST evidence line and NO artifact id — never a placeholder.
 */
async function captureFindingScreenshots({ page, findings, artifactStore, sessionId, budget }) {
	if (!artifactStore || typeof artifactStore.save !== 'function') {
		return {
			supported: false,
			reason: 'No artifact store configured — screenshot evidence not captured (recorded honestly, never placeholder images).',
			budget,
			captured: 0,
			findings,
		};
	}
	const confirmed = (findings ?? [])
		.filter(f => ['verified_violation', 'potential_violation'].includes(f?.classification))
		.sort((a, b) => SEVERITIES.indexOf(a?.severity ?? 'medium') - SEVERITIES.indexOf(b?.severity ?? 'medium'));
	let captured = 0;
	const out = findings ?? [];
	for (const finding of confirmed) {
		if (captured >= budget) {
			finding.screenshotEvidence = `no screenshot captured (budget ${budget} reached)`;
			continue;
		}
		const clip = clipOf(finding);
		try {
			const bytes = await page.screenshot({
				type: 'jpeg', quality: 60,
				...(clip ? { clip } : {}),
			});
			const artifact = artifactStore.save({ id: sessionId ?? 'edge-session' }, {
				type: 'screenshot',
				fileName: `edge-p7-${finding.rule ?? 'finding'}-${captured + 1}.jpg`,
				bytes,
				label: `Edge Phase 07 finding ${finding.rule ?? ''} (${finding.severity ?? 'medium'})${clip ? ' — element clip' : ' — page state'}`,
			});
			finding.screenshotArtifactId = artifact?.artifactId ?? null;
			finding.screenshot = {
				artifactId: artifact?.artifactId ?? null,
				method: clip ? 'element-clip' : 'page-state',
			};
			captured += 1;
		} catch (error) {
			finding.screenshotEvidence = `no screenshot captured (capture failed: ${String(error?.message ?? error).slice(0, 120)})`;
		}
	}
	return {
		supported: true,
		budget,
		captured,
		method: 'page.screenshot element clips (viewport rect) / page state, budget-capped',
		findings: out,
	};
}

function clipOf(finding) {
	const rect = finding?.elementMapping?.element?.rect;
	const viewport = rect?.viewport ?? (rect && Number.isFinite(rect.x) ? rect : null);
	if (!viewport) return null;
	const { x, y, width, height } = viewport;
	if (![x, y, width, height].every(v => Number.isFinite(v))) return null;
	if (width <= 0 || height <= 0) return null;
	// Element outside the viewport: full page state instead (honest).
	if (y + height <= 0 || x + width <= 0) return null;
	return {
		x: Math.max(0, Math.floor(x)),
		y: Math.max(0, Math.floor(y)),
		width: Math.min(5000, Math.ceil(width)),
		height: Math.min(5000, Math.ceil(height)),
	};
}

function phase7Failure(code, reason) {
	return {
		executed: false,
		inspectionId: `edge-p7-${Date.now().toString(36)}-fail`,
		startedAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		status: 'failed',
		code: `EDGE_PHASE7_${String(code).toUpperCase()}`,
		reason,
		phase7: null,
	};
}

function safePageUrl(page) {
	try { return String(page.url?.() ?? 'unknown').slice(0, 500); } catch { return 'unknown'; }
}

// withSpecLabels is applied by consumers that render; the orchestrator keeps
// internal vocabulary (spec labels are display aliases, never renames).
void withSpecLabels;
