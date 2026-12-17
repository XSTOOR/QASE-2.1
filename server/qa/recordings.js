/**
 * DAE F7 (#24626): recording store & intelligent replay.
 *
 * Deterministic, DOM-fingerprint-driven replay of recorded interactions:
 *   - capture: structured interaction steps (url, action, selector, synthetic
 *     inputs, expected outcome) + element fingerprints captured live.
 *   - validate: compare current DOM fingerprints vs recorded; verdict
 *     valid / minor / major — purely deterministic, zero LLM.
 *   - minor: ranked selector recovery (same fingerprint > nearby text >
 *     role+name > structural path), repairs ONLY affected steps, every
 *     repair records a reason.
 *   - major: a new plan is required; approval is requested through the
 *     existing pendingQuestion flow by the caller; the repaired/new capture
 *     is stored as a NEW VERSION (earlier versions are never overwritten —
 *     the repository enforces this).
 *
 * Replay executes against a real Playwright page; nothing here simulates a
 * browser. Write actions (fill/press/select) are gated on allowWrites (the
 * engine's contract). Recorded `expected` outcomes are verified when
 * machine-verifiable (URL expectations); free-text expectations are honestly
 * reported as unverified, never silently passed.
 */
import { randomUUID } from 'node:crypto';

export const STEP_ACTIONS = Object.freeze(['navigate', 'click', 'fill', 'select', 'check', 'hover', 'press']);

/** One recorded interaction step (immutable once captured). */
export function recordingStep({ url, action, selector, fingerprint = null, input = null, expected = null }) {
	if (!url || !STEP_ACTIONS.includes(action)) throw new Error(`invalid step: url and action (${STEP_ACTIONS.join('|')}) required`);
	if ((action !== 'navigate') && !selector) throw new Error(`step ${action} requires a selector`);
	// Synthetic-input policy: only simple strings, bounded, never secrets.
	if (input != null && (typeof input !== 'string' || input.length > 200)) throw new Error('step input must be a bounded synthetic string');
	return Object.freeze({ url, action, selector: String(selector), fingerprint: fingerprint ? String(fingerprint) : null, input, expected });
}

/** Validate a steps array for storage (shape, no write leakage). */
export function validateSteps(steps) {
	if (!Array.isArray(steps) || steps.length === 0) return { ok: false, error: 'steps must be a non-empty array' };
	for (const step of steps) {
		if (!step || typeof step !== 'object') return { ok: false, error: 'each step must be an object' };
		if (!STEP_ACTIONS.includes(step.action)) return { ok: false, error: `unknown action: ${String(step.action)}` };
		if (!step.url) return { ok: false, error: 'each step needs a url' };
		if (step.action !== 'navigate' && !step.selector) return { ok: false, error: `${step.action} step needs a selector` };
		if (step.input != null && (typeof step.input !== 'string' || step.input.length > 200)) return { ok: false, error: 'synthetic inputs are bounded strings only' };
	}
	return { ok: true, error: null };
}

/**
 * Deterministic validity verdict: current live elements vs recorded steps.
 *
 * @param {Array} recordedSteps — steps with fingerprints captured at record time.
 * @param {Map} liveByFingerprint — Map(fingerprint → live element descriptor
 *   { css, tag, text, role, name, path }) from a fresh DOM inspection.
 * @returns verdict: 'valid' | 'minor' | 'major', with per-step reasons.
 */
export function assessReplay({ recordedSteps, liveByFingerprint }) {
	const repairs = [];
	let missing = 0;
	for (const [index, step] of recordedSteps.entries()) {
		if (step.action === 'navigate') { repairs.push(null); continue; }
		if (!step.fingerprint) { repairs.push({ step: index, kind: 'no_fingerprint', reason: 'step has no recorded fingerprint; selector validated directly at replay' }); continue; }
		const live = liveByFingerprint?.get(step.fingerprint);
		if (live) { repairs.push(null); continue; }
		// Fingerprint changed: try deterministic selector recovery.
		const recovered = recoverSelector(step, liveByFingerprint);
		if (recovered) { repairs.push({ step: index, kind: 'selector_recovered', reason: `fingerprint ${step.fingerprint} changed; recovered via ${recovered.via}`, selector: recovered.css }); continue; }
		missing++;
		repairs.push({ step: index, kind: 'unrecoverable', reason: `fingerprint ${step.fingerprint} no longer resolves and no deterministic alternative matched` });
	}
	const verdict = missing === 0 ? (repairs.some(Boolean) ? 'minor' : 'valid') : 'major';
	return { verdict, repairs, unrecoverable: missing };
}

/**
 * Ranked deterministic selector recovery (domCaseReplay-style alternatives):
 *   1. same tag + same visible text (nearby text match)
 *   2. same tag + same role/name (accessible-name match)
 *   3. same tag + same structural path
 * Hints come from the RECORDED FINGERPRINT (this module's own
 * `tag|id|classes|text` convention — nearest existing relative is
 * layout/defects.js's `tag|id|classes`; the dom/snapshot.js composite uses a
 * different scheme and is NOT used here) plus the recorded selector; we never
 * guess blindly and never use an LLM.
 */
