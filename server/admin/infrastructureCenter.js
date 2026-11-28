import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

/**
 * Admin control plane — Phase 7 (#21589): infrastructure control center,
 * resource governance, and system settings.
 *
 * Three pieces, all built on the existing services (no parallel state):
 *
 * 1. infrastructureStatus — the live component health matrix. Every number
 *    is gathered live from the processes/stores the API already owns:
 *    readiness (the same /readyz path), queue stats (executionQueue.stats
 *    in distributed mode), run-store actives, engine availability
 *    (browserEngines.engineRegistryResolved), process RSS/uptime (Node),
 *    disk usage (stat on the store roots), AI gateway health (Phase 6
 *    providerHealth). Components that do not exist in this deployment mode
 *    are reported honestly as { value: null, reason } — never fabricated.
 *
 * 2. settings — a validated, audited, dual-backend key-value settings
 *    store (local .qase/admin/settings.json; postgres qase_platform_settings
 *    migration 049). Each setting is declared with type/range/validation in
 *    SETTINGS_REGISTRY; writes go through validate → audit callback →
 *    effective-change callback (so a runtime-affected consumer can react).
 *    High-risk keys (registry approvalRequired) are gated by the caller
 *    (adminApi enforces the approvals flow before calling set()).
 *
 * 3. maintenance mode — a platform state flag (backed by the same settings
 *    store) that the USER plane checks via isMaintenanceMode(); the admin
 *    plane never consults it. Toggling is approval-gated by adminApi
 *    ('settings.maintenance.toggle').
 *
 * Quota ADMISSION (concurrent execution caps) reuses the Phase 6 policy
 * store: createQuotaAdmission(guard) returns enforceRunAdmission() which
 * counts live/active runs from the run store and rejects new runs beyond
 * the scope's concurrentRuns cap. It plugs into services.runs.create —
 * the exact admission point POST /api/sessions already flows through —
 * so every mode (QA/SQA/Founder/matrix items) inherits it.
 */

const defaultSettingsFile = () => path.join(process.cwd(), '.qase', 'admin', 'settings.json');

const PROBE_TIMEOUT_MS = 2500;

/**
 * Settings registry: the single source of truth for what an admin may set.
 * value shape is validated before any write; unknown keys are rejected.
 */
export const SETTINGS_REGISTRY = Object.freeze({
	// ——— registration & auth policy —————————————————————————————————
	'auth.registration': {
		type: 'string',
		enum: ['open', 'invite-only', 'closed'],
		description: 'Self-service registration policy. open → QASE_OPEN_REGISTRATION semantics; invite-only / closed → registration gated.',
		category: 'auth',
		effect: 'runtime'
	},
	'auth.session.ttl_minutes': {
		type: 'number',
		min: 15,
		max: 10080,
		integer: true,
		description: 'User session TTL in minutes for NEWLY issued sessions (existing sessions keep their original expiry).',
		category: 'auth',
		effect: 'runtime'
	},
	'auth.lockout.minutes': {
		type: 'number',
		min: 1,
		max: 1440,
		integer: true,
		description: 'Failed-login lockout window in minutes (auth throttle policy).',
		category: 'auth',
		effect: 'runtime'
	},
	// ——— execution limits ————————————————————————————————————————————
	'execution.max_active_runs': {
		type: 'number',
		min: 1,
		max: 500,
		integer: true,
		description: 'Admission cap on concurrently ACTIVE runs across the platform (rejects new runs beyond the cap; never cancels running ones).',
		category: 'execution',
		effect: 'runtime'
	},
	'execution.stuck_run_minutes': {
		type: 'number',
		min: 1,
		max: 4320,
		integer: true,
		description: 'A non-terminal run older than this is surfaced by the stuck-run scan.',
		category: 'execution',
		effect: 'runtime'
	},
	// ——— AI (read-mostly; the Phase 6 policy store owns quotas) ——————
	'ai.default_model': {
		type: 'string',
		maxLength: 128,
		description: 'Platform default model (write through this settings interface is validated against the gateway model list).',
		category: 'ai',
		effect: 'runtime'
	},
	// ——— maintenance ————————————————————————————————————————————————
	'maintenance.enabled': {
		type: 'boolean',
		description: 'Maintenance mode: the user plane serves a maintenance response while /api/admin stays fully functional.',
		category: 'maintenance',
		effect: 'runtime',
		approvalRequired: true
	},
	'maintenance.message': {
		type: 'string',
		maxLength: 280,
		description: 'Message shown to users while maintenance mode is on.',
		category: 'maintenance',
		effect: 'runtime'
	},
	// ——— retention ————————————————————————————————————————————————
	'retention.run_days': {
		type: 'number',
		min: 1,
		max: 3650,
		integer: true,
		description: 'Days to keep completed run records (existing pruning jobs honor it where applicable).',
		category: 'retention',
		effect: 'runtime'
	},
	// ——— workers / queue ———————————————————————————————————————————
	'workers.queue_max_active_jobs': {
		type: 'number',
		min: 1,
		max: 10000,
		integer: true,
		description: 'Admission cap for the distributed execution queue (maps to QASE_QUEUE_MAX_ACTIVE_JOBS for new queues).',
		category: 'workers',
		effect: 'runtime'
	}
});

