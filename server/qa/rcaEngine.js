/**
 * #24596 — Phase 5 · RCA engine: browser/DOM/layout issue reproduction
 * workflow (reproduce → inspect → diagnose → fix → retest) with structured
 * RCA reports, before/after evidence pairs and Check ID traceability.
 *
 * Given a finding + its original check, the engine RE-RUNS the check (no
 * synthetic reproduction): navigation findings re-run Phase 1
 * runNavigationCheck, scrolling findings re-run Phase 2 runScrollingCheck.
 * At the failure point it inspects the live DOM (outerHTML snippet,
 * computed styles, geometry) and derives a structured root cause. If a fix
 * descriptor is applied, the check runs AGAIN and the retest verdict
 * (resolved | still_failing | not_retested) reflects the REAL outcome.
 *
 * Evidence: BEFORE (failure state) and AFTER (post-fix state) screenshots
 * are REAL page screenshots stored through Phase 3's saveEvidencePair —
 * two PNG artifacts with checkId in their sidecars, no placeholders.
 *
 * Fix application is a fix DESCRIPTOR the engine applies to the running
 * page (selector patch or client-side override); the engine never edits
 * target-site source. A fix that does not change the failing behavior
 * reports still_failing — honest, never aspirational.
 *
 * Storage: RCA records are deduped by rcaId + checkId (one record per
 * check identity; re-runs update the same record instead of duplicating).
 */

import { randomUUID } from 'node:crypto';
import { candidate } from './findings.js';
import { runNavigationCheck } from './navigationEngine.js';
import { runScrollingCheck } from './scrollingEngine.js';
import { saveEvidencePair } from '../artifactStore.js';

export const RCA_MODULES = Object.freeze({
	NAVIGATION: 'navigation',
	SCROLLING: 'scrolling'
});

export const RCA_STAGES = Object.freeze({
	REPRODUCED: 'reproduced',
	INSPECTED: 'inspected',
	DIAGNOSED: 'diagnosed',
	FIXED: 'fixed',
	RETESTED: 'retested'
});

export const RETEST_RESULTS = Object.freeze({
	RESOLVED: 'resolved',
	STILL_FAILING: 'still_failing',
	NOT_RETESTED: 'not_retested'
});

export const RCA_SEVERITIES = Object.freeze({
	critical: 'Critical',
	high: 'High',
	medium: 'Medium',
	low: 'Low',
	informational: 'Informational'
});

/** Root-cause categories derived from real evidence, never guessed. */
export const ROOT_CAUSE_CATEGORIES = Object.freeze({
	SELECTOR_MISMATCH: 'selector-mismatch',
	BROKEN_HREF: 'broken-href',
	DEAD_TRIGGER: 'dead-trigger',
	MISSING_ROUTE: 'missing-route',
	STUCK_SCROLL: 'stuck-scroll',
	HANDLER_BROKEN: 'handler-broken',
	ELEMENT_HIDDEN: 'element-hidden',
	UNKNOWN: 'unknown'
});

const nowIso = () => new Date().toISOString();

/**
 * The severity LADDER: Critical/High/Medium/Low/Informational, derived from
 * the finding's own severity — never escalated, never downgraded. Unknown
 * severities land Informational (honest floor, not a fake failure).
 */
export function rcaSeverity(findingSeverity) {
	const key = String(findingSeverity ?? '').toLowerCase();
	if (key === 'critical') return RCA_SEVERITIES.critical;
	if (key === 'high') return RCA_SEVERITIES.high;
	if (key === 'medium') return RCA_SEVERITIES.medium;
	if (key === 'low') return RCA_SEVERITIES.low;
	return RCA_SEVERITIES.informational;
}

function stage(stageName, status, note = null, evidenceRef = null) {
	const entry = { stage: stageName, status, timestamp: nowIso() };
	if (note) entry.note = String(note).slice(0, 300);
	if (evidenceRef) entry.evidenceRef = evidenceRef;
	return entry;
}

/**
 * Apply a fix descriptor to the LIVE page (never to site source). Shapes:
 *   { kind: 'selector-patch', selector, setAttribute: { name: value } }
 *   { kind: 'client-override', script }  (page-level JS, e.g. handler fix)
 * Returns { applied: true, appliedAt, detail } or { applied: false, reason }.
 */
