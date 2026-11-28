import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { redactMetadata } from './auditRedaction.js';

/**
 * Admin control plane — Phase 6 (#21588): centralized AI management.
 *
 * The management layer over the EXISTING model gateway (config.js
 * getConfig/withUserConfiguration + usageCapture pipeline). No parallel
 * business logic: provider/model truth comes from config.js, token usage from
 * run tokenUsage records, quota enforcement plugs into the withUserConfiguration
 * scoping point that every engine turn already flows through.
 *
 * Dual backend, selected exactly like every other QASE service:
 *   local (default)    — .qase/admin/ai.json state file
 *   QASE_RUN_STORE=postgres — qase_quota_policies (migration 050) +
 *                              qase_platform_settings (migration 049)
 *
 * Security rules:
 * - Credential values are NEVER stored here. The gateway's credential
 *   material stays where it already lives (env / user-scoped sealed settings
 *   via auth.saveSettings). The admin credential route only rotates the
 *   instance-level (unscoped) stored config key through saveConfig — sealed
 *   at rest by 0o600 file permissions, same mechanism the Settings UI uses —
 *   and it is approval-gated ('ai.credentials.change').
 * - No read or write API ever returns an apiKey value; presence indicators
 *   only.
 */

// Resolved at CALL time (not module load) so test fixtures that chdir into
// a scratch directory get state anchored there — the same anchoring rule
// the other admin stores use (adminAuth, approvals).
const defaultAiStateFile = () => path.join(process.cwd(), '.qase', 'admin', 'ai.json');

const POLICY_LIMIT_KEYS = Object.freeze(['tokensPerDay', 'runsPerDay', 'aiCallsPerDay', 'concurrentRuns', 'browserSessions', 'storageBytes']);
const PLATFORM_SCOPES = Object.freeze(['user', 'project', 'organization', 'platform']);

const DEFAULT_PRICE_TABLE = Object.freeze({
	// USD per 1M tokens; every figure is an estimate, always labeled as such.
	// Operators replace this table via /api/admin/ai/prices (platform settings).
	'claude-opus-5': { input: 15, output: 75 },
	'claude-sonnet-4': { input: 3, output: 15 },
	'drytis/claude-opus-4.7': { input: 15, output: 75 },
	'drytis/jev-1.13': { input: 2, output: 10 },
	'test/model': { input: 3, output: 15 },
	'default': { input: 3, output: 15 }
});

function policyErrorCode(message, code, status = 400) {
	return Object.assign(new Error(message), { code, status });
}

function cleanLimits(raw) {
	if (raw === null || raw === undefined) return {};
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		throw policyErrorCode('Limits must be an object of numeric caps.', 'invalid_limits');
	}
	const out = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!POLICY_LIMIT_KEYS.includes(key)) continue;
		const number = Number(value);
		if (!Number.isFinite(number) || number < 0) {
			throw policyErrorCode(`Limit ${key} must be a non-negative number.`, 'invalid_limits');
		}
		out[key] = Math.floor(number);
	}
	return out;
}

function cleanModelRules(raw) {
	if (raw === null || raw === undefined) return {};
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		throw policyErrorCode('Model rules must be an object.', 'invalid_model_rules');
	}
	const out = {};
	for (const [model, rule] of Object.entries(raw)) {
		if (typeof model !== 'string' || model.length === 0 || model.length > 128) continue;
		if (rule === 'deny') out[model] = 'deny';
		else if (rule && typeof rule === 'object' && rule.denied === true) out[model] = 'deny';
	}
	return out;
}

function scopeIdentity({ scope, userId, projectId, organizationId } = {}) {
	const normalized = PLATFORM_SCOPES.includes(scope) ? scope : undefined;
	if (!normalized) {
		throw policyErrorCode(`Scope must be one of: ${PLATFORM_SCOPES.join(', ')}.`, 'invalid_scope');
	}
	const id = (value, label) => {
		if (value === undefined || value === null) return undefined;
		const text = String(value);
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(text)) {
			throw policyErrorCode(`Invalid ${label} identifier.`, 'invalid_scope_id');
		}
		return text;
	};
	const user = id(userId, 'user');
	const project = id(projectId, 'project');
	const organization = id(organizationId, 'organization');
	if (normalized === 'user' && !user) throw policyErrorCode('user scope requires userId.', 'invalid_scope');
	if (normalized === 'project' && !project) throw policyErrorCode('project scope requires projectId.', 'invalid_scope');
	if (normalized === 'organization' && !organization) throw policyErrorCode('organization scope requires organizationId.', 'invalid_scope');
	if (normalized === 'platform' && (user || project || organization)) {
		throw policyErrorCode('platform scope takes no tenant ids.', 'invalid_scope');
	}
	return { scope: normalized, userId: user, projectId: project, organizationId: organization };
}