const SETTING_KEYS = Object.keys(SETTINGS_REGISTRY);

function settingError(message, code, status = 400) {
	return Object.assign(new Error(message), { code, status });
}

/** Validate a value against a registry entry. Throws on invalid. */
export function validateSettingValue(key, value) {
	const definition = SETTINGS_REGISTRY[key];
	if (!definition) {
		throw settingError(`Unknown setting "${key}".`, 'unknown_setting', 404);
	}
	if (definition.enum) {
		if (typeof value !== 'string' || !definition.enum.includes(value)) {
			throw settingError(`Setting "${key}" must be one of: ${definition.enum.join(', ')}.`, 'invalid_setting_value');
		}
		return value;
	}
	switch (definition.type) {
		case 'boolean':
			if (typeof value !== 'boolean') {
				throw settingError(`Setting "${key}" must be a boolean.`, 'invalid_setting_value');
			}
			return value;
		case 'number': {
			if (typeof value !== 'number' || !Number.isFinite(value)) {
				throw settingError(`Setting "${key}" must be a number.`, 'invalid_setting_value');
			}
			if (definition.integer && !Number.isInteger(value)) {
				throw settingError(`Setting "${key}" must be a whole number.`, 'invalid_setting_value');
			}
			if (definition.min !== undefined && value < definition.min) {
				throw settingError(`Setting "${key}" must be at least ${definition.min}.`, 'invalid_setting_value');
			}
			if (definition.max !== undefined && value > definition.max) {
				throw settingError(`Setting "${key}" must be at most ${definition.max}.`, 'invalid_setting_value');
			}
			return value;
		}
		case 'string': {
			if (typeof value !== 'string') {
				throw settingError(`Setting "${key}" must be a string.`, 'invalid_setting_value');
			}
			if (definition.maxLength && value.length > definition.maxLength) {
				throw settingError(`Setting "${key}" must be at most ${definition.maxLength} characters.`, 'invalid_setting_value');
			}
			if (/[\u0000-\u001f]/.test(value)) {
				throw settingError(`Setting "${key}" contains control characters.`, 'invalid_setting_value');
			}
			return value;
		}
		default:
			throw settingError(`Setting "${key}" has an unsupported type.`, 'invalid_setting_type', 500);
	}
}

/**
 * Settings store: dual backend. Local = .qase/admin/settings.json; postgres
 * = qase_platform_settings (migration 049). get()/all() fall back to the
 * built-in defaults derived from the registry + current env where sensible.
 */
