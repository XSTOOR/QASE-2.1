/**
 * Phase 11 (#22673) · Evidence-driven scenario generators — all 10 categories.
 *
 * Deterministic drafts built ONLY from the #22670 generation context:
 * every expected result either quotes evidence (observed), is clearly a
 * suggested check (ai_inferred), or admits the unknown — never an invented
 * business rule, functionality, or validation requirement.
 *
 * The #22672 service uses these three ways:
 *   1. as the deterministic FALLBACK batch when no model answers (replacing
 *      the ad-hoc inline fallback — same contract, category-complete);
 *   2. as COMPLETION drafts appended after an LLM batch that skipped a
 *      requested category entirely (gap-closing, marked method
 *      'evidence completion');
 *   3. unit-testable in isolation via generateScenarios().
 *
 * Category coverage A–K (all 11):
 *   functional, positive, negative, boundary, form-validation, navigation,
 *   accessibility, responsive, dynamic-dom, regression, safari-compat.
 *
 * HONESTY CONTRACT per draft:
 *   expected.source ∈ {observed, ai_inferred, unknown} only;
 *   assumptionNotes always present (≥1) — reviewers see exactly what to
 *   confirm; selectors come verbatim from the context inventory.
 */
import { generationKey } from './service.js';
import { RISK_HINTS } from './schema.js';

export const GENERATORS_VERSION = '1.1.0';

/** Cap per category so a degenerate context can't explode the batch. */
const DEFAULT_MAX_PER_CATEGORY = 5;

/** Destructive / payment / publish / irreversible action seed (house regex,
 *  aligned with qa/detectors/interactions.js DESTRUCTIVE). */
const DESTRUCTIVE_TEXT = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|cancel (?:my )?(?:subscription|account|order)|pay|payment|purchase|buy|checkout|place order|confirm|submit|send|transfer|book now|publish|reset)\b/i;

export function classifyRiskHint(text) {
	const value = String(text ?? '');
	if (!value) return 'review';
	if (/\b(destructive|irreversible)\b/i.test(value)) return 'destructive';
	if (/\b(delete|remove|destroy|erase|pay|payment|purchase|buy|checkout|transfer|publish)\b/i.test(value)) return 'high';
	if (DESTRUCTIVE_TEXT.test(value)) return 'review';
	return 'low';
}

/**
 * Generate deterministic drafts for the requested categories from the context.
 * @returns array of drafts (schema-candidate-shaped; schema.js validation is
 *   the caller's job — these are pre-validated to pass).
 */
export function generateScenarios({ context, categories = [], maxPerCategory = DEFAULT_MAX_PER_CATEGORY } = {}) {
	if (!context || !Array.isArray(context.pages)) return [];
	const cats = (Array.isArray(categories) && categories.length ? categories : ['functional', 'positive', 'negative', 'boundary', 'form-validation', 'navigation', 'accessibility', 'responsive', 'dynamic-dom', 'regression', 'safari-compat']);
	const drafts = [];
	const push = draft => drafts.push(draft);
	for (const category of cats) {
		const generate = CATEGORY_GENERATORS[category];
		if (!generate) continue;
		generate(context, push, maxPerCategory);
	}
	return drafts;
}

const CATEGORY_GENERATORS = {
	functional: generateFunctional,
	positive: generatePositive,
	negative: generateNegative,
	boundary: generateBoundary,
	'form-validation': generateFormValidation,
	navigation: generateNavigation,
	accessibility: generateAccessibility,
	responsive: generateResponsive,
	'dynamic-dom': generateDynamicDom,
	regression: generateRegression,
	'safari-compat': generateSafariCompat,
};