export async function applyFixDescriptor(page, fix) {
	if (!fix || typeof fix !== 'object') return { applied: false, reason: 'no fix descriptor supplied' };
	const kind = String(fix.kind ?? '');
	try {
		if (kind === 'selector-patch' && fix.selector && fix.setAttribute && typeof fix.setAttribute === 'object') {
			const result = await page.evaluate(({ selector, attributes }) => {
				const element = document.querySelector(selector);
				if (!element) return { ok: false, reason: 'selector matched no element' };
				for (const [name, value] of Object.entries(attributes)) {
					if (typeof name !== 'string' || name.length > 60) return { ok: false, reason: 'invalid attribute name' };
					element.setAttribute(name, String(value));
				}
				return { ok: true, patched: element.getAttribute('href') };
			}, { selector: String(fix.selector).slice(0, 500), attributes: fix.setAttribute });
			if (!result?.ok) return { applied: false, reason: result?.reason ?? 'selector patch failed' };
			return { applied: true, appliedAt: nowIso(), detail: `attribute patch on ${String(fix.selector).slice(0, 120)}` };
		}
		if (kind === 'client-override' && typeof fix.script === 'string' && fix.script.length > 0 && fix.script.length <= 4000) {
			await page.evaluate(fix.script);
			return { applied: true, appliedAt: nowIso(), detail: 'client-side override evaluated' };
		}
		return { applied: false, reason: `unsupported fix kind: ${kind || '(none)'}` };
	} catch (error) {
		return { applied: false, reason: String(error?.message ?? error).slice(0, 300) };
	}
}

/** DOM inspection at the failure point: the affected element's real state. */
async function inspectDom(page, selector) {
	return await page.evaluate(sel => {
		const element = sel ? document.querySelector(sel) : document.body;
		if (!element) return { found: false, selector: sel ?? null };
		const computed = getComputedStyle(element);
		const rect = element.getBoundingClientRect();
		const ancestors = [];
		let node = element.parentElement;
		for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
			ancestors.push({ tag: node.tagName.toLowerCase(), id: node.id || null, cls: String(node.className ?? '').slice(0, 80) || null, display: getComputedStyle(node).display, position: getComputedStyle(node).position });
		}
		return {
			found: true,
			selector: sel ?? 'body',
			tag: element.tagName.toLowerCase(),
			id: element.id || null,
			classes: String(element.className ?? '').slice(0, 120) || null,
			text: String(element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
			href: element.href ?? element.getAttribute?.('href') ?? null,
			outerHTML: element.outerHTML.slice(0, 500),
			computed: { display: computed.display, visibility: computed.visibility, position: computed.position, overflow: computed.overflow, height: computed.height, cursor: computed.cursor },
			geometry: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
			ancestors
		};
	}, selector ?? null).catch(() => ({ found: false, selector: selector ?? null }));
}

/** Derive the structured root cause from REAL evidence in the record. */
export function deriveRootCause(module, record, domDetail) {
	const failureType = record.outcome ?? record.detail ?? null;
	const observed = record.observed ?? record.observedDetail ?? null;
	const actual = record.actual ?? null;
	if (module === RCA_MODULES.NAVIGATION) {
		if (record.outcome === 'destination_mismatch' && domDetail?.href) {
			return {
				category: ROOT_CAUSE_CATEGORIES.BROKEN_HREF,
				summary: `Navigation element "${record.label}" is wired to ${domDetail.href || '(no href)'} but the check expects ${record.expected ?? record.expectedDestination} — the href destination, not the click, is the defect.`,
				affectedElement: domDetail.selector,
				domDetail
			};
		}
		if (record.outcome === 'missing_destination' || String(actual ?? '').includes('not found')) {
			return {
				category: domDetail?.found ? ROOT_CAUSE_CATEGORIES.DEAD_TRIGGER : ROOT_CAUSE_CATEGORIES.SELECTOR_MISMATCH,
				summary: domDetail?.found
					? `Element ${domDetail.selector} exists but the trigger is non-functional (no navigation on activation).`
					: `Element matching "${record.label ?? record.selector}" is absent from the DOM — selector drift or missing route.`,
				affectedElement: domDetail?.selector ?? record.selector ?? null,
				domDetail
			};
		}
		return {
			category: ROOT_CAUSE_CATEGORIES.UNKNOWN,
			summary: `Navigation failure (${failureType ?? 'unclassified'}): ${observed ?? actual ?? 'no additional detail captured'}.`,
			affectedElement: domDetail?.selector ?? record.selector ?? null,
			domDetail
		};
	}
	// Scrolling module: geometry evidence drives the diagnosis.
	if (domDetail?.found && typeof record.finalPosition === 'object') {
		return {
			category: ROOT_CAUSE_CATEGORIES.STUCK_SCROLL,
			summary: `Scroll of type "${record.type}" does not reach its target — final position ${JSON.stringify(record.finalPosition)} with affected element ${domDetail.selector}. The scroll behavior, not the layout, is defective.`,
			affectedElement: domDetail.selector,
			domDetail
		};
	}
	return {
		category: ROOT_CAUSE_CATEGORIES.UNKNOWN,
		summary: `Scrolling failure (${failureType ?? 'unclassified'}): ${observed ?? actual ?? 'no additional detail captured'}.`,
		affectedElement: domDetail?.selector ?? record.affectedElement ?? null,
		domDetail
	};
}

