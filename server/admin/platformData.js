/**
 * Admin platform data access (Phase 4, #21586).
 *
 * Backend-agnostic views over the REAL system stores — the existing services
 * the app already runs on. This module never invents a number: every metric
 * cites its source, and anything unavailable in the current mode reports
 * `null` with a reason (the codebase's honest-unavailability rule).
 *
 * Read sources:
 *  - services.auth         (.qase/auth.json locally; users+memberships tables in postgres)
 *  - services.runs         (.qase/sessions.json locally; qa_runs in postgres)
 *  - operations controls   (in-process request/token histograms)
 *  - local analytics       (.qase/analytics/analytics.json counters)
 *  - tenantContext         (the single embedded organization/project)
 *  - executionQueue        (postgres distributed mode only)
 *  - services.readiness    (run store + auth + distributed checks)
 *
 * Writes (suspend, session revoke) go through store-side methods so the
 * existing enforcement points (auth.authenticate status checks, postgres
 * login/session joins) keep working unchanged.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ANALYTICS_FILE = path.join(process.cwd(), '.qase', 'analytics', 'analytics.json');
const USER_ID_PATTERN = /^[0-9a-f-]{36}$/i;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Caps every admin list endpoint. */
export const ADMIN_PAGE_MAX = 100;

export function createPlatformData(options = {}) {
	const services = options.services;
	const tenantContext = options.tenantContext;
	const operations = options.operations;
	const executionQueue = options.executionQueue;
	const environment = options.environment ?? process.env;
	const analyticsFile = options.analyticsFile ?? ANALYTICS_FILE;
	const now = options.now ?? (() => Date.now());
	const logger = options.logger;

	if (!services) throw new TypeError('Platform data requires application services.');
	if (!tenantContext) throw new TypeError('Platform data requires the tenant context.');

	function unavailable(source, reason) {
		return { value: null, source, reason };
	}

	function safeInteger(value) {
		const number = Number(value);
		return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0;
	}

	function epochOrIso(value) {
		if (value instanceof Date) return value.getTime();
		if (typeof value === 'number') return value;
		if (typeof value === 'string') {
			const parsed = Date.parse(value);
			return Number.isFinite(parsed) ? parsed : undefined;
		}
		return undefined;
	}

	function epochIso(value) {
		const epoch = epochOrIso(value);
		return epoch === undefined ? undefined : new Date(epoch).toISOString();
	}

	function isRunStatusActive(status) {
		return ['idle', 'running', 'awaiting_input'].includes(String(status));
	}

	/** Reads local analytics counters (they carry no secrets — only counters). */
	function readLocalAnalytics() {
		try {
			const parsed = JSON.parse(fs.readFileSync(analyticsFile, 'utf8'));
			if (parsed?.schemaVersion === 1 && Array.isArray(parsed.events)) {
				return parsed.events
					.map(entry => {
						try { return { key: JSON.parse(entry.key), count: entry.count, updatedAt: entry.updatedAt }; }
						catch { return undefined; }
					})
					.filter(Boolean);
			}
		} catch { /* absent or unreadable analytics is an empty state, not an error */ }
		return [];
	}

	function analyticsTotals() {
		const events = readLocalAnalytics();
		const totals = new Map();
		for (const event of events) {
			const mode = event.key?.dimensions?.mode ?? 'unattributed';
			const status = event.key?.dimensions?.status;
			const bucket = totals.get(`${mode}:${status ?? (event.key.name === 'run_launched' ? 'launched' : 'other')}`) ?? 0;
			totals.set(`${mode}:${status ?? (event.key.name === 'run_launched' ? 'launched' : 'other')}`, bucket + event.count);
		}
		return totals;
	}

	// ——— users ————————————————————————————————————————————————————————————

	/**
	 * Locally: .qase/auth.json holds users with a `status` field. Postgres:
	 * the users + organization_memberships tables. The read surface is shared;
	 * the postgres shape mirrors the local one (one membership per user in the
	 * embedded-instance model).
	 */
	function readLocalUsers() {
		const authFile = options.authFile ?? path.join(process.cwd(), '.qase', 'auth.json');
		try {
			const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
			if (parsed?.version === 1 && Array.isArray(parsed.users)) return parsed;
		} catch { /* absent store = zero users */ }
		return { version: 1, users: [], sessions: [] };
	}

	function localUserView(user, sessions) {
		const active = (sessions ?? []).filter(session => session.userId === user.id && session.expiresAt > now());
		return {
			id: user.id,
			email: user.email,
			displayName: user.displayName ?? undefined,
			status: user.status ?? 'active',
			role: user.role ?? 'developer',
			createdAt: epochOrIso(user.createdAt),
			lastLoginAt: epochOrIso(user.lastLoginAt) ?? undefined,
			organizationId: tenantContext.organizationId,
			organizationSlug: tenantContext.organizationSlug,
			projectId: tenantContext.projectId,
			activeSessionCount: active.length,
			source: 'local'
		};
	}

	async function listUsers(filters = {}) {
		const storeMode = String(environment.QASE_RUN_STORE ?? 'local');
		let users = [];
		let sessions = [];
		if (storeMode === 'postgres') {
			const pool = options.pool;
			if (!pool) return unavailable('services.auth', 'postgres run store configured without a pool');
			const result = await pool.query(
				`SELECT u.id, u.normalized_email AS email, u.display_name, u.status, m.role,
					u.created_at, u.updated_at
				 FROM users u
				 JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = $1`,
				[tenantContext.organizationId]
			);
			const sessionResult = await pool.query(
				`SELECT s.user_id, s.expires_at FROM qase_auth_sessions s
				 JOIN users u ON u.id = s.user_id
				 JOIN organization_memberships m ON m.user_id = u.id AND m.organization_id = $1`,
				[tenantContext.organizationId]
			);
			users = (result.rows ?? []).map(row => ({
				id: row.id, email: row.email, displayName: row.display_name ?? undefined,
				status: row.status, role: row.role, createdAt: epochOrIso(row.created_at),
				activeSessionCount: (sessionResult.rows ?? []).filter(
					session => session.user_id === row.id && Date.parse(session.expires_at) > now()
				).length,
				organizationId: tenantContext.organizationId,
				organizationSlug: tenantContext.organizationSlug,
				projectId: tenantContext.projectId,
				source: 'postgres'
			}));
		} else {
			const parsed = readLocalUsers();
			users = parsed.users.map(user => localUserView(user, parsed.sessions));
			sessions = parsed.sessions;
		}

		// filters: status, role, search (email substring), created range
		let filtered = users;
		if (filters.status) filtered = filtered.filter(user => user.status === filters.status);
		if (filters.role) filtered = filtered.filter(user => user.role === filters.role);
		if (filters.search) {
			const needle = String(filters.search).toLowerCase();
			filtered = filtered.filter(user => user.email?.toLowerCase().includes(needle)
				|| user.displayName?.toLowerCase().includes(needle));
		}
		if (filters.createdFrom !== undefined) {
			filtered = filtered.filter(user => (user.createdAt ?? 0) >= filters.createdFrom);
		}
		if (filters.createdTo !== undefined) {
			filtered = filtered.filter(user => (user.createdAt ?? 0) <= filters.createdTo);
		}
		filtered = [...filtered].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || String(a.email).localeCompare(String(b.email)));

		const pageSize = Math.min(Math.max(Number.parseInt(filters.page_size ?? 50, 10) || 50, 1), ADMIN_PAGE_MAX);
		const page = Math.max(Number.parseInt(filters.page ?? 1, 10) || 1, 1);
		return {
			data: filtered.slice((page - 1) * pageSize, page * pageSize),
			total: filtered.length,
			page,
			page_size: pageSize,
			sources: { users: storeMode === 'postgres' ? 'users + organization_memberships' : '.qase/auth.json' }
		};
	}

	async function getUser(userId) {
		const listing = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const user = listing.data.find(candidate => candidate.id === userId);
		if (!user) return undefined;
		// Usage + execution history: runs owned by this user.
		const runs = await listRuns({ ownerUserId: userId, page_size: ADMIN_PAGE_MAX, page: 1 });
		const usage = summarizeTokens(runs.data);
		return { ...user, usage, recentRuns: runs.data.slice(0, 20), sources: listing.sources };
	}

	// ——— runs / executions ————————————————————————————————————————————————

	async function listRuns(filters = {}) {
		const listAll = services.runs?.listAll;
		if (typeof listAll !== 'function') {
			return unavailable('services.runs', 'run store does not expose an unscoped list');
		}
		let records = await listAll.call(services.runs, {});
		if (!Array.isArray(records)) records = [];
		// Postgres listAll returns full session records too; the local store
		// returns full records. The summary projection below is shared.
		let entries = records.filter(Boolean).map(run => ({
			id: run.id,
			title: run.title,
			status: run.status,
			mode: run.mode === 'sqa' || run.mode === 'founder' ? run.mode : 'qa',
			targetUrl: run.targetUrl,
			ownerUserId: run.ownerUserId,
			createdAt: epochOrIso(run.createdAt),
			updatedAt: epochOrIso(run.updatedAt),
			startedAt: epochOrIso(run.startedAt) ?? undefined,
			completedAt: epochOrIso(run.completedAt) ?? epochOrIso(run.finishedAt) ?? undefined,
			durationSeconds: typeof run.durationSeconds === 'number' ? run.durationSeconds : undefined,
			findingCount: safeInteger(run.findings?.length ?? run.findingCount),
			tokenUsage: run.tokenUsage ? {
				inputTokens: safeInteger(run.tokenUsage.inputTokens),
				outputTokens: safeInteger(run.tokenUsage.outputTokens),
				totalTokens: safeInteger(run.tokenUsage.totalTokens),
				estimated: run.tokenUsage.estimated === true,
				// #17934 per-model breakdown: preserved for cost attribution.
				...(run.tokenUsage.byModel && typeof run.tokenUsage.byModel === 'object'
					? { byModel: run.tokenUsage.byModel } : {})
			} : undefined
		}));
		if (filters.ownerUserId) entries = entries.filter(entry => entry.ownerUserId === filters.ownerUserId);
		if (filters.mode) entries = entries.filter(entry => entry.mode === filters.mode);
		if (filters.status) entries = entries.filter(entry => entry.status === filters.status);
		if (filters.from !== undefined) entries = entries.filter(entry => (entry.createdAt ?? 0) >= filters.from);
		if (filters.to !== undefined) entries = entries.filter(entry => (entry.createdAt ?? 0) <= filters.to);
		entries = [...entries].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));

		const pageSize = Math.min(Math.max(Number.parseInt(filters.page_size ?? 50, 10) || 50, 1), ADMIN_PAGE_MAX);
		const page = Math.max(Number.parseInt(filters.page ?? 1, 10) || 1, 1);
		return {
			data: entries.slice((page - 1) * pageSize, page * pageSize),
			total: entries.length,
			page,
			page_size: pageSize,
			sources: { runs: String(environment.QASE_RUN_STORE ?? 'local') === 'postgres' ? 'qa_runs' : '.qase/sessions.json' }
		};
	}

	/** Token totals over a set of run views. */
	function summarizeTokens(runs) {
		let inputTokens = 0;
		let outputTokens = 0;
		const byModel = new Map();
		for (const run of runs) {
			const usage = run.tokenUsage;
			if (!usage) continue;
			inputTokens += usage.inputTokens ?? 0;
			outputTokens += usage.outputTokens ?? 0;
		}
		return {
			inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
			runCount: runs.length
		};
	}

	// ——— organizations / projects (embedded instance: single tenant) ——————

	function organizationView() {
		return {
			id: tenantContext.organizationId,
			slug: tenantContext.organizationSlug,
			name: tenantContext.organizationName,
			status: 'active',
			createdAt: undefined,
			source: 'tenantContext (embedded instance)',
			projects: [{
				id: tenantContext.projectId,
				slug: tenantContext.projectSlug,
				name: tenantContext.projectName,
				status: 'active',
				organizationId: tenantContext.organizationId,
				source: 'tenantContext (embedded instance)'
			}]
		};
	}

	async function listOrganizations(filters = {}) {
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const organization = organizationView();
		const enriched = {
			...organization,
			userCount: users.total,
			projectCount: organization.projects.length,
			runCount: runs.total
		};
		const pageSize = Math.min(Math.max(Number.parseInt(filters.page_size ?? 50, 10) || 50, 1), ADMIN_PAGE_MAX);
		return {
			data: [enriched],
			total: 1,
			page: 1,
			page_size: pageSize,
			sources: { organization: 'tenantContext — this deployment is a single embedded instance; per-org breakdown requires the postgres multi-tenant schema' }
		};
	}

	async function getOrganization() {
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const organization = organizationView();
		return {
			...organization,
			userCount: users.total,
			runCount: runs.total,
			usage: summarizeTokens(runs.data),
			members: users.data.slice(0, ADMIN_PAGE_MAX).map(user => ({
				userId: user.id, email: user.email, role: user.role, status: user.status
			})),
			usageHistory: undefined,
			archivedAt: undefined
		};
	}

	async function listProjects(filters = {}) {
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const projects = organizationView().projects.map(project => ({
			...project,
			runCount: runs.total,
			userCount: users.total,
			quota: { limits: null, reason: 'quota policies are managed by the usage phase (Phase 7)' }
		}));
		const pageSize = Math.min(Math.max(Number.parseInt(filters.page_size ?? 50, 10) || 50, 1), ADMIN_PAGE_MAX);
		return {
			data: projects,
			total: projects.length,
			page: 1,
			page_size: pageSize,
			sources: { projects: 'tenantContext (embedded instance)' }
		};
	}

	async function getProject(projectId) {
		const project = organizationView().projects.find(candidate => candidate.id === projectId);
		if (!project) return undefined;
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		return { ...project, runCount: runs.total, userCount: users.total };
	}

	// ——— dashboard —————————————————————————————————————————————————————————

	/**
	 * Live metrics. Every number cites its store; local-mode gaps surface as
	 * { value: null, source, reason } — never a fake value.
	 */
	async function dashboardMetrics({ from, to } = {}) {
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const runSummaries = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1, from, to });
		const runEntries = runSummaries.data;

		const running = runEntries.filter(entry => entry.status === 'running').length;
		const awaiting = runEntries.filter(entry => isRunStatusActive(entry.status)).length;
		const usage = summarizeTokens(runEntries);

		// Executions by mode (success/fail) from the run summaries + analytics.
		const byMode = { qa: { total: 0, done: 0, error: 0, interrupted: 0 }, sqa: { total: 0, done: 0, error: 0, interrupted: 0 }, founder: { total: 0, done: 0, error: 0, interrupted: 0 } };
		for (const entry of runEntries) {
			const bucket = byMode[entry.mode] ?? byMode.qa;
			bucket.total += 1;
			if (entry.status === 'done') bucket.done += 1;
			else if (entry.status === 'error') bucket.error += 1;
			else if (entry.status === 'interrupted') bucket.interrupted += 1;
		}

		// Historical series from local analytics (created/finished counters).
		const analytics = analyticsTotals();

		// AI model token consumption: the byModel breakdown lives on full run
		// records; summaries keep totals only. Re-derive the model dimension
		// from the run store via the unscoped peek (admin read, no mutation).
		const byModel = new Map();
		for (const entry of runEntries) {
			const full = await peekRun(entry.id);
			const models = full?.tokenUsage?.byModel ?? {};
			for (const [model, counts] of Object.entries(models)) {
				const bucket = byModel.get(model) ?? { inputTokens: 0, outputTokens: 0 };
				bucket.inputTokens += counts.inputTokens ?? 0;
				bucket.outputTokens += counts.outputTokens ?? 0;
				byModel.set(model, bucket);
			}
		}

		// Worker / queue / DB health.
		const queueStats = executionQueue?.stats
			? await executionQueue.stats().catch(error => ({ error: String(error?.message ?? error) }))
			: unavailable('executionQueue', 'no distributed execution queue in local execution mode');
		const readiness = services.readiness?.check
			? await services.readiness.check().catch(error => ({ ready: false, error: String(error?.message ?? error) }))
			: unavailable('services.readiness', 'no readiness probe');

		// Security alerts: recent critical/warning security events come from
		// the audit ledger — the security center aggregates them (Phase 2).
		const securityAlerts = { source: 'audit ledger (qase_admin_audit_events)', see: '/api/admin/security/events' };

		return {
			generatedAt: new Date(now()).toISOString(),
			filter: { from: epochIso(from), to: epochIso(to) },
			users: {
				total: users.total,
				active: users.data.filter(user => user.status === 'active').length,
				suspended: users.data.filter(user => user.status === 'suspended' || user.status === 'disabled').length,
				source: users.sources?.users
			},
			organizations: { total: 1, source: 'tenantContext (embedded instance)' },
			projects: { total: organizationView().projects.length, source: 'tenantContext (embedded instance)' },
			executions: {
				total: runSummaries.total,
				byMode,
				running,
				awaitingInput: awaiting,
				historical: Object.fromEntries([...analytics.entries()].map(([key, count]) => [key, count])),
				historicalSource: '.qase/analytics/analytics.json (run_started/run_finished counters)',
				usage,
				totalNote: from === undefined && to === undefined
					? undefined
					: 'total reflects the date filter (matching run records), not an unbounded count',
				usageSource: String(environment.QASE_RUN_STORE ?? 'local') === 'postgres' ? 'qa_runs.token_usage' : '.qase/sessions.json tokenUsage'
			},
			ai: {
				provider: 'custom',
				tokenUsage: usage,
				byModel: Object.fromEntries([...byModel.entries()]),
				tokenSource: String(environment.QASE_RUN_STORE ?? 'local') === 'postgres' ? 'qa_runs.token_usage byModel' : '.qase/sessions.json tokenUsage.byModel'
			},
			infrastructure: {
				queue: queueStats,
				readiness,
				// API performance histograms and process gauges are owned by the
				// operations controls; they render to Prometheus /metrics (bearer
				// gated). The dashboard surfaces live in-process numbers it CAN
				// read and points at /metrics for the full series.
				process: {
					uptimeSeconds: Math.max(0, Math.round(process.uptime())),
					rssBytes: process.memoryUsage().rss,
					source: 'process (Node.js runtime)',
					apiPerformance: {
						metricsEnabled: operations?.metricsEnabled === true,
						see: '/metrics (Prometheus, bearer token)',
						note: 'request-duration histograms and mutation concurrency live in the operations controls and are exposed via /metrics; they are not re-rendered per admin request.'
					}
				}
			},
			securityAlerts,
			notes: [
				'Estimated AI spend requires a per-model price table — delivered by the AI management phase (Phase 6); token totals here are real counts.',
				'Historical analytics from local counters have no per-day buckets (append-only counters, not a time series); date filters apply to run records.'
			]
		};
	}

	async function peekRun(runId) {
		try {
			// Cross-backend fallback chain (the local store exposes peek; the
			// postgres store exposes getAny). Unscoped on purpose: the admin
			// plane reads any owner's run for detail views — same contract as
			// runs.listAll, audited per route.
			const runs = services.runs;
			if (typeof runs?.peek === 'function') return await runs.peek(runId);
			if (typeof runs?.getAny === 'function') return await runs.getAny(runId);
			if (typeof runs?.getUnscoped === 'function') return await runs.getUnscoped(runId);
			if (typeof runs?.get === 'function') return await runs.get(runId);
			return undefined;
		} catch { return undefined; }
	}

	// ——— executions (Phase 5) ————————————————————————————————————————————

	/**
	 * Full run detail for the admin view: messages, activities, findings,
	 * todos, artifacts, plan (hybrid state summary), token usage, live
	 * runtime state, and worker/queue assignment in distributed mode.
	 * Evidence records surface WITHOUT their bytes; artifacts list metadata
	 * only (bytes are fetched per-artifact through the audited route).
	 */
	async function executionDetail(runId) {
		const full = await peekRun(runId);
		if (!full) return undefined;
		const artifacts = (services.artifacts?.list?.(full.id) ?? []).map(meta => ({
			artifactId: meta.artifactId,
			type: meta.type,
			contentType: meta.contentType,
			executionLevel: meta.executionLevel,
			executionProvider: meta.executionProvider,
			capturedAt: meta.capturedAt,
			bytes: meta.bytes
		}));
		const live = services.agent?.getLiveState?.(full.id);
		return {
			id: full.id,
			title: full.title,
			status: full.status,
			mode: full.mode === 'sqa' || full.mode === 'founder' ? full.mode : 'qa',
			targetUrl: full.targetUrl,
			ownerUserId: full.ownerUserId,
			createdAt: epochIso(full.createdAt),
			updatedAt: epochIso(full.updatedAt),
			engine: full.engine,
			device: full.device,
			deviceLandscape: full.deviceLandscape === true,
			environmentId: full.environmentId,
			testCaseId: full.testCaseId,
			matrixRunId: full.matrixRunId,
			retriedFromRunId: full.retriedFromRunId,
			matrixItemId: full.matrixItemId,
			tokenUsage: full.tokenUsage,
			executionLevel: full.executionLevel,
			executionProviderActual: full.executionProviderActual,
			report: full.report ? { present: true, title: full.report.title, summary: full.report.summary, ts: full.report.ts } : { present: false },
			pendingQuestion: full.pendingQuestion ? { kind: full.pendingQuestion.kind, prompt: String(full.pendingQuestion.prompt ?? full.pendingQuestion.question ?? '').slice(0, 400) } : undefined,
			findings: (full.findings ?? []).map(finding => ({
				id: finding.id, title: finding.title, severity: finding.severity, status: finding.status, category: finding.category
			})),
			todos: Array.isArray(full.todos) ? {
				total: full.todos.length,
				completed: full.todos.filter(todo => todo?.status === 'completed').length,
				items: full.todos.slice(0, 50).map(todo => ({ text: String(todo?.text ?? '').slice(0, 200), status: todo?.status }))
			} : undefined,
			activities: (full.activities ?? []).slice(-100).map(activity => ({
				id: activity.id, type: activity.type, toolName: activity.toolName,
				status: activity.status, label: String(activity.label ?? '').slice(0, 200),
				detail: String(activity.detail ?? '').slice(0, 300), ts: epochIso(activity.ts)
			})),
			messages: (full.messages ?? []).slice(-50).map(message => ({
				id: message.id, role: message.role, kind: message.kind,
				text: String(message.text ?? '').slice(0, 400), ts: epochIso(message.ts ?? message.at)
			})),
			artifacts,
			artifactsNote: full.status && services.artifacts?.list && artifacts.length === 0
				? 'No artifacts captured for this run (evidence is recorded only when produced).'
				: undefined,
			live: live ? { running: Boolean(live.running) } : undefined,
			worker: executionQueue ? { queue: 'distributed (qa_execution_jobs)' } : undefined,
			sources: {
				run: String(environment.QASE_RUN_STORE ?? 'local') === 'postgres' ? 'qa_runs' : '.qase/sessions.json',
				artifacts: services.artifacts?.list ? 'artifactStore (.qase/artifacts sidecars)' : 'artifact store unavailable',
				live: services.agent?.getLiveState ? 'run store live records' : 'no live state in this deployment'
			}
		};
	}

	/**
	 * Mode rollups for /api/admin/qa, /sqa, /founder: counts by status,
	 * failure reasons (from run status details + error activities), duration
	 * distribution, token totals — all computed from the REAL run store.
	 */
	async function modeRollup(mode, { from, to } = {}) {
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1, mode, from, to });
		const byStatus = {};
		for (const run of runs.data) byStatus[run.status] = (byStatus[run.status] ?? 0) + 1;
		const failureReasons = [];
		for (const run of runs.data) {
			if (run.status !== 'error' && run.status !== 'failed') continue;
			const full = await peekRun(run.id);
			const detail = full?.statusDetail ?? full?.errorDetail ?? (full?.activities ?? []).filter(a => a?.status === 'failed' || a?.status === 'error').map(a => String(a.detail ?? a.error ?? '').slice(0, 200)).slice(-1)[0];
			failureReasons.push({ runId: run.id, reason: String(detail ?? 'unrecorded').slice(0, 200) });
		}
		const durations = runs.data.filter(run => typeof run.durationSeconds === 'number').map(run => run.durationSeconds);
		const usage = summarizeTokens(runs.data);
		return {
			mode,
			filter: { from: epochIso(from), to: epochIso(to) },
			total: runs.total,
			byStatus,
			failureReasons: failureReasons.slice(0, 50),
			durationSeconds: durations.length ? {
				count: durations.length,
				min: Math.min(...durations),
				max: Math.max(...durations),
				average: durations.reduce((sum, value) => sum + value, 0) / durations.length
			} : { count: 0 },
			usage,
			sources: { runs: runs.sources.runs }
		};
	}

	/**
	 * Queue view: real executionQueue.stats() in distributed mode; honest
	 * N/A + in-process run counts in local mode (no queue exists — the API
	 * process IS the executor).
	 */
	async function queueStatus() {
		if (executionQueue?.stats) {
			const stats = await executionQueue.stats().catch(error => ({ error: String(error?.message ?? error) }));
			return {
				mode: 'distributed',
				stats,
				source: 'qa_execution_jobs (Postgres execution queue)',
				expiredLeases: stats.expiredLeases,
				oldestQueuedAgeSeconds: stats.oldestQueuedAgeSeconds
			};
		}
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const active = runs.data.filter(run => isRunStatusActive(run.status));
		return {
			mode: 'local',
			stats: { value: null, reason: 'no distributed execution queue in local execution mode — the API process executes runs directly' },
			activeRunsInProcess: active.length,
			activeRuns: active.map(run => ({ id: run.id, mode: run.mode, status: run.status, ownerUserId: run.ownerUserId })),
			source: 'run store (in-process live runs)'
		};
	}

	/**
	 * Worker view: worker/cell heartbeats live in SEPARATE processes
	 * (server/worker.js probe on 9174, server/cellHeartbeatController.js
	 * probe on 9175). They are not addressable from the API process in local
	 * mode — this view reports that honestly and points at the probe
	 * endpoints, rather than fabricating worker state.
	 */
	async function workerStatus() {
		if (executionQueue) {
			// Distributed mode: workers claim leases on the queue; the stats
			// above are the observable truth. The worker probe (9174) is a
			// separate process health endpoint.
			const stats = await executionQueue.stats?.().catch(() => undefined);
			return {
				mode: 'distributed',
				leasedJobs: stats?.leased,
				workerProbe: { url: 'http://<worker-host>:9174/healthz', note: 'per-worker probe process (server/worker.js)' },
				cellHeartbeat: { url: 'http://<heartbeat-host>:9175/healthz', note: 'cell heartbeat controller (server/cellHeartbeatController.js)' },
				source: 'qa_execution_jobs lease states + worker/cell probe endpoints'
			};
		}
		return {
			mode: 'local',
			workers: { value: null, reason: 'no worker processes in local execution mode — runs execute in the API process' },
			workerProbe: { value: null, reason: 'the worker probe (9174) runs only in distributed deployments (server/worker.js)' },
			cellHeartbeat: { value: null, reason: 'the cell heartbeat controller (9175) runs only in distributed deployments' },
			apiProcess: { uptimeSeconds: Math.max(0, Math.round(process.uptime())), rssBytes: process.memoryUsage().rss, source: 'process (Node.js runtime)' }
		};
	}

	// ——— usage —————————————————————————————————————————————————————————————

	/**
	 * Usage by user/organization/project from run token usage. Local mode:
	 * computed over the run store. Postgres mode: qase_usage_records would be
	 * the authoritative source (migration 050) but it is only populated by
	 * later phases — runs remain the source until then, and the response says
	 * so.
	 */
	async function usageSummary({ from, to, scope } = {}) {
		const runs = await listRuns({ page_size: ADMIN_PAGE_MAX, page: 1, from, to });
		const users = await listUsers({ page_size: ADMIN_PAGE_MAX, page: 1 });
		const byUser = new Map();
		// Per-model token attribution (#17934 breakdown): run tokenUsage.byModel
		// holds each model's spent input/output tokens for the run.
		const byModel = new Map();
		for (const run of runs.data) {
			if (!run.tokenUsage) continue;
			const key = run.ownerUserId ?? 'unattributed';
			const bucket = byUser.get(key) ?? { inputTokens: 0, outputTokens: 0, runCount: 0 };
			bucket.inputTokens += run.tokenUsage.inputTokens ?? 0;
			bucket.outputTokens += run.tokenUsage.outputTokens ?? 0;
			bucket.runCount += 1;
			byUser.set(key, bucket);
			for (const [model, usage] of Object.entries(run.tokenUsage.byModel ?? {})) {
				const modelBucket = byModel.get(model) ?? { inputTokens: 0, outputTokens: 0, runCount: 0 };
				modelBucket.inputTokens += usage.inputTokens ?? 0;
				modelBucket.outputTokens += usage.outputTokens ?? 0;
				modelBucket.runCount += 1;
				byModel.set(model, modelBucket);
			}
		}
		const emailById = new Map(users.data.map(user => [user.id, user.email]));
		return {
			generatedAt: new Date(now()).toISOString(),
			filter: { from: epochIso(from), to: epochIso(to), scope },
			total: summarizeTokens(runs.data),
			byModel: [...byModel.entries()].map(([model, usage]) => ({
				model,
				...usage,
				totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
			})),
			byUser: [...byUser.entries()].map(([userId, usage]) => ({
				userId,
				email: emailById.get(userId) ?? (userId === 'unattributed' ? 'runs without an owner (system/background)' : undefined),
				organizationId: tenantContext.organizationId,
				projectId: tenantContext.projectId,
				...usage
			})),
			byOrganization: [{
				organizationId: tenantContext.organizationId,
				...summarizeTokens(runs.data)
			}],
			byProject: [{
				organizationId: tenantContext.organizationId,
				projectId: tenantContext.projectId,
				...summarizeTokens(runs.data)
			}],
			sources: {
				tokens: 'run tokenUsage (sessions store)',
				quotaPolicies: 'AI quota policies are managed by the Phase 6 AI policy store (/api/admin/ai/policies)'
			}
		};
	}

	return Object.freeze({
		listUsers, getUser,
		listRuns,
		listOrganizations, getOrganization,
		listProjects, getProject,
		dashboardMetrics,
		usageSummary,
		executionDetail, modeRollup, queueStatus, workerStatus,
		readLocalAnalytics,
		/** Unscoped single-run read for admin detail views (never exposed over user routes). */
		peekRunPublic: async runId => {
			const full = await peekRun(runId);
			if (!full) return undefined;
			return {
				id: full.id,
				title: full.title,
				status: full.status,
				mode: full.mode === 'sqa' || full.mode === 'founder' ? full.mode : 'qa',
				targetUrl: full.targetUrl,
				ownerUserId: full.ownerUserId,
				createdAt: epochIso(full.createdAt),
				updatedAt: epochIso(full.updatedAt),
				tokenUsage: full.tokenUsage ? {
					inputTokens: safeInteger(full.tokenUsage.inputTokens),
					outputTokens: safeInteger(full.tokenUsage.outputTokens),
					totalTokens: safeInteger(full.tokenUsage.totalTokens),
					estimated: full.tokenUsage.estimated === true,
					byModel: full.tokenUsage.byModel
				} : undefined,
				findingCount: safeInteger(full.findings?.length ?? full.findingCount),
				messageCount: safeInteger(full.messages?.length ?? full.messageCount),
				todoTotal: safeInteger(full.todos?.length),
				todoCompleted: safeInteger(Array.isArray(full.todos) ? full.todos.filter(todo => todo?.status === 'completed').length : undefined)
			};
		}
	});
}

export function isValidUserId(value) {
	return USER_ID_PATTERN.test(String(value ?? ''));
}

export function isValidEmail(value) {
	return EMAIL_PATTERN.test(String(value ?? ''));
}

export function parseDateRange({ from, to } = {}) {
	const result = {};
	if (from !== undefined) {
		const parsed = Date.parse(from);
		if (!Number.isFinite(parsed)) throw Object.assign(new Error('from must be an ISO date.'), { code: 'invalid_date', status: 400 });
		result.from = parsed;
	}
	if (to !== undefined) {
		const parsed = Date.parse(to);
		if (!Number.isFinite(parsed)) throw Object.assign(new Error('to must be an ISO date.'), { code: 'invalid_date', status: 400 });
		result.to = parsed;
	}
	return result;
}
