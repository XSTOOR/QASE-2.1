/**
 * Verdict layer (Phase 7.3): expected vs actual with honest statuses.
 *
 * Passed ONLY when the expected behavior was actually verified through an
 * oracle channel. A no-op click WITH an expectation → failed
 * (non-responsive). A no-op click WITHOUT an expectation → inconclusive
 * (requires validation) — never failed, never passed. Sync failures are
 * their own category (blocked), recorded separately from functional
 * defects. Skipped never counts as passed.
 */
import { observeOutcome } from './oracles.js';

/**
 * validateStep(scenario, execution) → a step record.
 *
 * `execution` is the actor's evidence record plus `channels` (oracle
 * results) and optional `log` events. `scenario` carries the expectation:
 * expected === null ⇒ requiresValidation.
 */
export function validateStep(scenario, execution) {
	const observation = observeOutcome({ dispatched: execution?.dispatched, channels: execution?.channels ?? {} });
	const startedAt = execution?.startedAt ?? Date.now();
	const record = {
		testCaseId: scenario?.testCaseId ?? null,
		testStepId: scenario?.scenarioId ?? null,
		elementId: scenario?.elementId ?? null,
		interactionType: scenario?.interactionType ?? execution?.verb ?? null,
		pageUrl: scenario?.pageUrl ?? null,
		expected: scenario?.expected ?? null,
		expectedSource: scenario?.expectedSource ?? 'observation',
		actual: actualOf(observation, execution),
		status: null,
		durationMs: (execution?.endedAt ?? Date.now()) - startedAt,
		evidence: execution?.evidenceRefs ?? [],
		errorDetails: execution?.error ?? execution?.syncFailure ?? null,
		timestamp: new Date().toISOString(),
		observation,
	};

	if (execution?.refused) {
		record.status = 'blocked';
		record.errorDetails = execution.refused;
		record.actual = 'refused before dispatch (destructive/authorization gate)';
		return record;
	}
	if (execution?.syncFailure && !execution?.dispatched) {
		record.status = 'blocked';
		record.errorDetails = `sync failure: ${execution.syncFailure}${execution.error ? ` (${execution.error})` : ''}`;
		record.actual = 'interaction did not dispatch';
		return record;
	}
	if (!execution?.dispatched) {
		record.status = 'blocked';
		record.actual = 'interaction did not dispatch';
		return record;
	}

	const expectation = scenario?.expected ?? null;
	if (expectation == null) {
		// No expectation: honest inconclusive. Observation recorded, verdict
		// deferred — never a pass, never a functional failure.
		record.status = 'inconclusive';
		record.actual = observation.observableChanged
			? `dispatched; observable change in: ${observation.changedChannels.join(', ')} (no expectation to judge it against)`
			: 'dispatched; no observable change (no expectation to judge it against)';
		return record;
	}

	record.status = judge(expectation, observation, execution);
	record.actual = actualOf(observation, execution, record.status, expectation);
	return record;
}

function judge(expectation, observation, execution) {
	switch (expectation.kind) {
		case 'fragment': {
			const { before, after } = execution;
			if (!before?.url || !after?.url) return 'inconclusive';
			const destination = new URL(expectation.hash, before.url).href;
			if (before.url === destination) return 'inconclusive';
			return after.url === destination ? 'passed' : 'failed';
		}
		case 'dismiss-dialog': {
			if (execution.dialog?.before !== true || typeof execution.dialog.after !== 'boolean') return 'inconclusive';
			return execution.dialog.after ? 'failed' : 'passed';
		}
		case 'label-focus': {
			const focus = execution.labelFocus;
			if (focus?.before !== false || typeof focus.after !== 'boolean') return 'inconclusive';
			return focus.after ? 'passed' : 'failed';
		}
		case 'empty-required-fields': {
			const fields = execution.requiredFields;
			if (!fields?.empty) return 'inconclusive';
			return fields.withMessage === fields.empty ? 'passed' : 'failed';
		}
		case 'native-type-mismatch': {
			const mismatch = execution.elementState?.typeMismatch;
			if (typeof mismatch !== 'boolean') return 'inconclusive';
			return mismatch ? 'passed' : 'failed';
		}
		case 'editability': {
			const state = execution.elementState;
			if (typeof state?.enabled !== 'boolean' || typeof state?.readonly !== 'boolean') return 'inconclusive';
			return state.enabled === expectation.enabled && state.readonly === expectation.readonly ? 'passed' : 'failed';
		}
		case 'disclosure': {
			const { before, after } = execution.disclosure ?? {};
			if (!before || !after) return 'inconclusive';
			if (execution.disclosure.restored === false) return 'inconclusive';
			const consistent = after.expanded === null || after.expanded === String(after.visible);
			return before.visible !== after.visible && consistent ? 'passed' : 'failed';
		}
		case 'state': {
			if (expectation.state === 'enabled' || expectation.state === 'disabled') return execution?.elementState?.enabled === (expectation.state === 'enabled') ? 'passed' : 'failed';
			if (expectation.state === 'focusable') {
				const focused = execution?.elementState?.focusable;
				return typeof focused === 'boolean' ? (focused ? 'passed' : 'failed') : 'inconclusive';
			}
			if (expectation.state === 'toggles') return observation.channels.ariaState?.changed ? 'passed' : 'failed';
			return observation.channels.ariaState?.changed ? 'passed' : 'failed';
		}
		case 'navigation': {
			const nav = observation.channels.navigation;
			if (!nav) return 'inconclusive';
			if (!nav.changed) return 'failed';
			// An expectation of navigation is satisfied by a real URL change;
			// content-update-without-navigation is the content oracle's result.
			return 'passed';
		}
		case 'value': {
			if (typeof execution?.elementState?.accepted === 'boolean') return execution.elementState.accepted === (expectation.accepted !== false) ? 'passed' : 'failed';
			const value = execution?.elementState?.value;
			if (value === undefined) return 'inconclusive';
			const accepted = expectation.accepted !== false;
			const nonEmpty = String(value ?? '').length > 0;
			return nonEmpty === accepted ? 'passed' : 'failed';
		}
		case 'selection': {
			const state = execution?.elementState ?? {};
			if (expectation.exclusive) {
				return state.groupExclusive === true ? 'passed' : 'failed';
			}
			if (expectation.changed) {
				return state.selected !== undefined && state.selected !== state.initiallySelected ? 'passed' : 'failed';
			}
			return observation.channels.ariaState?.changed ? 'passed' : 'inconclusive';
		}
		case 'validation': {
			const validation = execution?.channels?.validation;
			if (!validation) return 'inconclusive';
			return validation.blockedInvalid === true ? 'passed' : 'failed';
		}
		default:
			return 'inconclusive';
	}
}