// ---------------------------------------------------------------------------
// A · Functional — exercise each distinct interactive control as the DOM
// evidences it (tag/type/constraints); the outcome is unknown unless observed.
// ---------------------------------------------------------------------------
function generateFunctional(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		for (const element of page.elements ?? []) {
			if (count >= cap) return;
			if (!element.selector) continue;
			// Interactive controls only — the context inventory is already
			// interactive-only, but form containers still pass through and
			// are not exercisable controls themselves.
			const tag = String(element.tag ?? '').toLowerCase();
			if (tag === 'form' || !['input', 'textarea', 'select', 'button', 'a', 'summary'].includes(tag) && element.interactionState?.checked !== true) continue;
			const label = describeElement(element);
			const risk = classifyRiskHint([element.accessibleName, label, element.tag].filter(Boolean).join(' '));
			push({
				title: `Exercise the ${label} control on ${shortUrl(page.url)}`,
				module: null,
				targetPage: page.url,
				selector: element.selector,
				elementId: element.elementId ?? null,
				preconditions: [`The page ${shortUrl(page.url)} is loaded as inspected.`],
				steps: [
					`Navigate to ${page.url}`,
					`Locate the ${label} control at ${element.selector}`,
					actionForElement(element),
					'Observe the resulting application behavior',
				],
				testData: null,
				expected: {
					text: `The ${label} control responds to ${interactionVerb(element)} in some observable way (state change, navigation, or content update). The specific outcome is not evidenced by the inspection and must be confirmed by a reviewer.`,
					source: 'unknown',
					evidenceRefs: evidenceFor(page, element),
				},
				priority: risk === 'low' ? 'medium' : 'high',
				category: 'functional',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the control is interactive in the live application as it was during inspection.'],
				riskHint: risk,
			});
			count++;
		}
	}
}

