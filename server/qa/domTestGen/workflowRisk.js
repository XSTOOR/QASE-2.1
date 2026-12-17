/**
 * Phase 11 Safari (#23424) · High-risk WORKFLOW identification.
 *
 * Flow-level risk ranking on top of the existing per-case classifyRisk
 * (expectedResult.js). A WORKFLOW is a multi-step interaction sequence
 * inferred ONLY from real inspection/interaction evidence: password fields
 * + submit buttons, write-endpoint postings, destructive controls. Every
 * level is explainable — the rationale cites the concrete evidence
 * (selectors, field types, request facts). No evidence, no risk claim.
 *
 * Output shape (consumed by the generation summary + review UI):
 *   identifyHighRiskWorkflows(context) → [
 *     {
 *       flowId, pageUrl, title,
 *       level: 'critical'|'high'|'medium'|'low',
 *       rationale: ['password field #pw inspected', ...],
 *       evidenceRefs: ['0.inspection.1', 'fp-pw'],
 *       steps: ['Open /login', 'Enter credentials', 'Submit the form'],
 *       elements: ['#pw', 'button[type="submit"]'],
 *     }
 *   ]
 */
const WORKFLOW_RISK_VERSION = '1.0.0';

/** Frozen level vocabulary — matches the prompt's Critical/High/Medium/Low. */
export const WORKFLOW_LEVELS = Object.freeze(['critical', 'high', 'medium', 'low']);

/** Write-method evidence on runtime request records. */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Credential-adjacent form signals (evidence text, never values). */
const AUTH_SIGNAL = /\b(sign ?in|log ?in|password|credential|auth|otp|2fa|mfa)\b/i;
const PAYMENT_SIGNAL = /\b(pay|payment|checkout|purchase|buy|card|billing|invoice|transfer)\b/i;
const DESTRUCTIVE_SIGNAL = /\b(delete|remove|destroy|erase|deactivate|unsubscribe|reset)\b/i;

/**
 * @param {object} context the #22670 generation context (context.js output —
 *   pages with elements, runtime cycles, findings). Treated as untrusted.
 * @returns array of workflow risk entries (possibly empty — honest).
 */
export function identifyHighRiskWorkflows(context) {
	if (!context || !Array.isArray(context.pages)) return [];
	const workflows = [];
	for (const page of context.pages) {
		const fromPage = pageWorkflow(page);
		if (fromPage) workflows.push(fromPage);
	}
	// Runtime write-endpoint evidence: POST/PUT/PATCH/DELETE requests recorded
	// by the runtime cycles — a write surface is at least a Medium workflow.
	for (const cycle of context.runtime?.cycles ?? []) {
		const wf = runtimeWorkflow(cycle, context.pages);
		if (wf) workflows.push(wf);
	}
	return workflows;
}

