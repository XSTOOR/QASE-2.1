/**
 * Runs a Full review: starts the three child runs (at most `concurrency` at a
 * time), keeps the parent's view of them current, relays their questions to
 * the parent, shares one sign-in with all of them, and publishes the combined
 * report when every child has finished.
 *
 * The coordinator never runs an engine and never sees a password: a shared
 * account is written straight into each child's vault by `shareAccount`, and
 * a child that asks later is told to use the account already stored.
 *
 * Isolation: a child that fails, is stopped or stays interrupted counts as
 * finished; the others carry on and the report says what did not finish.
 */
import { runWithRequestActor } from '../requestActor.js';
import { TERMINAL_STATUSES, childSummary } from './state.js';
import { buildFullReviewReport } from './report.js';
import { buildFinalBrief, briefText, pointerMessage } from './brief.js';

/** A child stuck in "interrupted" (no resume) this long counts as finished. */
export const INTERRUPTED_GRACE_MS = 5 * 60_000;

export function createFullReviewCoordinator({
	runs, startChild, stopChild, shareAccount, answerChildCredentials, answerChildBrief,
	pollMs = 1500, now = () => Date.now(), log = () => {}
}) {
	const watched = new Map();
	const load = id => (runs.getAny ?? runs.get).call(runs, id);

	function asOwner(parent, work) {
		return runWithRequestActor(parent.ownerUserId ? { actorUserId: parent.ownerUserId } : undefined, work);
	}

	function schedule(parentId, delay = pollMs) {
		const entry = watched.get(parentId);
		if (!entry || entry.timer) return;
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			void tickById(parentId).finally(() => { if (watched.has(parentId)) schedule(parentId); });
		}, delay);
		entry.timer.unref?.();
	}

	async function tickById(parentId) {
		const entry = watched.get(parentId);
		if (!entry || entry.busy) return;
		entry.busy = true;
		try {
			const parent = await load(parentId);
			if (!parent || parent.mode !== 'full') { watched.delete(parentId); return; }
			await asOwner(parent, () => tick(parent));
			if (parent.fullReview?.finalizedAt) unwatch(parentId);
		} catch (error) {
			log('full-review.tick-failed', { runId: parentId, error: String(error?.message ?? error) });
		} finally {
			entry.busy = false;
		}
	}

	/** One pass: refresh children, relay questions, start the next child, finish when all are done. */
	async function tick(parent) {
		const state = parent.fullReview;
		if (!state || state.finalizedAt) return;
		const before = JSON.stringify({ children: state.children, pendingQuestion: parent.pendingQuestion ?? null, signIn: state.signIn });
		const sessions = new Map();
		for (const child of state.children) sessions.set(child.sessionId, await load(child.sessionId));

		// Refresh each child and decide whether it has finished.
		for (const [index, child] of state.children.entries()) {
			const session = sessions.get(child.sessionId);
			const summary = childSummary(child, session);
			if (child.phase === 'running') {
				const status = session?.status;
				if (!session || TERMINAL_STATUSES.has(status)) {
					summary.phase = 'finished';
					summary.endedAt ??= new Date(now()).toISOString();
				} else if (status === 'interrupted') {
					summary.interruptedSince ??= now();
					if (now() - summary.interruptedSince > INTERRUPTED_GRACE_MS) { summary.phase = 'finished'; summary.endedAt = new Date(now()).toISOString(); }
				} else delete summary.interruptedSince;
			}
			state.children[index] = summary;
		}

		// A stop ends every child: running ones are stopped (they publish what they found), waiting ones never start.
		if (state.stopRequested) {
			for (const child of state.children) {
				if (child.phase === 'waiting') { child.phase = 'finished'; child.status = 'idle'; child.detail = 'Not started: the review was stopped.'; }
				else if (child.phase === 'running' && !child.stopSent) { child.stopSent = true; await stopChild(sessions.get(child.sessionId) ?? { id: child.sessionId }).catch(() => undefined); }
			}
		}

		await relayQuestions(parent, sessions);

		// Start the next children, QA first, up to the concurrency limit.
		if (!state.stopRequested) {
			let running = state.children.filter(child => child.phase === 'running').length;
			for (const child of state.children) {
				if (running >= state.concurrency) break;
				if (child.phase !== 'waiting') continue;
				const session = sessions.get(child.sessionId);
				if (!session) { child.phase = 'finished'; child.status = 'missing'; continue; }
				child.phase = 'running';
				child.startedAt = new Date(now()).toISOString();
				running++;
				try { await startChild(session, child); }
				catch (error) {
					child.phase = 'finished';
					child.status = 'error';
					child.detail = `Could not start: ${String(error?.message ?? error).slice(0, 180)}`;
				}
			}
		}

		if (state.children.every(child => child.phase === 'finished')) {
			await finish(parent, sessions);
			return;
		}
		const waiting = parent.pendingQuestion;
		const desired = waiting ? 'awaiting_input' : 'running';
		const detail = waiting ? 'Waiting for your answer' : progressLine(state.children);
		if (parent.status !== desired || parent.statusDetail !== detail) await runs.setStatus(parent, desired, detail);
		const after = JSON.stringify({ children: state.children, pendingQuestion: parent.pendingQuestion ?? null, signIn: state.signIn });
		if (after !== before) await runs.commit(parent, 'full_review.state', { fullReview: state, checkpoint: true });
	}

	/** Answers a child's question from an earlier answer, or shows it on the parent. */
	async function relayQuestions(parent, sessions) {
		const state = parent.fullReview;
		let mirrored;
		for (const child of state.children) {
			const session = sessions.get(child.sessionId);
			const question = session?.pendingQuestion;
			if (!question || child.phase !== 'running' || session.status !== 'awaiting_input') continue;
			// The child may still show a question it was already given an answer to.
			const key = questionKey(question);
			if (child.answeredQuestion === key) continue;
			// A retry ("Signing in didn't work") always goes to the person: the shared account failed.
			const retry = question.kind === 'qa_credentials' && /didn.t work|did not work|failed/i.test(String(question.question ?? ''));
			if (question.kind === 'qa_credentials' && state.signIn.status !== 'none' && !retry) {
				child.answeredQuestion = key;
				await answerChildCredentials(session, state.signIn.status === 'shared' ? { stored: true, loginUrl: state.signIn.loginUrl } : { skip: true });
				continue;
			}
			if (question.kind === 'founder_brief' && typeof state.briefAnswer === 'string') {
				child.answeredQuestion = key;
				await answerChildBrief(session, state.briefAnswer);
				continue;
			}
			mirrored ??= { ...question, fullReview: { childSessionId: child.sessionId, mode: child.mode } };
		}
		const current = parent.pendingQuestion;
		const same = current && mirrored && current.kind === mirrored.kind && current.fullReview?.childSessionId === mirrored.fullReview.childSessionId;
		if (mirrored && !same) {
			parent.pendingQuestion = mirrored;
			await runs.commit(parent, 'question', { question: mirrored });
		} else if (!mirrored && current) {
			parent.pendingQuestion = undefined;
			await runs.commit(parent, 'question', { question: null });
		}
	}

	async function finish(parent, sessions) {
		const state = parent.fullReview;
		const children = state.children.map(child => ({ mode: child.mode, sessionId: child.sessionId, session: sessions.get(child.sessionId), status: child.status }));
		const report = buildFullReviewReport({ parent, children, now: now() });
		report.brief = buildFinalBrief({ parent, report, children });
		state.report = report;
		state.finalizedAt = new Date(report.ts).toISOString();
		parent.pendingQuestion = undefined;
		await runs.commit(parent, 'full_review.state', { fullReview: state, checkpoint: true });
		// The final report, in the review's own chat…
		await runs.addMessage(parent, { role: 'agent', kind: 'full-review-report', text: briefText(report.brief) });
		await runs.setStatus(parent, 'done', report.overallLabel);
		// …and a pointer to it in each part's chat, so whoever opens a part finds the whole picture.
		for (const child of children) {
			if (!child.session) continue;
			await runs.addMessage(child.session, pointerMessage(parent.id, report.brief)).catch(() => undefined);
		}
	}

	function unwatch(parentId) {
		const entry = watched.get(parentId);
		if (entry?.timer) clearTimeout(entry.timer);
		watched.delete(parentId);
	}

	return {
		/** Starts (or re-attaches to) a Full review; safe to call more than once. */
		watch(parent) {
			if (!parent?.id || parent.mode !== 'full' || parent.fullReview?.finalizedAt) return false;
			if (!watched.has(parent.id)) watched.set(parent.id, {});
			schedule(parent.id, 0);
			return true;
		},
		isWatching: parentId => watched.has(parentId),
		/** Runs one pass now (tests, and right after an answer so it reaches the children at once). */
		async tickNow(parentId) {
			if (!watched.has(parentId)) watched.set(parentId, {});
			await tickById(parentId);
		},
		/**
		 * The person shared a test account (or chose to continue without one) on the parent.
		 * The account goes to every child's vault; the coordinator keeps nothing.
		 */
		async answerCredentials(parent, answer) {
			const state = parent.fullReview;
			if (answer?.credentials) {
				for (const child of state.children) {
					const session = await load(child.sessionId);
					if (session && child.phase !== 'finished') await shareAccount(session, answer.credentials);
				}
				state.signIn = { status: 'shared', ...(answer.credentials.loginUrl ? { loginUrl: answer.credentials.loginUrl } : {}) };
				await runs.addMessage(parent, { role: 'user', kind: 'credentials', text: 'Shared a test account securely with all three parts of the review (stored encrypted per run; never sent to the model).' });
			} else {
				state.signIn = { status: 'skipped' };
				await runs.addMessage(parent, { role: 'user', kind: 'answer', text: answer?.text || 'Continue with the public pages only.' });
			}
			parent.pendingQuestion = undefined;
			await runs.commit(parent, 'question', { question: null });
			await runs.commit(parent, 'full_review.state', { fullReview: state, checkpoint: true });
			await this.tickNow(parent.id);
		},
		/** The person answered the Founder brief question on the parent. */
		async answerBrief(parent, text) {
			parent.fullReview.briefAnswer = String(text ?? '').slice(0, 1500);
			parent.pendingQuestion = undefined;
			await runs.addMessage(parent, { role: 'user', kind: 'answer', text: parent.fullReview.briefAnswer || 'Skip' });
			await runs.commit(parent, 'question', { question: null });
			await this.tickNow(parent.id);
		},
		/** Stops every part of the review; each child publishes what it found so far. */
		async stop(parent) {
			parent.fullReview.stopRequested = true;
			await runs.commit(parent, 'full_review.state', { fullReview: parent.fullReview, checkpoint: true });
			await this.tickNow(parent.id);
		},
		dispose() { for (const id of [...watched.keys()]) unwatch(id); }
	};
}

function questionKey(question) {
	return `${question.kind}:${String(question.question ?? '').slice(0, 200)}`;
}

function progressLine(children) {
	const done = children.filter(child => child.phase === 'finished').length;
	const running = children.filter(child => child.phase === 'running').map(child => child.mode === 'qa' ? 'QA' : child.mode === 'sqa' ? 'compliance' : 'Founder');
	return `${done} of ${children.length} parts done${running.length ? ` · running: ${running.join(', ')}` : ''}`;
}
