/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S3 (#23502).
 *
 * Interactive, link and form defect detection on Safari sessions.
 * CONSUMES the phase outputs — it does not re-execute interactions:
 *   - functional engine step records (Phase 08) for interactive defects
 *     (verified-only by the functional engine's own oracle gate)
 *   - crawl.js checkLinks candidates for broken-link candidates
 *   - form validation observations (validation results from executed
 *     scenarios, oracle-gated per the prompt's mandatory rule)
 *
 * Six-way separation is applied to every record: link 401/403 are NOT
 * application defects, external-inaccessible is environment, and a form
 * observation without an approved validation expectation is at most
 * inconclusive — never a defect.
 */
import { candidate } from '../../qa/findings.js';
import { FINDING_CLASS } from '../../functional/status.js';

export const INTERACTIVE_DEFECT_VERSION = '1.0.0';

/** Link outcomes that are NOT application defects (prompt §5 rules). */
const EXPECTED_HTTP = new Set([200, 201, 204, 301, 302, 303, 307, 308]);
const AUTH_HTTP = new Set([401, 403]);
const NOT_FOUND_HTTP = new Set([404, 410]);

/**
 * Classifies a link check record into the six-way outcome vocabulary.
 * Only 404/410/5xx internal links are application defects; 401/403 are
 * environment/authorization observations; external failures are
 * environment issues; network errors are honest 'network-error' records.
 */
export function classifyLinkCheck({ status, isInternal = true }) {
	if (typeof status === 'number' && EXPECTED_HTTP.has(status)) {
		return { outcome: 'expected_behavior', reason: `HTTP ${status} is a working response.` };
	}
	if (typeof status === 'number' && AUTH_HTTP.has(status)) {
		return { outcome: 'browser_environment_issue', reason: `HTTP ${status} — authorization/response is expected behavior for restricted destinations, not a broken link (mandatory rule: 401/403 are not auto-broken).` };
	}
	if (typeof status === 'number' && NOT_FOUND_HTTP.has(status)) {
		return isInternal
			? { outcome: 'application_defect', reason: `Internal destination returns HTTP ${status} — the application's own link is broken.` }
			: { outcome: 'insufficient_evidence', reason: `External destination returns HTTP ${status} — the app links out correctly; the destination site itself is missing (environment, not the app).` };
	}
	if (typeof status === 'number' && status >= 500) {
		return isInternal
			? { outcome: 'application_defect', reason: `Internal destination returns HTTP ${status} — server-side failure in the application.` }
			: { outcome: 'browser_environment_issue', reason: `External destination returns HTTP ${status} — third-party server failure, not an application defect.` };
	}
	if (typeof status === 'string') {
		return { outcome: 'browser_environment_issue', reason: `Network-level failure (${status}) — environment, not an application defect.` };
	}
	return { outcome: 'insufficient_evidence', reason: `Unrecognized status ${status}.` };
}

/**
 * Converts the crawl.js broken-link candidates (already carrying the
 * structured source/href/destination triple) into Safari defect records,
 * re-classified by the six-way vocabulary. Candidates whose data mark them
 * external are recorded as environment issues — the crawl layer already
 * publishes them as low-severity; here we annotate rather than duplicate.
 */
export function linkChecksToDefects(linkCandidates = [], { pageUrl = null } = {}) {
	const defects = [];
	const observations = [];
	for (const item of Array.isArray(linkCandidates) ? linkCandidates : []) {
		const link = item?.data?.link;
		if (!link) { observations.push({ reason: 'Candidate without a structured link triple — not evaluated (never guessed).' }); continue; }
		const isInternal = !/^https?:\/\//i.test(String(link.href ?? '')) || (pageUrl ? String(link.href).startsWith(new URL(pageUrl).origin) : true);
		const { outcome, reason } = classifyLinkCheck({ status: link.status, isInternal });
		const record = {
			findingId: item.id ?? null,
			title: item.title,
			severity: item.severity,
			link: { source: link.source, href: link.href, destination: link.destination, status: link.status },
			outcome,
			outcomeReason: reason,
			category: 'broken-link-navigation',
		};
		if (outcome === 'application_defect') defects.push(record);
		else observations.push(record);
	}
	return { defects, observations };
}

/**
 * Form validation defect detection — ORACLE-GATED.
 *
 * Input: validation observations from executed form scenarios:
 *   { field, selector, scenario, expectedValidation: {...}|null, actual: {...} }
 * Expected validation must come from an approved source (spec, approved test
 * case, or validated baseline) — `expectedSource` approved/reviewed/baseline.
 * Without the oracle the observation is inconclusive (prompt §6: only
 * classify as a defect when the expected behavior is supported).
 */
export function formValidationToDefects(observations = [], { pageUrl = null } = {}) {
	const defects = [];
	const inconclusive = [];
	for (const observation of Array.isArray(observations) ? observations : []) {
		const expected = observation?.expectedValidation;
		const source = String(expected?.expectedSource ?? '').toLowerCase();
		if (!expected || !['approved', 'reviewed', 'baseline'].includes(source)) {
			inconclusive.push({
				field: observation?.field ?? null,
				reason: 'No approved validation expectation (spec / approved test case / baseline) — form observation stays inconclusive, never a defect (mandatory rule).',
			});
			continue;
		}
		const actual = observation?.actual ?? {};
		// Defect: expectation says invalid input must be rejected with a
		// message; actual shows acceptance or a missing message.
		if (expected.rejectedWithMessage && (!actual.rejected || !actual.messageShown)) {
			defects.push(candidate({
				source: 'safari-form-validation',
				detector: 'form-validation',
				category: 'forms',
				severity: 'medium',
				confidence: 0.9,
				title: `Form validation defect: ${observation.field ?? 'field'} accepted ${expected.invalidSample ?? 'invalid input'} without the expected rejection`,
				url: pageUrl ?? observation.pageUrl ?? undefined,
				selector: observation.selector ?? undefined,
				expected: `Invalid input (${expected.invalidSample ?? 'value'}) rejected with message: ${expected.message ?? 'validation error'}.`,
				actual: actual.rejected
					? `Input rejected but no validation message was shown.`
					: `Form accepted the invalid input (${actual.submittedWith ?? 'submitted'}).`,
				steps: [
					`Open ${pageUrl ?? 'the form page'}`,
					`Enter "${expected.invalidSample ?? 'invalid value'}" into ${observation.field ?? 'the field'}`,
					'Submit the form',
				],
				data: {
					defectKind: 'form-validation-missing',
					expectedSource: source,
					field: observation.field ?? null,
					...(pageUrl ? { pageUrl } : {}),
				},
			}));
			continue;
		}
		// Defect: expectation says valid input must be accepted; actual shows rejection.
		if (expected.accepted && (actual.rejected || actual.messageShown)) {
			defects.push(candidate({
				source: 'safari-form-validation',
				detector: 'form-validation',
				category: 'forms',
				severity: 'medium',
				confidence: 0.9,
				title: `Form validation defect: ${observation.field ?? 'field'} rejected valid input`,
				url: pageUrl ?? observation.pageUrl ?? undefined,
				selector: observation.selector ?? undefined,
				expected: `Valid input (${expected.validSample ?? 'value'}) accepted.`,
				actual: actual.rejected
					? `Valid input rejected${actual.message ? ` with message "${actual.message}"` : ''}.`
					: 'Validation message shown for valid input.',
				steps: [
					`Open ${pageUrl ?? 'the form page'}`,
					`Enter "${expected.validSample ?? 'valid value'}" into ${observation.field ?? 'the field'}`,
					'Submit the form',
				],
				data: {
					defectKind: 'form-validation-false-reject',
					expectedSource: source,
					field: observation.field ?? null,
					...(pageUrl ? { pageUrl } : {}),
				},
			}));
		}
	}
	return { defects, inconclusive };
}

/**
 * Interactive element defects from executed functional step records.
 * The functional engine already gates VERIFIED defects (dispatched
 * interaction + expected-observed mismatch) — this pass routes the
 * functional engine's reports (report.findings) through the six-way
 * vocabulary, separating environment-issues (blocked interactions from
 * origin policy / session problems) from genuine application defects.
 */
export function interactiveStepsToDefects(functionalReports = [], { pageUrl = null } = {}) {
	const defects = [];
	const observations = [];
	for (const report of Array.isArray(functionalReports) ? functionalReports : []) {
		for (const item of report?.findings ?? []) {
			// Items are already candidates (verified-only, from the
			// functional engine). Route to the interactive category.
			const classification = item?.data?.findingClass ?? null;
			if (classification === FINDING_CLASS.VERIFIED_DEFECT) {
				defects.push({
					findingId: item.id,
					title: item.title,
					severity: item.severity,
					selector: item.selector,
					expected: item.expected,
					actual: item.actual,
					steps: item.steps,
					artifactId: item.artifactId,
					outcome: 'application_defect',
					outcomeReason: 'Verified functional defect: dispatched interaction with expected-observed mismatch (functional-engine oracle).',
					category: 'interactive-element',
				});
			} else if (classification === FINDING_CLASS.ENVIRONMENT_ISSUE) {
				observations.push({
					findingId: item.id,
					title: item.title,
					outcome: 'browser_environment_issue',
					outcomeReason: 'Functional engine classified this as an environment issue (origin policy / session-level cause), not an application defect.',
				});
			}
		}
	}
	return { defects, observations };
}
