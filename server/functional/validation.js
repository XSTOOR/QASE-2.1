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
	// Phase 08 A (#22634): frame-resident target whose frame is gone → blocked
	// with the reason, never a main-page mis-target verdict.
	if (execution?.blocked) {
		record.status = 'blocked';
		record.errorDetails = execution.blocked;
		record.actual = 'blocked before dispatch (frame context unavailable)';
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
	record.actual = actualOf(observation, execution, record.status);
	return record;
}

function judge(expectation, observation, execution) {
	switch (expectation.kind) {
		case 'state': {
			if (expectation.state === 'enabled' || expectation.state === 'disabled') {
				// Phase 08 A (#22634): read the real after-state from the
				// element channel (the state-only verbs still set the
				// top-level elementState stub for observation scenarios).
				const enabled = execution?.after?.elementState?.enabled ?? execution?.elementState?.enabled;
				if (enabled === undefined) return 'inconclusive';
				return enabled === (expectation.state === 'enabled') ? 'passed' : 'failed';
			}
			if (expectation.state === 'focusable') {
				if (observation.channels.focus?.changed) return 'passed';
				if (observation.channels.focus) return 'failed';
				return execution?.elementState?.focusable !== false ? 'passed' : 'failed';
			}
			if (expectation.state === 'toggles') {
				// Real toggle signal: checked (checkbox/radio) or value state
				// changed between the before/after element snapshots.
				const checkedChannel = observation.channels.selection;
				if (checkedChannel?.changed) return 'passed';
				const stateChannel = observation.channels.state;
				if (stateChannel?.changed) return 'passed';
				if (checkedChannel || stateChannel) return 'failed';
				return observation.channels.ariaState?.changed ? 'passed' : 'failed';
			}
			const stateChannel = observation.channels.state;
			if (stateChannel?.changed) return 'passed';
			if (stateChannel) return 'failed';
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
			// Phase 08 A (#22634): judge from the real value channel (before →
			// after element state), not a dead top-level stub.
			const valueChannel = observation.channels.value;
			if (valueChannel?.changed !== undefined) {
				const accepted = expectation.accepted !== false;
				// For fill verbs the "value" is the accepted input; non-change
				// on a fill means the input was rejected or lost.
				return (valueChannel.changed && String(valueChannel.to ?? '') !== '') === accepted ? 'passed' : 'failed';
			}
			const value = execution?.elementState?.value;
			if (value === undefined) return 'inconclusive';
			const accepted = expectation.accepted !== false;
			const nonEmpty = String(value ?? '').length > 0;
			return nonEmpty === accepted ? 'passed' : 'failed';
		}
		case 'selection': {
			if (expectation.exclusive) {
				// Radio-group exclusivity: the checked channel changed for
				// this element — honest inconclusive when unobserved.
				const selectionChannel = observation.channels.selection;
				if (selectionChannel?.changed) return 'passed';
				if (selectionChannel) return 'failed';
				return 'inconclusive';
			}
			if (expectation.changed) {
				const selectionChannel = observation.channels.selection;
				if (selectionChannel?.changed !== undefined) return selectionChannel.changed ? 'passed' : 'failed';
				const state = execution?.elementState ?? {};
				if (state.selected !== undefined && state.initiallySelected !== undefined) {
					return state.selected !== state.initiallySelected ? 'passed' : 'failed';
				}
				return 'inconclusive';
			}
			const selectionChannel = observation.channels.selection;
			if (selectionChannel?.changed !== undefined) return selectionChannel.changed ? 'passed' : 'inconclusive';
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

function actualOf(observation, execution, status) {
	if (execution?.refused) return 'refused before dispatch (destructive/authorization gate)';
	if (execution?.blocked) return 'blocked before dispatch (frame context unavailable)';
	if (!observation.dispatched) return 'interaction did not dispatch';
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
