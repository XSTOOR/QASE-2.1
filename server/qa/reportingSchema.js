/**
 * DAE F3 (#24621): versioned JSON schemas for findings + execution reports.
 *
 * STRICT-NORMALIZATION VALIDATION (domTestGen/schema.js pattern):
 *   validateFinding(raw, {context})           — one finding record
 *   validateExecutionReport(raw, {context})   — one execution report
 *
 * Both add a `schemaVersion` field ('1.0.0') and return
 *   { ok: true, value: normalized, errors: [] }   on success
 *   { ok: false, value: null, errors: [ {path, message, value} ] }  on failure.
 *
 * HONESTY CONTRACT:
 *  - Records that fail are REJECTED with field-specific errors — never
 *    silently coerced into valid-looking shapes. Callers are expected to log
 *    + count rejections (see the funnel/export adapters in this ticket).
 *  - Normalization is SUBSET-PRESERVING: only string trimming/capping and
 *    enum checks; the emitted value keeps every well-formed field the caller
 *    sent, so legacy records round-trip without behavioral change.
 *
 * FINDING SHAPE (strict superset-check of qa/findings.js candidate): the
 * candidate() function is the normalization AUTHORITATIVE for required fields;
 * this validator checks the normalized result for the fields a CONSUMER of a
 * finding row must be able to rely on (id, category, severity, title, url,
 * expected, actual) and allows every optional field the funnel emits
 * (engine, engines, viewports, selector, evidence, evidenceRefs, element,
 * steps, fix, artifactId, correlation, data, pageTitle, pagePath, …).
 *
 * EXECUTION REPORT SHAPE (export route projection): every report the export
 * routes emit must carry — schemaVersion, executionId, status, mode, target,
 * createdAt, counts (findings by severity), coverage (pages/viewports),
 * findings[], reports[] (md/pdf/links) — and every entry of findings[] must
 * itself pass validateFinding. Optional blocks (compliance summary,
 * cross-browser, security results, performance incl. latency percentiles)
 * pass through untouched when well-formed.
 */
const SCHEMA_VERSION = '1.0.0';

const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low', 'info']);
const FINDING_CATEGORIES = Object.freeze([
	'functional', 'navigation', 'forms', 'layout', 'visual', 'animation', 'responsive',
	'accessibility', 'performance', 'console', 'network', 'content', 'security', 'seo',
	'dom', 'database', 'network-runtime', 'ui-consistency', 'compliance', 'founder'
]);
const RUN_STATUSES = Object.freeze([
	'pending', 'awaiting_input', 'in_progress', 'running', 'done', 'passed', 'failed',
	'blocked', 'skipped', 'inconclusive', 'requires_revalidation', 'cancelled',
	'not_started', 'idle', 'queued', 'paused', 'interrupted', 'completed', 'error',
	'awaiting_documents', 'not_applicable', 'unsupported', 'not_executed'
]);

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : undefined);

function fieldError(errors, path, message, value) {
	errors.push({ path, message, value: typeof value === 'object' ? '[object]' : String(value).slice(0, 60) });
}

/** Array of non-empty strings, capped; returns null if the shape is wrong. */
function stringList(value, { max = 20, itemMax = 500 } = {}) {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) return null;
	const items = value.filter(item => typeof item === 'string' && item.trim()).slice(0, max).map(item => item.trim().slice(0, itemMax));
	return items;
}

/**
 * Strict-validate ONE finding record. The input may be:
 *  - a raw candidate before qa/findings.js normalization (validated as-is —
 *    candidate() then re-normalizes as the single funnel),
 *  - a legacy stored finding row (all optional fields may be absent).
 */