export function createSettingsStore(options = {}) {
	const environment = options.environment ?? process.env;
	const logger = options.logger;
	const now = options.now ?? (() => Date.now());
	const localFile = options.file ?? defaultSettingsFile();
	const pool = options.pool
		|| (String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase() === 'postgres' && options.createPool?.());
	const mode = String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase() === 'postgres' && (pool || options.usePostgres)
		? 'postgres'
		: 'local';

	let state = { version: 1, settings: {} };
	let loaded = false;
	let lock = Promise.resolve();

	const withLock = task => {
		const run = lock.then(task, task);
		lock = run.catch(() => {});
		return run;
	};

	/** Env-derived defaults (read-only view when nothing is set). */
	function derivedDefaults() {
		return {
			'auth.registration': String(environment.QASE_OPEN_REGISTRATION ?? '').toLowerCase() === 'true'
				? 'open'
				: (String(environment.QASE_PILOT_MODE ?? '').toLowerCase() === 'true' ? 'invite-only' : 'closed'),
			'workers.queue_max_active_jobs': environment.QASE_QUEUE_MAX_ACTIVE_JOBS
				? Number(environment.QASE_QUEUE_MAX_ACTIVE_JOBS)
				: undefined
		};
	}

	async function load() {
		if (loaded) return;
		if (mode === 'postgres') {
			await loadPostgres();
		} else {
			try {
				const parsed = JSON.parse(await readFile(localFile, 'utf8'));
				if (parsed?.version === 1 && parsed.settings && typeof parsed.settings === 'object') {
					state = { version: 1, settings: parsed.settings };
				}
			} catch (error) {
				if (error?.code !== 'ENOENT') logger?.error?.('admin settings store unreadable', error);
			}
		}
		loaded = true;
	}

	async function loadPostgres() {
		const result = await pool.query('SELECT key, value FROM qase_platform_settings WHERE key = ANY($1)', [SETTING_KEYS]);
		for (const row of result.rows) {
			state.settings[row.key] = row.value;
		}
	}

	async function persist() {
		if (mode === 'postgres') return; // postgres writes are per-operation
		await mkdir(path.dirname(localFile), { recursive: true });
		const temporary = `${localFile}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(state, undefined, '\t'), { mode: 0o600 });
		await rename(temporary, localFile);
	}

	async function postgresWrite(key, value, meta) {
		const existing = await pool.query('SELECT 1 FROM qase_platform_settings WHERE key = $1', [key]);
		if (existing.rowCount) {
			await pool.query(
				'UPDATE qase_platform_settings SET value = $2, value_type = $3, updated_by_admin_id = $4, updated_at = CURRENT_TIMESTAMP WHERE key = $1',
				[key, JSON.stringify(value), SETTINGS_REGISTRY[key].type === 'number' ? 'number' : (SETTINGS_REGISTRY[key].type === 'boolean' ? 'boolean' : 'string'), meta?.adminId ?? null]
			);
		} else {
			await pool.query(
				'INSERT INTO qase_platform_settings (key, value, value_type, description, updated_by_admin_id) VALUES ($1, $2, $3, $4, $5)',
				[key, JSON.stringify(value), SETTINGS_REGISTRY[key].type === 'number' ? 'number' : (SETTINGS_REGISTRY[key].type === 'boolean' ? 'boolean' : 'string'), SETTINGS_REGISTRY[key].description, meta?.adminId ?? null]
			);
		}
	}

	/**
	 * All settings with effective values (stored override > derived default >
	 * registry description), including source attribution.
	 */
	async function all() {
		await load();
		const defaults = derivedDefaults();
		const out = [];
		for (const key of SETTING_KEYS) {
			const definition = SETTINGS_REGISTRY[key];
			const stored = state.settings[key];
			const effective = stored !== undefined ? stored : defaults[key];
			out.push({
				key,
				value: stored,
				effectiveValue: effective,
				source: stored !== undefined ? 'admin' : (defaults[key] !== undefined ? 'derived (env/default)' : 'not set'),
				type: definition.type,
				category: definition.category,
				description: definition.description,
				approvalRequired: definition.approvalRequired === true,
				envVarHint: definition.effect === 'runtime' ? 'runtime-overridable' : 'restart required'
			});
		}
		return { generatedAt: new Date(now()).toISOString(), settings: out, categories: [...new Set(SETTING_KEYS.map(key => SETTINGS_REGISTRY[key].category))] };
	}

	async function get(key) {
		await load();
		if (!SETTINGS_REGISTRY[key]) return undefined;
		if (state.settings[key] !== undefined) return state.settings[key];
		return derivedDefaults()[key];
	}

	/**
	 * Validated write. Caller (adminApi) handles approval gating and audit
	 * records; this store only validates + persists + invokes onChange.
	 */
	async function set(key, value, meta = {}) {
		await load();
		const validated = validateSettingValue(key, value);
		return withLock(async () => {
			const previous = state.settings[key];
			state.settings[key] = validated;
			try {
				if (mode === 'postgres') {
					await postgresWrite(key, validated, meta);
				} else {
					await persist();
				}
			} catch (error) {
				state.settings[key] = previous; // restore on write failure
				throw settingError('The settings store could not persist the change.', 'settings_persist_failed', 500);
			}
			if (options.onChange) {
				try { await options.onChange(key, validated, previous, meta); } catch (error) {
					logger?.error?.('settings onChange handler failed', error);
				}
			}
			return { key, value: validated, previousValue: previous === undefined ? null : previous, changedAt: new Date(now()).toISOString() };
		});
	}

	async function remove(key) {
		await load();
		if (!SETTINGS_REGISTRY[key]) return false;
		return withLock(async () => {
			if (state.settings[key] === undefined) return false;
			const previous = state.settings[key];
			delete state.settings[key];
			if (mode === 'postgres') {
				await pool.query('DELETE FROM qase_platform_settings WHERE key = $1', [key]).catch(() => {});
			} else {
				await persist();
			}
			if (options.onChange) {
				try { await options.onChange(key, undefined, previous, { removal: true }); } catch (error) {
					logger?.error?.('settings onChange handler failed', error);
				}
			}
			return true;
		});
	}

	async function check() {
		return { ready: true, backend: mode, settings: Object.keys(state.settings).length };
	}

	return Object.freeze({ all, get, set, remove, check, validateSettingValue });
}

/** Is maintenance mode on? Cheap cached check over the raw settings. */
export function createMaintenanceGate(settingsStore, { logger } = {}) {
	let cached = null; // { on, message, checkedAt }
	const TTL_MS = 2000;

	async function state() {
		if (cached && Date.now() - cached.checkedAt < TTL_MS) return cached;
		try {
			const enabled = await settingsStore.get('maintenance.enabled');
			const message = await settingsStore.get('maintenance.message');
			cached = { on: enabled === true, message: message ?? 'QASE is undergoing maintenance. Please try again shortly.', checkedAt: Date.now() };
		} catch (error) {
			logger?.error?.('maintenance gate read failed', error);
			cached = { on: false, message: null, checkedAt: Date.now() }; // fail-open: never block users on a store error
		}
		return cached;
	}

	/** Drop the cached state so the next state() reads the store fresh. */
	function invalidate() { cached = null; }

	return Object.freeze({ state, invalidate });
}

// ——— infrastructure health matrix ———————————————————————————————————

function withTimeout(promise, ms, label) {
	return Promise.race([
		Promise.resolve(promise).then(value => ({ ok: true, value })),
		new Promise(resolve => setTimeout(() => resolve({ ok: false, timeout: true }), ms))
	]).then(result => result.ok
		? result.value
		: { status: 'unreachable', reason: `${label} probe timed out after ${ms}ms` });
}

async function directorySize(target, { deepLimit = 2 } = {}) {
	// Non-blocking approximate sizing: shallow first levels only. Large trees
	// are reported with a note rather than a full blocking walk.
	const { readdir } = await import('node:fs/promises');
	async function walk(dir, depth) {
		let bytes = 0;
		let names;
		try { names = await readdir(dir); } catch { return 0; }
		for (const name of names) {
			const full = path.join(dir, name);
			try {
				const info = await stat(full);
				if (info.isFile()) bytes += info.size;
				else if (info.isDirectory() && depth < deepLimit) bytes += await walk(full, depth + 1);
			} catch { /* unreadable entry — skip */ }
		}
		return bytes;
	}
	try {
		const info = await stat(target);
		if (!info.isDirectory()) return { bytes: info.size, truncated: false };
		const bytes = await walk(target, 0);
		return { bytes, truncated: true, note: 'shallow scan (2 levels); deep trees are approximated' };
	} catch (error) {
		return { bytes: null, reason: error?.code === 'ENOENT' ? 'directory does not exist' : 'unreadable' };
	}
}

/**
 * The infrastructure view. Reads live from every component the process owns.
 */
export async function infrastructureStatus(options = {}) {
	const services = options.services ?? {};
	const environment = options.environment ?? process.env;
	const executionQueue = options.executionQueue;
	const aiManagement = options.aiManagement;
	const settingsStore = options.settingsStore;
	const now = options.now ?? (() => Date.now());
	const mode = String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase() === 'postgres' ? 'postgres' : 'local';

	const components = {};

	// API process (self) — always live.
	components.api = {
		status: 'ok',
		detail: {
			uptimeSeconds: Math.max(0, Math.round(process.uptime())),
			rssBytes: process.memoryUsage().rss,
			heapUsedBytes: process.memoryUsage().heapUsed,
			pid: process.pid,
			nodeVersion: process.version,
			platform: `${os.platform()} ${os.arch()}`,
			loadavg: os.loadavg(),
			cpuCount: os.cpus()?.length ?? null,
			totalMemoryBytes: os.totalmem?.() ?? null,
			freeMemoryBytes: os.freemem?.() ?? null
		},
		source: 'process (Node.js runtime) + node:os'
	};

	// Readiness — the exact /readyz path.
	try {
		const readiness = services.readiness?.check
			? await withTimeout(services.readiness.check(), PROBE_TIMEOUT_MS, 'readiness')
			: { status: 'unknown', reason: 'no readiness service composed' };
		components.readiness = readiness?.ready === true
			? { status: 'ok', detail: readiness, source: 'services.readiness.check (the /readyz path)' }
			: { status: readiness?.timeout ? 'unreachable' : 'degraded', detail: readiness, source: 'services.readiness.check (the /readyz path)' };
	} catch (error) {
		components.readiness = { status: 'error', reason: error?.message, source: 'services.readiness.check' };
	}

	// Run store health + active runs.
	try {
		const runsCheck = services.runs?.check ? await services.runs.check() : undefined;
		const actives = typeof services.runs?.listLive === 'function' ? services.runs.listLive() : [];
		components.runStore = {
			status: runsCheck?.ready === true ? 'ok' : (runsCheck ? 'degraded' : 'unknown'),
			detail: {
				backend: mode,
				check: runsCheck,
				activeRunIds: actives.map(entry => entry.id)
			},
			source: mode === 'postgres' ? 'run repository check()' : 'local session store (in-process)'
		};
	} catch (error) {
		components.runStore = { status: 'error', reason: error?.message };
	}

	// AI gateway (Phase 6 health).
	if (aiManagement?.providerHealth) {
		try {
			const health = await withTimeout(aiManagement.providerHealth(), PROBE_TIMEOUT_MS, 'ai gateway');
			const configured = (Array.isArray(health) ? health : health?.providers ?? []).some?.(p => p?.configured);
			components.aiGateway = {
				status: configured ? 'ok' : 'degraded',
				detail: health,
				source: 'Phase 6 provider health (config validation over the live gateway)'
			};
		} catch (error) {
			components.aiGateway = { status: 'error', reason: error?.message, source: 'Phase 6 provider health' };
		}
	} else {
		components.aiGateway = { status: 'unknown', reason: 'AI management store not composed' };
	}

	// Queue (distributed only).
	if (executionQueue?.stats) {
		try {
			const stats = await withTimeout(executionQueue.stats(), PROBE_TIMEOUT_MS, 'queue');
			components.queue = {
				status: stats?.timeout ? 'unreachable' : 'ok',
				detail: stats,
				source: 'execution queue stats (distributed mode)'
			};
		} catch (error) {
			components.queue = { status: 'error', reason: error?.message };
		}
	} else {
		components.queue = { status: 'not_applicable', reason: 'no distributed execution queue in local execution mode — the API process executes runs directly' };
	}

	// Workers (separate processes in distributed mode; honest N/A locally).
	components.workers = mode === 'postgres' && executionQueue
		? {
			status: 'not_addressable',
			reason: 'worker probe endpoints (server/worker.js :9174, cellHeartbeatController :9175) are separate processes',
			probe: { worker: 'http://<worker-host>:9174/healthz', cellHeartbeat: 'http://<heartbeat-host>:9175/healthz' }
		}
		: { status: 'not_applicable', reason: 'runs execute in the API process in local mode — no worker processes to probe' };

	// Browser execution environments.
	try {
		const { engineRegistryResolved } = await import('../browserEngines.js');
		const engines = await withTimeout(engineRegistryResolved(), PROBE_TIMEOUT_MS, 'browser engines');
		const available = Array.isArray(engines) ? engines.filter(engine => engine.available).length : 0;
		components.browsers = {
			status: engines?.timeout ? 'unreachable' : (available > 0 ? 'ok' : 'degraded'),
			detail: engines,
			source: 'browserEngines.engineRegistryResolved (local browser registry)'
		};
	} catch (error) {
		components.browsers = { status: 'error', reason: error?.message, source: 'browserEngines' };
	}

	// Storage utilization (store roots).
	const storageRoots = {
		workspace: process.cwd(),
		qaseState: path.join(process.cwd(), '.qase')
	};
	components.storage = { status: 'ok', detail: {}, source: 'fs stat (shallow scan)' };
	for (const [name, target] of Object.entries(storageRoots)) {
		components.storage.detail[name] = await directorySize(target);
	}

	// Settings store (Phase 7).
	if (settingsStore?.check) {
		try {
			const check = await settingsStore.check();
			components.settings = { status: 'ok', detail: check, source: 'Phase 7 settings store' };
		} catch (error) {
			components.settings = { status: 'error', reason: error?.message };
		}
	}

	const statuses = Object.values(components).map(component => component?.status);
	const degraded = statuses.filter(status => status === 'degraded' || status === 'error' || status === 'unreachable').length;
	return {
		generatedAt: new Date(now()).toISOString(),
		mode: { runStore: mode, execution: executionQueue ? 'distributed' : 'local' },
		summary: {
			ok: statuses.filter(status => status === 'ok').length,
			degradedOrError: degraded,
			notApplicable: statuses.filter(status => status === 'not_applicable' || status === 'not_addressable').length,
			unknown: statuses.filter(status => status === 'unknown' || status === undefined).length
		},
		components
	};
}

/**
 * Stuck-run scan: non-terminal runs older than the threshold (settings
 * 'execution.stuck_run_minutes' or the default) are listed with age. In
 * distributed mode it ALSO inspects lease-expired jobs from the queue —
 * a job whose lease expired without completion is stuck by definition.
 */
export async function stuckRunScan(options = {}) {
	const services = options.services ?? {};
	const executionQueue = options.executionQueue;
	const settingsStore = options.settingsStore;
	const now = options.now ?? (() => Date.now());
	const defaultThresholdMinutes = 180;
	let thresholdMinutes = defaultThresholdMinutes;
	try {
		if (settingsStore?.get) {
			const configured = await settingsStore.get('execution.stuck_run_minutes');
			if (typeof configured === 'number' && configured > 0) thresholdMinutes = configured;
		}
	} catch { /* keep default */ }
	const thresholdMs = thresholdMinutes * 60 * 1000;

	const stuck = [];
	// Run-store scan: every stored run, unscoped.
	if (typeof services.runs?.listAll === 'function') {
		try {
			const records = await services.runs.listAll({});
			const terminal = new Set(['done', 'error', 'interrupted', 'awaiting_input', 'cancelled']);
			for (const run of records ?? []) {
				if (terminal.has(run.status)) continue;
				const startedAt = typeof run.createdAt === 'number' ? run.createdAt : Date.parse(run.createdAt ?? '');
				if (!Number.isFinite(startedAt)) continue;
				const ageMs = now() - startedAt;
				if (ageMs > thresholdMs) {
					stuck.push({
						runId: run.id,
						status: run.status,
						ownerUserId: run.ownerUserId ?? null,
						mode: run.mode,
						startedAt: run.createdAt,
						ageMinutes: Math.round(ageMs / 60000),
						thresholdMinutes,
						source: 'run store (non-terminal beyond threshold)'
					});
				}
			}
		} catch { /* run store unavailable — queue scan still applies */ }
	}

	// Distributed: lease-expired jobs.
	const leaseExpired = [];
	if (executionQueue?.listStaleLeases) {
		try {
			leaseExpired.push(...(await executionQueue.listStaleLeases()) ?? []);
		} catch { /* honest absence */ }
	} else if (executionQueue) {
		// The queue contract exposes stats(); stale-lease listing may not exist
		// in every deployment — report the capability honestly.
		leaseExpired.push({ note: 'queue does not expose listStaleLeases(); lease-expiry scan unavailable' });
	}

	return {
		generatedAt: new Date(now()).toISOString(),
		thresholdMinutes,
		stuck,
		stuckCount: stuck.length,
		leaseExpired: leaseExpired.length ? leaseExpired : undefined,
		alert: stuck.length > 0
	};
}

// ——— quota admission ——————————————————————————————————————————————

const ACTIVE_STATUSES = new Set(['running', 'executing', 'started', 'resumed', 'working', 'in_progress', 'queued', 'planning']);

/**
 * Platform concurrent-run admission. Enforced at runs.create — before the
 * session exists. Two layers: the platform-wide cap (settings
 * 'execution.max_active_runs') and the scope's concurrentRuns policy (the
 * Phase 6 policy store, same policyForScope resolution). Existing runs are
 * NEVER touched; only new admissions are rejected.
 */
export function createQuotaAdmission({ runs, settingsStore, aiPolicyGuard, tenantContext, logger } = {}) {
	async function activeRunCount() {
		if (typeof runs?.listAll !== 'function') return { count: 0, scannable: false };
		try {
			const records = await runs.listAll({});
			const active = (records ?? []).filter(run => ACTIVE_STATUSES.has(run.status)
				|| (run.status === 'live' && !['done', 'error', 'interrupted', 'awaiting_input'].includes(run.terminalState ?? 'done')));
			// A run with no terminal marker that is still in the live map counts.
			return { count: active.length, scannable: true };
		} catch (error) {
			logger?.error?.('quota admission run scan failed', error);
			return { count: 0, scannable: false };
		}
	}

	/**
	 * Throws { code: 'run_admission_rejected', status: 429 } when the
	 * platform cap or the scope's concurrentRuns policy is already at
	 * capacity. Returns { allowed: true, ... } otherwise.
	 */
	async function enforceRunAdmission(scope = {}) {
		// Layer 1: platform-wide cap (settings).
		if (settingsStore?.get) {
			try {
				const cap = await settingsStore.get('execution.max_active_runs');
				if (typeof cap === 'number' && cap > 0) {
					const { count, scannable } = await activeRunCount();
					if (scannable && count >= cap) {
						throw Object.assign(
							new Error(`The platform's concurrent run limit is reached (${count} active of ${cap}). Wait for running tests to finish or ask an administrator to raise the limit.`),
							{ code: 'run_admission_rejected', status: 429, quota: { scope: 'platform', active: count, cap } }
						);
					}
				}
			} catch (error) {
				if (error?.code === 'run_admission_rejected') throw error;
				logger?.error?.('platform admission check failed', error); // fail-open on store errors
			}
		}
		// Layer 2: the scope's concurrentRuns policy from the Phase 6 store.
		if (aiPolicyGuard?.policyForScope) {
			try {
				const policy = await aiPolicyGuard.policyForScope(scope);
				const cap = policy?.limits?.concurrentRuns;
				if (typeof cap === 'number' && cap > 0) {
					const records = typeof runs?.listAll === 'function' ? (await runs.listAll({})) : [];
					const inScope = (records ?? []).filter(run => {
						if (!ACTIVE_STATUSES.has(run.status)) return false;
						if (policy.scope === 'platform') return true;
						if (policy.scope === 'organization') return run.organizationId === scope.organizationId || tenantContext?.organizationId === scope.organizationId;
						if (policy.scope === 'user') return run.ownerUserId === scope.userId;
						if (policy.scope === 'project') return run.projectId === scope.projectId;
						return false;
					});
					if (inScope.length >= cap) {
						throw Object.assign(
							new Error(`This ${policy.scope}'s concurrent run limit is reached (${inScope.length} active of ${cap}). Wait for running tests to finish or ask an administrator to raise the quota.`),
							{ code: 'run_admission_rejected', status: 429, quota: { scope: policy.scope, active: inScope.length, cap } }
						);
					}
				}
			} catch (error) {
				if (error?.code === 'run_admission_rejected') throw error;
				logger?.error?.('scope admission check failed', error); // fail-open
			}
		}
		return { allowed: true };
	}

	return Object.freeze({ enforceRunAdmission, activeRunCount });
}