function actualOf(observation, execution, status, expectation) {
	if (execution?.refused) return 'refused before dispatch (destructive/authorization gate)';
	if (!observation.dispatched) return 'interaction did not dispatch';
	if (expectation?.kind === 'fragment') {
		if (status === 'inconclusive') return 'A new navigation to the link destination could not be verified.';
		return status === 'passed' ? `The link reached ${expectation.hash} on the same page.` : `The link did not reach ${expectation.hash} on the same page.`;
	}
	if (expectation?.kind === 'dismiss-dialog') {
		if (status === 'inconclusive') return 'The dialog state could not be verified after dismissal.';
		return status === 'passed' ? 'Clicking the dismiss button closed the open dialog.' : 'The dialog remained visible after clicking the dismiss button.';
	}
	if (expectation?.kind === 'label-focus') {
		if (status === 'inconclusive') return 'A change of focus to the associated field could not be verified.';
		return execution.labelFocus.after ? 'Clicking the label moved focus to its associated field.' : 'The associated field did not receive focus after the label click.';
	}
	if (expectation?.kind === 'empty-required-fields') {
		const fields = execution.requiredFields;
		if (!fields?.empty) return 'No empty required field was available to verify native validation.';
		return `${fields.withMessage} of ${fields.empty} empty required fields reported a missing value and a native validation message.`;
	}
	if (expectation?.kind === 'native-type-mismatch') {
		const mismatch = execution.elementState?.typeMismatch;
		if (typeof mismatch !== 'boolean') return 'Native format validation could not be verified for the supplied value.';
		return mismatch ? 'The browser flagged the synthetic value as a type mismatch.' : 'The browser accepted the synthetic format without a type mismatch.';
	}
	if (expectation?.kind === 'editability' && status !== 'inconclusive') {
		const state = execution.elementState;
		return `The control was ${state.enabled ? 'enabled' : 'disabled'} with readOnly=${state.readonly}.`;
	}
	if (execution?.disclosure) {
		const { before, after } = execution.disclosure;
		if (!before || !after) return 'The controlled region could not be observed before and after the click.';
		const restored = execution.disclosure.restored;
		const closing = restored === true ? ' It closed again.' : restored === false ? ' Closure could not be verified.' : '';
		return `The controlled region went from ${before.visible ? 'visible' : 'hidden'} to ${after.visible ? 'visible' : 'hidden'}${after.expanded === null ? '.' : ' with aria-expanded=' + after.expanded + '.'}${closing}`;
	}
	if (typeof execution?.elementState?.focusable === 'boolean') return execution.elementState.focusable ? 'The target held keyboard focus.' : 'The target did not hold keyboard focus.';
	if (typeof execution?.elementState?.enabled === 'boolean') return execution.elementState.enabled ? 'The control was enabled.' : 'The control was disabled.';
	if (typeof execution?.elementState?.accepted === 'boolean') return execution.elementState.accepted ? 'The field retained the synthetic input and passed its validity check.' : 'The field changed the synthetic input or rejected it as invalid.';
	const channels = observation.changedChannels;
	if (channels.length) return `dispatched; observable change in: ${channels.join(', ')}`;
	return `dispatched; no observable change${status === 'failed' ? ' (non-responsive)' : ''}`;
}

/**
 * No-op (non-responsive) detection, Requirement 10's core distinction:
 * dispatched ≠ observable ≠ functional. Returns null unless the element
 * dispatched with zero observable change.
 */
export function nonResponsive(observation) {
	if (!observation.dispatched) return null;
	if (observation.observableChanged) return null;
	return {
		dispatched: true,
		observableChange: false,
		functionalResult: null,
		note: 'Action dispatched (Playwright call returned) but no channel observed any change: no state, content, navigation, focus or error delta.',
	};
}

/** Summary counts that never fold skipped/blocked/inconclusive into passed. */
export function summarizeSteps(steps = []) {
	const counts = { total: steps.length, passed: 0, failed: 0, blocked: 0, skipped: 0, inconclusive: 0 };
	for (const step of steps) counts[step.status] = (counts[step.status] ?? 0) + 1;
	counts.verifiedDefects = steps.filter(s => s.status === 'failed' && s.observation?.dispatched).length;
	counts.syncFailures = steps.filter(s => s.status === 'blocked' && String(s.errorDetails ?? '').startsWith('sync failure')).length;
	return counts;
}