export function validateFinding(raw, { max = 200 } = {}) {
	const errors = [];
	const result = { ok: true, value: null, errors: [] };
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		errors.push({ path: '$', message: 'finding must be a non-null object', value: String(raw).slice(0, 60) });
		return { ok: false, value: null, errors };
	}
	const value = { ...raw };
	value.schemaVersion = SCHEMA_VERSION;

	// — Required fields —
	if (typeof value.id !== 'string' || !value.id.trim()) fieldError(errors, 'id', 'required string', value.id);
	else value.id = value.id.trim().slice(0, 64);
	if (typeof value.title !== 'string' || !value.title.trim()) fieldError(errors, 'title', 'required non-empty string', value.title);
	else value.title = text(value.title, 240) || value.title.trim();
	if (typeof value.detector !== 'string' || !value.detector.trim()) fieldError(errors, 'detector', 'required string (detector that emitted the record)', value.detector);
	else value.detector = text(value.detector, 80);
	if (typeof value.category !== 'string' || !FINDING_CATEGORIES.includes(value.category)) fieldError(errors, 'category', `must be one of ${FINDING_CATEGORIES.join(', ')}`, value.category);
	if (typeof value.severity !== 'string' || !SEVERITIES.includes(value.severity)) fieldError(errors, 'severity', `must be one of ${SEVERITIES.join(', ')}`, value.severity);
	if (value.url !== undefined && value.url !== null && typeof value.url !== 'string') fieldError(errors, 'url', 'must be a string when present', value.url);
	if (typeof value.expected !== 'string') fieldError(errors, 'expected', 'required string (may be empty)', value.expected);
	if (typeof value.actual !== 'string') fieldError(errors, 'actual', 'required string', value.actual);
	if (value.url !== undefined && value.url !== null) value.url = text(value.url, 2000) || '';
	if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) fieldError(errors, 'ts', 'required finite timestamp', value.ts);

	// — Optional fields: shape-checked when present —
	for (const [field, limit] of [['expected', 1500], ['actual', 2500], ['evidence', 4000], ['fix', 2500]]) {
		if (value[field] !== undefined && typeof value[field] !== 'string') fieldError(errors, field, 'must be a string when present', value[field]);
	}
	if (value.steps !== undefined) {
		const steps = stringList(value.steps, { max: 12, itemMax: 400 });
		if (steps === null) fieldError(errors, 'steps', 'must be an array of strings when present', value.steps);
		else value.steps = steps;
	}
	if (value.viewports !== undefined && !Array.isArray(value.viewports)) fieldError(errors, 'viewports', 'must be an array when present', value.viewports);
	if (value.confidence !== undefined && !(Number.isFinite(value.confidence) && value.confidence >= 0 && value.confidence <= 1)) fieldError(errors, 'confidence', 'must be a number in [0,1] when present', value.confidence);
	if (value.artifactId !== undefined && typeof value.artifactId !== 'string') fieldError(errors, 'artifactId', 'must be a string when present', value.artifactId);
	if (value.engine !== undefined && typeof value.engine !== 'string') fieldError(errors, 'engine', 'must be a string when present', value.engine);
	if (value.engines !== undefined) {
		const engines = stringList(value.engines, { max: 4, itemMax: 20 });
		if (engines === null) fieldError(errors, 'engines', 'must be an array of strings when present', value.engines);
		else value.engines = engines;
	}
	if (value.evidenceRefs !== undefined) {
		if (!Array.isArray(value.evidenceRefs)) fieldError(errors, 'evidenceRefs', 'must be an array when present', value.evidenceRefs);
		else for (const [index, ref] of value.evidenceRefs.slice(0, 40).entries()) {
			if (!ref || typeof ref !== 'object' || typeof ref.id !== 'string' || !ref.id) fieldError(errors, `evidenceRefs[${index}]`, 'each ref must be an object with a non-empty string id', ref);
		}
	}
	if (value.fingerprint !== undefined && typeof value.fingerprint !== 'string') fieldError(errors, 'fingerprint', 'must be a string when present', value.fingerprint);
	if (value.data !== undefined && (typeof value.data !== 'object' || Array.isArray(value.data))) fieldError(errors, 'data', 'must be a plain object when present', value.data);

	if (errors.length) return { ok: false, value: null, errors };
	return { ok: true, value, errors: [] };
}

/**
 * Strict-validate ONE execution report (the export-route projection of a run).
 * findings[] entries are each validated with validateFinding; a single bad
 * finding fails the whole report LOUDLY (the caller decides whether to drop
 * the record or refuse the export — never silently coerce).
 */