export function recoverSelector(step, liveByFingerprint) {
	const recorded = parseRecordedHints(step);
	if (!recorded?.tag) return null;
	const candidates = [...(liveByFingerprint?.values() ?? [])];
	// Rank 1: same tag + same text
	if (recorded.text) {
		const byText = candidates.find(live => live.tag === recorded.tag && sameText(live.text, recorded.text));
		if (byText) return { css: byText.css, via: 'text match' };
	}
	// Rank 2: same tag + accessible name (the capture folds aria-label into
	// the fingerprint text; live name/text are both acceptable carriers)
	if (recorded.text) {
		const byName = candidates.find(live => live.tag === recorded.tag && (sameText(live.name, recorded.text) || sameText(live.role, recorded.text)));
		if (byName) return { css: byName.css, via: 'role+name match' };
	}
	// Rank 3: same tag + same structural path (from the recorded selector)
	const byPath = candidates.find(live => live.tag === recorded.tag && live.path && recorded.path && live.path === recorded.path);
	if (byPath) return { css: byPath.css, via: 'structural path match' };
	return null;
}

const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().slice(0, 80) === b.trim().slice(0, 80);

/**
 * Hints from the recorded step: fingerprint (tag|id|classes|text) and
 * selector. Fingerprint parsing is bounded and best-effort — a malformed
 * fingerprint yields no text hint, never a guess.
 */
export function parseRecordedHints(step) {
	const selector = typeof step.selector === 'string' ? step.selector : null;
	const tag = /^([a-z][a-z0-9-]*)/i.exec(selector ?? '')?.[1]?.toLowerCase() ?? null;
	let text = null, name = null, role = null;
	if (typeof step.fingerprint === 'string' && step.fingerprint.includes('|')) {
		const [fpTag, , , fpText] = step.fingerprint.split('|');
		if (!tag && fpTag) tag = fpTag.toLowerCase();
		// aria-label/placeholder were folded into the fingerprint text at
		// capture time; use it as the primary text hint.
		text = fpText || null;
	}
	return { tag, text, role, name, path: selector && selector.length > 4 ? selector : null, raw: selector };
}

/**
 * Replay a recording's steps against a live page. Deterministic navigation +
 * interaction; write actions only when allowWrites. Returns per-step
 * outcomes plus a fresh capture of evidence refs (caller saves artifacts).
 */
export async function replaySteps({ page, steps, allowWrites = false, saveArtifact = async () => null }) {
	const outcomes = [];
	const evidence = [];
	for (const [index, step] of steps.entries()) {
		const outcome = { step: index, action: step.action, status: 'passed', detail: '' };
		try {
			if (step.action === 'navigate') {
				await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
				outcome.detail = `navigated to ${step.url}`;
			} else if (step.action === 'click' || step.action === 'check' || step.action === 'hover') {
				{
					const locator = page.locator(step.selector).first();
					if (step.action === 'hover') await locator.hover({ timeout: 5000 });
					else if (step.action === 'check') await locator.check({ timeout: 5000 });
					else await locator.click({ timeout: 5000 });
					outcome.detail = `${step.action} on ${step.selector}`;
				}
			} else if (step.action === 'fill' || step.action === 'press') {
				if (!allowWrites && looksWrite(step)) { outcome.status = 'blocked'; outcome.detail = 'write action not permitted without allowWrites'; }
				else {
					const locator = page.locator(step.selector).first();
					if (step.action === 'fill') { await locator.fill(step.input ?? '', { timeout: 5000 }); }
					else await locator.press(step.input ?? 'Enter', { timeout: 5000 });
					outcome.detail = `${step.action} on ${step.selector}`;
				}
			} else if (step.action === 'select') {
				// selectOption mutates form state client-side (no network
				// request the engine's write gate could see) — gate it here
				// like fill/press for a consistent write policy.
				if (!allowWrites) { outcome.status = 'blocked'; outcome.detail = 'write action not permitted without allowWrites'; }
				else {
					const locator = page.locator(step.selector).first();
					await locator.selectOption(step.input, { timeout: 5000 }).catch(async () => { await locator.selectOption({ index: 0 }, { timeout: 5000 }); });
					outcome.detail = `select on ${step.selector}`;
				}
			}
			const artifactId = await saveArtifact(page, index);
			if (artifactId) evidence.push({ step: index, artifactId });
			// Verify the recorded expected outcome, when present. The `expected`
			// field is a bounded description; we check the two machine-verifiable
			// forms — a URL/substring the page should now contain (navigation
			// outcome) and free-text expectations are honestly reported as
			// unverified rather than silently passing.
			if (typeof step.expected === 'string' && step.expected.trim() !== '') {
				const expectation = step.expected.trim().slice(0, 200);
				if (/^https?:\/\//i.test(expectation)) {
					const current = page.url();
					const matches = current.startsWith(expectation) || current.includes(expectation);
					if (!matches && outcome.status === 'passed') { outcome.status = 'failed'; outcome.detail = `expected URL containing "${expectation}", ended at "${current}"`; }
					else if (matches) outcome.detail += `; expected outcome matched (${expectation})`;
				} else if (outcome.status === 'passed') {
					outcome.expectedVerified = false;
					outcome.expectedNote = `non-URL expectation not machine-verifiable: "${expectation}"`;
				}
			}
		} catch (error) {
			outcome.status = 'failed';
			outcome.detail = String(error.message).split('\n')[0].slice(0, 200);
		}
		outcomes.push(outcome);
	}
	const status = outcomes.some(o => o.status === 'failed') ? 'failed'
		: outcomes.some(o => o.status === 'blocked') ? 'blocked' : 'passed';
	return { outcomes, evidence, status };
}

