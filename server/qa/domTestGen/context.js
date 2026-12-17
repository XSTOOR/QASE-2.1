/**
 * Phase 11 (AI-Based DOM Test Case Generation) · DOM Context Collector.
 *
 * Assembles ONE compact, token-budgeted, redacted DOM context object from a
 * run's STORED evidence for consumption by the generation service:
 *
 *   buildGenerationContext({ session, redactor?, budget }) → { ok, context, … }
 *
 * Evidence sources (all persisted, never recomputed, never raw HTML):
 *   - DOM inspection payloads (session.domIntelInspections — the last 5 full
 *     payloads the inspection engine persisted, owner-scoped via the session)
 *   - dom-engine audits (via buildDomSummary over session dom-engine-audit
 *     records) — page/structure facts + honest failures
 *   - Accessibility reports (runStore 'accessibility-analysis' checkpoints /
 *     session.domIntelPhaseReports.a11y) — roles, names, WCAG refs
 *   - Findings (session.findings) — regression inputs (title/severity/
 *     selector only)
 *   - Phase 11 Safari (#23423): DOM snapshot summaries (session.domSnapshots),
 *     dynamic cycles (session.domIntelPhaseReports.dynamic), runtime cycles
 *     (session.domIntelPhaseReports.runtime), cross-browser sub-executions
 *     (session.crossBrowser) — all bounded, summarized, redacted.
 *
 * SECURITY CONTRACT (fail-closed):
 *   - Every string field passes the redactor (qa/redact.js by default).
 *   - If redaction throws, the collector returns ok:false and produces NO
 *     context — nothing is ever sent to a model when filtering cannot be
 *     guaranteed.
 *   - Sensitive form values never enter the context: inspection payloads are
 *     already storage-boundary redacted, and the collector additionally
 *     drops/masks any `value` attribute and credential-shaped attribute
 *     values it encounters.
 *
 * TOKEN BUDGET:
 *   - Interactive element cap (default 40, QASE_DOMGEN_MAX_ELEMENTS, cap 160)
 *   - Char budget for the serialized context (QASE_DOMGEN_CONTEXT_BUDGET,
 *     default 200_000 chars, hard cap 400_000) — over-budget contexts are
 *     summarized by importance: interactive + a11y-mapped + failing elements
 *     first, dropped elements counted honestly (never silently).
 */
import { createHash } from 'node:crypto';
import { redactText, redactUrl } from '../redact.js';
import { buildDomSummary } from '../dom/summary.js';
import { valueMustBeRedacted, isSensitiveAttributeName } from '../../dom/properties.js';

export const CONTEXT_VERSION = '1.1.0';

/** Sensitive input types whose values never enter the context. */
const SENSITIVE_INPUT_TYPES = /^(password|hidden)$/i;

/** Phase 11 Safari (#23423): engine id extraction from any session shape.
 *  Phase 11 Edge (#24919): 'edge'/'msedge' engine ids and a 'Microsoft Edge'
 *  browser name map to the real Edge scope (Edge = chromium family, kept
 *  distinct so Edge drafts never collide with generic chromium drafts). */
function engineIdFromFacts(facts) {
	const direct = facts?.launchedEngineId ?? facts?.engine ?? facts?.engineId;
	if (direct) {
		const normalized = String(direct).trim().toLowerCase();
		if (['chromium', 'firefox', 'webkit', 'edge', 'msedge'].includes(normalized)) return normalized === 'msedge' ? 'edge' : normalized;
	}
	// Browser NAME fallback — only unambiguous product names map.
	const browser = String(facts?.browserName ?? facts?.browser ?? '').trim().toLowerCase();
	if (!browser) return null;
	if (browser.includes('webkit') || browser.includes('safari')) return 'webkit';
	if (browser.includes('firefox') || browser.includes('gecko')) return 'firefox';
	// Microsoft Edge brand — asserted only by the unambiguous product name,
	// never by a generic chromium-family name.
	if (browser.includes('msedge') || (browser.includes('microsoft') && browser.includes('edge'))) return 'edge';
	if (browser.includes('chrom')) return 'chromium';
	return null;
}

