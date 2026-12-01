/**
 * Run timing for the header timer. A finished run's time runs from its start
 * to when it completed; a chat message sent afterwards updates the run but
 * does not make it longer.
 */

/** When the run itself finished — not the last update, which a later chat message moves. */
export function runCompletedAtOf(session) {
	const at = session?.runCompletedAt ?? session?.completedAt;
	return Number.isFinite(at) ? at : undefined;
}

/** A finished run's duration: what the sidebar shows, from start to completion. */
export function finishedRunMs(session) {
	if (!session || session.status === 'running' || session.status === 'awaiting_input') return undefined;
	if (Number.isFinite(session.durationSeconds)) return session.durationSeconds * 1000;
	const completed = runCompletedAtOf(session);
	const started = session.runStartedAt ?? session.startedAt;
	return Number.isFinite(completed) && Number.isFinite(started) && completed >= started ? completed - started : undefined;
}

