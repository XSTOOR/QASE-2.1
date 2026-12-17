/**
 * Safari CSS & Layout Analysis — Phase 06 · CSS Inspection Service
 * (ticket #23872).
 *
 * CSSInspectionService: extracts computed CSS properties through the
 * Safari WebDriver page facade and decodes them into per-element CSS
 * records with limitations. Inherited-vs-specified analysis walks the
 * parent chain for inherited properties (where practical — the computed
 * style already contains the inherited value; we identify WHICH
 * properties are inherited kinds and mark the inheritance source).
 *
 * Expected-value comparison: when the caller supplies expectations
 * ({selectorPath, property, expected} list), differing values are
 * flagged — never auto-classified as defects (spec honesty rule).
 *
 * HONESTY: unit tests run against labeled fake facades. Live WebKit
 * validation via QASE_WEBKIT_TESTS=1; real Safari deferred to a macOS
 * WebDriver endpoint.
 */
import { buildSafariLayoutScript } from './layoutScript.js';
import { redactAttributes } from '../dom/properties.js';
import { createSafariLogger } from './logging.js';

/**
 * Properties that inherit by CSS specification (used for inheritance
 * marking — the "where practical" set).
 */
const INHERITED_PROPERTIES = new Set([
	'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
	'letter-spacing', 'word-spacing', 'text-align', 'text-decoration',
	'text-transform', 'white-space', 'text-overflow', 'color', 'visibility',
	'cursor', 'direction', 'opacity', 'pointer-events', 'word-break', 'overflow-wrap',
]);

/**
 * Decodes a raw harvest payload into per-element CSS records.
 * Mirrors the decode discipline of snapshotService.js: refuse to
 * fabricate, preserve limitations honestly. Pure — exported for the
 * other Phase 06 services and tests.
 */
export function decodeSafariLayoutPayload(payload, options = {}) {
	const limits = options.limits ?? { maxElements: 20000, maxDepth: 60 };
	if (!payload || !Array.isArray(payload.records)) {
		return {
			ok: false,
			reason: 'The layout harvest script returned no records array — refusing to fabricate CSS inspection results.',
			code: 'SAFARI_CSS_EMPTY_PAYLOAD',
			records: [], restrictions: [], limitations: [],
			counts: { records: 0, discovered: 0, truncatedDepth: false, truncatedElements: false },
			limits,
		};
	}
	const records = payload.records.map((raw, index) => {
		const styles = raw.styles ?? {};
		const elementId = raw.elementId ?? `snap-el-${index}`;
		const limitations = [];
		for (const [property, value] of Object.entries(styles)) {
			if (value === null || value === undefined) {
				limitations.push({
					elementId, property,
					reason: 'computed value unavailable (property not supported or style resolution failed)',
				});
			}
		}
		if (raw.rect?.unavailable) {
			limitations.push({ elementId, property: 'rect', reason: 'getBoundingClientRect failed for this element' });
		}
		return {
			elementId,
			parentElementId: raw.parentElementId ?? null,
			tagName: raw.tagName ?? 'unknown',
			id: raw.id ?? '',
			classes: Array.isArray(raw.classes) ? raw.classes : [],
			role: raw.role ?? '',
			// Redact sensitive attribute names (token/password-style) and
			// prefilled form values — same policy as the Phase 05 snapshot
			// decode (dom/properties.js redactAttributes).
			attributes: redactAttributes(raw.attributes ?? {}, { inputType: raw.attributes?.type ?? '' }),
			rect: raw.rect ?? null,
			styles,
			customProperties: raw.customProperties ?? {},
			scrollWidth: Number(raw.scrollWidth ?? 0),
			scrollHeight: Number(raw.scrollHeight ?? 0),
			clientWidth: Number(raw.clientWidth ?? 0),
			clientHeight: Number(raw.clientHeight ?? 0),
			visibilityState: raw.visibilityState ?? 'unknown',
			contextId: raw.contextId ?? 'document',
			limitations,
		};
	});
	const restrictions = payload.restrictions ?? [];
	const counts = payload.counts ?? { records: 0, discovered: 0, truncatedDepth: false, truncatedElements: false };
	return {
		ok: true,
		records,
		restrictions,
		limitations: records.flatMap(r => r.limitations),
		counts,
		limits,
		viewport: payload.viewport ?? null,
		document: payload.document ?? null,
		documentUrl: payload.documentUrl ?? '',
		documentTitle: payload.documentTitle ?? '',
		capturedAt: payload.capturedAt ?? null,
	};
}

/**
 * Inherited-vs-specified analysis: marks inherited-kind properties on
 * each record and identifies whether the value is inherited from the
 * parent or specified/overridden here. "Where practical": values are
 * compared as strings. Pure — mutates records in place for the caller's
 * convenience and returns them.
 */
export function analyzeInheritance(records) {
	const byId = new Map(records.map(r => [r.elementId, r]));
	for (const record of records) {
		const inherited = {};
		const parent = record.parentElementId ? byId.get(record.parentElementId) ?? null : null;
		for (const [property, value] of Object.entries(record.styles)) {
			if (!INHERITED_PROPERTIES.has(property)) continue;
			if (parent) {
				if (parent.styles[property] !== undefined && parent.styles[property] !== value) {
					inherited[property] = { kind: 'specified-or-overridden', parentValue: parent.styles[property] };
				} else {
					inherited[property] = { kind: 'inherited-from-parent', parentValue: parent.styles[property] ?? null };
				}
			} else {
				inherited[property] = { kind: 'root-specified' };
			}
		}
		record.inheritance = inherited;
	}
	return records;
}