export function contextSettings(env = process.env) {
	const clamp = (value, min, max, fallback) => {
		const n = Number(value);
		if (!Number.isFinite(n)) return fallback;
		return Math.min(max, Math.max(min, Math.floor(n)));
	};
	return {
		maxElements: clamp(env.QASE_DOMGEN_MAX_ELEMENTS, 1, 160, 40),
		charBudget: clamp(env.QASE_DOMGEN_CONTEXT_BUDGET, 1000, 400_000, 200_000),
		maxFindings: clamp(env.QASE_DOMGEN_MAX_FINDINGS, 1, 60, 20),
		maxA11y: clamp(env.QASE_DOMGEN_MAX_A11Y, 1, 60, 20),
	};
}

/**
 * @param {object} input
 * @param {object} session the owner-scoped run session
 * @param {object} [input.audits] persisted dom-engine-audit records (same
 *   shape buildDomSummary expects: [{record, artifactId}]) — default: none
 * @param {object} [input.redactor] injectable redaction seam ({text, url});
 *   default qa/redact.js. Used by tests to probe fail-closed behavior.
 * @param {object} [input.env] env override for knobs
 */
export function buildGenerationContext({ session, audits = [], redactor = null, env = process.env } = {}) {
	if (!session) return fail('DOM_CONTEXT_NO_SESSION', 'A run session is required to build the generation context.');
	const settings = contextSettings(env);
	const red = redactor ?? { text: redactText, url: redactUrl };
	try {
		const inspections = collectInspections(session);
		const domSummary = buildDomSummary({ audits });
		const pages = [];
		let elementDropped = 0;
		for (const inspection of inspections) {
			const page = pageContext(inspection, red, settings);
			if (page) { pages.push(page); elementDropped += page.summarized.dropped; }
		}
		const findings = findingsContext(session, red, settings);
		const a11y = a11yContext(session, red, settings);
		const context = {
			contextVersion: CONTEXT_VERSION,
			runId: session.id ?? null,
			projectId: session.projectId ?? null,
			pages,
			domSummary: domSummary ? summarizeAudit(red, domSummary) : null,
			accessibility: a11y,
			findings,
			// Phase 11 Safari (#23423): the three previously-unused evidence
			// stores, all bounded + redacted. Each is null when absent —
			// never zero-filled to look complete.
			snapshots: snapshotsContext(session, red),
			dynamic: dynamicCyclesContext(session, red, settings),
			runtime: runtimeCyclesContext(session, red, settings),
			crossBrowser: crossBrowserContext(session, red),
		};
		const budgeted = applyBudget(context, settings, red);
		return { ok: true, context: budgeted.context, warnings: budgeted.warnings, settings };
	} catch (error) {
		// FAIL CLOSED: any redaction/validation fault means no context leaves
		// this module — the generation request must not proceed to a model.
		return fail('DOM_CONTEXT_REDACTION_FAILED', 'Sensitive-data filtering could not be guaranteed; no DOM context was prepared.', { cause: String(error?.message ?? error) });
	}
}

function fail(code, message, extra = {}) {
	return { ok: false, error: { code, message, ...extra }, context: null, warnings: [] };
}

/** Latest stored inspection payloads (already storage-boundary redacted). */
function collectInspections(session) {
	const byId = session.domIntelInspections ?? {};
	const entries = Array.isArray(session.domInspections) && session.domInspections.length
		? session.domInspections.map(entry => byId[entry.inspectionId]).filter(Boolean)
		: Object.values(byId);
	return entries.slice(-5);
}

/** One page's evidence: facts + bounded interactive element inventory. */
function pageContext(inspection, red, settings) {
	const elements = Array.isArray(inspection?.elements) ? inspection.elements : [];
	if (!elements.length && !inspection?.pageUrl) return null;
	const interactive = elements.filter(isInteractive);
	const selected = prioritize(interactive, settings.maxElements);
	const dropped = interactive.length - selected.length;
	const page = {
		url: red.url(String(inspection.pageUrl ?? '')),
		title: clip(red.text(String(inspection.document?.title ?? '')), 200),
		inspectionId: inspection.inspectionId ?? null,
		metadata: metadataContext(inspection.metadata, red),
		frames: framesContext(inspection.frames, red),
		shadow: shadowContext(inspection.shadow, red),
		dynamic: dynamicContext(inspection.dynamic, red),
		elements: selected.map(element => elementContext(element, red)),
		// Phase 11 Safari (#23422/#23423): REAL engine id from the inspection's
		// runtime facts — null when absent, never fabricated.
		engineId: engineIdFromFacts(inspection?.runtimeFacts ?? inspection?.metadata),
		summarized: {
			elementCount: elements.length,
			interactiveCount: interactive.length,
			included: selected.length,
			dropped: Math.max(0, dropped),
		},
	};
	return page;
}