// ---------------------------------------------------------------------------
// B · Positive — only observed successes (verified navigation receipts,
// verified outcomes). With no observed receipts the category yields NOTHING
// (never an invented "successful submission" expectation).
// ---------------------------------------------------------------------------
function generatePositive(context, push, cap) {
	let count = 0;
	// Observed receipts from the DOM summary rows (completed scenarios whose
	// reasons describe verified outcomes — we only mirror statuses, never
	// invent success).
	const rows = context.domSummary?.rows ?? [];
	for (const row of rows) {
		if (count >= cap) return;
		if (row.status !== 'completed') continue;
		const modules = Object.keys(row.modules ?? {});
		if (!modules.length) continue;
		const page = context.pages.find(p => sameUrl(p.url, row.url)) ?? context.pages[0];
		if (!page) continue;
		push({
			title: `Re-execute the verified flow "${modules.join(' + ')}" on ${shortUrl(row.url)}`,
			module: modules[0],
			targetPage: row.url,
			selector: page.elements?.[0]?.selector ?? '(page)',
			preconditions: [`The page ${shortUrl(row.url)} is reachable as it was during the inspected run.`],
			steps: [
				`Navigate to ${row.url}`,
				`Repeat the recorded flow (${modules.join(' → ')}) exactly as the automation executed it`,
				'Compare the outcome with the recorded run result',
			],
			testData: null,
			expected: {
				text: `The flow completes the same way it did in the recorded run (status "${row.status}" for modules ${modules.join(', ')}). The recorded statuses are the evidence; the business meaning of the flow is not asserted.`,
				source: 'observed',
				evidenceRefs: [row.artifactId].filter(Boolean),
			},
			priority: 'medium',
			category: 'positive',
			generationSource: 'interaction-evidence',
			assumptionNotes: ['Assumes the recorded flow is representative and the application state matches the inspected run.'],
			riskHint: 'low',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// C · Negative — unmet REQUIRED constraints the DOM actually evidences
// (required fields, readonly/disabled controls). No invented validation.
// ---------------------------------------------------------------------------
function generateNegative(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		for (const element of page.elements ?? []) {
			if (count >= cap) return;
			const constraints = element.inputConstraints;
			if (!constraints || !constraints.required) continue;
			if (!element.selector) continue;
			const label = describeElement(element);
			push({
				title: `Submit with the required ${label} field empty on ${shortUrl(page.url)}`,
				module: null,
				targetPage: page.url,
				selector: element.selector,
				elementId: element.elementId ?? null,
				preconditions: [`The page ${shortUrl(page.url)} is loaded and the ${label} field is empty.`],
				steps: [
					`Navigate to ${page.url}`,
					`Leave the required ${label} field (${element.selector}) empty`,
					'Attempt to submit the form',
					'Observe whether submission is prevented and what feedback appears',
				],
				testData: '',
				expected: {
					text: 'The application prevents or flags the empty required submission, or does not — the inspection shows the field is marked required but not how the constraint is enforced. Confirm the actual enforcement behavior (message, inline error, or none).',
					source: 'unknown',
					evidenceRefs: evidenceFor(page, element),
				},
				priority: 'medium',
				category: 'negative',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the required attribute reflects a real validation rule; the enforcement mechanism is unverified.'],
				riskHint: 'low',
			});
			count++;
		}
	}
}

// ---------------------------------------------------------------------------
// D · Boundary — ONLY constraints actually present in the evidence
// (maxlength/min/max/pattern). Unconstrained fields get NOTHING here.
// ---------------------------------------------------------------------------
function generateBoundary(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		for (const element of page.elements ?? []) {
			if (count >= cap) return;
			const constraints = element.inputConstraints;
			if (!constraints || !element.selector) continue;
			const label = describeElement(element);
			const cases = [];
			if (Number.isFinite(constraints.maxlength)) {
				const at = constraints.maxlength;
				cases.push(
					{ name: `exactly at the maxlength boundary (${at})`, data: 'A'.repeat(at), note: `Exactly ${at} characters (the recorded maxlength).` },
					{ name: `one over the maxlength boundary (${at + 1})`, data: 'A'.repeat(at + 1), note: `${at + 1} characters — one past the recorded maxlength; HTML maxlength typically truncates silently, custom validation may reject.` },
				);
			}
			if (Number.isFinite(constraints.minlength)) {
				cases.push({ name: `one under the minlength boundary (${Math.max(0, constraints.minlength - 1)})`, data: 'A'.repeat(Math.max(0, constraints.minlength - 1)), note: `Below the recorded minlength of ${constraints.minlength}.` });
			}
			if (Number.isFinite(constraints.min) && Number.isFinite(constraints.max)) {
				const min = constraints.min, max = constraints.max;
				cases.push(
					{ name: `the minimum recorded value (${min})`, data: String(min), note: `The recorded minimum ${min}.` },
					{ name: `the maximum recorded value (${max})`, data: String(max), note: `The recorded maximum ${max}.` },
					{ name: `one below the minimum (${min - 1})`, data: String(min - 1), note: `Below the recorded minimum; confirm the rejection behavior.` },
					{ name: `one above the maximum (${max + 1})`, data: String(max + 1), note: `Above the recorded maximum; confirm the rejection behavior.` },
				);
			} else {
				if (Number.isFinite(constraints.max)) cases.push({ name: `one above the maximum (${constraints.max + 1})`, data: String(constraints.max + 1), note: `Above the recorded maximum ${constraints.max}.` });
				if (Number.isFinite(constraints.min)) cases.push({ name: `one below the minimum (${constraints.min - 1})`, data: String(constraints.min - 1), note: `Below the recorded minimum ${constraints.min}.` });
			}
			for (const boundaryCase of cases) {
				if (count >= cap) return;
				push({
					title: `${label} accepts input ${boundaryCase.name} on ${shortUrl(page.url)}`,
					module: null,
					targetPage: page.url,
					selector: element.selector,
					elementId: element.elementId ?? null,
					preconditions: [`The page ${shortUrl(page.url)} is loaded and the ${label} control is editable.`],
					steps: [
						`Navigate to ${page.url}`,
						`Enter ${boundaryCase.data.length > 60 ? `input of ${boundaryCase.data.length} characters` : JSON.stringify(boundaryCase.data)} into ${element.selector}`,
						'Attempt to submit or otherwise commit the value',
						'Observe whether the input is accepted, truncated, or rejected',
					],
					testData: boundaryCase.data.length > 300 ? null : boundaryCase.data,
					expected: {
						text: `The control applies its recorded constraint: ${boundaryCase.note} The enforcement mechanism (truncation, validation error, or acceptance) is not evidenced and must be observed.`,
						source: 'unknown',
						evidenceRefs: evidenceFor(page, element),
					},
					priority: 'low',
					category: 'boundary',
					generationSource: 'dom',
					assumptionNotes: [boundaryCase.note + ' The constraint value is recorded evidence; the enforcement behavior is not.'],
					riskHint: 'low',
				});
				count++;
			}
		}
	}
}

// ---------------------------------------------------------------------------
// E · Form validation — forms assembled from parent/child relationships in
// the inventory; expected = what the DOM evidences (required/readonly), never
// the app's real validation rules.
// ---------------------------------------------------------------------------
function generateFormValidation(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		const forms = [];
		const byId = new Map((page.elements ?? []).map(element => [element.elementId, element]));
		for (const element of page.elements ?? []) {
			if (String(element.tag ?? '') === 'form') forms.push(element);
		}
		for (const form of forms) {
			if (count >= cap) return;
			const fields = (page.elements ?? []).filter(element => element.parentElementId === form.elementId && ['input', 'select', 'textarea'].includes(String(element.tag ?? '')));
			if (!fields.length) continue;
			const requiredFields = fields.filter(field => field.inputConstraints?.required);
			push({
				title: `Validate the form at ${form.selector} on ${shortUrl(page.url)} (${fields.length} fields${requiredFields.length ? `, ${requiredFields.length} required` : ', none marked required'})`,
				module: null,
				targetPage: page.url,
				selector: form.selector,
				elementId: form.elementId ?? null,
				preconditions: [`The page ${shortUrl(page.url)} is loaded with the form unsubmitted.`],
				steps: [
					`Navigate to ${page.url}`,
					`Inspect the form at ${form.selector}`,
					...fields.map(field => `Fill ${field.tag ?? 'field'} ${field.selector}${field.inputConstraints?.required ? ' (required)' : ' (optional)'}`),
					'Submit the form',
					'Observe validation feedback and submission outcome',
				],
				testData: null,
				expected: {
					text: `The form enforces its evidenced field constraints (${requiredFields.length ? `${requiredFields.length} required field(s): ${requiredFields.map(f => f.selector).join(', ')}` : 'no field is marked required in the inspection'}) and either submits or shows validation feedback. The actual validation rules and messages are not evidenced and must be recorded by a reviewer.`,
					source: 'unknown',
					evidenceRefs: evidenceFor(page, form),
				},
				priority: 'medium',
				category: 'form-validation',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the form structure from the inspection matches the live application; validation behavior is unverified.'],
				riskHint: classifyRiskHint('submit'),
			});
			count++;
			// Duplicate-submission probe ONLY when the context shows disabled
			// states on submit controls (evidence of suppression machinery).
			const submitControl = fields.concat([form]).find(element => /\bsubmit\b/i.test(String(element.type ?? '') + ' ' + String(element.attributes?.type ?? '')));
			if (submitControl && (submitControl.interactionState?.disabled === true || submitControl.attributes?.disabled !== undefined)) {
				if (count >= cap) return;
				push({
					title: `Double-submit protection on the ${shortUrl(page.url)} form`,
					module: null,
					targetPage: page.url,
					selector: submitControl.selector,
					elementId: submitControl.elementId ?? null,
					preconditions: [`The form at ${form.selector} is filled with valid values.`],
					steps: [
						`Navigate to ${page.url}`,
						`Fill the form at ${form.selector}`,
						`Click the submit control ${submitControl.selector} twice in quick succession`,
						'Observe whether a duplicate submission is prevented',
					],
					testData: null,
					expected: {
						text: 'The inspection records a disabled state on the submit control, suggesting the control can be disabled during submission; whether double submission is actually prevented is not evidenced and must be observed.',
						source: 'unknown',
						evidenceRefs: evidenceFor(page, submitControl),
					},
					priority: 'medium',
					category: 'form-validation',
					generationSource: 'dom',
					assumptionNotes: ['Assumes the disabled attribute indicates deliberate double-submit protection rather than a static initial state.'],
					riskHint: 'review',
				});
				count++;
			}
		}
		// Form-less required inputs still need form-validation coverage when
		// they sit in no <form> (common in SPA frameworks).
		if (!forms.length) {
			const loose = (page.elements ?? []).filter(element => ['input', 'select', 'textarea'].includes(String(element.tag ?? '')) && element.inputConstraints?.required && count < cap);
			for (const element of loose.slice(0, Math.max(0, cap - count))) {
				const label = describeElement(element);
				push({
					title: `Standalone required ${label} control enforces its constraint on ${shortUrl(page.url)}`,
					module: null,
					targetPage: page.url,
					selector: element.selector,
					elementId: element.elementId ?? null,
					preconditions: [`The page ${shortUrl(page.url)} is loaded.`],
					steps: [
						`Navigate to ${page.url}`,
						`Attempt the action that commits ${element.selector} while it is empty`,
						'Observe whether the constraint is enforced',
					],
					testData: '',
					expected: {
						text: `The required constraint on ${element.selector} is enforced (or not) by the application. The control is not part of a <form> in the inspection, so the enforcement path is unverified.`,
						source: 'unknown',
						evidenceRefs: evidenceFor(page, element),
					},
					priority: 'low',
					category: 'form-validation',
					generationSource: 'dom',
					assumptionNotes: ['Assumes the SPA commits this control through its own validation path.'],
					riskHint: 'low',
				});
				count++;
			}
		}
	}
}

// ---------------------------------------------------------------------------
// F · Navigation — links with destinations in the evidence. hrefs are
// evidence; unobserved destinations are explicitly unknown.
// ---------------------------------------------------------------------------
function generateNavigation(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		for (const element of page.elements ?? []) {
			if (count >= cap) return;
			const isLink = String(element.tag ?? '') === 'a' || String(element.type ?? '') === 'link';
			if (!isLink || !element.selector) continue;
			const destination = element.href ?? null;
			const label = describeElement(element);
			push({
				title: `Follow the ${label} link on ${shortUrl(page.url)}`,
				module: null,
				targetPage: page.url,
				selector: element.selector,
				elementId: element.elementId ?? null,
				preconditions: [`The page ${shortUrl(page.url)} is loaded.`],
				steps: [
					`Navigate to ${page.url}`,
					`Click the link ${element.selector}`,
					destination ? `Verify the browser lands on ${destination}` : 'Verify where the browser lands',
				],
				testData: null,
				expected: {
					text: destination
						? `The link's href is recorded as ${destination} in the inspection. Whether following it actually navigates there (and what the destination page contains) was not observed during the inspection and must be confirmed.`
						: 'The link has no recorded destination in the inspection; the actual navigation target must be observed.',
					source: 'unknown',
					evidenceRefs: evidenceFor(page, element),
				},
				priority: 'low',
				category: 'navigation',
				generationSource: 'dom',
				assumptionNotes: [destination ? 'Assumes the recorded href is the live destination.' : 'The inspection did not record a destination for this link.'],
				riskHint: 'low',
			});
			count++;
		}
	}
}