/**
 * Run the ORIGINAL check (reproduction) — module-dispatched, no duplicated
 * logic. Re-invokes Phase 1 / Phase 2 against the live page.
 */
export async function runOriginalCheck(module, check, deps) {
	if (module === RCA_MODULES.NAVIGATION) {
		return runNavigationCheck({ ...check, saveEvidence: false }, { ...deps, saveEvidence: false });
	}
	if (module === RCA_MODULES.SCROLLING) {
		return runScrollingCheck({ ...check, saveEvidence: false }, { ...deps, saveEvidence: false });
	}
	throw new Error(`runOriginalCheck: unsupported module "${module}"`);
}

async function captureScreenshot(browser, page) {
	try {
		await browser?.hideCursor?.(page);
		return await page.screenshot({ type: 'png', fullPage: false, animations: 'allow', timeout: 15000 });
	} catch {
		return null;
	}
}

/**
 * The RCA workflow. Input `finding` is the recorded finding (from the run
 * report / findings pipeline); `check` is the original check descriptor
 * ({checkId, module, ...module-specific fields}); `deps` carries the live
 * browser/page/artifactStore/session. Optional `fix` is the fix descriptor
 * applied between the failure and the retest.
 *
 * Returns the structured RCA record. Every stage carries a status and
 * timestamp; evidence is REAL screenshots through saveEvidencePair.
 */