const INTERACTIVE_ELEMENT_TYPES = new Set(['button', 'link', 'input', 'select', 'textarea', 'menu', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'combobox', 'search', 'dialog', 'disclosure']);
function isInteractive(element) {
	if (INTERACTIVE_ELEMENT_TYPES.has(String(element?.elementType ?? '').toLowerCase())) return true;
	if (String(element?.elementType ?? '').toLowerCase().includes('interactive')) return true;
	const tag = String(element?.tagName ?? '').toLowerCase();
	if (['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)) return true;
	if (element?.interactionState && element.interactionState.checked === true) return true;
	return false;
}

/** Importance ranking: interactive + a11y-mapped + failing first. */
function prioritize(elements, cap) {
	const score = element => {
		let s = 0;
		if (element?.interactionState?.visible === true) s += 2;
		if (element?.interactionState?.disabled) s += 1;
		if (element?.interactionState?.required) s += 1;
		if (element?.aria?.role) s += 1;
		if (element?.selectorReliability && String(element.selectorReliability).startsWith('valid')) s += 1;
		return s;
	};
	return [...elements].sort((a, b) => score(b) - score(a)).slice(0, cap);
}

/** One element's structured evidence — sensitive values never survive here. */
function elementContext(element, red) {
	const inputType = String(element?.inputType ?? '').toLowerCase();
	const name = String(element?.attributes?.name ?? '');
	const sensitive = SENSITIVE_INPUT_TYPES.test(inputType) || isSensitiveAttributeName(name);
	const attributes = {};
	for (const [key, value] of Object.entries(element?.attributes ?? {})) {
		const lower = String(key).toLowerCase();
		// Credential-shaped attribute NAMES lose their value (defense in depth
		// beyond the storage-boundary redaction), and `value` is masked for
		// sensitive input types / names.
		const valueSensitive = (lower === 'value' && valueMustBeRedacted({ inputType, name })) || isSensitiveAttributeName(lower);
		attributes[lower] = valueSensitive ? null : clip(red.text(String(value ?? '')), 120);
	}
	const selector = String(element?.cssSelector ?? '');
	const xpath = String(element?.xpathSelector ?? '');
	return {
		elementId: element?.elementId ?? null,
		parentElementId: element?.parentElementId ?? null,
		tag: String(element?.tagName ?? '').toLowerCase() || null,
		type: String(element?.elementType ?? '').toLowerCase() || null,
		role: element?.aria?.role ?? null,
		accessibleName: element?.accessibleName ? clip(red.text(String(element.accessibleName)), 120) : null,
		labelFor: element?.labelFor ?? null,
		fingerprint: element?.fingerprint ?? null,
		selector: selector ? red.text(selector) : null,
		xpath: xpath ? red.text(xpath) : null,
		selectorReliability: element?.selectorReliability ?? null,
		interactionState: element?.interactionState ?? null,
		visibilityState: element?.visibilityState ?? null,
		href: element?.href ? red.url(String(element.href)) : null,
		attributes,
		value: sensitive ? null : (element?.value === undefined ? null : clip(red.text(String(element.value)), 120)),
		inputConstraints: inputConstraints(element),
	};
}

/** ONLY constraints actually present in the evidence — never invented. */
function inputConstraints(element) {
	const attributes = element?.attributes ?? {};
	const constraints = {};
	const int = key => {
		const n = Number(attributes[key]);
		if (Number.isFinite(n)) constraints[key] = n;
	};
	int('minlength'); int('maxlength'); int('min'); int('max'); int('step');
	if (typeof attributes.pattern === 'string' && attributes.pattern) constraints.pattern = clip(attributes.pattern, 120);
	if (element?.interactionState?.required) constraints.required = true;
	if (element?.interactionState?.readonly) constraints.readonly = true;
	return Object.keys(constraints).length ? constraints : null;
}

function metadataContext(metadata, red) {
	if (!metadata) return null;
	return {
		browser: metadata.browserName ? clip(red.text(String(metadata.browserName)), 80) : null,
		viewport: metadata.viewport ?? null,
		lifecycle: metadata.lifecycle ?? null,
	};
}

function framesContext(frames, red) {
	if (!frames) return null;
	const inspected = Array.isArray(frames.inspected) ? frames.inspected.slice(0, 10) : [];
	return {
		inspected: inspected.map(frame => ({
			frameId: frame.frameId ?? null,
			url: frame.frameUrl ? red.url(String(frame.frameUrl)) : null,
			elementCount: frame.elementCount ?? null,
			contextId: frame.contextId ?? null,
			parentContextId: frame.parentContextId ?? null,
			sandboxed: frame.sandboxed === true,
			depth: frame.depth ?? null,
		})),
		skipped: frames.skipped ?? null,
	};
}

function shadowContext(shadow, red) {
	if (!shadow) return null;
	const trees = Array.isArray(shadow.trees) ? shadow.trees.slice(0, 10) : [];
	return {
		trees: trees.map(tree => ({
			hostSelector: tree.hostSelector ? red.text(String(tree.hostSelector)) : null,
			hostId: tree.hostId ?? null,
			elementCount: tree.elementCount ?? null,
			contextId: tree.contextId ?? null,
		})),
		closedRoots: shadow.closedRoots ?? 0,
	};
}

function dynamicContext(dynamic, red) {
	if (!dynamic) return null;
	const summary = {};
	for (const [key, value] of Object.entries(dynamic)) {
		if (typeof value === 'number' || typeof value === 'boolean') summary[key] = value;
		else if (Array.isArray(value)) summary[key] = Math.min(value.length, 50);
	}
	return summary;
}

/** Bounded audit-derived page/structure facts (counts, honest failures). */
function redactedReasons(reasons, red) {
	if (typeof reasons === 'string') return clip(red.text(String(reasons)), 300);
	const out = {};
	for (const [key, value] of Object.entries(reasons ?? {})) {
		if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
		else out[key] = clip(red.text(String(value ?? '')), 300);
	}
	return out;
}

function summarizeAudit(red, domSummary) {
	return {
		pages: domSummary.pages,
		statusCounts: domSummary.statusCounts ?? {},
		moduleIds: (domSummary.moduleIds ?? []).map(id => clip(red.text(String(id)), 80)),
		structure: domSummary.structure ?? null,
		rows: (domSummary.rows ?? []).slice(0, 30).map(row => ({
			url: red.url(String(row.url ?? '')),
			status: row.status ?? null,
			moduleIds: (row.moduleIds ?? []).map(id => clip(red.text(String(id)), 80)),
			modules: row.modules ?? {},
			reasons: row.reasons ? redactedReasons(row.reasons, red) : undefined,
			metrics: {
				snapshot: row.metrics?.snapshot ?? null,
				cssLayout: row.metrics?.cssLayout ?? null,
			},
			artifactId: row.artifactId ?? undefined,
		})),
	};
}

/** A11y evidence: roles/names/WCAG refs, capped, from the stored reports. */
function a11yContext(session, red, settings) {
	const phaseReports = session?.domIntelPhaseReports?.a11y ?? [];
	const a11yAggregates = session?.domIntelligence?.modules ?? [];
	const module = a11yAggregates.find(m => m?.id === 'accessibility');
	const findings = [];
	for (const report of phaseReports) {
		for (const finding of report?.findings ?? []) {
			if (findings.length >= settings.maxA11y) break;
			findings.push({
				rule: finding?.rule ?? finding?.data?.rule ?? null,
				title: finding?.title ? clip(red.text(String(finding.title)), 200) : null,
				severity: finding?.severity ?? null,
				selector: finding?.selector ? red.text(String(finding.selector)) : null,
				wcag: Array.isArray(finding?.wcag) ? finding.wcag.slice(0, 6) : [],
				classification: finding?.classification ?? null,
				expected: finding?.expected ? clip(red.text(String(finding.expected)), 300) : null,
				actual: finding?.actual ? clip(red.text(String(finding.actual)), 300) : null,
				role: finding?.element?.role ?? null,
				accessibleName: finding?.element?.accessibleName ? clip(red.text(String(finding.element.accessibleName)), 120) : null,
			});
		}
	}
	if (module && typeof module.findings === 'number') {
		return { moduleStatus: module.status ?? null, findingsReported: module.findings, findings };
	}
	return findings.length ? { moduleStatus: null, findingsReported: findings.length, findings } : null;
}

/** Findings as regression inputs — title/severity/selector only. */
function findingsContext(session, red, settings) {
	const rows = Array.isArray(session?.findings) ? session.findings : [];
	if (!rows.length) return null;
	return rows.slice(-settings.maxFindings).map(finding => ({
		title: finding?.title ? clip(red.text(String(finding.title)), 200) : null,
		severity: finding?.severity ?? null,
		category: finding?.category ?? null,
		selector: finding?.selector ? red.text(String(finding.selector)) : null,
		status: finding?.status ?? null,
	}));
}

// ---------------------------------------------------------------------------
// Phase 11 Safari (#23423): the three previously-unused evidence stores.
// Summaries only — counts, statuses, engine facts. NO raw payloads, NO
// element bodies, NO network details — those stay in their owning reports.
// ---------------------------------------------------------------------------

/** DOM snapshot history (session.domSnapshots) — bounded summary rows. */
function snapshotsContext(session, red) {
	const rows = Array.isArray(session?.domSnapshots) ? session.domSnapshots : [];
	if (!rows.length) return null;
	return {
		count: rows.length,
		snapshots: rows.slice(-10).map(entry => ({
			snapshotId: entry.snapshotId ?? null,
			sequenceNumber: entry.sequenceNumber ?? null,
			status: entry.status ?? null,
			testStep: entry.testStep ? clip(red.text(String(entry.testStep)), 120) : null,
			byteSize: entry.byteSize ?? null,
			compressed: entry.compressed === true,
			capturedAt: entry.capturedAt ?? null,
		})),
	};
}

/** Dynamic cycles (session.domIntelPhaseReports.dynamic) — bounded summaries
 *  including the engine identity from report.runContext (Phase 11). */
function dynamicCyclesContext(session, red, settings) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.dynamic) ? session.domIntelPhaseReports.dynamic : [];
	if (!cycles.length) return null;
	const cap = Math.min(settings.maxA11y, 10);
	return {
		cycles: cycles.slice(-cap).map(cycle => ({
			status: cycle?.status ?? null,
			pageUrl: cycle?.pageUrl ? red.url(String(cycle.pageUrl)) : null,
			engine: cycle?.runContext?.browserEngine ?? null,
			browserVersion: cycle?.runContext?.browserVersion ?? null,
			summary: {
				mutations: cycle?.summary?.mutations ?? 0,
				animationEvents: cycle?.summary?.animationEvents ?? 0,
				spNavigations: cycle?.summary?.spNavigations ?? 0,
				stuckStates: cycle?.summary?.stuckStates ?? 0,
				skeletonScreens: cycle?.summary?.skeletonScreens ?? 0,
				lazyCandidates: cycle?.summary?.lazyCandidates ?? 0,
				findings: cycle?.summary?.findings ?? 0,
			},
			// A few finding titles (redacted) as dynamic-regression seeds.
			findingTitles: (cycle?.findings ?? []).slice(0, 5).map(f => clip(red.text(String(f?.title ?? '')), 160)),
		})),
	};
}

