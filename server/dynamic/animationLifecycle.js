/**
 * Animation lifecycle derivation (Phase 8.4).
 *
 * Union of sources (CDP events, WAAPI polls, CSS declarations, completion
 * listeners) → lifecycle records with honest never-started / indefinite
 * classification. NEVER modifies app animations — derivation is pure.
 */

export const ANIMATION_LIFECYCLE = Object.freeze([
	'started',
	'running',
	'finished',
	'canceled',
	'running-indefinitely',
	'never-started',
	'canceled-by-app',
]);

export const DEFAULT_ANIMATION_LIMITS = Object.freeze({
	/** Window within which a declared-but-never-running animation is flagged. */
	neverStartedTimeoutMs: 10_000,
	/** Max animation records retained per monitor cycle. */
	maxAnimationRecords: 2000,
});

/**
 * Builds a lifecycle record from a WAAPI poll entry.
 */
export function fromWaapiAnimation(pollEntry, { timestamp = Date.now(), runId = null, testStepId = null, pageUrl = null } = {}) {
	if (!pollEntry) return null;
	const timing = pollEntry.timing ?? {};
	const indefinite = (typeof timing.iterations === 'number' && !Number.isFinite(timing.iterations)) || (typeof timing.iterations === 'string' && String(timing.iterations) === 'Infinity');
	const state = pollEntry.playState === 'finished' ? 'finished'
		: pollEntry.playState === 'idle' ? 'idle'
		: indefinite ? 'running-indefinitely'
		: 'running';
	return {
		animationId: pollEntry.id ? `waapi:${pollEntry.id}` : `waapi:${pollEntry.target?.fingerprint ?? 'unknown'}:${pollEntry.currentTime ?? timestamp}`,
		animationType: pollEntry.type ?? 'waapi',
		animationState: state,
		playState: pollEntry.playState ?? null,
		targetFingerprint: pollEntry.target?.fingerprint ?? null,
		target: pollEntry.target ?? null,
		timing: {
			duration: timing.duration ?? null,
			delay: timing.delay ?? null,
			iterations: timing.iterations ?? null,
			easing: timing.easing ?? null,
			fill: timing.fill ?? null,
			direction: timing.direction ?? null,
			endTime: timing.endTime ?? null,
			progress: timing.progress ?? null,
			currentIteration: timing.currentIteration ?? null,
		},
		keyframeProperties: pollEntry.keyframeProperties ?? null,
		currentTime: pollEntry.currentTime ?? null,
		startTime: pollEntry.startTime ?? null,
		playbackRate: pollEntry.playbackRate ?? null,
		source: 'waapi',
		observedAt: timestamp,
		runId,
		testStepId,
		pageUrl,
	};
}

/**
 * Builds a lifecycle record from a CDP Animation.* event payload.
 * CDP payloads: { id, name, pausedState, source: { backendNodeId, ... }, ... }
 * Element mapping is resolved by the caller (monitor) — the record keeps the
 * raw CDP id and any resolved fingerprint.
 */
export function fromCdpEvent(event, { resolvedTarget = null, runId = null, testStepId = null, pageUrl = null, timestamp = Date.now() } = {}) {
	if (!event || !event.id) return null;
	const source = event.source ?? {};
	return {
		animationId: `cdp:${event.id}`,
		animationType: 'cdp',
		animationState: event.type ?? null, // animationStarted/animationUpdated/animationCanceled
		animationName: event.name ?? null,
		targetFingerprint: resolvedTarget?.fingerprint ?? null,
		target: resolvedTarget ?? null,
		timing: {
			duration: source.duration ?? null,
			delay: source.delay ?? null,
			iterations: typeof source.iterations === 'number' && !Number.isFinite(source.iterations) ? 'Infinity' : source.iterations ?? null,
			easing: source.easing ?? null,
			fillMode: source.fillMode ?? null,
			direction: source.direction ?? null,
			backendNodeId: source.backendNodeId ?? null,
		},
		source: 'cdp',
		observedAt: timestamp,
		runId,
		testStepId,
		pageUrl,
	};
}

/**
 * Builds a record from a completion-listener entry (transitionend /
 * animationend / animationcancel from __qaseAnimWatch.read()).
 */