/** One page's candidate workflow from its interactive inventory. */
function pageWorkflow(page) {
	const elements = page.elements ?? [];
	if (!elements.length) return null;
	const password = elements.find(el => /password/i.test(String(el.type ?? el.tag ?? '')) || /password|passwd|pwd/i.test(String(el.attributes?.name ?? el.attributes?.id ?? el.accessibleName ?? '')));
	const submits = elements.filter(el => String(el.tag) === 'button' || /submit/i.test(String(el.attributes?.type ?? el.type ?? '')));
	const forms = elements.filter(el => String(el.tag) === 'form');
	if (!password && !forms.length && !submits.length) return null;

	const label = String(page.url ?? '');
	const rationale = [];
	const evidenceRefs = [];
	const steps = [];
	let level = null;

	if (password) {
		const authFlavored = AUTH_SIGNAL.test(`${page.title ?? ''} ${label}`);
		rationale.push(`Password-type field inspected at ${password.selector}.`);
		evidenceRefs.push(...[page.inspectionId, password.fingerprint].filter(Boolean));
		steps.push(`Open ${label}`, 'Enter credentials into the password field', 'Submit the form');
		// Credential submission = authentication flow: critical surface.
		level = 'critical';
		if (authFlavored) rationale.push(`Page title/URL carries authentication wording ("${(page.title ?? label).slice(0, 60)}").`);
		rationale.push('Credential submission affects account security — treated as a critical workflow.');
		return workflow(page, 'Authentication / credential submission', level, rationale, evidenceRefs, steps, [password.selector, ...submits.map(s => s.selector)].filter(Boolean));
	}

	if (forms.length || submits.length) {
		const formText = [page.title, label, ...elements.map(el => [el.accessibleName, el.attributes?.name, el.attributes?.id].filter(Boolean).join(' '))].filter(Boolean).join(' ');
		const isPayment = PAYMENT_SIGNAL.test(formText);
		const isDestructive = DESTRUCTIVE_SIGNAL.test(formText);
		if (isPayment) {
			level = 'high';
			rationale.push('Form controls carry payment/billing wording in the inspected evidence (names/labels only — no values).');
			steps.push(`Open ${label}`, 'Fill the payment form with synthetic test data', 'Submit the payment');
		} else if (isDestructive) {
			level = 'high';
			rationale.push('Form controls carry destructive-action wording (delete/remove/reset) in the inspected evidence.');
			steps.push(`Open ${label}`, 'Exercise the destructive action with authorization', 'Confirm the outcome');
		} else {
			level = 'medium';
			rationale.push(`Form with ${submits.length} submit control(s) and ${elements.length} interactive elements inspected — a data-submission surface.`);
			steps.push(`Open ${label}`, 'Fill the form fields', 'Submit the form');
		}
		evidenceRefs.push(...[page.inspectionId, ...forms.map(f => f.fingerprint)].filter(Boolean));
		return workflow(page, isPayment ? 'Payment submission' : isDestructive ? 'Destructive action' : 'Form submission', level, rationale, evidenceRefs, steps, [...forms.map(f => f.selector), ...submits.map(s => s.selector)].filter(Boolean));
	}
	return null;
}

/** Runtime-cycle write evidence (requests with write methods). */
function runtimeWorkflow(cycle, pages) {
	// The context summarizes runtime cycles as counts only — write-method
	// evidence survives only when the summary carries writeRequests. Absent
	// means not evidenced: no workflow is invented from event counts.
	const writeRequests = Number(cycle?.summary?.writeRequests ?? 0);
	if (!writeRequests) return null;
	const page = pages?.[0] ?? null;
	return {
		flowId: 'runtime-writes',
		pageUrl: cycle?.pageUrl ?? page?.url ?? null,
		title: 'Runtime write requests',
		level: 'medium',
		rationale: [`Runtime diagnostics recorded ${writeRequests} write-method request(s) (POST/PUT/PATCH/DELETE).`],
		evidenceRefs: [],
		steps: ['Exercise the API-writing flows recorded by the run', 'Verify write operations complete and are authorized'],
		elements: [],
	};
}

function workflow(page, title, level, rationale, evidenceRefs, steps, elements) {
	return {
		version: WORKFLOW_RISK_VERSION,
		flowId: `flow-${String(page.inspectionId ?? page.url ?? '').replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) || 'page'}`,
		pageUrl: page.url ?? null,
		title,
		level,
		rationale: rationale.map(r => String(r).slice(0, 400)).slice(0, 8),
		evidenceRefs: [...new Set(evidenceRefs.filter(Boolean))].slice(0, 10),
		steps: steps.map(s => String(s).slice(0, 500)).slice(0, 8),
		elements: elements.map(String).slice(0, 10),
	};
}

/** Surface entry for the generation summary + review UI. */
export function workflowRiskSummary(context) {
	const flows = identifyHighRiskWorkflows(context);
	if (!flows.length) return { version: WORKFLOW_RISK_VERSION, flows: [], note: 'No high-risk workflow evidence in this run\'s DOM context — no risk claims made.' };
	const counts = {};
	for (const flow of flows) counts[flow.level] = (counts[flow.level] ?? 0) + 1;
	return { version: WORKFLOW_RISK_VERSION, flows, counts };
}