/** Runtime cycles (session.domIntelPhaseReports.runtime) — bounded summaries. */
function runtimeCyclesContext(session, red, settings) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.runtime) ? session.domIntelPhaseReports.runtime : [];
	if (!cycles.length) return null;
	const cap = Math.min(settings.maxA11y, 10);
	return {
		cycles: cycles.slice(-cap).map(cycle => ({
			status: cycle?.status ?? null,
			summary: {
				events: cycle?.summary?.events ?? 0,
				requests: cycle?.summary?.requests ?? 0,
				failedRequests: cycle?.summary?.failedRequests ?? 0,
				runtimeExceptions: cycle?.summary?.runtimeExceptions ?? cycle?.summary?.consoleErrors ?? 0,
				slowResponses: cycle?.summary?.slowResponses ?? 0,
				correlations: cycle?.summary?.correlations ?? 0,
				findings: cycle?.summary?.findings ?? 0,
			},
			reasons: (cycle?.reasons ?? []).slice(0, 3).map(r => clip(red.text(String(r ?? '')), 200)),
		})),
	};
}

/** Cross-browser sub-executions (session.crossBrowser) — real engine rows. */
function crossBrowserContext(session, red) {
	const sub = session?.crossBrowser;
	const executions = Array.isArray(sub?.subExecutions) ? sub.subExecutions : [];
	if (!executions.length) return null;
	return {
		engines: Array.isArray(sub?.engines) ? sub.engines.map(e => clip(red.text(String(e)), 40)) : [],
		subExecutions: executions.slice(0, 8).map(entry => ({
			engine: entry.engine ?? null,
			status: entry.status ?? null,
			reason: entry.reason ? clip(red.text(String(entry.reason)), 200) : null,
			browserVersion: entry.runtimeFacts?.browserVersion ?? null,
		})),
	};
}