/**
 * Quota enforcement + policy lookup, wired into the gateway scoping point.
 * `services.runs` supplies token consumption; `environment` selects the same
 * backend as the management API so policy and enforcement can never diverge.
 */
export function createAiPolicyGuard(options = {}) {
	const environment = options.environment ?? process.env;
	const runsProvider = typeof options.runsProvider === 'function'
		? options.runsProvider
		: () => options.runs;
	const pool = options.pool;
	const logger = options.logger;
	const store = options.store ?? createAiManagementStore({ environment, pool, logger });

	async function policyForScope({ userId, projectId, organizationId } = {}) {
		try {
			const policies = await store.listPolicies();
			const hasLimits = policy => Boolean(policy?.limits && Object.keys(policy.limits).length);
			// Most specific scope wins: user → project → organization → platform.
			return policies.find(policy => policy.scope === 'user' && policy.userId === userId && hasLimits(policy))
				|| policies.find(policy => policy.scope === 'project' && policy.projectId === projectId && hasLimits(policy))
				|| policies.find(policy => policy.scope === 'organization' && policy.organizationId === organizationId && hasLimits(policy))
				|| policies.find(policy => policy.scope === 'platform' && hasLimits(policy));
		} catch (error) {
			logger?.error?.('ai policy lookup failed', error);
			return undefined; // enforcement fail-open: availability over lockout
		}
	}

	/**
	 * Rejects the run when the scope's tokensPerDay quota is already
	 * exhausted, BEFORE model spend. Returns undefined when allowed.
	 * Throws { code: 'token_quota_exceeded', status: 429 }.
	 */
	async function enforceTokenQuota({ organizationId, userId } = {}) {
		const policy = await policyForScope({ organizationId, userId });
		const cap = policy?.limits?.tokensPerDay;
		if (!cap || cap <= 0) return;
		const startOfDay = startOfUtcDay(Date.now());
		const spent = await tokensSpentSince(startOfDay, { organizationId, userId });
		if (spent >= cap) {
			throw Object.assign(
				new Error(`Daily token quota exhausted for this ${policy.scope} (${spent} of ${cap} tokens). Contact an administrator to raise the limit.`),
				{ code: 'token_quota_exceeded', status: 429, quota: { scope: policy.scope, spent, cap } }
			);
		}
	}

	/** Model restriction check: a denied model is unusable in this scope. */
	async function modelDenied(model, { organizationId, userId } = {}) {
		if (!model) return false;
		const policies = await store.listPolicies().catch(() => []);
		for (const policy of policies) {
			if (policy.modelRules && policy.modelRules[model] === 'deny') {
				// Organization rules apply to their org; platform rules to all.
				if (policy.scope === 'platform') return true;
				if (policy.scope === 'organization' && policy.organizationId && policy.organizationId === organizationId) return true;
			}
		}
		return false;
	}

	function tokensSpentSince(since, scope = {}) {
		const runs = runsProvider();
		if (typeof runs?.listAll !== 'function') return Promise.resolve(0);
		return runs.listAll.call(runs, {}).then(records => {
			let total = 0;
			for (const run of Array.isArray(records) ? records : []) {
				if (!run || !run.tokenUsage) continue;
				// User-scoped quotas count only that user's runs; org/platform
				// scope counts every run in the store (single-tenant instance:
				// all runs belong to the one organization).
				if (scope.userId && run.ownerUserId && run.ownerUserId !== scope.userId) continue;
				const created = typeof run.createdAt === 'number' ? run.createdAt : Date.parse(run.createdAt);
				if (!Number.isFinite(created) || created < since) continue;
				total += Number(run.tokenUsage.totalTokens ?? 0) || 0;
			}
			return total;
		}).catch(() => 0);
	}

	return Object.freeze({ enforceTokenQuota, modelDenied, policyForScope });
}