export function fromCompletionEvent(entry, { runId = null, testStepId = null, pageUrl = null } = {}) {
	if (!entry) return null;
	// #24955: run/start/cancel events are honest "observed running" evidence.
	// transitionrun/transitionstart fire when a transition actually begins;
	// recording them here exempts the element from never-started (a canceled
	// transition started — that is NOT a declared-never-runs defect).
	const kindMap = {
		transitionend: 'finished',
		animationend: 'finished',
		animationcancel: 'canceled-by-app',
		transitionrun: 'started',
		transitionstart: 'started',
		transitioncancel: 'canceled-by-app',
		animationstart: 'started',
	};
	return {
		animationId: `${entry.kind}:${entry.target?.fingerprint ?? 'unknown'}:${entry.propertyName ?? entry.animationName ?? ''}`,
		animationType: String(entry.kind ?? '').startsWith('transition') ? 'css-transition' : 'css-animation',
		animationState: kindMap[entry.kind] ?? null,
		animationName: entry.animationName ?? null,
		propertyName: entry.propertyName ?? null,
		targetFingerprint: entry.target?.fingerprint ?? null,
		target: entry.target ?? null,
		source: 'completion-listener',
		observedAt: entry.timestamp ?? null,
		runId,
		testStepId,
		pageUrl,
	};
}

/**
 * Never-started detection: a CSS-declared animation on a VISIBLE element that
 * was never observed running (no CDP start, no WAAPI entry, no completion)
 * within the timeout → 'never-started' observation (classification decides
 * defect vs environment; the record is honest either way).
 */
export function detectNeverStarted({ declared, observed, timeoutMs = DEFAULT_ANIMATION_LIMITS.neverStartedTimeoutMs, now = Date.now(), declaredAt = null } = {}) {
	if (!Array.isArray(declared) || !declared.length) return [];
	const observedFingerprints = new Set(
		(Array.isArray(observed) ? observed : [])
			.map(r => r.targetFingerprint)
			.filter(Boolean),
	);
	const out = [];
	for (const node of declared) {
		if (!node?.fingerprint) continue;
		if (observedFingerprints.has(node.fingerprint)) continue;
		const hasAnimation = node.animationName && node.animationName !== 'none';
		const hasTransition = node.transitionProperty && node.transitionProperty !== 'none';
		if (!hasAnimation && !hasTransition) continue;
		const declaredAtTs = declaredAt ?? now;
		if (now - declaredAtTs < timeoutMs) continue; // still inside the grace window
		out.push({
			animationId: `never:${node.fingerprint}:${node.animationName ?? node.transitionProperty}`,
			animationType: hasAnimation ? 'css-animation' : 'css-transition',
			animationState: 'never-started',
			animationName: node.animationName ?? null,
			propertyName: node.transitionProperty ?? null,
			targetFingerprint: node.fingerprint,
			target: node,
			declared: node.declared ?? null,
			source: 'css-declared',
			observedAt: now,
			runId: null,
			testStepId: null,
			pageUrl: null,
			reason: `Declared ${hasAnimation ? `animation '${node.animationName}'` : `transition '${node.transitionProperty}'`} not observed running within ${timeoutMs}ms while the element exists.`,
		});
	}
	return out;
}

/**
 * Merges per-source records into one timeline per animation id: last state
 * wins; infinite animations → running-indefinitely. Pure.
 */
export function mergeAnimationRecords(records) {
	if (!Array.isArray(records) || !records.length) return [];
	const byId = new Map();
	for (const record of records) {
		if (!record?.animationId) continue;
		const existing = byId.get(record.animationId);
		if (!existing || (record.observedAt ?? 0) >= (existing.observedAt ?? 0)) {
			byId.set(record.animationId, { ...existing, ...record });
		}
	}
	return [...byId.values()];
}

/**
 * Full lifecycle derivation over the union. Returns { records, summary }.
 */
export function deriveAnimationLifecycle({ waapiPolls = [], cdpEvents = [], completionEvents = [], declaredNodes = [], limits = {}, context = {} } = {}) {
	const effective = { ...DEFAULT_ANIMATION_LIMITS, ...limits };
	const records = [];
	for (const poll of waapiPolls) {
		if (!poll?.supported) continue;
		for (const animation of poll.animations ?? []) {
			const record = fromWaapiAnimation(animation, context);
			if (record) records.push(record);
		}
	}
	for (const event of cdpEvents) {
		const record = fromCdpEvent(event, { ...context, resolvedTarget: event.resolvedTarget ?? null });
		if (record) records.push(record);
	}
	for (const entry of completionEvents) {
		const record = fromCompletionEvent(entry, context);
		if (record) records.push(record);
	}
	const neverStarted = detectNeverStarted({
		declared: declaredNodes,
		observed: records,
		timeoutMs: effective.neverStartedTimeoutMs,
		declaredAt: context.declaredAt ?? null,
	});
	const merged = mergeAnimationRecords(records);
	const summary = {
		animationRecords: merged.length,
		waapiSources: waapiPolls.filter(p => p?.supported).length,
		cdpEvents: cdpEvents.length,
		completionEvents: completionEvents.length,
		neverStarted: neverStarted.length,
		runningIndefinitely: merged.filter(r => r.animationState === 'running-indefinitely').length,
	};
	if (merged.length > effective.maxAnimationRecords) summary.dropped = merged.length - effective.maxAnimationRecords;
	return { records: merged.slice(0, effective.maxAnimationRecords), neverStarted, summary };
}