/**
 * Whole-context budget enforcement. When the serialized context exceeds the
 * char budget, supplementary evidence summaries are dropped FIRST (Phase 11
 * Safari #23423 — they are derived views, the element inventory is the
 * primary evidence), then elements (lowest importance first) are removed and
 * replaced with a counted summary — never a silent mid-record truncation.
 */
function applyBudget(context, settings, red) {
	const warnings = [];
	const size = () => Buffer.byteLength(JSON.stringify(context));
	// Phase 11 Safari (#23423): supplementary stores are summary views — drop
	// them (innermost cap first) before starving the element inventory.
	if (size() > settings.charBudget && context.snapshots) {
		warnings.push('DOM context exceeded the token budget; snapshot summaries were trimmed then dropped.');
		context.snapshots = context.snapshots.snapshots?.length > 3
			? { count: context.snapshots.count, snapshots: context.snapshots.snapshots.slice(-3) }
			: null;
	}
	if (size() > settings.charBudget && context.dynamic) {
		context.dynamic = context.dynamic.cycles?.length > 3 ? { cycles: context.dynamic.cycles.slice(-3) } : null;
		if (!context.dynamic) warnings.push('DOM context exceeded the token budget; dynamic cycle summaries were dropped.');
	}
	if (size() > settings.charBudget && context.runtime) {
		context.runtime = context.runtime.cycles?.length > 3 ? { cycles: context.runtime.cycles.slice(-3) } : null;
	}
	if (size() > settings.charBudget && context.crossBrowser) {
		context.crossBrowser = null;
		warnings.push('DOM context exceeded the token budget; cross-browser summaries were dropped.');
	}
	if (size() <= settings.charBudget) return { context, warnings };
	for (const page of context.pages ?? []) {
		while (size() > settings.charBudget && (page.elements?.length ?? 0) > 0) {
			const removed = page.elements.pop();
			page.summarized.dropped = (page.summarized.dropped ?? 0) + 1;
			page.summarized.included = page.elements.length;
		}
		if (page.summarized?.dropped) {
			warnings.push(`DOM context exceeded the token budget for ${page.url || 'a page'}; ${page.summarized.dropped} interactive elements were summarized out (elementCount and interactiveCount remain exact).`);
			page.elements = page.elements ?? [];
		}
	}
	if (size() > settings.charBudget) {
		warnings.push('DOM context still exceeds the token budget after element summarization; a11y findings and DOM summary were trimmed.');
		context.accessibility = trimFindings(context.accessibility, 10);
		context.findings = trimFindings(context.findings, 10);
		context.domSummary = context.domSummary ? { ...context.domSummary, rows: (context.domSummary.rows ?? []).slice(0, 10) } : null;
	}
	return { context, warnings };
}