export async function runRcaWorkflow({ finding, check, deps, fix = null, artifactStore = null, session = null }) {
	const checkId = String(check?.checkId ?? finding?.checkId ?? '');
	if (!checkId) throw new Error('runRcaWorkflow: a checkId is required');
	const module = check?.module ?? (String(finding?.detector ?? '').startsWith('scrolling.') ? RCA_MODULES.SCROLLING : RCA_MODULES.NAVIGATION);
	const rcaId = `RCA-${String(finding?.id ?? randomUUID()).slice(0, 8).toUpperCase()}`;
	const stages = [];
	const record = {
		rcaId,
		checkId,
		findingId: finding?.id ?? null,
		module,
		severity: rcaSeverity(finding?.severity ?? check?.severity),
		workflow: stages,
		rootCause: null,
		beforeEvidence: null,
		afterEvidence: null,
		retestResult: RETEST_RESULTS.NOT_RETESTED,
		fixApplied: false,
		browser: deps?.browser?.engine ?? null,
		browserVersion: typeof deps?.browser?.version === 'function' ? deps.browser.version() : (deps?.browser?.version ?? null),
		startedAt: nowIso(),
		finishedAt: null
	};

	// Stage 1 — REPRODUCE: re-run the original check on the live page.
	await deps.browser.goto(deps.page, check.url ?? deps.page.url(), deps.log);
	let reproduced;
	try {
		reproduced = await runOriginalCheck(module, check, deps);
	} catch (error) {
		stages.push(stage(RCA_STAGES.REPRODUCED, 'ERROR', String(error?.message ?? error).slice(0, 300)));
		record.finishedAt = nowIso();
		return record;
	}
	const reproducedFailed = reproduced.status !== 'PASSED';
	stages.push(stage(RCA_STAGES.REPRODUCED, reproducedFailed ? 'CONFIRMED' : 'NOT_REPRODUCED', reproducedFailed ? `${module} check ${checkId} failed again (${reproduced.outcome ?? reproduced.status})` : `check ${checkId} passed on re-run — defect not reproducible now`));
	record.reproduction = {
		outcome: reproduced.outcome ?? null,
		status: reproduced.status,
		detail: reproduced.detail ?? reproduced.actual ?? reproduced.observedDetail ?? reproduced.observed ?? null
	};

	// Stage 2 — INSPECT: DOM state at the failure point + BEFORE evidence.
	const domDetail = await inspectDom(deps.page, reproduced.selector ?? check.selector ?? null);
	stages.push(stage(RCA_STAGES.INSPECTED, domDetail?.found ? 'COMPLETED' : 'PARTIAL', domDetail?.found ? `DOM detail captured for ${domDetail.selector}` : 'affected element not found in DOM'));
	const beforeBytes = reproducedFailed ? await captureScreenshot(deps.browser, deps.page) : null;

	// Stage 3 — DIAGNOSE: structured root cause from real evidence.
	record.rootCause = deriveRootCause(module, reproduced, domDetail);
	stages.push(stage(RCA_STAGES.DIAGNOSED, 'COMPLETED', `category=${record.rootCause.category}`));

	// Stage 4 — FIX: apply the fix descriptor to the live page (if any).
	if (fix) {
		const applied = await applyFixDescriptor(deps.page, fix);
		record.fixApplied = Boolean(applied.applied);
		stages.push(stage(RCA_STAGES.FIXED, applied.applied ? 'APPLIED' : 'REJECTED', applied.applied ? applied.detail : `fix rejected: ${applied.reason}`));
	} else {
		stages.push(stage(RCA_STAGES.FIXED, 'SKIPPED', 'no fix descriptor supplied'));
	}

	// Stage 5 — RETEST: only after a successfully applied fix. The retest
	// reloads the page (a fresh page load, exactly how a fixed site would be
	// visited) and applies the fix descriptor again — the descriptor MODELS
	// the corrected site; the engine never edits target-site source, so the
	// patch is applied to every fresh load before the check re-runs.
	let afterBytes = null;
	if (record.fixApplied) {
		await deps.browser.goto(deps.page, check.url ?? deps.page.url(), deps.log);
		// Fresh load = the pre-fix page again; apply the descriptor to model
		// the fixed site, then re-run the ORIGINAL check.
		const reapply = await applyFixDescriptor(deps.page, fix);
		record.fixApplied = Boolean(reapply.applied);
		let retested;
		if (record.fixApplied) {
			retested = await runOriginalCheck(module, check, deps);
			const resolved = retested.status === 'PASSED';
			record.retestResult = resolved ? RETEST_RESULTS.RESOLVED : RETEST_RESULTS.STILL_FAILING;
			stages.push(stage(RCA_STAGES.RETESTED, resolved ? 'RESOLVED' : 'STILL_FAILING', `check ${checkId} ${resolved ? 'passed after the fix' : `still failing (${retested.outcome ?? retested.status}) after the fix`}`));
			afterBytes = await captureScreenshot(deps.browser, deps.page);
		} else {
			record.retestResult = RETEST_RESULTS.NOT_RETESTED;
			stages.push(stage(RCA_STAGES.RETESTED, 'SKIPPED', 'fix descriptor could not be applied to the fresh page — descriptor invalid for this page'));
		}
	} else {
		stages.push(stage(RCA_STAGES.RETESTED, 'SKIPPED', 'no fix applied — honest not_retested'));
	}

	// Evidence pair: two REAL screenshots. When no fix was applied the
	// engine does NOT fabricate an AFTER half — the pair is only stored when
	// both halves are real (saveEvidencePair itself refuses placeholders).
	if (beforeBytes && afterBytes && artifactStore && session) {
		try {
			const pair = saveEvidencePair(artifactStore, session, {
				checkId,
				before: beforeBytes,
				after: afterBytes,
				label: rcaId,
				url: reproduced.url ?? deps.page.url?.(),
				deviceProfile: check.viewport ?? null,
				projectId: session.projectId ?? null,
				executionId: session.executionId ?? session.id ?? null
			});
			record.beforeEvidence = { artifactId: pair.before.artifactId, fileName: pair.before.fileName };
			record.afterEvidence = { artifactId: pair.after.artifactId, fileName: pair.after.fileName };
		} catch (error) {
			record.evidenceError = String(error?.message ?? error).slice(0, 300);
		}
	} else if (beforeBytes && !afterBytes) {
		// Single real artifact for the failure state — stored through the
		// normal save path, honestly labeled as the reproduction evidence.
		if (artifactStore && session) {
			try {
				const meta = artifactStore.save(session, {
					type: 'screenshot',
					fileName: `${rcaId}-reproduction.png`,
					bytes: beforeBytes,
					label: rcaId,
					checkId,
					url: reproduced.url ?? deps.page.url?.(),
					deviceProfile: check.viewport ?? null,
					projectId: session.projectId ?? null,
					executionId: session.executionId ?? session.id ?? null
				});
				record.beforeEvidence = { artifactId: meta?.artifactId ?? null, fileName: meta?.fileName ?? null };
			} catch (error) {
				record.evidenceError = String(error?.message ?? error).slice(0, 300);
			}
		}
	}

	record.finishedAt = nowIso();
	return record;
}

