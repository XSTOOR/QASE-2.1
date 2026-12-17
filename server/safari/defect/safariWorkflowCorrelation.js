/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 S5 (#23504).
 *
 * WORKFLOW-level correlation: groups symptoms that span DIFFERENT elements
 * but belong to the same user workflow (the login example: click-success +
 * API error + JS exception + page-not-loaded are FOUR findings on four
 * elements — ONE Login Workflow defect with the others as correlated
 * evidence).
 *
 * The element-level correlation (same selector, ≥3 sources) already exists
 * in the spine (correlateCandidates). This module adds the workflow layer
 * on top: a workflow key is derived only from OBSERVED evidence — a
 * failing interaction on a login-shaped page/url plus corroborating
 * runtime/network signals — never invented. Grouping only SUGGESTS:
 * each member finding keeps its own identity; the workflow record links
 * them and names the one that should carry the defect (the functional
 * member), the others are marked correlated-evidence.
 *
 * Honest rules:
 *   - a workflow group requires a VERIFIED functional defect at its core
 *     (an unverified observation never anchors a workflow defect)
 *   - grouping never changes severity or status of the members; it only
 *     attaches correlation links
 *   - an AI hint may NAME a workflow, but never creates one
 */
import { SAFARI_DEFECT_ENGINE_VERSION } from './safariDefectConstants.js';

export const WORKFLOW_CORRELATION_VERSION = '1.0.0';

const MAX_GROUP_SIZE = 12;
const MAX_WORKFLOWS = 20;

/** Workflow shapes derived from page URL/path/text evidence (observed, not invented). */
const WORKFLOW_SHAPES = Object.freeze([
	{
		id: 'login',
		match: { url: /log[-_]?in|sign[-_]?in|auth|session|account/i, selector: /password|login|signin|user|email/i },
		name: 'Login Workflow',
	},
	{
		id: 'registration',
		match: { url: /register|sign[-_]?up|create[-_]?account/i, selector: /register|signup|password|confirm/i },
		name: 'Registration Workflow',
	},
	{
		id: 'checkout',
		match: { url: /checkout|cart|payment|order|billing|shop/i, selector: /checkout|cart|pay|order|total|card/i },
		name: 'Checkout Workflow',
	},
	{
		id: 'search',
		match: { url: /search|results|query/i, selector: /search|query|results/i },
		name: 'Search Workflow',
	},
	{
		id: 'form-submit',
		match: { url: null, selector: /submit|save|form/i },
		name: 'Form Submission Workflow',
	},
]);

/**
 * Derives a workflow key from a finding's own evidence. Returns null when
 * nothing in the finding honestly matches a workflow shape.
 */
export function workflowKeyFor(finding) {
	const url = String(finding?.url ?? finding?.data?.pageUrl ?? '');
	const selector = String(finding?.selector ?? '');
	const title = String(finding?.title ?? '');
	for (const shape of WORKFLOW_SHAPES) {
		const urlMatch = shape.match.url ? shape.match.url.test(url) : false;
		const selMatch = shape.match.selector.test(selector) || shape.match.selector.test(title);
		// A workflow needs a page-level OR element-level signal; both alone
		// are enough only for the catch-all form-submit shape.
		if (urlMatch || (selMatch && shape.id === 'form-submit') || (urlMatch && selMatch)) {
			return { workflowId: shape.id, name: shape.name };
		}
	}
	return null;
}

/**
 * Classifies a finding into the workflow symptom roles:
 *   anchor   — verified functional defect (the defect carrier)
 *   symptom  — corroborating evidence member (network/console/dom/animation)
 *   unrelated — no workflow signal at all
 */
function symptomRoleOf(finding) {
	const source = String(finding?.source ?? '').toLowerCase();
	const category = String(finding?.category ?? '').toLowerCase();
	const verified = finding?.reviewRouting?.verification?.outcome === 'verified_defect'
		|| finding?.safariDefect?.outcome === 'application_defect';
	const functional = source.includes('functional') || source.includes('safari-interactive')
		|| category === 'functional' || category === 'forms' || category === 'navigation';
	if (functional && verified) return 'anchor';
	if (/network|console|dom|dynamic|animation|runtime|a11y|layout/.test(`${source} ${category}`)) return 'symptom';
	return 'unrelated';
}

/**
 * Groups the session's findings into workflow correlation records.
 * Returns ONE record per detected workflow — the login-example shape:
 * the anchor carries the defect; the symptoms are linked evidence.
 * Findings not in any workflow are untouched.
 */
export function correlateWorkflowSymptoms(findings = [], { runId = null } = {}) {
	const groups = new Map();
	const out = [];
	const list = Array.isArray(findings) ? findings : [];
	for (const finding of list) {
		if (!finding?.id) continue;
		const key = workflowKeyFor(finding);
		if (!key) continue;
		const role = symptomRoleOf(finding);
		if (role === 'unrelated') continue;
		if (!groups.has(key.workflowId)) groups.set(key.workflowId, { ...key, members: [], anchors: [] });
		const group = groups.get(key.workflowId);
		if (group.members.length < MAX_GROUP_SIZE) group.members.push({ finding, role });
		if (role === 'anchor') group.anchors.push(finding);
	}
	for (const group of groups.values()) {
		// A workflow record requires an anchor (a verified functional
		// defect) AND at least one corroborating symptom — a single finding
		// is not a workflow.
		if (!group.anchors.length || group.members.length < 2) {
			for (const member of group.members) {
				if (member.finding.correlation?.workflow) delete member.finding.correlation.workflow;
			}
			continue;
		}
		if (out.length >= MAX_WORKFLOWS) break;
		const anchor = group.anchors[0];
		const symptoms = group.members.filter(m => m.finding !== anchor).map(m => m.finding);
		const record = {
			version: WORKFLOW_CORRELATION_VERSION,
			workflowId: group.workflowId,
			name: group.name,
			runId,
			anchorFindingId: anchor.id,
			anchorTitle: anchor.title,
			memberIds: group.members.map(m => m.finding.id),
			symptomIds: symptoms.map(f => f.id),
			// Corroborating evidence classes — observed, never invented.
			corroboratingClasses: [...new Set(symptoms.map(f => String(f.category ?? f.source ?? 'other')))],
			reason: `Workflow correlation: ${symptoms.length} corroborating symptom(s) link to the verified "${anchor.title}" defect — ONE ${group.name} defect, the rest stay correlated evidence.`,
			createdBy: 'workflow-correlation',
		};
		// Attach the correlation link to every member (additive field; the
		// finding's own identity, severity, and status never change).
		for (const member of group.members) {
			member.finding.correlation = {
				...(member.finding.correlation ?? {}),
				workflow: {
					workflowId: group.workflowId,
					name: group.name,
					role: member.role,
					anchorFindingId: anchor.id,
				},
			};
		}
		out.push(record);
	}
	return { workflows: out, grouped: out.reduce((n, w) => n + w.memberIds.length, 0) };
}

/**
 * Recurring-defect detection across executions: same fingerprint seen in
 * N prior runs (from the occurrence history the duplicate layer keeps) —
 * never auto-merged, always surfaced for review.
 */
export function detectRecurringDefects({ findings = [], priorOccurrences = {} } = {}) {
	const recurring = [];
	for (const finding of Array.isArray(findings) ? findings : []) {
		const fingerprint = finding?.fingerprint;
		if (!fingerprint) continue;
		const prior = priorOccurrences[fingerprint];
		if (!prior || prior.count < 1) continue;
		recurring.push({
			findingId: finding.id,
			fingerprint,
			priorCount: prior.count,
			priorRunIds: (prior.runIds ?? []).slice(0, 5),
			reason: `Same fingerprint observed in ${prior.count} prior run(s) — recurring defect, flagged for review (never auto-merged).`,
		});
	}
	return { recurring, version: SAFARI_DEFECT_ENGINE_VERSION };
}