function trimFindings(list, cap) {
	if (!Array.isArray(list)) return list;
	const trimmed = list.slice(0, cap);
	return trimmed.length ? trimmed : list.length ? [list[0]] : null;
}

function clip(value, max) {
	const text = String(value ?? '');
	return text.length > max ? text.slice(0, max) : text;
}

/** Stable context fingerprint (for generation keys + audit trails). */
export function contextFingerprint(context) {
	if (!context) return null;
	const material = JSON.stringify({
		pages: (context.pages ?? []).map(p => ({ url: p.url, inspectionId: p.inspectionId, summarized: p.summarized })),
		domSummary: context.domSummary ? { pages: context.domSummary.pages, structure: context.domSummary.structure } : null,
		// Phase 11 Safari (#23423): new evidence stores join the fingerprint so
		// a context that gained dynamic/runtime/cross-browser facts regenerates
		// under a distinct (honest) key.
		dynamic: context.dynamic ? { cycles: context.dynamic.cycles?.length ?? 0 } : null,
		runtime: context.runtime ? { cycles: context.runtime.cycles?.length ?? 0 } : null,
		snapshots: context.snapshots ? { count: context.snapshots.count } : null,
		crossBrowser: context.crossBrowser ? { engines: context.crossBrowser.engines } : null,
	});
	return createHash('sha256').update(material).digest('hex').slice(0, 24);
}
