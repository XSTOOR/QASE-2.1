/**
 * Full review: one run that executes QA, compliance (SQA) and the Founder review
 * on the same product. The parent run owns no engine: it creates the three
 * normal child runs, starts them, relays their questions, and combines their
 * reports. Each child stays an ordinary run that can be opened on its own.
 */

export const FULL_REVIEW_MODES = Object.freeze(['qa', 'sqa', 'founder']);

export const MODE_LABEL = Object.freeze({ qa: 'QA testing', sqa: 'Compliance', founder: 'Founder review' });

/**
 * Parts started side by side by default: all three, so none sits idle. On a small
 * host (Drytis's 4 GB) set QASE_FULL_REVIEW_CONCURRENCY=2: QA's browsers are the heavy part.
 */
export const DEFAULT_CONCURRENCY = 3;

export const MAX_FULL_REVIEW_STATE_BYTES = 1_000_000;

/** Run statuses after which a child does no more work. */
export const TERMINAL_STATUSES = new Set(['done', 'error', 'idle']);

export function fullReviewConcurrency(env = process.env) {
	const value = Math.round(Number(env.QASE_FULL_REVIEW_CONCURRENCY));
	return Number.isFinite(value) && value >= 1 ? Math.min(3, value) : DEFAULT_CONCURRENCY;
}

/** The order children start in: QA first (longest), then compliance, then Founder. */
export function createFullReviewState({ targetUrl, children, concurrency = DEFAULT_CONCURRENCY, now = Date.now() }) {
	return {
		version: 1,
		targetUrl,
		createdAt: new Date(now).toISOString(),
		concurrency,
		children: FULL_REVIEW_MODES.filter(mode => children[mode]).map(mode => ({
			mode, sessionId: children[mode], phase: 'waiting', status: 'waiting', detail: 'Waiting to start'
		})),
		signIn: { status: 'none' },
		report: undefined,
		finalizedAt: undefined
	};
}

/** Restores a stored state (file store or database), dropping anything unexpected. */
export function normalizeFullReviewState(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return createFullReviewState({ targetUrl: undefined, children: {} });
	const children = Array.isArray(value.children) ? value.children.filter(child => child && FULL_REVIEW_MODES.includes(child.mode) && typeof child.sessionId === 'string') : [];
	return {
		version: 1,
		targetUrl: typeof value.targetUrl === 'string' ? value.targetUrl : undefined,
		createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
		concurrency: Number.isInteger(value.concurrency) && value.concurrency >= 1 && value.concurrency <= 3 ? value.concurrency : DEFAULT_CONCURRENCY,
		children: children.map(child => ({ ...child, phase: ['waiting', 'running', 'finished'].includes(child.phase) ? child.phase : 'waiting' })),
		signIn: value.signIn && typeof value.signIn === 'object' ? { status: ['none', 'shared', 'skipped'].includes(value.signIn.status) ? value.signIn.status : 'none', ...(typeof value.signIn.loginUrl === 'string' ? { loginUrl: value.signIn.loginUrl } : {}) } : { status: 'none' },
		report: value.report && typeof value.report === 'object' ? value.report : undefined,
		finalizedAt: typeof value.finalizedAt === 'string' ? value.finalizedAt : undefined,
		...(value.stopRequested === true ? { stopRequested: true } : {})
	};
}

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

/** What the parent shows for one child: status, the engine's own verdict and its finding counts. */
export function childSummary(child, session) {
	if (!session) return { ...child, status: 'missing', detail: 'This part of the review could not be found.' };
	const findings = Array.isArray(session.findings) ? session.findings : [];
	const counts = Object.fromEntries(SEVERITIES.map(severity => [severity, findings.filter(item => item.severity === severity).length]));
	const verdict = childVerdict(child.mode, session);
	const { waitingFor: _previous, ...rest } = child;
	return {
		...rest,
		status: session.status ?? 'idle',
		detail: String(session.statusDetail ?? session.status ?? '').slice(0, 200),
		findings: findings.length,
		counts,
		...(verdict ? { verdict: verdict.id, verdictLabel: verdict.label } : {}),
		...(child.mode === 'founder' && session.founder?.report ? { readiness: session.founder.report.readiness ?? null } : {}),
		// Only while the part is really waiting: a question it already got an answer to can linger briefly.
		...(session.pendingQuestion && session.status === 'awaiting_input' ? { waitingFor: session.pendingQuestion.kind } : {})
	};
}

const QA_VERDICT_LABEL = { pass: 'Passed', pass_with_issues: 'Passed with issues', partial: 'Completed with coverage gaps', fail: 'Failed', blocked: 'Blocked' };

export function childVerdict(mode, session) {
	if (mode === 'qa' && session.report?.verdict) return { id: session.report.verdict, label: QA_VERDICT_LABEL[session.report.verdict] ?? session.report.verdict };
	if (mode === 'sqa' && session.report?.verdict) return { id: session.report.verdict, label: session.report.verdictLabel ?? session.report.verdict };
	if (mode === 'founder' && session.founder?.report?.verdict) return { id: session.founder.report.verdict, label: session.founder.report.verdictLabel ?? session.founder.report.verdict };
	return undefined;
}