// ---------------------------------------------------------------------------
// G · Accessibility — mirrors a11y findings from the context; the expected
// result is the finding's own criteria statement (axe rule), never a WCAG
// compliance claim.
// ---------------------------------------------------------------------------
function generateAccessibility(context, push, cap) {
	const findings = context.accessibility?.findings ?? [];
	let count = 0;
	for (const finding of findings) {
		if (count >= cap) return;
		if (!finding.rule || !finding.selector) continue;
		push({
			title: `Fix check: ${finding.title ?? finding.rule} (${shortWcag(finding)})`,
			module: null,
			targetPage: context.pages[0]?.url ?? null,
			selector: finding.selector,
			preconditions: ['The reported accessibility issue has been remediated.', 'The application is in the state it was during the a11y scan.'],
			steps: [
				`Navigate to ${context.pages[0]?.url ?? 'the recorded page'}`,
				`Inspect the element at ${finding.selector}`,
				`Re-run the accessibility check for rule ${finding.rule}`,
				'Observe whether the violation is resolved',
			],
			testData: null,
			expected: {
				text: `The a11y scan no longer reports rule ${finding.rule} at ${finding.selector}${finding.wcag?.length ? ` (criteria ${finding.wcag.join(', ')})` : ''}. The expected state comes from the scan finding itself — this verifies the fix, not WCAG compliance of the page.`,
				source: 'observed',
				evidenceRefs: [],
			},
			priority: ['critical', 'serious'].includes(String(finding.severity ?? '').toLowerCase()) ? 'high' : 'medium',
			category: 'accessibility',
			generationSource: 'a11y-finding',
			assumptionNotes: ['Assumes the remediation targets the same selector and rule as the recorded finding.'],
			riskHint: 'low',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// H · Responsive — ONLY viewports actually recorded in the inspection
// metadata. Layout findings from the context are the observed evidence.
// ---------------------------------------------------------------------------
function generateResponsive(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		if (count >= cap) return;
		const viewport = page.metadata?.viewport;
		if (!viewport || !viewport.width || !viewport.height) continue;
		push({
			title: `Layout holds at the recorded ${viewport.width}×${viewport.height} viewport on ${shortUrl(page.url)}`,
			module: null,
			targetPage: page.url,
			selector: page.elements?.[0]?.selector ?? '(page)',
			preconditions: [`The application is inspected at a ${viewport.width}×${viewport.height} viewport as recorded.`],
			steps: [
				`Open ${page.url} at ${viewport.width}×${viewport.height}`,
				'Wait for the page to settle',
				'Check the interactive elements found by the inspection remain visible and usable',
				'Check for horizontal overflow / clipped controls',
			],
			testData: null,
			expected: {
				text: `At ${viewport.width}×${viewport.height} the page exposes ${page.summarized?.interactiveCount ?? page.elements?.length ?? 0} interactive elements as recorded, with no layout regression beyond what the inspection already reported. Layout findings from other viewports are not asserted here.`,
				source: 'observed',
				evidenceRefs: evidenceFor(page, null),
			},
			priority: 'low',
			category: 'responsive',
			generationSource: 'dom',
			assumptionNotes: ['Only the recorded viewport is covered; other breakpoints are not evidenced.'],
			riskHint: 'low',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// I · Dynamic DOM — mutation/dynamic facts from the inspection payload.
// ---------------------------------------------------------------------------
function generateDynamicDom(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		if (count >= cap) return;
		const dynamic = page.dynamic;
		if (!dynamic) continue;
		const hasMutations = Number(dynamic.mutationCount ?? dynamic.mutations ?? dynamic.mutationEvents) > 0;
		const shadowCount = Array.isArray(context.pages) && context.pages.some(p => (p.shadow?.trees ?? []).length > 0) ? (context.pages[0]?.shadow?.trees?.length ?? 0) : 0;
		if (hasMutations) {
			const mutationCount = Number(dynamic.mutationCount ?? dynamic.mutations ?? dynamic.mutationEvents);
			push({
				title: `Dynamic content changes settle correctly on ${shortUrl(page.url)}`,
				module: null,
				targetPage: page.url,
				selector: page.elements?.[0]?.selector ?? '(page)',
				preconditions: [`The page ${shortUrl(page.url)} is loaded and allowed to run its dynamic behavior.`],
				steps: [
					`Navigate to ${page.url}`,
					'Wait for the post-load mutations to apply',
					'Verify the DOM reaches a stable final state (no spinner/skeleton left, content present)',
				],
				testData: null,
				expected: {
					text: `The inspection recorded ${mutationCount} mutation event(s) after load. The expectation is that the mutations complete into a stable, readable state — the final state's business correctness is not asserted.`,
					source: 'observed',
					evidenceRefs: evidenceFor(page, null),
				},
				priority: 'medium',
				category: 'dynamic-dom',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the recorded mutation count indicates intentional dynamic behavior rather than test noise.'],
				riskHint: 'low',
			});
			count++;
		} else {
			push({
				title: `Confirm the DOM on ${shortUrl(page.url)} is stable after load`,
				module: null,
				targetPage: page.url,
				selector: page.elements?.[0]?.selector ?? '(page)',
				preconditions: [`The page ${shortUrl(page.url)} is loaded.`],
				steps: [
					`Navigate to ${page.url}`,
					'Wait a fixed interval after load',
					'Verify no unexpected DOM churn (loading indicators, flicker, late content injection)',
				],
				testData: null,
				expected: {
					text: 'The inspection recorded no post-load mutations; the expectation is that the page remains stable after the initial load. Dynamic behavior that only triggers on interaction is not covered here.',
					source: 'observed',
					evidenceRefs: evidenceFor(page, null),
				},
				priority: 'low',
				category: 'dynamic-dom',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the absence of recorded mutations means a static-after-load page for this inspection window.'],
				riskHint: 'low',
			});
			count++;
		}
		if (shadowCount > 0 && count < cap) {
			const element = page.elements?.[0];
			push({
				title: `Shadow DOM content renders inside the host component on ${shortUrl(page.url)}`,
				module: null,
				targetPage: page.url,
				selector: element?.selector ?? '(page)',
				preconditions: [`The page ${shortUrl(page.url)} is loaded.`],
				steps: [
					`Navigate to ${page.url}`,
					`Inspect the shadow host ${page.shadow?.trees?.[0]?.hostSelector ?? '(host selector not recorded)'}`,
					'Verify the shadow content renders and is interactive',
				],
				testData: null,
				expected: {
					text: `The inspection recorded ${shadowCount} open shadow root(s) with content. The expectation is that shadow content remains rendered and reachable — closed roots (${page.shadow?.closedRoots ?? 0} recorded) cannot be verified by DOM inspection.`,
					source: 'observed',
					evidenceRefs: evidenceFor(page, null),
				},
				priority: 'low',
				category: 'dynamic-dom',
				generationSource: 'dom',
				assumptionNotes: ['Closed shadow roots are unobservable; only open roots from the inspection are covered.'],
				riskHint: 'low',
			});
			count++;
		}
	}
}

// ---------------------------------------------------------------------------
// J · Regression — structure guards from snapshot facts + previously reported
// critical/high findings. The finding text is the evidence; the expected
// result mirrors the reported defect.
// ---------------------------------------------------------------------------
function generateRegression(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		if (count >= cap) return;
		const structure = page.summarized;
		if (!structure?.interactiveCount) continue;
		push({
			title: `Structure regression: ${structure.interactiveCount} interactive elements remain on ${shortUrl(page.url)}`,
			module: null,
			targetPage: page.url,
			selector: page.elements?.[0]?.selector ?? '(page)',
			preconditions: ['The application is reachable at the recorded URL.'],
			steps: [
				`Navigate to ${page.url}`,
				'Wait for the page to finish loading',
				`Verify the DOM still contains ${structure.interactiveCount} interactive elements`,
			],
			testData: null,
			expected: {
				text: `The page exposes ${structure.interactiveCount} interactive elements as recorded in the inspection snapshot. Element counts are snapshot facts, not a business requirement — a legitimate UI change requires updating this case.`,
				source: 'observed',
				evidenceRefs: [page.inspectionId].filter(Boolean),
			},
			priority: 'medium',
			category: 'regression',
			generationSource: 'dom',
			assumptionNotes: ['Snapshot-based count; treat diffs as candidates for review, not automatic failures.'],
			riskHint: 'low',
		});
		count++;
	}
	for (const finding of context.findings ?? []) {
		if (count >= cap) return;
		if (!['critical', 'high'].includes(String(finding?.severity ?? '').toLowerCase())) continue;
		const pages = context.pages;
		const page = pages.find(p => p.elements?.some(el => el.selector === finding.selector)) ?? pages[0];
		push({
			title: `Verify fix for: ${finding.title}`,
			module: null,
			targetPage: page?.url ?? null,
			selector: finding.selector ?? page?.elements?.[0]?.selector ?? '(page)',
			preconditions: ['The reported defect has been addressed.'],
			steps: [
				`Navigate to ${page?.url ?? 'the recorded page'}`,
				finding.selector ? `Exercise the element at ${finding.selector}` : 'Exercise the affected functionality',
				'Observe the previously reported behavior',
			],
			testData: null,
			expected: {
				text: `The previously reported behavior ("${String(finding.title).slice(0, 200)}") no longer occurs.`,
				source: 'observed',
				evidenceRefs: [],
			},
			priority: String(finding.severity).toLowerCase() === 'critical' ? 'critical' : 'high',
			category: 'regression',
			generationSource: 'interaction-evidence',
			assumptionNotes: ['The expected result mirrors the reported finding; confirm the fix behavior with a reviewer.'],
			riskHint: 'review',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// K · Safari-compat — ONLY when the evidence carries real WebKit/Safari engine
// facts (engine id, WebKit browser name, or recorded cross-engine runtime
// diagnostics). A page inspected only on Chromium gets NO safari-compat draft:
// that would be fabricating a Safari-relevant difference. Every draft stamps
// browserScope with the real engine id from the evidence.
// ---------------------------------------------------------------------------
function generateSafariCompat(context, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		if (count >= cap) return;
		const engineId = engineScopeOf(page);
		if (!engineId) continue;
		const engineLabel = engineId === 'webkit' ? 'Safari/WebKit' : engineId;
		const interactiveCount = page.summarized?.interactiveCount ?? page.elements?.length ?? 0;
		push({
			title: `Controls behave consistently under ${engineLabel} on ${shortUrl(page.url)}`,
			module: null,
			targetPage: page.url,
			selector: page.elements?.[0]?.selector ?? '(page)',
			preconditions: [`The page ${shortUrl(page.url)} is inspected in a ${engineLabel} engine session as evidenced.`],
			steps: [
				`Navigate to ${page.url} in ${engineLabel}`,
				'Wait for the page to settle',
				'Exercise the interactive controls recorded by the inspection',
				'Compare the behavior against the other engine runs recorded for the same page, where present',
			],
			testData: null,
			expected: {
				text: `The inspection recorded ${interactiveCount} interactive element(s) in a ${engineLabel} session. The expectation is that the recorded controls remain present and usable in ${engineLabel}; engine-specific behavioral differences are only asserted where the evidence records them — otherwise the cross-engine outcome is not evidenced.`,
				source: 'observed',
				evidenceRefs: evidenceFor(page, null),
			},
			priority: 'medium',
			category: 'safari-compat',
			browserScope: engineId,
			generationSource: 'dom',
			assumptionNotes: [
				`Browser scope "${engineId}" is taken from the recorded engine facts for this page; cross-engine equivalence beyond the recorded evidence is not asserted.`,
			],
			riskHint: 'low',
		});
		count++;
	}
}

/** Real engine id for a page's context, or null — never guessed. Accepts
 *  the S2 context shapes (engineId, metadata.browser, metadata.engine) and
 *  falls back to a WebKit browser-name match only. */
function engineScopeOf(page) {
	const direct = page.engineId ?? page.browserScope;
	if (direct) {
		const normalized = String(direct).trim().toLowerCase();
		if (['chromium', 'firefox', 'webkit'].includes(normalized)) return normalized;
	}
	const browser = String(page.metadata?.browser ?? page.browser ?? '').trim().toLowerCase();
	if (!browser) return null;
	if (browser.includes('webkit') || browser.includes('safari')) return 'webkit';
	if (browser.includes('firefox') || browser.includes('gecko')) return 'firefox';
	if (browser.includes('chrom')) return 'chromium';
	return null;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function describeElement(element) {
	const role = element.role ? String(element.role) : null;
	const name = element.accessibleName ? `"${String(element.accessibleName).slice(0, 40)}"` : null;
	const type = element.type && element.type !== element.tag ? String(element.type) : null;
	return [name, type ?? element.tag, role && role !== element.tag ? `(${role})` : null].filter(Boolean).join(' ').trim() || 'control';
}

function actionForElement(element) {
	const tag = String(element.tag ?? '').toLowerCase();
	if (tag === 'input' || tag === 'textarea') return `Enter a value into ${element.selector}`;
	if (tag === 'select') return `Select an option in ${element.selector}`;
	if (tag === 'a') return `Click the link ${element.selector}`;
	return `Click ${element.selector}`;
}

function interactionVerb(element) {
	const tag = String(element.tag ?? '').toLowerCase();
	if (tag === 'input' || tag === 'textarea') return 'text entry';
	if (tag === 'select') return 'selection';
	return 'activation';
}

function evidenceFor(page, element) {
	const refs = [page.inspectionId, element?.fingerprint].filter(Boolean);
	return refs;
}

function shortUrl(url) {
	const value = String(url ?? '');
	if (!value) return '(page)';
	try {
		const parsed = new URL(value);
		return `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`.slice(0, 60);
	} catch {
		return value.slice(0, 60);
	}
}

function shortWcag(finding) {
	const wcag = Array.isArray(finding?.wcag) && finding.wcag.length ? finding.wcag.join(' ') : null;
	return wcag ? `WCAG ${wcag}` : 'a11y scan';
}

function sameUrl(a, b) {
	return String(a ?? '').replace(/\/+$/, '') === String(b ?? '').replace(/\/+$/, '');
}

/** Drafts → generation-key-stamped records (key converges across retries). */
export function stampDrafts(drafts, { projectId, method = 'evidence generation', path = 'evidence' } = {}) {
	const generatedAt = new Date().toISOString();
	return drafts.map(draft => ({
		...draft,
		generation: {
			key: generationKey({
				projectId,
				page: draft.targetPage ?? '',
				category: draft.category,
				fingerprint: [draft.elementId ?? null, draft.browserScope ?? null].filter(Boolean).join(':') || null,
				objective: draft.title,
			}),
			method,
			path,
			generatedAt,
			generatorsVersion: GENERATORS_VERSION,
			promptVersion: null,
			model: null,
			scope: null,
		},
	}));
}

// Re-export for consumers that classify risk hints from text.
export { RISK_HINTS };