function startOfUtcDay(epoch = Date.now()) {
	const date = new Date(epoch);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Management store (the admin-facing API surface):
 *   listProviders / providerHealth / listModels / usage / priceTable
 *   policy CRUD, credential rotation (approval-gated by the API layer).
 */
export function createAiManagementStore(options = {}) {
	const environment = options.environment ?? process.env;
	const logger = options.logger;
	const now = options.now ?? (() => Date.now());
	const localFile = options.file ?? defaultAiStateFile();
	const pool = options.pool
		|| (String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase() === 'postgres' && options.createPool?.());
	const mode = String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase() === 'postgres' && (pool || options.usePostgres)
		? 'postgres'
		: 'local';

	// ——— shared state ————————————————————————————————————————————————
	let state = { version: 1, policies: [], priceTable: {}, credentials: {} };
	let loaded = false;
	let lock = Promise.resolve();

	function withLock(task) {
		const run = lock.then(task, task);
		lock = run.catch(() => {});
		return run;
	}

	async function load() {
		if (loaded) return;
		if (mode === 'postgres') {
			await loadPostgres();
		} else {
			try {
				const parsed = JSON.parse(await readFile(localFile, 'utf8'));
				if (parsed?.version === 1) {
					state = { version: 1, policies: Array.isArray(parsed.policies) ? parsed.policies : [], priceTable: parsed.priceTable ?? {}, credentials: parsed.credentials ?? {} };
				}
			} catch (error) {
				if (error?.code !== 'ENOENT') {
					logger?.error?.('ai management store unreadable', error);
				}
			}
		}
		loaded = true;
	}

	async function persist() {
		if (mode === 'postgres') return; // postgres writes are per-operation
		await mkdir(path.dirname(localFile), { recursive: true });
		const temporary = `${localFile}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
		await rename(temporary, localFile);
	}

	// ——— local backend ———————————————————————————————————————————————
	async function loadPostgres() {
		state.policies = await policiesFromPostgres();
		state.priceTable = await platformSettingFromPostgres('ai.priceTable');
		state.credentials = await platformSettingFromPostgres('ai.credentials');
	}

	async function policiesFromPostgres() {
		const result = await pool.query('SELECT id, scope, organization_id, project_id, user_id, limits, model_rules, updated_at, created_at FROM qase_quota_policies ORDER BY created_at DESC');
		return result.rows.map(row => ({
			id: String(row.id),
			scope: row.scope,
			organizationId: row.organization_id ? String(row.organization_id) : undefined,
			projectId: row.project_id ? String(row.project_id) : undefined,
			userId: row.user_id ? String(row.user_id) : undefined,
			limits: row.limits ?? {},
			modelRules: row.model_rules ?? {},
			createdAt: new Date(row.created_at).getTime(),
			updatedAt: new Date(row.updated_at).getTime()
		}));
	}

	async function platformSettingFromPostgres(key) {
		const result = await pool.query('SELECT value FROM qase_platform_settings WHERE key = $1', [key]);
		return result.rows[0]?.value ?? {};
	}

	async function platformSettingToPostgres(key, value) {
		await pool.query(
			`INSERT INTO qase_platform_settings (key, value, value_type, updated_at)
			 VALUES ($1, $2::jsonb, 'json', CURRENT_TIMESTAMP)
			 ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = CURRENT_TIMESTAMP`,
			[key, JSON.stringify(value)]
		);
	}

	// ——— price table ————————————————————————————————————————————————
	async function getPriceTable() {
		await load();
		return { ...DEFAULT_PRICE_TABLE, ...state.priceTable };
	}

	async function setPriceTable(table) {
		if (typeof table !== 'object' || Array.isArray(table)) {
			throw policyErrorCode('Price table must be an object of model → { input, output } USD per 1M tokens.', 'invalid_price_table');
		}
		const clean = {};
		for (const [model, prices] of Object.entries(table)) {
			if (typeof model !== 'string' || model.length === 0 || model.length > 128) continue;
			if (!prices || typeof prices !== 'object') continue;
			const input = Number(prices.input);
			const output = Number(prices.output);
			if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) {
				// A present-but-invalid price is a configuration error: reject
				// loudly rather than silently dropping (silent drops would let
				// a typo'd table report wrong costs).
				throw policyErrorCode(`Price for ${model} must be non-negative numbers (USD per 1M tokens).`, 'invalid_price_entry');
			}
			clean[model] = { input, output };
		}
		await withLock(async () => {
			await load();
			state.priceTable = clean;
			if (mode === 'postgres') await platformSettingToPostgres('ai.priceTable', clean);
			await persist();
		});
		return getPriceTable();
	}

	/** Estimated USD cost for a model/token pair, always labeled an estimate. */
	function estimateCost(priceTable, model, usage) {
		const prices = priceTable[model] ?? priceTable.default;
		if (!prices) return undefined;
		const input = Number(usage?.inputTokens ?? 0) || 0;
		const output = Number(usage?.outputTokens ?? 0) || 0;
		return {
			usd: Math.round((input / 1_000_000 * prices.input + output / 1_000_000 * prices.output) * 1_000_000) / 1_000_000,
			estimate: true,
			model
		};
	}

	// ——— policies ————————————————————————————————————————————————
	async function listPolicies() {
		await load();
		return state.policies.map(record => ({ ...record }));
	}

	async function upsertPolicy({ scope, userId, projectId, organizationId, limits, modelRules, updatedBy }) {
		const identity = scopeIdentity({ scope, userId, projectId, organizationId });
		const cleanedLimits = cleanLimits(limits);
		const cleanedRules = cleanModelRules(modelRules);
		if (!Object.keys(cleanedLimits).length && !Object.keys(cleanedRules).length) {
			throw policyErrorCode('A policy needs at least one limit or model rule.', 'empty_policy');
		}
		const record = {
			id: randomUUID(),
			...identity,
			limits: cleanedLimits,
			modelRules: cleanedRules,
			updatedBy,
			createdAt: now(),
			updatedAt: now()
		};
		await withLock(async () => {
			await load();
			const existing = findPolicyByScope(state.policies, identity);
			if (existing) {
				existing.limits = cleanedLimits;
				existing.modelRules = cleanedRules;
				existing.updatedAt = now();
				if (updatedBy) existing.updatedBy = updatedBy;
				record.id = existing.id;
				record.createdAt = existing.createdAt;
				if (mode === 'postgres') await upsertPolicyPostgres(record);
				await persist();
				return;
			}
			state.policies.push(record);
			if (mode === 'postgres') await upsertPolicyPostgres(record);
			await persist();
		});
		return { ...record };
	}

	function findPolicyByScope(policies, identity) {
		return policies.find(policy =>
			policy.scope === identity.scope
			&& (policy.userId ?? undefined) === identity.userId
			&& (policy.projectId ?? undefined) === identity.projectId
			&& (policy.organizationId ?? undefined) === identity.organizationId);
	}

	async function upsertPolicyPostgres(record) {
		const existing = await pool.query('SELECT id FROM qase_quota_policies WHERE scope = $1 AND COALESCE(organization_id::text, \'\') = $2 AND COALESCE(project_id::text, \'\') = $3 AND COALESCE(user_id::text, \'\') = $4', [
			record.scope, record.organizationId ?? '', record.projectId ?? '', record.userId ?? ''
		]);
		const modelRules = JSON.stringify(record.modelRules ?? {});
		const limitsJson = JSON.stringify(record.limits);
		if (existing.rows.length) {
			await pool.query('UPDATE qase_quota_policies SET limits = $2::jsonb, model_rules = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1::uuid', [
				String(existing.rows[0].id), limitsJson, modelRules
			]);
		} else {
			await pool.query(
				`INSERT INTO qase_quota_policies (id, scope, organization_id, project_id, user_id, limits, model_rules)
				 VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6::jsonb, $7::jsonb)`,
				[record.id, record.scope, record.organizationId ?? null, record.projectId ?? null, record.userId ?? null, limitsJson, modelRules]
			);
		}
	}

	async function removePolicy(policyId) {
		const id = String(policyId ?? '');
		if (!/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw policyErrorCode('Invalid policy id.', 'invalid_policy_id');
		let removed = false;
		await withLock(async () => {
			await load();
			const index = state.policies.findIndex(policy => policy.id === id);
			if (index >= 0) {
				state.policies.splice(index, 1);
				removed = true;
			}
			if (mode === 'postgres' && removed) {
				await pool.query('DELETE FROM qase_quota_policies WHERE id = $1::uuid', [id]);
			}
			await persist();
		});
		if (!removed) throw policyErrorCode('No such policy.', 'not_found', 404);
		return true;
	}

	// ——— credential metadata —————————————————————————————————————
	/**
	 * Rotating credentials is the ONLY write here: it records WHEN the
	 * instance key changed and WHO rotated it. The VALUE is written through
	 * config.saveConfig (the existing sealed-instance mechanism) by the API
	 * layer — this store never sees the value.
	 */
	async function recordCredentialRotation(provider, { rotatedBy, viaApproval } = {}) {
		const name = String(provider ?? '').trim();
		if (!name || name.length > 64) throw policyErrorCode('A provider name is required.', 'invalid_provider');
		const stamp = now();
		await withLock(async () => {
			await load();
			state.credentials[name] = { rotatedAt: stamp, rotatedBy, viaApproval: viaApproval === true, hint: '•••• (presence only — value never stored or returned)' };
			if (mode === 'postgres') await platformSettingToPostgres('ai.credentials', state.credentials);
			await persist();
		});
		return { provider: name, rotatedAt: stamp, viaApproval: viaApproval === true };
	}

	async function credentialMetadata() {
		await load();
		return { ...state.credentials };
	}

	return Object.freeze({
		mode,
		getPriceTable, setPriceTable,
		listPolicies, upsertPolicy, removePolicy,
		recordCredentialRotation, credentialMetadata,
		estimateCostFor: async (model, usage) => estimateCost(await getPriceTable(), model, usage)
	});
}