export function validateExecutionReport(raw, { maxFindings = 200 } = {}) {
	const errors = [];
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, value: null, errors: [{ path: '$', message: 'execution report must be a non-null object', value: String(raw).slice(0, 60) }] };
	}
	const value = { ...raw };
	value.schemaVersion = SCHEMA_VERSION;

	if (typeof value.executionId !== 'string' || !value.executionId.trim()) fieldError(errors, 'executionId', 'required string (session id)', value.executionId);
	if (typeof value.mode !== 'string' || !['qa', 'sqa', 'founder'].includes(value.mode)) fieldError(errors, 'mode', 'must be qa | sqa | founder', value.mode);
	if (typeof value.status !== 'string' || !RUN_STATUSES.includes(value.status)) fieldError(errors, 'status', `must be one of the run-status vocabulary`, value.status);
	if (typeof value.target !== 'string' || !value.target.trim()) fieldError(errors, 'target', 'required target URL (the site the engine ran against)', value.target);
	if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) fieldError(errors, 'createdAt', 'required finite timestamp', value.createdAt);

	// findings block
	const findings = value.findings;
	if (findings === undefined) fieldError(errors, 'findings', 'required (may be an empty array)', undefined);
	else if (!Array.isArray(findings)) fieldError(errors, 'findings', 'must be an array', findings);
	else {
		if (findings.length > maxFindings) fieldError(errors, 'findings', `report carries more than ${maxFindings} findings`, findings.length);
		const validated = [];
		for (const [index, finding] of findings.slice(0, maxFindings).entries()) {
			const outcome = validateFinding(finding);
			if (!outcome.ok) {
				for (const error of outcome.errors) errors.push({ ...error, path: `findings[${index}].${error.path}` });
			} else validated.push(outcome.value);
		}
		value.findings = validated.length === findings.length ? validated : findings.map(f => {
			const outcome = validateFinding(f);
			return outcome.ok ? outcome.value : f;
		});
	}

	// counts block — must match the findings array when both present
	if (value.counts !== undefined) {
		if (typeof value.counts !== 'object' || value.counts === null || Array.isArray(value.counts)) fieldError(errors, 'counts', 'must be an object when present', value.counts);
		else if (Array.isArray(value.findings)) {
			const actualBySeverity = {};
			for (const finding of value.findings) if (SEVERITIES.includes(finding?.severity)) actualBySeverity[finding.severity] = (actualBySeverity[finding.severity] ?? 0) + 1;
			const total = Object.values(actualBySeverity).reduce((a, b) => a + b, 0);
			if (typeof value.counts.total === 'number' && value.counts.total !== total) {
				fieldError(errors, 'counts.total', `counts.total (${value.counts.total}) does not match findings array (${total})`, value.counts.total);
			}
		}
	}

	// coverage block — pages/viewports when present
	if (value.coverage !== undefined) {
		if (typeof value.coverage !== 'object' || value.coverage === null || Array.isArray(value.coverage)) fieldError(errors, 'coverage', 'must be an object when present', value.coverage);
		else {
			if (value.coverage.pages !== undefined && !Number.isFinite(value.coverage.pages)) fieldError(errors, 'coverage.pages', 'must be a number when present', value.coverage.pages);
			if (value.coverage.viewports !== undefined && !Array.isArray(value.coverage.viewports)) fieldError(errors, 'coverage.viewports', 'must be an array when present', value.coverage.viewports);
		}
	}

	// reports block — export links
	if (value.reports !== undefined) {
		if (!Array.isArray(value.reports)) fieldError(errors, 'reports', 'must be an array when present', value.reports);
		else for (const [index, report] of value.reports.slice(0, 20).entries()) {
			if (!report || typeof report !== 'object' || typeof report.type !== 'string' || typeof report.link !== 'string') {
				fieldError(errors, `reports[${index}]`, 'each report must be an object with string type and link', report);
			}
		}
	}

	// performance block — latency percentiles are numbers when present
	if (value.performance !== undefined) {
		if (typeof value.performance !== 'object' || value.performance === null || Array.isArray(value.performance)) fieldError(errors, 'performance', 'must be an object when present', value.performance);
		else if (value.performance.latency !== undefined) {
			const latency = value.performance.latency;
			if (typeof latency !== 'object' || latency === null || Array.isArray(latency)) fieldError(errors, 'performance.latency', 'must be an object when present', latency);
			else for (const key of ['p50', 'p95', 'p99']) {
				if (latency[key] !== undefined && !Number.isFinite(latency[key])) fieldError(errors, `performance.latency.${key}`, 'must be a finite number when present', latency[key]);
			}
			if (latency.targetMs !== undefined && !Number.isFinite(latency.targetMs)) fieldError(errors, 'performance.latency.targetMs', 'must be a finite number when present', latency.targetMs);
		}
	}

	// crossBrowser / security / compliance blocks pass through when objects
	for (const block of ['crossBrowser', 'crossBrowserComparison', 'crossBrowserPerformance', 'security', 'compliance', 'backend']) {
		if (value[block] !== undefined && (typeof value[block] !== 'object' || value[block] === null || Array.isArray(value[block]))) {
			fieldError(errors, block, `must be an object when present`, value[block]);
		}
	}

	if (errors.length) return { ok: false, value: null, errors };
	return { ok: true, value, errors: [] };
}

/** Rejection logger — call sites count + log, never silent. */
export function rejectionSummary(errors) {
	return errors.map(error => `${error.path}: ${error.message}`).join('; ');
}

export { SCHEMA_VERSION, SEVERITIES, FINDING_CATEGORIES, RUN_STATUSES };