/**
 * Persist RCA records with dedupe: one record per rcaId + checkId pair.
 * Re-running the same RCA UPDATES the stored record (and keeps its original
 * created-at for audit) instead of duplicating rows.
 */
export function storeRcaRecord(store, records, rcaRecord) {
	if (!rcaRecord?.rcaId || !rcaRecord?.checkId) throw new Error('storeRcaRecord: rcaId and checkId are required');
	const existing = (Array.isArray(records) ? records : []).findIndex(item => item.rcaId === rcaRecord.rcaId && item.checkId === rcaRecord.checkId);
	if (existing >= 0) {
		const original = records[existing];
		records[existing] = { ...rcaRecord, createdAt: original.createdAt ?? rcaRecord.startedAt, updatedAt: nowIso() };
		return { updated: true, index: existing };
	}
	records.push({ ...rcaRecord, createdAt: rcaRecord.startedAt, updatedAt: nowIso() });
	return { updated: false, index: records.length - 1 };
}

/**
 * RCA finding (optional pipeline emission): filed when a reproduction
 * CONFIRMS a failure, so the bug report links the RCA record. Reuses the
 * candidate() pipeline — Check ID traceability via data.checkId.
 */
export function rcaFinding(rcaRecord, { url } = {}) {
	if (!rcaRecord?.checkId) return null;
	if (rcaRecord.reproduction?.status !== 'FAILED') return null;
	return candidate({
		id: rcaRecord.rcaId,
		source: 'detector',
		detector: `rca.${rcaRecord.module}.reproduction`,
		category: rcaRecord.module === RCA_MODULES.SCROLLING ? 'layout' : 'functional',
		severity: rcaRecord.severity?.toLowerCase() === 'critical' ? 'critical' : rcaRecord.severity?.toLowerCase() === 'informational' ? 'low' : rcaRecord.severity?.toLowerCase(),
		title: `RCA ${rcaRecord.rcaId}: ${rcaRecord.rootCause?.category ?? 'unclassified'} on check ${rcaRecord.checkId}`,
		url: url ?? rcaRecord.reproduction?.detail ?? null,
		expected: 'RCA workflow reproduces, inspects and diagnoses the reported defect',
		actual: rcaRecord.rootCause?.summary ?? null,
		fix: rcaRecord.fixApplied ? 'fix applied and retested — see retestResult' : 'no fix applied yet (not_retested)',
		data: {
			rcaId: rcaRecord.rcaId,
			checkId: rcaRecord.checkId,
			module: rcaRecord.module,
			retestResult: rcaRecord.retestResult,
			rootCauseCategory: rcaRecord.rootCause?.category ?? null,
			beforeArtifactId: rcaRecord.beforeEvidence?.artifactId ?? null,
			afterArtifactId: rcaRecord.afterEvidence?.artifactId ?? null
		}
	});
}