/**
 * Expected-value comparison (spec 2.1 item 3): expectations are
 * [{ property, expected, tagName?, id?, classes? }] matched against
 * records. Differing values are flagged — never classified as defects.
 * Pure.
 */
export function compareExpectations(records, expectations) {
	if (!Array.isArray(expectations) || expectations.length === 0) return [];
	const findings = [];
	for (const expectation of expectations) {
		const property = expectation.property;
		const expected = expectation.expected;
		for (const record of records) {
			if (expectation.tagName && record.tagName !== String(expectation.tagName).toLowerCase()) continue;
			if (expectation.id && record.id !== expectation.id) continue;
			if (Array.isArray(expectation.classes) && !expectation.classes.every(c => record.classes.includes(c))) continue;
			const actual = record.styles?.[property];
			if (actual === undefined || actual === null) continue;
			if (String(actual) !== String(expected)) {
				findings.push({
					kind: 'css-value-difference',
					property,
					expected: String(expected),
					actual: String(actual),
					elementId: record.elementId,
					tagName: record.tagName,
					id: record.id,
					classes: record.classes,
					contextId: record.contextId,
					potential: true,
					reason: `computed ${property} differs from the configured expectation`,
				});
			}
		}
	}
	return findings;
}

/** Creates the Safari CSS inspection service. */
export function createSafariCssInspectionService(options = {}) {
	const facade = options.facade ?? null;
	const logger = options.logger ?? createSafariLogger();
	const config = options.config ?? {
		maxElements: 20000, maxDepth: 60, propertyProfile: 'standard',
		properties: [], sweepCustom: false,
	};

	if (!facade) {
		throw Object.assign(new Error('createSafariCssInspectionService requires a page facade.'), { code: 'CSS_INSPECTION_NO_FACADE' });
	}

	/** Evaluates a script, normalizing facade/driver result envelopes. */
	async function runScript(script) {
		const result = await facade.evaluate(script);
		const envelope = result?.ok !== undefined ? result : { ok: true, status: 'initialized', value: result };
		if (envelope.ok === false || ['capability_unsupported', 'failed'].includes(String(envelope.status))) {
			return { ok: false, reason: String(envelope.reason ?? envelope.error ?? 'evaluate rejected the script'), code: envelope.code ?? 'SAFARI_CSS_EVALUATE_FAILED', data: envelope.data ?? null };
		}
		return { ok: true, value: envelope.value ?? envelope.data?.value ?? envelope };
	}

	/**
	 * Runs a CSS inspection pass over the current page.
	 * context: { projectId, runId, pageUrl, executionId, sessionId, expectations }
	 */
	async function inspectCss(context = {}) {
		const timestamp = new Date().toISOString();
		const base = {
			projectId: context.projectId ?? 'unknown-project',
			runId: context.runId ?? 'unknown-run',
			pageUrl: context.pageUrl ?? 'about:blank',
			executionId: context.executionId ?? null,
			sessionId: context.sessionId ?? null,
			timestamp,
			propertyProfile: config.propertyProfile,
			properties: config.properties,
			limits: { maxElements: config.maxElements, maxDepth: config.maxDepth },
			cssEngine: 'safari-webdriver',
		};
		const script = buildSafariLayoutScript({
			maxElements: config.maxElements,
			maxDepth: config.maxDepth,
			properties: config.properties,
			sweepCustom: config.propertyProfile === 'full',
		});const captured = await runScript(script);
		if (!captured.ok) {
			return { ...base, ok: false, status: 'failed', reason: captured.reason, code: captured.code, records: [] };
		}
		const decoded = decodeSafariLayoutPayload(captured.value, { limits: base.limits });
		if (!decoded.ok) {
			return { ...base, ok: false, status: 'failed', reason: decoded.reason, code: decoded.code, records: [] };
		}
		if (decoded.counts.discovered === 0) {
			return { ...base, ok: false, status: 'failed', reason: 'The layout harvest discovered zero elements — refusing to fabricate CSS inspection results (blank page, wrong frame, or navigation in flight).', code: 'SAFARI_CSS_EMPTY_DOCUMENT', records: [], restrictions: [], limitations: [] };
		}
		const records = analyzeInheritance(decoded.records);
		const expectationDifferences = compareExpectations(records, context.expectations);
		const truncated = decoded.counts.truncatedElements || decoded.counts.truncatedDepth;
		return {
			...base,
			...decoded,
			ok: true,
			status: truncated ? 'partially-completed' : 'completed',
			reason: decoded.counts.truncatedElements
				? `Element budget exceeded (${decoded.counts.discovered}/${config.maxElements}); truncated at the limit.`
				: (decoded.counts.truncatedDepth ? 'Depth limit reached; subtree beyond the limit recorded as limited.' : null),
			expectationDifferences,
		};
	}

	return { inspectCss, analyzeInheritance, compareExpectations };
}