// Write policy: fill/press (text entry) and select (client-side form-state
// mutation) change state directly; the engine's network-level write gate
// blocks unauthorized submissions at request time, so the replay layer gates
// direct mutations here. Clicks/hovers/checks are allowed — submissions they
// trigger are caught by the network-level gate.
const looksWrite = (step) => step.action === 'fill' || step.action === 'press';

/**
 * Full replay workflow against a repository-backed recording:
 * assess → replay (valid/minor) or request approval (major) → persist.
 * The repository's versioning makes the capture immutable; status and
 * execution rows are the only mutations.
 */
export async function replayRecording({ recording, repository, page, allowWrites = false, saveArtifact = async () => null, onApprovalRequired = null }) {
	if (!recording?.steps?.length) return { verdict: 'major', status: 'inconclusive', reason: 'recording has no steps' };
	const steps = recording.steps;
	// Navigate to the first step's URL, then inspect the live DOM.
	const first = steps[0];
	await page.goto(first.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
	const liveByFingerprint = await collectLiveElements(page);
	const assessment = assessReplay({ recordedSteps: steps, liveByFingerprint });
	const execution = await repository.recordExecution({
		recordingId: recording.id,
		verdict: assessment.verdict,
		status: 'in_progress',
		stepRepairs: assessment.repairs.filter(Boolean),
		approvalRequested: assessment.verdict === 'major'
	});
	if (assessment.verdict === 'major') {
		const reason = `${assessment.unrecoverable} step(s) no longer resolve deterministically; a new capture is required.`;
		if (onApprovalRequired) await onApprovalRequired({ recording, execution, reason }).catch(() => {});
		await repository.updateExecution?.(execution.id, { status: 'inconclusive', detail: reason, finished: true });
		return { verdict: 'major', status: 'inconclusive', reason, executionId: execution.id };
	}
	// valid / minor: replay with repaired selectors applied.
	const effectiveSteps = steps.map((step, index) => {
		const repair = assessment.repairs[index];
		return repair?.selector ? { ...step, selector: repair.selector } : step;
	});
	const result = await replaySteps({ page, steps: effectiveSteps, allowWrites, saveArtifact });
	await repository.updateRecordingStatus({ id: recording.id, status: result.status, lastExecutionId: execution.id });
	// finish the execution row (status-only mutation; repairs already stored)
	await repository.updateExecution?.(execution.id, { status: result.status, detail: `${result.outcomes.filter(o => o.status === 'passed').length}/${result.outcomes.length} steps passed`, evidenceRefs: result.evidence, finished: true });
	return { verdict: assessment.verdict, status: result.status, outcomes: result.outcomes, evidence: result.evidence, executionId: execution.id, repairs: assessment.repairs.filter(Boolean) };
}

/** Deterministic live-element index: fingerprint → descriptor. */
export async function collectLiveElements(page) {
	const elements = await page.evaluate(() => {
		const visible = el => {
			const rect = el.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		};
		const text = el => (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80);
		const path = el => {
			const parts = [];
			let node = el;
			while (node && node !== document.body && parts.length < 6) {
				const parent = node.parentElement;
				const index = parent ? [...parent.children].indexOf(node) + 1 : 1;
				parts.unshift(`${node.localName}:nth-of-type(${index})`);
				node = parent;
			}
			return parts.join(' > ');
		};
		const attrs = el => {
			const id = el.id ? `#${CSS.escape(el.id)}` : '';
			const classes = [...el.classList].slice(0, 3).map(c => `.${CSS.escape(c)}`).join('');
			return `${el.localName}${id}${classes}`;
		};
		const out = [];
		for (const el of document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="tab"]')) {
			if (!visible(el)) continue;
			const fingerprint = `${el.localName}|${el.id || ''}|${[...el.classList].join('.')}|${text(el)}`;
			out.push({ fingerprint, css: attrs(el), tag: el.localName, text: text(el), role: el.getAttribute('role'), name: el.getAttribute('aria-label'), path: path(el) });
		}
		return out;
	}).catch(() => []);
	return new Map(elements.map(element => [element.fingerprint, element]));
}
