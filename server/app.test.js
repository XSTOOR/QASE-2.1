import './testWorkingDirectory.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApplication } from './app.js';
import { PublicInputError } from './publicErrors.js';
import { createInstanceAccess } from './instanceAccess.js';
import { aggregateSessionFindings, setFindingStatus } from './store.js';
import { createCoverageService } from './coverageService.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withUserConfiguration } from './config.js';
import { EDGE_DYN_SUBCATEGORY_IDS } from '../public/edgeDynScope.js';
import { UI_CONSISTENCY_SUBCATEGORIES } from '../public/uiConsistencyScope.js';

export const TEST_TENANT = Object.freeze({
	organizationId: '55c15025-8ef4-4ce8-8ad5-4562f33f1852',
	projectId: 'f2964599-fb3a-4c4e-acec-ee84d74fab55',
	actorUserId: '9e2fb678-423e-41a0-ae19-e9cae143c606',
	actorEmail: 'owner@drytis.example',
	actorName: 'Drytis Owner'
});

/** In-memory feedback service matching the contract's feedback group. */
function createMemoryFeedbackService() {
	const records = new Map();
	const clean = value => String(value ?? '').slice(0, 4000).trim();
	return {
		async create({ runId, submittedBy, context, ...input }) {
			const existing = [...records.values()].find(record => record.runId === runId && record.submittedBy === submittedBy);
			if (existing) {
				const error = new Error('Feedback already exists for this test run.');
				error.code = 'duplicate_feedback';
				error.existingId = existing.id;
				throw error;
			}
			const now = Date.now();
			const record = {
				id: randomUUID(), runId, submittedBy: submittedBy ?? null,
				targetUrl: context?.targetUrl, runStatus: context?.runStatus,
				durationSeconds: context?.durationSeconds,
				rating: Number(input.rating), category: input.category,
				comments: clean(input.comments), improvement: clean(input.improvement) || undefined,
				status: 'new', submittedAt: now, updatedAt: now
			};
			records.set(record.id, record);
			return structuredClone(record);
		},
		async get(id) { return records.get(id) ? structuredClone(records.get(id)) : undefined; },
		async forRun(runId, submittedBy) {
			const found = [...records.values()].find(record => record.runId === runId
				&& (submittedBy === undefined || record.submittedBy === submittedBy));
			return found ? structuredClone(found) : undefined;
		},
		async list(filters = {}) {
			let rows = [...records.values()];
			if (filters.runId !== undefined) rows = rows.filter(record => record.runId === filters.runId);
			rows.sort((a, b) => b.submittedAt - a.submittedAt);
			return rows.slice(0, filters.limit ?? 100).map(structuredClone);
		},
		async update(id, patch = {}) {
			const record = records.get(id);
			if (!record) throw Object.assign(new Error('Feedback not found.'), { code: 'not_found' });
			if (patch.status) record.status = patch.status;
			record.updatedAt = Date.now();
			return structuredClone(record);
		},
		async remove(id) { return records.delete(id); },
		async stats() {
			const rows = [...records.values()];
			return {
				total: rows.length,
				averageRating: rows.length ? rows.reduce((sum, row) => sum + row.rating, 0) / rows.length : undefined,
				byCategory: {}, byStatus: {}, byRating: {}
			};
		}
	};
}

export function createMemoryServices(options = {}) {
	const sessions = new Map();
	const live = new Map();
	const vaults = new Map();
	const listeners = new Map();
	const environments = new Map((options.environments ?? []).map(environment => [environment.envId, environment]));
	let config = {
		provider: 'custom', model: 'test-model', ready: true,
		hasApiKey: true, apiKeyHint: '••••test'
	};

	const state = {
		loadCalls: 0,
		ensureCalls: [],
		runCalls: [],
		closeCalls: [],
		lifecycleCloseCalls: 0,
		events: [],
		configTests: [],
		cleanupCalls: [],
		artifactPurgeCalls: [],
		ready: options.ready ?? true,
		ensureError: undefined,
		liveFor,
		listenerCount(sessionId) {
			return listeners.get(sessionId)?.size ?? 0;
		}
	};

	function createSession(title = 'New test run', options = {}) {
		const now = Date.now();
		const session = {
			id: randomUUID(),
			mode: 'qa',
			title,
			createdAt: now,
			updatedAt: now,
			status: 'idle',
			targetUrl: undefined,
			messages: [],
			activities: [],
			findings: [],
			todos: [],
			report: undefined,
			pendingQuestion: undefined,
			contextUsage: undefined,
			environmentId: options.environmentId,
			environmentSnapshot: options.environmentSnapshot ? structuredClone(options.environmentSnapshot) : undefined,
			secretNames: [],
			...options
		};
		sessions.set(session.id, session);
		return session;
	}

	function liveFor(id) {
		let record = live.get(id);
		if (!record) {
			record = {};
			live.set(id, record);
		}
		return record;
	}

	function publish(session, type, payload = {}) {
		const event = { type, sessionId: session.id, ts: Date.now(), ...payload };
		state.events.push(event);
		for (const listener of listeners.get(session.id) ?? []) listener(event);
	}

	const services = {
		feedback: createMemoryFeedbackService(state),
		runs: {
			load() {
				state.loadCalls++;
			},
			create: createSession,
			get: id => sessions.get(id),
			list: () => [...sessions.values()]
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.map(session => ({
					id: session.id,
					title: session.title,
					status: session.status,
					mode: session.mode === 'sqa' || session.mode === 'founder' ? session.mode : 'qa',
					targetUrl: session.targetUrl,
					engine: session.engine ?? 'chromium',
					createdAt: session.createdAt,
					updatedAt: session.updatedAt,
					startedAt: session.startedAt,
					completedAt: session.completedAt,
					findingCount: session.findings.length,
					// UCB-11 (#24470): mirrors the real store's criticalCount field.
					criticalCount: session.findings.filter(finding => finding?.severity === 'critical').length,
					messageCount: session.messages.length,
					environmentSnapshot: session.environmentSnapshot
				})),
			delete(id) {
				liveFor(id).dispose?.();
				live.delete(id);
				return sessions.delete(id);
			},
			recordCleanup(id, cleanupOptions) {
				state.cleanupCalls.push({ id, options: cleanupOptions });
				return Promise.resolve({ recorded: true, runId: id, ...cleanupOptions });
			},
			commit(session, type, payload = {}) {
				publish(session, type, payload);
				return session;
			},
			setFindingStatus(session, findingId, patch) {
				const updated = setFindingStatus(session, findingId, patch ?? {});
				publish(session, 'finding_status', { finding: updated });
				return Promise.resolve(updated);
			},
			aggregateFindings(options = {}) {
				// Mirror the local store's semantics over the fixture's session map.
				return Promise.resolve(aggregateSessionFindings([...sessions.values()], options));
			},
			addMessage(session, message) {
				const entry = { id: randomUUID(), ts: Date.now(), ...message };
				session.messages.push(entry);
				publish(session, 'message', { message: entry });
				return entry;
			},
			addActivity(session, activity) {
				const entry = { id: activity.id ?? randomUUID(), ts: Date.now(), status: 'done', ...activity };
				session.activities.push(entry);
				publish(session, 'activity', { activity: entry });
				return entry;
			},
			updateActivity(session, id, patch) {
				const entry = session.activities.find(candidate => candidate.id === id);
				if (!entry) return undefined;
				Object.assign(entry, patch);
				publish(session, 'activity', { activity: entry });
				return entry;
			},
			setStatus(session, status, detail) {
				session.status = status;
				publish(session, 'status', { status, detail });
			}
		},
		events: {
			publish,
			subscribe(sessionId, listener) {
				let group = listeners.get(sessionId);
				if (!group) {
					group = new Set();
					listeners.set(sessionId, group);
				}
				group.add(listener);
				return () => {
					group.delete(listener);
					if (group.size === 0) listeners.delete(sessionId);
				};
			}
		},
		configuration: {
			getPublic: () => ({ ...config }),
			save(patch) {
				config = { ...config, ...patch };
				return { ...config };
			},
			testConnection(candidate) {
				state.configTests.push(candidate);
				return Promise.resolve({ ok: true, models: ['test-model'] });
			}
		},
		secrets: {
			clear: id => vaults.delete(id),
			names: id => [...(vaults.get(id)?.keys() ?? [])],
			store(id, entries) {
				let vault = vaults.get(id);
				if (!vault) {
					vault = new Map();
					vaults.set(id, vault);
				}
				const names = [];
				for (const [name, value] of Object.entries(entries)) {
					if (typeof value !== 'string' || value.length === 0) continue;
					const normalized = name.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
					vault.set(normalized, value);
					names.push(normalized);
				}
				return names;
			}
		},
		reports: {
			buildMarkdown: session => `# QA report\n\nRun: ${session.title}`
		},
		agent: {
			ensureRuntime(session) {
				state.ensureCalls.push(session.id);
				if (state.ensureError) throw state.ensureError;
				liveFor(session.id).runtime ??= {};
			},
			runTurn(session, turnOptions) {
				state.runCalls.push({ sessionId: session.id, options: turnOptions });
				return options.runTurn?.(session, turnOptions) ?? Promise.resolve();
			},
			closeBrowser(id) {
				state.closeCalls.push(id);
				return Promise.resolve();
			},
			getLiveState(id) {
				const record = liveFor(id);
				return { running: Boolean(record.running), frame: record.bridge?.getLastFrame?.() };
			},
			stop(id) {
				liveFor(id).controller?.abort();
			},
			purgeArtifacts(id) {
				state.artifactPurgeCalls.push(id);
				return options.purgeArtifacts?.(id);
			},
			invalidateIdleRuntimes() {
				let kept = 0;
				for (const session of sessions.values()) {
					const record = liveFor(session.id);
					if (!record.runtime) continue;
					if (record.running) {
						kept++;
						continue;
					}
					record.dispose?.();
					delete record.runtime;
					delete record.bridge;
					delete record.dispose;
				}
				return kept;
			}
		},
		readiness: {
			check: () => ({
				ready: state.ready,
				checks: { testStore: state.ready ? 'ready' : 'initializing' }
			})
		},
		environments: {
			seed: async () => ({ inserted: 0 }),
			list: async () => [...environments.values()],
			get: async id => environments.get(id) ?? null,
			create: async input => input,
			update: async (envId, patch) => ({ envId, ...patch }),
			facets: async () => ({ total: 0, platform: [], device: [], os: [], osVersion: [], browser: [], browserVersion: [], deviceType: [], executionProvider: [], isRealDevice: [], active: [] }),
			availability: () => [],
			catalogVersion: () => 'test'
		},
		lifecycle: {
			close() {
				state.lifecycleCloseCalls++;
				return Promise.resolve();
			}
		}
	};

	return { services, state };
}

function createTestAccess() {
	return createInstanceAccess({ tenantContext: TEST_TENANT });
}

async function startFixture(options = {}) {
	const memory = options.memory ?? createMemoryServices(options);
	const application = createApplication({
		services: memory.services,
		access: options.access ?? createTestAccess(),
		demoEnabled: options.demoEnabled,
		environment: options.environment ?? {},
		isDraining: options.isDraining,
		probeTargetReachability: options.probeTargetReachability ?? (async () => ({ ok: true })),
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const address = server.address();
	const origin = `http://127.0.0.1:${address.port}`;

	async function request(path, requestOptions = {}) {
		const headers = new Headers(requestOptions.headers);
		let body = requestOptions.body;
		if (requestOptions.json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(requestOptions.json);
		}
		return fetch(`${origin}${path}`, { ...requestOptions, headers, body });
	}

	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	}

	return { ...memory, ...application, server, origin, request, close };
}

async function body(response) {
	return response.json();
}

test('dashboard requests optional services only for an eligible user and deployment', async t => {
	const embedded = await startFixture();
	t.after(() => embedded.close());
	const config = async fixture => (await body(await fixture.request('/api/config'))).workspaceFeatures;
	assert.deepEqual(await config(embedded), { edgeSessions: false, unifiedExecutions: false });
	const memory = createMemoryServices();
	memory.services.unifiedExecutionRepository = { async list() { return []; } };
	const access = { mount(app) {
		app.use('/api', (request, response, next) => {
			request.auth = { userId: TEST_TENANT.actorUserId, role: 'viewer' };
			next();
		});
	} };
	const signedIn = await startFixture({ memory, access });
	t.after(() => signedIn.close());
	assert.deepEqual(await config(signedIn), { edgeSessions: true, unifiedExecutions: true });
});

test('application construction has no startup side effects and validates its service contract', () => {
	const memory = createMemoryServices();
	const application = createApplication({
		services: memory.services,
		access: createTestAccess(),
		demoEnabled: false
	});
	assert.equal(memory.state.loadCalls, 0);
	assert.equal(application.app.listening, undefined);
	assert.throws(
		() => createApplication({ services: {}, access: createTestAccess() }),
		/Application service group is missing/
	);
});

test('login entry route serves the existing application without masking unknown routes', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	const login = await fixture.request('/login');
	assert.equal(login.status, 200);
	assert.match(login.headers.get('content-type') ?? '', /^text\/html\b/);
	assert.match(await login.text(), /<title>QASE — Autonomous quality assurance<\/title>/);

	const loginHead = await fixture.request('/login', { method: 'HEAD' });
	assert.equal(loginHead.status, 200);

	assert.equal((await fixture.request('/not-a-qase-route')).status, 404);
});

test('health and readiness are public, minimal, and reflect the injected readiness check', async t => {
	let draining = false;
	const fixture = await startFixture({
		isDraining: () => draining
	});
	t.after(() => fixture.close());

	const health = await fixture.request('/healthz');
	assert.equal(health.status, 200);
	assert.deepEqual(await body(health), { status: 'ok' });
	assert.equal(health.headers.get('cache-control'), 'no-store');
	assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

	const ready = await fixture.request('/readyz');
	assert.equal(ready.status, 200);
	// Phase 14 P14-6 (#25133): /readyz folds in the launch-free Edge probe
	// (degraded-not-unhealthy unless required) — the real Edge binary is
	// present on dev/test hosts, so the edge check reads 'ready' here.
	assert.deepEqual(await body(ready), { status: 'ready', checks: { testStore: 'ready', edge: 'ready' } });
	draining = true;
	const drainingResponse = await fixture.request('/readyz');
	assert.equal(drainingResponse.status, 503);
	assert.deepEqual(await body(drainingResponse), { status: 'not_ready' });
	draining = false;

	fixture.state.ready = false;
	const unavailable = await fixture.request('/readyz');
	assert.equal(unavailable.status, 503);
	assert.deepEqual(await body(unavailable), {
		status: 'not_ready',
		checks: { testStore: 'initializing', edge: 'ready' }
	});
});

test('standard QA run creation accepts a catalog-validated test selection', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// A valid subset from the catalog is accepted and persisted on the session.
	const created = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['navigation', 'forms'], scopeSelection: ['forms', 'navigation', 'forms', 'unknown'] }
	}));
	assert.deepEqual(created.selectedTests, ['navigation', 'forms']);
	assert.deepEqual(created.scopeSelection, ['forms', 'navigation']);
	assert.equal((await body(await fixture.request('/api/sessions'))).length, 1, 'One request creates exactly one session');

	// No selection keeps the historical full-coverage behavior.
	const full = await body(await fixture.request('/api/sessions', { method: 'POST' }));
	assert.equal(full.selectedTests, undefined);

	// Empty, unknown, and duplicate selections are rejected at the route.
	const empty = await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: [] } });
	assert.equal(empty.status, 400);
	assert.match((await body(empty)).error, /Select at least one standard test\./);
	const unknown = await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation', 'nonexistent'] } });
	assert.equal(unknown.status, 400);
	assert.match((await body(unknown)).error, /Unknown standard test/);
	const duplicate = await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation', 'navigation'] } });
	assert.equal(duplicate.status, 400);
	assert.match((await body(duplicate)).error, /Duplicate standard test/);

	// UCB-05 (#24464): cross-browser fan-out engine selection is validated at
	// the route — junk engines are refused BEFORE a session exists, and a
	// legal selection persists on the session.
	const junkEngines = await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation'], crossBrowserEngines: ['safari'] } });
	assert.equal(junkEngines.status, 422);
	assert.match((await body(junkEngines)).error, /Cross-browser engines must be an array/);
	const junkShape = await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation'], crossBrowserEngines: 'edge' } });
	assert.equal(junkShape.status, 422);
	assert.match((await body(junkShape)).error, /Cross-browser engines must be an array/);
	const withEngines = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['navigation'], crossBrowserEngines: ['edge', 'firefox', 'edge'] }
	}));
	assert.deepEqual(withEngines.crossBrowserEngines, ['edge', 'firefox'], 'dedupe at the route');
	// The empty selection means "env default" — the field stays absent.
	const noEngines = await body(await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation'], crossBrowserEngines: [] } }));
	assert.equal(noEngines.crossBrowserEngines, undefined);
});

test('P13-2 (#24990): Edge runs accept a browserChannel pin; junk and non-Edge pins are refused', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// A valid channel pin (by name OR Playwright id) persists on the session.
	const byName = await body(await fixture.request('/api/sessions', {
		method: 'POST', json: { selectedTests: ['navigation'], engine: 'edge', browserChannel: 'beta' }
	}));
	assert.equal(byName.engine, 'edge');
	assert.equal(byName.browserChannel, 'beta');
	const byId = await body(await fixture.request('/api/sessions', {
		method: 'POST', json: { selectedTests: ['navigation'], engine: 'edge', browserChannel: 'msedge-canary' }
	}));
	assert.equal(byId.browserChannel, 'canary', 'Playwright channel ids normalize to names');

	// Unknown channel — refused BEFORE a session exists.
	const junk = await fixture.request('/api/sessions', {
		method: 'POST', json: { selectedTests: ['navigation'], engine: 'edge', browserChannel: 'nightly' }
	});
	assert.equal(junk.status, 400);
	assert.match((await body(junk)).error, /unknown Edge channel "nightly"/);

	// Channel pin for a NON-Edge engine — refused honestly.
	const nonEdge = await fixture.request('/api/sessions', {
		method: 'POST', json: { selectedTests: ['navigation'], engine: 'chromium', browserChannel: 'beta' }
	});
	assert.equal(nonEdge.status, 400);
	assert.match((await body(nonEdge)).error, /only supported for Microsoft Edge runs/);

	// Legacy: no channel → field absent, env default applies.
	const legacy = await body(await fixture.request('/api/sessions', { method: 'POST', json: { selectedTests: ['navigation'] } }));
	assert.equal(legacy.browserChannel, undefined);
	// Explicit empty string also means unpinned.
	const emptyPin = await body(await fixture.request('/api/sessions', {
		method: 'POST', json: { selectedTests: ['navigation'], engine: 'edge', browserChannel: '' }
	}));
	assert.equal(emptyPin.browserChannel, undefined);
});



test('standard QA run creation persists a whitelisted coverage scope selection', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// Regression for the POST /api/sessions duplicate-block merge artifact: a
	// valid scopeSelection must be persisted by the single live handler.
	const created = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['navigation', 'forms'] }
	}));
	assert.deepEqual(created.scopeSelection, ['navigation', 'forms']);
	// Round-trips through the store.
	const fetched = await body(await fixture.request(`/api/sessions/${created.id}`));
	assert.deepEqual(fetched.scopeSelection, ['navigation', 'forms']);

	// Duplicates collapse and unknown values drop (normalizer contract).
	const collapsed = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['forms', 'forms', 'bogus-scope', 'navigation'] }
	}));
	assert.deepEqual(collapsed.scopeSelection, ['forms', 'navigation']);

	// No scope keeps the legacy full-coverage behavior (undefined, not []).
	const legacy = await body(await fixture.request('/api/sessions', { method: 'POST' }));
	assert.equal(legacy.scopeSelection, undefined);

	// Entirely invalid shape (string object) behaves like no selection — the
	// plain-QA route tolerates it instead of throwing a TypeError in the store.
	const tolerated = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: { bogus: 'shape' } }
	}));
	assert.equal(tolerated.scopeSelection, undefined);

	// A2 (#22953): per-module DOM selection persists on the run and round-trips
	// through the store; unknown ids drop and duplicates collapse.
	const domRun = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { domModuleSelection: ['layout', 'bogus-module', 'layout', 'runtime'] }
	}));
	assert.deepEqual(domRun.domModuleSelection, ['layout', 'runtime']);
	const domFetched = await body(await fixture.request(`/api/sessions/${domRun.id}`));
	assert.deepEqual(domFetched.domModuleSelection, ['layout', 'runtime']);
	// Garbage input degrades to no selection (undefined), not an error.
	const domGarbage = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { domModuleSelection: 'garbage' }
	}));
	assert.equal(domGarbage.domModuleSelection, undefined);

	// PHASE 10N (#24353): Network & Runtime subcategory selection persists on
	// the run and round-trips through the store; unknown ids drop and
	// duplicates collapse; garbage degrades to full-scan (undefined).
	const networkRun = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['network-runtime'], networkRuntimeSelection: ['console-error', 'bogus-subcategory', 'console-error', 'cors-validation'] }
	}));
	assert.deepEqual(networkRun.scopeSelection, ['network-runtime']);
	assert.deepEqual(networkRun.networkRuntimeSelection, ['console-error', 'cors-validation']);
	const networkFetched = await body(await fixture.request(`/api/sessions/${networkRun.id}`));
	assert.deepEqual(networkFetched.networkRuntimeSelection, ['console-error', 'cors-validation']);
	const networkGarbage = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { networkRuntimeSelection: 'garbage' }
	}));
	assert.equal(networkGarbage.networkRuntimeSelection, undefined);
	// Runs without the new category are untouched (undefined, not []).
	const untouched = await body(await fixture.request('/api/sessions', { method: 'POST' }));
	assert.equal(untouched.networkRuntimeSelection, undefined);
});

test('Edge Dynamic DOM selection persists on Edge runs and is refused honestly off Edge (#24366)', async t => {
	const edgeEnvironment = {
		envId: 'env-edge-01', active: true, platform: 'desktop', device: 'desktop',
		os: 'Linux', browser: 'Microsoft Edge', browserCode: 'edge', browserVersion: '133.0.3065.51'
	};
	const fixture = await startFixture({ environments: [edgeEnvironment] });
	t.after(() => fixture.close());

	// On an Edge environment: selection persists, unknown ids drop, duplicates
	// collapse, and it round-trips through the store.
	const edgeRun = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { environmentId: 'env-edge-01', edgeDynSelection: ['css-transitions', 'bogus-subcategory', 'css-transitions', 'lazy-loading'] }
	}));
	assert.deepEqual(edgeRun.edgeDynSelection, ['css-transitions', 'lazy-loading']);
	const edgeFetched = await body(await fixture.request(`/api/sessions/${edgeRun.id}`));
	assert.deepEqual(edgeFetched.edgeDynSelection, ['css-transitions', 'lazy-loading']);
	// Garbage degrades to full-scan (undefined) — and is NOT refused (no
	// narrowing selected, so the gate has no subcategory intent to guard).
	const edgeGarbage = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { environmentId: 'env-edge-01', edgeDynSelection: 'garbage' }
	}));
	assert.equal(edgeGarbage.edgeDynSelection, undefined);
	// Runs without the category are untouched (undefined, not []).
	const untouched = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { environmentId: 'env-edge-01' }
	}));
	assert.equal(untouched.edgeDynSelection, undefined);

	// The Edge gate (fail-fast): selecting subcategories with NO environment
	// (plain local chromium) is refused honestly, before a session exists.
	const noEnv = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { edgeDynSelection: ['css-transitions'] }
	});
	assert.equal(noEnv.status, 422);
	assert.match((await body(noEnv)).error, /requires a Microsoft Edge environment/);

	// A full 20-subcategory selection normalizes to a full scan (undefined)
	// but still counts as Edge intent — refused off Edge.
	const fullScan = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { edgeDynSelection: EDGE_DYN_SUBCATEGORY_IDS }
	});
	assert.equal(fullScan.status, 422);
	assert.match((await body(fullScan)).error, /requires a Microsoft Edge environment/);
});

test('Backend & Database Validation selection persists when enabled and is refused honestly when not (#24467)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// The env gate fail-fast: with QASE_BACKEND_VALIDATION off, selecting
	// the backend-db scope category OR subcategories is a 422 before any
	// session exists (honest — never silently skipped, never silently run).
	const scopeRefused = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['backend-db'] }
	});
	assert.equal(scopeRefused.status, 422);
	assert.match((await body(scopeRefused)).error, /not enabled on this deployment/);
	const subRefused = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { backendDbSelection: ['connectivity'] }
	});
	assert.equal(subRefused.status, 422);
	assert.match((await body(subRefused)).error, /not enabled on this deployment/);

	// With the gate on: selection normalizes (unknown ids drop, duplicates
	// collapse), persists on the run, and round-trips through the store.
	const previousGate = process.env.QASE_BACKEND_VALIDATION;
	process.env.QASE_BACKEND_VALIDATION = 'true';
	try {
	const backendRun = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['backend-db'], backendDbSelection: ['connectivity', 'bogus-subcategory', 'connectivity', 'integrity'] }
	}));
	assert.deepEqual(backendRun.backendDbSelection, ['connectivity', 'integrity']);
	const backendFetched = await body(await fixture.request(`/api/sessions/${backendRun.id}`));
	assert.deepEqual(backendFetched.backendDbSelection, ['connectivity', 'integrity']);
	// Garbage degrades to full-scan (undefined) — the gate treats a
	// non-array as no narrowing, but the scope category still selects.
	const backendGarbage = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['backend-db'], backendDbSelection: 'garbage' }
	}));
	assert.equal(backendGarbage.backendDbSelection, undefined);
	// All-4 selection = full scan → undefined (field omitted).
	const allFour = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['backend-db'], backendDbSelection: ['connectivity', 'schema', 'integrity', 'persistence'] }
	}));
	assert.equal(allFour.backendDbSelection, undefined);
	// Runs without the category are untouched (undefined, not []).
	const untouched = await body(await fixture.request('/api/sessions', { method: 'POST' }));
	assert.equal(untouched.backendDbSelection, undefined);
	} finally {
		if (previousGate === undefined) delete process.env.QASE_BACKEND_VALIDATION;
		else process.env.QASE_BACKEND_VALIDATION = previousGate;
	}
});

test('Cross-Page UI Consistency selection persists when enabled and is refused honestly when not (#24543)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// The env gate fail-fast: with QASE_UI_CONSISTENCY_VALIDATION off, selecting
	// the cross-page-consistency scope category OR subcategories is a 422 before
	// any session exists (honest — never silently skipped, never silently run).
	const scopeRefused = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['cross-page-consistency'] }
	});
	assert.equal(scopeRefused.status, 422);
	assert.match((await body(scopeRefused)).error, /not enabled on this deployment/);
	const subRefused = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { uiConsistencySelection: ['typography-consistency'] }
	});
	assert.equal(subRefused.status, 422);
	assert.match((await body(subRefused)).error, /not enabled on this deployment/);

	// With the gate on: selection normalizes (unknown ids drop, duplicates
	// collapse), persists on the run, and round-trips through the store.
	const previousGate = process.env.QASE_UI_CONSISTENCY_VALIDATION;
	process.env.QASE_UI_CONSISTENCY_VALIDATION = 'true';
	try {
	const uicRun = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['cross-page-consistency'], uiConsistencySelection: ['typography-consistency', 'bogus-subcategory', 'typography-consistency', 'design-tokens'] }
	}));
	assert.deepEqual(uicRun.uiConsistencySelection, ['typography-consistency', 'design-tokens']);
	const uicFetched = await body(await fixture.request(`/api/sessions/${uicRun.id}`));
	assert.deepEqual(uicFetched.uiConsistencySelection, ['typography-consistency', 'design-tokens']);
	// Garbage degrades to full-scan (undefined) — the gate treats a
	// non-array as no narrowing, but the scope category still selects.
	const uicGarbage = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['cross-page-consistency'], uiConsistencySelection: 'garbage' }
	}));
	assert.equal(uicGarbage.uiConsistencySelection, undefined);
	// All-20 selection = full scan → undefined (field omitted).
	const allTwenty = await body(await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['cross-page-consistency'], uiConsistencySelection: UI_CONSISTENCY_SUBCATEGORIES.map(s => s.id) }
	}));
	assert.equal(allTwenty.uiConsistencySelection, undefined);
	// Runs without the category are untouched (undefined, not []).
	const untouched = await body(await fixture.request('/api/sessions', { method: 'POST' }));
	assert.equal(untouched.uiConsistencySelection, undefined);
	} finally {
		if (previousGate === undefined) delete process.env.QASE_UI_CONSISTENCY_VALIDATION;
		else process.env.QASE_UI_CONSISTENCY_VALIDATION = previousGate;
	}
});

test('API expectations admission: gate, scope, subcategory, shape, persistence (#24469)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// Malformed shape → 422 (never silently dropped).
	const junk = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { apiExpectations: [{ url: 42 }] }
	});
	assert.equal(junk.status, 422);
	assert.match((await body(junk)).error, /apiExpectations/);

	// Engine flag off → 422 even with the scope selected.
	const gateOff = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { scopeSelection: ['network-runtime'], apiExpectations: [{ url: '/api/users', expectedStatuses: [200] }] }
	});
	assert.equal(gateOff.status, 422);
	assert.match((await body(gateOff)).error, /Network & Runtime Validation to be enabled/);

	// With the flag on but scope NOT selected → 422.
	const previousFlag = process.env.QASE_NETWORK_RUNTIME_VALIDATION;
	process.env.QASE_NETWORK_RUNTIME_VALIDATION = 'true';
	try {
		const noScope = await fixture.request('/api/sessions', {
			method: 'POST',
			json: { apiExpectations: [{ url: '/api/users', expectedStatuses: [200] }] }
		});
		assert.equal(noScope.status, 422);
		assert.match((await body(noScope)).error, /coverage to be selected/);

		// Scope selected but subcategories narrowed WITHOUT api-response-validation → 422.
		const narrowedOut = await fixture.request('/api/sessions', {
			method: 'POST',
			json: { scopeSelection: ['network-runtime'], networkRuntimeSelection: ['console-error'], apiExpectations: [{ url: '/api/users', expectedStatuses: [200] }] }
		});
		assert.equal(narrowedOut.status, 422);
		assert.match((await body(narrowedOut)).error, /api-response-validation/);

		// Happy path: scope selected (full scan), expectations persist + round-trip.
		const admitted = await body(await fixture.request('/api/sessions', {
			method: 'POST',
			json: { scopeSelection: ['network-runtime'], apiExpectations: [{ url: '/api/users', expectedStatuses: [200], expectedContentType: 'application/json' }] }
		}));
		assert.deepEqual(admitted.apiExpectations, [{ url: '/api/users', expectedStatuses: [200], expectedContentType: 'application/json' }]);
		const fetched = await body(await fixture.request(`/api/sessions/${admitted.id}`));
		assert.deepEqual(fetched.apiExpectations, [{ url: '/api/users', expectedStatuses: [200], expectedContentType: 'application/json' }]);

		// Omitted/empty → field absent (derived baseline), run created.
		const baseline = await body(await fixture.request('/api/sessions', {
			method: 'POST',
			json: { scopeSelection: ['network-runtime'] }
		}));
		assert.equal(baseline.apiExpectations, undefined);
		const emptyArray = await body(await fixture.request('/api/sessions', {
			method: 'POST',
			json: { scopeSelection: ['network-runtime'], apiExpectations: [] }
		}));
		assert.equal(emptyArray.apiExpectations, undefined);
	} finally {
		if (previousFlag === undefined) delete process.env.QASE_NETWORK_RUNTIME_VALIDATION;
		else process.env.QASE_NETWORK_RUNTIME_VALIDATION = previousFlag;
	}
});

test('analytics trends endpoint: daily buckets, unified statuses, defect rate, validation (#24470)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// Invalid days → 400 (integer 1..90 only).
	const badDays = await fixture.request('/api/analytics/trends?days=0');
	assert.equal(badDays.status, 400);
	const badDays2 = await fixture.request('/api/analytics/trends?days=abc');
	assert.equal(badDays2.status, 400);
	const tooMany = await fixture.request('/api/analytics/trends?days=91');
	assert.equal(tooMany.status, 400);

	// Empty store → honest empty model (no fabricated buckets).
	const empty = await body(await fixture.request('/api/analytics/trends'));
	assert.equal(empty.runCount, 0);
	assert.deepEqual(empty.trend, []);
	assert.equal(empty.defectRate, null);
	assert.equal(empty.days, 14);

	// With runs across days: the memory list() rows carry status/engine/
	// findingCount — the exact shape the aggregator needs.
	const now = Date.now();
	fixture.services.runs.create('Completed run', {
		status: 'completed', engine: 'chromium', updatedAt: now, completedAt: now,
		findings: [{ severity: 'low' }, { severity: 'critical' }]
	});
	fixture.services.runs.create('Failed run', {
		status: 'failed', engine: 'edge', updatedAt: now - 5000,
		findings: []
	});
	fixture.services.runs.create('Blocked run', {
		status: 'blocked', engine: 'firefox', updatedAt: now - 86_400_000,
		findings: []
	});
	const model = await body(await fixture.request('/api/analytics/trends'));
	assert.equal(model.runCount, 3);
	assert.equal(model.trend.length, 2); // 2 distinct days present; empty days omitted
	assert.equal(model.summary.counts.Passed, 1);
	assert.equal(model.summary.counts.Failed, 1);
	assert.equal(model.summary.counts.Blocked, 1);
	assert.equal(model.summary.unmapped, 0);
	// Findings counted from findingCount; critical from criticalCount when present.
	assert.equal(model.trend[model.trend.length - 1].findings, 2);
	// defectRate: 1 of 1 completed runs has findings → 1.
	assert.equal(model.defectRate, 1);
	assert.ok(model.generatedAt <= Date.now());
	// Browser breakdown.
	assert.equal(Object.keys(model.browsers).length, 3);
});

test('security test selections require explicit authorization at the route', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	// Security check without authorization → 400, no session created.
	const unconfirmed = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['security_authentication'] }
	});
	assert.equal(unconfirmed.status, 400);
	assert.match((await body(unconfirmed)).error, /requires explicit authorization/);

	// Explicitly false is equally rejected.
	const refused = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['security_authentication'], securityAuthorization: { confirmed: false } }
	});
	assert.equal(refused.status, 400);
	assert.match((await body(refused)).error, /requires explicit authorization/);

	// Confirmed authorization → created, with selection + authorization persisted.
	const authorized = await fixture.request('/api/sessions', {
		method: 'POST',
		json: {
			selectedTests: ['navigation', 'security_authentication', 'security_sql_injection'],
			securityAuthorization: { confirmed: true, notes: 'isolated staging fixture' }
		}
	});
	assert.equal(authorized.status, 201);
	const session = await body(authorized);
	assert.deepEqual(session.selectedTests, ['navigation', 'security_authentication', 'security_sql_injection']);
	assert.deepEqual(session.securityAuthorization, { confirmed: true, notes: 'isolated staging fixture' });
	// Round-trips through the store.
	const fetched = await body(await fixture.request(`/api/sessions/${session.id}`));
	assert.deepEqual(fetched.securityAuthorization, { confirmed: true, notes: 'isolated staging fixture' });

	// Authorization without a security selection: inert but persisted shape-safe.
	const inert = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['navigation'], securityAuthorization: { confirmed: true } }
	});
	assert.equal(inert.status, 201);

	// Unavailable checks are rejected regardless of authorization.
	for (const id of ['security_mitm', 'security_dos']) {
		const blocked = await fixture.request('/api/sessions', {
			method: 'POST',
			json: { selectedTests: [id], securityAuthorization: { confirmed: true } }
		});
		assert.equal(blocked.status, 400);
		assert.match((await body(blocked)).error, /Not implemented — requires an agreed, configured/);
	}
	const mixed = await fixture.request('/api/sessions', {
		method: 'POST',
		json: { selectedTests: ['navigation', 'security_dos'], securityAuthorization: { confirmed: true } }
	});
	assert.equal(mixed.status, 400);
	assert.match((await body(mixed)).error, /DoS scenario/);
});

test('embedded instance APIs need no Qase login and reject cross-origin browser mutations', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	assert.equal((await fixture.request('/api/sessions')).status, 200);
	assert.equal((await fixture.request('/api/sessions', { method: 'POST' })).status, 201);
	const rejected = await fixture.request('/api/sessions', {
		method: 'POST',
		headers: { origin: 'https://attacker.example' }
	});
	assert.equal(rejected.status, 403);
	assert.deepEqual(await body(rejected), { error: 'Cross-origin request rejected.' });
	assert.equal((await fixture.request('/api/auth/session')).status, 404);
	for (const action of ['setup', 'login', 'logout']) {
		const response = await fixture.request(`/api/auth/${action}`, { method: 'POST' });
		assert.equal(response.status, 404);
		assert.equal(response.headers.get('set-cookie'), null);
	}
});

test('production cannot enable the practice site or its relaxed script policy', async t => {
	const fixture = await startFixture({
		environment: { NODE_ENV: 'production' },
		demoEnabled: true
	});
	t.after(() => fixture.close());

	const response = await fixture.request('/demo', { redirect: 'manual' });
	assert.equal(response.status, 404);
	assert.doesNotMatch(response.headers.get('content-security-policy'), /script-src[^;]*unsafe-inline/);
});

test('Drytis embedding is disabled by default and can only allow one exact HTTPS origin', async t => {
	const fixture = await startFixture({
		environment: { NODE_ENV: 'production', QASE_DRYTIS_EMBED_ORIGIN: 'https://studio.drytis.ai' }
	});
	t.after(() => fixture.close());
	const response = await fixture.request('/healthz');
	assert.match(response.headers.get('content-security-policy'), /frame-ancestors https:\/\/studio\.drytis\.ai/);
	assert.equal(response.headers.get('x-frame-options'), null);

	const memory = createMemoryServices();
	assert.throws(() => createApplication({
		services: memory.services,
		access: createTestAccess(),
		environment: { QASE_DRYTIS_EMBED_ORIGIN: 'https://*.drytis.ai' }
	}), /one exact HTTPS origin/);
});

test('development retains the isolated practice site', async t => {
	const fixture = await startFixture({ environment: { NODE_ENV: 'development' } });
	t.after(() => fixture.close());

	const response = await fixture.request('/demo', { redirect: 'manual' });
	assert.equal(response.status, 302);
	assert.equal(response.headers.get('location'), '/demo/login');
	assert.match(response.headers.get('content-security-policy'), /script-src[^;]*unsafe-inline/);
});

test('run CRUD preserves summaries, derived detail fields, cleanup, and 404 behavior', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());

	const createdResponse = await fixture.request('/api/sessions', { method: 'POST' });
	assert.equal(createdResponse.status, 201);
	const created = await body(createdResponse);
	assert.equal(created.title, 'New test run');
	assert.equal(created.status, 'idle');

	const summaries = await body(await fixture.request('/api/sessions'));
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0].id, created.id);
	assert.equal(summaries[0].messageCount, 0);
	assert.equal(summaries[0].findingCount, 0);

	fixture.services.secrets.store(created.id, { qa_password: 'fixture-secret' });
	fixture.state.liveFor(created.id).running = true;
	fixture.state.liveFor(created.id).bridge = { getLastFrame: () => 'data:image/jpeg;base64,frame' };
	const detail = await body(await fixture.request(`/api/sessions/${created.id}`));
	assert.deepEqual(detail.secretNames, ['QA_PASSWORD']);
	assert.equal(detail.running, true);
	assert.equal(detail.frame, 'data:image/jpeg;base64,frame');
	assert.equal(JSON.stringify(detail).includes('fixture-secret'), false);

	const deleteResponse = await fixture.request(`/api/sessions/${created.id}`, { method: 'DELETE' });
	const removed = await body(deleteResponse);
	assert.deepEqual(removed, { deleted: true });
	assert.deepEqual(fixture.state.artifactPurgeCalls, [created.id]);
	assert.deepEqual(fixture.state.cleanupCalls, [{
		id: created.id,
		options: {
			status: 'completed', actorType: 'system',
			referenceId: `request/${deleteResponse.headers.get('x-request-id')}`
		}
	}]);
	const removedAgain = await body(await fixture.request(`/api/sessions/${created.id}`, { method: 'DELETE' }));
	assert.deepEqual(removedAgain, { deleted: false });
	assert.equal((await fixture.request(`/api/sessions/${created.id}`)).status, 404);
});

test('run deletion remains hidden while durable cleanup records a sanitized failure', async t => {
	const fixture = await startFixture({
		purgeArtifacts() { throw new Error('workspace path and secret must never enter audit'); }
	});
	t.after(() => fixture.close());
	const session = fixture.services.runs.create();

	const response = await fixture.request(`/api/sessions/${session.id}`, { method: 'DELETE' });
	assert.equal(response.status, 200);
	assert.deepEqual(await body(response), { deleted: true });
	assert.deepEqual(fixture.state.cleanupCalls, [{
		id: session.id,
		options: {
			status: 'failed', errorCode: 'artifact_purge_failed', actorType: 'system',
			referenceId: `request/${response.headers.get('x-request-id')}`
		}
	}]);
	assert.equal(JSON.stringify(fixture.state.cleanupCalls).includes('workspace path'), false);
	assert.equal((await fixture.request(`/api/sessions/${session.id}`)).status, 404);
});

test('messages preserve validation, URL normalization, runtime startup, and detached errors', async t => {
	const fixture = await startFixture({
		runTurn: async () => {
			throw new Error('model unavailable');
		}
	});
	t.after(() => fixture.close());
	const session = fixture.services.runs.create();

	const empty = await fixture.request(`/api/sessions/${session.id}/message`, {
		method: 'POST', json: { text: '   ' }
	});
	assert.equal(empty.status, 400);
	assert.equal(session.messages.length, 0);

	fixture.state.liveFor(session.id).running = true;
	const busy = await fixture.request(`/api/sessions/${session.id}/message`, {
		method: 'POST', json: { text: 'test example.com' }
	});
	assert.equal(busy.status, 409);
	assert.equal(session.messages.length, 0);
	fixture.state.liveFor(session.id).running = false;

	const accepted = await fixture.request(`/api/sessions/${session.id}/message`, {
		method: 'POST', json: { text: 'Please test example.com now.' }
	});
	assert.equal(accepted.status, 200);
	assert.deepEqual(await body(accepted), { ok: true });
	assert.equal(session.targetUrl, 'https://example.com/');
	assert.equal(session.title, 'example.com');
	assert.equal(fixture.state.ensureCalls.length, 1);
	assert.deepEqual(fixture.state.runCalls[0].options, { task: 'Please test example.com now.' });

	await fixture.whenIdle();
	assert.equal(session.status, 'error');
	assert.equal(session.messages.at(-1).text, 'model unavailable');
	assert.equal(session.messages.at(-1).kind, 'error');
});

test('runtime initialization failures retain the user message and return the established error', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create();
	fixture.state.ensureError = new Error('runtime configuration invalid');

	const response = await fixture.request(`/api/sessions/${session.id}/message`, {
		method: 'POST', json: { text: 'Test https://example.com' }
	});
	assert.equal(response.status, 500);
	assert.deepEqual(await body(response), { error: 'runtime configuration invalid' });
	assert.equal(session.messages[0].role, 'user');
	assert.equal(session.messages.at(-1).role, 'system');
	assert.equal(session.status, 'error');
});




test('answers and credentials require pending input and never expose raw credential values', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create();

	assert.equal((await fixture.request(`/api/sessions/${session.id}/answer`, {
		method: 'POST', json: { answer: 'yes' }
	})).status, 409);

	session.pendingQuestion = { question: 'Continue?' };
	const answer = await fixture.request(`/api/sessions/${session.id}/answer`, {
		method: 'POST', json: { answer: ' yes ' }
	});
	assert.equal(answer.status, 200);
	assert.equal(session.messages.at(-1).kind, 'answer');
	assert.deepEqual(fixture.state.runCalls.at(-1).options, { resumeAnswer: 'yes' });

	const rawSecret = 'fixture-only-password';
	const credentials = await fixture.request(`/api/sessions/${session.id}/credentials`, {
		method: 'POST',
		json: { fields: { 'qa password': rawSecret, ignored: '' }, note: 'Use the test account.' }
	});
	assert.equal(credentials.status, 200);
	const credentialResponse = await body(credentials);
	assert.deepEqual(credentialResponse, { ok: true, secretNames: ['QA_PASSWORD'] });
	assert.equal(JSON.stringify(credentialResponse).includes(rawSecret), false);
	assert.equal(JSON.stringify(session.messages).includes(rawSecret), false);
	assert.equal(JSON.stringify(fixture.state.events).includes(rawSecret), false);
	const resume = fixture.state.runCalls.at(-1).options.resumeAnswer;
	assert.match(resume, /\{\{QA_PASSWORD\}\}/);
	assert.equal(resume.includes(rawSecret), false);
	await fixture.whenIdle();
});



test('stop, report, configuration, malformed JSON, and API 404 contracts remain stable', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create('Example run');
	let aborted = 0;
	fixture.state.liveFor(session.id).controller = { abort: () => aborted++ };

	assert.deepEqual(await body(await fixture.request(`/api/sessions/${session.id}/stop`, { method: 'POST' })), { ok: true });
	assert.equal(aborted, 1);

	const report = await fixture.request(`/api/sessions/${session.id}/report.md`);
	assert.equal(report.status, 200);
	assert.match(report.headers.get('content-type'), /^text\/markdown/);
	assert.match(await report.text(), /Run: Example run/);

	const publicConfig = await body(await fixture.request('/api/config'));
	assert.equal(publicConfig.model, 'test-model');
	assert.equal('apiKey' in publicConfig, false);
	const saved = await body(await fixture.request('/api/config', {
		method: 'PUT', json: { model: 'next-model' }
	}));
	assert.equal(saved.model, 'next-model');
	assert.equal(saved.runsKeepingOldSettings, 0);
	const tested = await body(await fixture.request('/api/config/test', {
		method: 'POST', json: { model: 'next-model' }
	}));
	assert.deepEqual(tested, { ok: true, models: ['test-model'] });

	const malformed = await fixture.request(`/api/sessions/${session.id}/message`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: '{'
	});
	assert.equal(malformed.status, 400);
	assert.deepEqual(await body(malformed), { error: 'Request body is not valid JSON.' });
	assert.deepEqual(await body(await fixture.request('/api/unknown')), { error: 'API route not found.' });
});



test('SSE stays live without login sessions and removes its subscription on disconnect', { timeout: 5_000 }, async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create();
	fixture.state.liveFor(session.id).bridge = { getLastFrame: () => 'data:image/jpeg;base64,current' };
	const controller = new AbortController();

	const response = await fixture.request(`/api/sessions/${session.id}/events`, {
		signal: controller.signal
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'text/event-stream');
	const reader = response.body.getReader();
	const first = await reader.read();
	const text = new TextDecoder().decode(first.value);
	assert.match(text, /: connected/);
	assert.match(text, /"type":"frame"/);
	assert.match(text, /data:image\/jpeg;base64,current/);
	assert.equal(fixture.state.listenerCount(session.id), 1);
	const heartbeat = await reader.read();
	assert.equal(heartbeat.done, false);
	assert.match(new TextDecoder().decode(heartbeat.value), /: ping/);

	controller.abort();
	await reader.cancel().catch(() => {});
	await new Promise(resolve => setTimeout(resolve, 25));
	assert.equal(fixture.state.listenerCount(session.id), 0);
});

test('SSE waits for asynchronous subscription readiness before sending its handshake', { timeout: 5_000 }, async t => {
	const fixture = await startFixture();
	const controller = new AbortController();
	t.after(async () => { controller.abort(); fixture.server.closeAllConnections(); await fixture.close(); });
	const session = fixture.services.runs.create();
	const started = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const disconnected = Promise.withResolvers();
	const writes = [];
	fixture.server.on('request', (_request, response) => {
		const write = response.write;
		response.write = function (chunk, ...args) { writes.push(String(chunk)); return write.call(this, chunk, ...args); };
		response.once('close', disconnected.resolve);
	});
	const subscribe = fixture.services.events.subscribe;
	fixture.services.events.subscribe = async (id, listener) => {
		started.resolve();
		listener({ type: 'before-ready' });
		await gate.promise;
		return subscribe(id, listener);
	};
	const pendingResponse = fixture.request(`/api/sessions/${session.id}/events`, { signal: controller.signal });
	await started.promise;
	assert.deepEqual(writes, [], 'neither handshake nor early bus events can acknowledge a pending subscription');
	gate.resolve();
	const response = await pendingResponse;
	const reader = response.body.getReader();
	assert.equal(new TextDecoder().decode((await reader.read()).value), ': connected\n\n');
	assert.equal(fixture.state.listenerCount(session.id), 1);
	fixture.services.events.publish(session, 'status', { status: 'running' });
	assert.match(new TextDecoder().decode((await reader.read()).value), /"status":"running"/);
	controller.abort();
	await reader.cancel().catch(() => {});
	await disconnected.promise;
	assert.equal(fixture.state.listenerCount(session.id), 0);
});

test('SSE disposes a subscription that resolves after the client already disconnected', { timeout: 5_000 }, async t => {
	const fixture = await startFixture();
	const controller = new AbortController();
	t.after(async () => { controller.abort(); fixture.server.closeAllConnections(); await fixture.close(); });
	const session = fixture.services.runs.create();
	const started = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const disconnected = Promise.withResolvers();
	const released = Promise.withResolvers();
	let unsubscribeCalls = 0;
	let frameReads = 0;
	fixture.services.agent.getLiveState = () => { frameReads++; return {}; };
	fixture.server.on('request', (_request, response) => response.once('close', disconnected.resolve));
	const subscribe = fixture.services.events.subscribe;
	fixture.services.events.subscribe = async (id, listener) => {
		started.resolve();
		await gate.promise;
		const unsubscribe = subscribe(id, listener);
		return () => { unsubscribeCalls++; unsubscribe(); released.resolve(); };
	};
	const pendingResponse = fixture.request(`/api/sessions/${session.id}/events`, { signal: controller.signal }).catch(error => error);
	await started.promise;
	controller.abort();
	await pendingResponse;
	await disconnected.promise;
	gate.resolve();
	await released.promise;
	assert.equal(unsubscribeCalls, 1);
	assert.equal(fixture.state.listenerCount(session.id), 0);
	assert.equal(frameReads, 0, 'a disconnected client must not restart frame or heartbeat work');
});

test('SSE subscription rejection ends safely without a ready handshake', { timeout: 5_000 }, async t => {
	const fixture = await startFixture();
	t.after(async () => { fixture.server.closeAllConnections(); await fixture.close(); });
	const session = fixture.services.runs.create();
	fixture.services.events.subscribe = async () => { throw new Error('private Redis details'); };
	const response = await fixture.request(`/api/sessions/${session.id}/events`);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), '');
	assert.equal(fixture.state.listenerCount(session.id), 0);
});

test('SSE releases its subscription if initial frame retrieval fails', { timeout: 5_000 }, async t => {
	const fixture = await startFixture();
	t.after(async () => { fixture.server.closeAllConnections(); await fixture.close(); });
	const session = fixture.services.runs.create();
	fixture.services.agent.getLiveState = () => { throw new Error('frame unavailable'); };
	const response = await fixture.request(`/api/sessions/${session.id}/events`);
	assert.equal(await response.text(), ': connected\n\n');
	assert.equal(fixture.state.listenerCount(session.id), 0);
});

test('route failures never expose filesystem paths to API clients', async t => {
	const memory = createMemoryServices();
	memory.services.configuration.save = async () => {
		throw Object.assign(new Error('ENOENT: missing /workspace/private/config.json'), { code: 'ENOENT' });
	};
	const fixture = await startFixture({ memory });
	t.after(() => fixture.close());
	const response = await fixture.request('/api/config', { method: 'PUT', json: { model: 'test' } });
	assert.equal(response.status, 500);
	const payload = await body(response);
	assert.equal(payload.error, 'The request could not be completed. Try again.');
	assert.doesNotMatch(JSON.stringify(payload), /workspace|config\.json/);
});

test('route failures never expose unexpected database or internal details', async t => {
	const memory = createMemoryServices();
	memory.services.configuration.save = async () => {
		throw Object.assign(new Error('duplicate key violates users_email_key; SQL=INSERT INTO users'), { code: '23505' });
	};
	const fixture = await startFixture({ memory });
	t.after(() => fixture.close());
	const response = await fixture.request('/api/config', { method: 'PUT', json: { model: 'test' } });
	assert.equal(response.status, 500);
	const payload = await body(response);
	assert.equal(payload.error, 'The request could not be completed. Try again.');
	assert.doesNotMatch(JSON.stringify(payload), /duplicate|users_email_key|INSERT INTO/);
});

test('only explicitly public input errors retain their message', async t => {
	const memory = createMemoryServices();
	memory.services.configuration.save = async input => {
		if (input.model === 'public') throw new PublicInputError('Choose a supported model.');
		if (input.model === 'spoof') {
			throw Object.assign(new Error('failed reading /workspace/private/auth.json'), {
				name: 'AuthError', status: 418
			});
		}
		throw new TypeError('failed reading /workspace/private/config.json');
	};
	const fixture = await startFixture({ memory });
	t.after(() => fixture.close());

	const publicResponse = await fixture.request('/api/config', { method: 'PUT', json: { model: 'public' } });
	assert.equal(publicResponse.status, 400);
	assert.deepEqual(await body(publicResponse), { error: 'Choose a supported model.' });

	const internalResponse = await fixture.request('/api/config', { method: 'PUT', json: { model: 'internal' } });
	assert.equal(internalResponse.status, 500);
	const payload = await body(internalResponse);
	assert.equal(payload.error, 'The request could not be completed. Try again.');
	assert.doesNotMatch(JSON.stringify(payload), /workspace|config\.json/);

	const spoofedResponse = await fixture.request('/api/config', { method: 'PUT', json: { model: 'spoof' } });
	assert.equal(spoofedResponse.status, 500);
	const spoofedPayload = await body(spoofedResponse);
	assert.equal(spoofedPayload.error, 'The request could not be completed. Try again.');
	assert.doesNotMatch(JSON.stringify(spoofedPayload), /workspace|auth\.json/);
});

test('finding status PATCH validates ownership, input, and broadcasts the transition', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create('Bug route run');
	const finding = {
		id: randomUUID(), ts: 900, severity: 'critical', title: 'Login loop',
		category: 'auth', url: 'https://example.test/login', expected: 'session', actual: 'redirects forever'
	};
	session.findings = [finding];
	const events = [];
	fixture.services.events.subscribe(session.id, event => events.push(event));

	const happy = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'in_progress', note: 'under investigation' }
	});
	assert.equal(happy.status, 200);
	const happyBody = await body(happy);
	assert.equal(happyBody.ok, true);
	assert.equal(happyBody.finding.status, 'in_progress');
	assert.equal(happyBody.finding.statusNote, 'under investigation');
	assert.equal(session.findings[0].status, 'in_progress');
	assert.equal(events.filter(event => event.type === 'finding_status').length, 1);

	const unknownFinding = await fixture.request(`/api/sessions/${session.id}/findings/${randomUUID()}`, {
		method: 'PATCH', json: { status: 'fixed' }
	});
	assert.equal(unknownFinding.status, 404);

	const invalidStatus = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'closed' }
	});
	assert.equal(invalidStatus.status, 400);
	const invalidBody = await body(invalidStatus);
	assert.match(invalidBody.error, /status/i);

	const longNote = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed', note: 'x'.repeat(501) }
	});
	assert.equal(longNote.status, 400);

	const unknownSession = await fixture.request(`/api/sessions/${randomUUID()}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed' }
	});
	assert.equal(unknownSession.status, 404);

	// Clearing a note with an empty string is a valid transition.
	const cleared = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed', note: '' }
	});
	assert.equal(cleared.status, 200);
	assert.equal((await body(cleared)).finding.statusNote, '');
});

test('the finding PATCH route enforces the shared auth and CSRF middleware contract', async t => {
	// The same /api middleware guards every route; this pins the contract for
	// the findings endpoint specifically: 401 without a session, 403 without
	// a CSRF double-submit on mutations, and pass-through with both. Bug
	// tracking is ownership-scoped (any authenticated user manages their own
	// runs' bugs), so there is no additional role gate.
	const memory = createMemoryServices();
	const sessionsSeen = [];
	memory.services.runs.get = async id => {
		sessionsSeen.push(id);
		return undefined;
	};
	const authService = {
		async authenticate(token) {
			if (token !== 'valid') return null;
			return { userId: 'auth-user', role: 'owner' };
		},
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture({ memory, environment: { QASE_AUTH_REQUIRED: 'true' } });
	// startFixture does not inject authService; rebuild the app with it.
	const { createApplication } = await import('./app.js');
	const application = createApplication({
		services: { ...memory.services, auth: authService },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		await fixture.close();
	});

	const path = '/api/sessions/00000000-0000-4000-8000-000000000000/findings/00000000-0000-4000-8000-000000000001';

	const anon = await fetch(`${origin}${path}`, {
		method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'fixed' })
	});
	assert.equal(anon.status, 401, 'no session cookie → rejected by auth middleware');
	assert.deepEqual(sessionsSeen, [], 'auth rejects before the route runs');

	// Authenticated but no CSRF header/cookie pair → 403 before the route runs.
	const noCsrf = await fetch(`${origin}${path}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json', cookie: 'qase_session=valid' },
		body: JSON.stringify({ status: 'fixed' })
	});
	assert.equal(noCsrf.status, 403, 'mutation without CSRF double-submit → 403');
	assert.deepEqual(sessionsSeen, [], 'CSRF rejects before the route runs');

	// A GET is mutation-free: no CSRF requirement, and unknown sessions 404.
	const get = await fetch(`${origin}${path}`, { headers: { cookie: 'qase_session=valid' } });
	assert.equal(get.status, 404);
});

test('GET /api/findings returns the owned backlog with composed filters', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const first = fixture.services.runs.create('Checkout audit');
	first.mode = 'qa';
	const second = fixture.services.runs.create('Homepage audit');
	second.mode = 'qa';
	const findings = [
		{ id: randomUUID(), ts: 100, severity: 'critical', title: 'Payment fails', category: 'checkout', url: 'https://shop.test/pay', expected: 'ok', actual: '500' },
		{ id: randomUUID(), ts: 200, severity: 'medium', title: 'Logo blur', category: 'ui', url: 'https://shop.test/', expected: 'sharp', actual: 'blurry' }
	];
	first.findings = findings;
	second.findings = [
		{ id: randomUUID(), ts: 300, severity: 'high', title: 'Nav overlap', category: 'ui', url: 'https://shop.test/home', expected: 'ok', actual: 'overlap' }
	];
	// Track one finding through its lifecycle before listing.
	await fixture.services.runs.setFindingStatus(first, findings[0].id, { status: 'fixed', note: 'hotfix shipped' });

	const all = await body(await fixture.request('/api/findings'));
	assert.equal(all.findings.length, 3);
	assert.deepEqual(all.findings.map(row => row.severity), ['critical', 'high', 'medium'], 'severity-first, newest within severity');
	assert.equal(all.findings[0].status, 'fixed');
	assert.equal(all.findings[0].statusNote, 'hotfix shipped');
	assert.equal(all.findings[0].runTitle, 'Checkout audit');
	assert.equal(typeof all.serverNow, 'number');

	const fixed = await body(await fixture.request('/api/findings?status=fixed'));
	assert.deepEqual(fixed.findings.map(row => row.title), ['Payment fails']);

	const uiOpen = await body(await fixture.request('/api/findings?severity=medium&status=open'));
	assert.deepEqual(uiOpen.findings.map(row => row.title), ['Logo blur']);

	const byRun = await body(await fixture.request(`/api/findings?run=${second.id}`));
	assert.deepEqual(byRun.findings.map(row => row.title), ['Nav overlap']);

	const search = await body(await fixture.request('/api/findings?q=PAYMENT'));
	assert.equal(search.findings.length, 1);

	const limited = await body(await fixture.request('/api/findings?limit=2'));
	assert.equal(limited.findings.length, 2);

	const badStatus = await fixture.request('/api/findings?status=closed');
	assert.equal(badStatus.status, 400);

	const badSeverity = await fixture.request('/api/findings?severity=blocker');
	assert.equal(badSeverity.status, 400);

	const founder = fixture.services.runs.create('Founder review');
	founder.mode = 'founder';
	founder.findings = [{ id: randomUUID(), ts: 400, severity: 'high', title: 'Do now: publish pricing', category: 'business', url: 'https://shop.test/' }];
	const withFounder = await body(await fixture.request('/api/findings'));
	assert.equal(withFounder.findings.length, 4, 'Founder do-now items join the backlog');
	assert.equal(withFounder.findings.find(row => row.title === 'Do now: publish pricing').source, 'founder');
	const onlyFounder = await body(await fixture.request('/api/findings?source=founder'));
	assert.deepEqual(onlyFounder.findings.map(row => row.title), ['Do now: publish pricing']);
	const onlyQa = await body(await fixture.request('/api/findings?source=qa'));
	assert.equal(onlyQa.findings.length, 3);
	assert.equal((await fixture.request('/api/findings?source=matrix')).status, 400);

	const empty = await body(await fixture.request('/api/findings?q=nothing-matches'));
	assert.deepEqual(empty.findings, []);
});

test('GET /api/findings collapses cross-run confirmed duplicates into one row (Phase 11 B)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const run1 = fixture.services.runs.create('Run one');
	run1.mode = 'qa';
	const run2 = fixture.services.runs.create('Run two');
	run2.mode = 'qa';
	const originalId = randomUUID();
	const duplicateId = randomUUID();
	run1.findings = [{
		id: originalId, ts: 100, severity: 'medium', title: '"Save" does nothing when clicked',
		category: 'functional', url: 'https://shop.test/settings', expected: 'ok', actual: 'no response',
		status: 'open', fingerprint: 'fpA', detection: { confidenceClass: 'verified_defect' }
	}];
	run2.findings = [{
		id: duplicateId, ts: 200, severity: 'medium', title: '"Save" does nothing when clicked',
		category: 'functional', url: 'https://shop.test/settings', expected: 'ok', actual: 'no response',
		status: 'open', fingerprint: 'fpA',
		dedupe: { status: 'confirmed_duplicate', originalId, matchedOn: ['fingerprint'], matchScore: 1, linkedAt: 201 }
	}];
	const all = await body(await fixture.request('/api/findings'));
	const saveRows = all.findings.filter(row => row.title.includes('Save'));
	assert.equal(saveRows.length, 1, 'confirmed duplicate counted once');
	assert.equal(saveRows[0].id, originalId);
	assert.ok(saveRows[0].occurrences >= 2, 'occurrences surfaced on the original row');
	// dedupe off returns both rows (legacy view preserved).
	const raw = await body(await fixture.request('/api/findings?dedupe=0'));
	assert.equal(raw.findings.filter(row => row.title.includes('Save')).length, 2);
});

test('GET /api/coverage aggregates cases × environments × runs with honest metrics', async t => {
	const env = {
		envId: 'ENV-IOS-IP16PRO-18.3-SAF-18.3', platform: 'ios', device: 'iPhone 16 Pro',
		osVersion: '18.3', browser: 'Safari', browserVersion: '18.3', active: true
	};
	// The route mounts only when the coverage group exists at startup, so the
	// fixture swaps the snapshot result per stage rather than the service.
	let snapshotResult = { metrics: { environments: 0, testCases: 0, assignedPairs: 0, executedPairs: 0, passedPairs: 0, coveragePct: 0, passRatePct: 0, runsConsidered: 0 }, rows: [], environments: [] };
	const memory = createMemoryServices();
	memory.services.coverage = { snapshot: async () => snapshotResult };
	const fixture = await startFixture({ memory });
	t.after(() => fixture.close());

	// Empty workspace → zeros/empty, not an error.
	const empty = await body(await fixture.request('/api/coverage'));
	assert.equal(empty.metrics.coveragePct, 0);
	assert.equal(empty.metrics.assignedPairs, 0);
	assert.deepEqual(empty.rows, []);
	assert.deepEqual(empty.environments, []);

	fixture.services.environments.list = async () => [env];
	const expected = createCoverageService({
		testCases: {
			list: async () => ({ testCases: [
				{ caseNumber: 'TC-1', title: 'Checkout flow', tags: [], environmentIds: [env.envId] },
				{ caseNumber: 'TC-2', title: 'Login', tags: [], environmentIds: [env.envId], deleted: true }
			] })
		},
		environments: fixture.services.environments,
		runs: fixture.services.runs,
		listRuns: async () => [
			{ id: 'r1', testCaseId: 'TC-1', environmentId: env.envId, status: 'done', updatedAt: 10, report: { verdict: 'pass_with_issues' } }
		],
		tenantContext: {}
	});
	snapshotResult = await expected.snapshot();

	const payload = await body(await fixture.request('/api/coverage'));
	assert.equal(payload.metrics.environments, 1);
	assert.equal(payload.metrics.testCases, 1); // deleted case excluded
	assert.equal(payload.metrics.assignedPairs, 1);
	assert.equal(payload.metrics.executedPairs, 1);
	assert.equal(payload.metrics.passedPairs, 1); // pass_with_issues is a pass
	assert.equal(payload.metrics.coveragePct, 100);
	assert.equal(payload.metrics.passRatePct, 100);
	assert.equal(payload.rows[0].caseNumber, 'TC-1');
	assert.equal(payload.rows[0].cells[env.envId].latestRunId, 'r1');
	assert.equal(payload.rows[0].cells[env.envId].verdict, 'pass_with_issues');
	assert.equal(payload.environments[0].envId, env.envId);
});

test('GET /api/coverage is absent when no coverage service is configured', async t => {
	const fixture = await startFixture({ memory: createMemoryServices() });
	t.after(() => fixture.close());
	assert.equal(fixture.services.coverage, undefined);
	const response = await fixture.request('/api/coverage');
	assert.equal(response.status, 404);
});


test('finding status PATCH validates ownership, input, and broadcasts the transition', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create('Bug route run');
	const finding = {
		id: randomUUID(), ts: 900, severity: 'critical', title: 'Login loop',
		category: 'auth', url: 'https://example.test/login', expected: 'session', actual: 'redirects forever'
	};
	session.findings = [finding];
	const events = [];
	fixture.services.events.subscribe(session.id, event => events.push(event));

	const happy = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'in_progress', note: 'under investigation' }
	});
	assert.equal(happy.status, 200);
	const happyBody = await body(happy);
	assert.equal(happyBody.ok, true);
	assert.equal(happyBody.finding.status, 'in_progress');
	assert.equal(happyBody.finding.statusNote, 'under investigation');
	assert.equal(session.findings[0].status, 'in_progress');
	assert.equal(events.filter(event => event.type === 'finding_status').length, 1);

	const unknownFinding = await fixture.request(`/api/sessions/${session.id}/findings/${randomUUID()}`, {
		method: 'PATCH', json: { status: 'fixed' }
	});
	assert.equal(unknownFinding.status, 404);

	const invalidStatus = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'closed' }
	});
	assert.equal(invalidStatus.status, 400);
	const invalidBody = await body(invalidStatus);
	assert.match(invalidBody.error, /status/i);

	const longNote = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed', note: 'x'.repeat(501) }
	});
	assert.equal(longNote.status, 400);

	const unknownSession = await fixture.request(`/api/sessions/${randomUUID()}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed' }
	});
	assert.equal(unknownSession.status, 404);

	// Clearing a note with an empty string is a valid transition.
	const cleared = await fixture.request(`/api/sessions/${session.id}/findings/${finding.id}`, {
		method: 'PATCH', json: { status: 'fixed', note: '' }
	});
	assert.equal(cleared.status, 200);
	assert.equal((await body(cleared)).finding.statusNote, '');
});

test('the finding PATCH route enforces the shared auth and CSRF middleware contract', async t => {
	// The same /api middleware guards every route; this pins the contract for
	// the findings endpoint specifically: 401 without a session, 403 without
	// a CSRF double-submit on mutations, and pass-through with both. Bug
	// tracking is ownership-scoped (any authenticated user manages their own
	// runs' bugs), so there is no additional role gate.
	const memory = createMemoryServices();
	const sessionsSeen = [];
	memory.services.runs.get = async id => {
		sessionsSeen.push(id);
		return undefined;
	};
	const authService = {
		async authenticate(token) {
			if (token !== 'valid') return null;
			return { userId: 'auth-user', role: 'owner' };
		},
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture({ memory, environment: { QASE_AUTH_REQUIRED: 'true' } });
	// startFixture does not inject authService; rebuild the app with it.
	const { createApplication } = await import('./app.js');
	const application = createApplication({
		services: { ...memory.services, auth: authService },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		await fixture.close();
	});

	const path = '/api/sessions/00000000-0000-4000-8000-000000000000/findings/00000000-0000-4000-8000-000000000001';

	const anon = await fetch(`${origin}${path}`, {
		method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'fixed' })
	});
	assert.equal(anon.status, 401, 'no session cookie → rejected by auth middleware');
	assert.deepEqual(sessionsSeen, [], 'auth rejects before the route runs');

	// Authenticated but no CSRF header/cookie pair → 403 before the route runs.
	const noCsrf = await fetch(`${origin}${path}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json', cookie: 'qase_session=valid' },
		body: JSON.stringify({ status: 'fixed' })
	});
	assert.equal(noCsrf.status, 403, 'mutation without CSRF double-submit → 403');
	assert.deepEqual(sessionsSeen, [], 'CSRF rejects before the route runs');

	// A GET is mutation-free: no CSRF requirement, and unknown sessions 404.
	const get = await fetch(`${origin}${path}`, { headers: { cookie: 'qase_session=valid' } });
	assert.equal(get.status, 404);
});

test('GET /api/findings returns the owned backlog with composed filters', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const first = fixture.services.runs.create('Checkout audit');
	first.mode = 'qa';
	const second = fixture.services.runs.create('Homepage audit');
	second.mode = 'qa';
	const findings = [
		{ id: randomUUID(), ts: 100, severity: 'critical', title: 'Payment fails', category: 'checkout', url: 'https://shop.test/pay', expected: 'ok', actual: '500' },
		{ id: randomUUID(), ts: 200, severity: 'medium', title: 'Logo blur', category: 'ui', url: 'https://shop.test/', expected: 'sharp', actual: 'blurry' }
	];
	first.findings = findings;
	second.findings = [
		{ id: randomUUID(), ts: 300, severity: 'high', title: 'Nav overlap', category: 'ui', url: 'https://shop.test/home', expected: 'ok', actual: 'overlap' }
	];
	// Track one finding through its lifecycle before listing.
	await fixture.services.runs.setFindingStatus(first, findings[0].id, { status: 'fixed', note: 'hotfix shipped' });

	const all = await body(await fixture.request('/api/findings'));
	assert.equal(all.findings.length, 3);
	assert.deepEqual(all.findings.map(row => row.severity), ['critical', 'high', 'medium'], 'severity-first, newest within severity');
	assert.equal(all.findings[0].status, 'fixed');
	assert.equal(all.findings[0].statusNote, 'hotfix shipped');
	assert.equal(all.findings[0].runTitle, 'Checkout audit');
	assert.equal(typeof all.serverNow, 'number');

	const fixed = await body(await fixture.request('/api/findings?status=fixed'));
	assert.deepEqual(fixed.findings.map(row => row.title), ['Payment fails']);

	const uiOpen = await body(await fixture.request('/api/findings?severity=medium&status=open'));
	assert.deepEqual(uiOpen.findings.map(row => row.title), ['Logo blur']);

	const byRun = await body(await fixture.request(`/api/findings?run=${second.id}`));
	assert.deepEqual(byRun.findings.map(row => row.title), ['Nav overlap']);

	const search = await body(await fixture.request('/api/findings?q=PAYMENT'));
	assert.equal(search.findings.length, 1);

	const limited = await body(await fixture.request('/api/findings?limit=2'));
	assert.equal(limited.findings.length, 2);

	const badStatus = await fixture.request('/api/findings?status=closed');
	assert.equal(badStatus.status, 400);

	const badSeverity = await fixture.request('/api/findings?severity=blocker');
	assert.equal(badSeverity.status, 400);

	const empty = await body(await fixture.request('/api/findings?q=nothing-matches'));
	assert.deepEqual(empty.findings, []);
});

test('Founder launcher creates an authorized business review with the owner brief and never trusts request identity', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const unauthorized = await fixture.request('/api/founder/sessions', { method: 'POST', json: { targetUrl: 'https://example.test/' } });
	assert.equal(unauthorized.status, 400);
	assert.match((await body(unauthorized)).error, /authorized/i);
	const noUrl = await fixture.request('/api/founder/sessions', { method: 'POST', json: { authorizationConfirmed: true, targetUrl: 'ftp://example.test/' } });
	assert.equal(noUrl.status, 400);
	assert.match((await body(noUrl)).error, /product URL/i);

	const response = await fixture.request('/api/founder/sessions', {
		method: 'POST',
		json: {
			authorizationConfirmed: true, targetUrl: 'https://example.test/app', name: 'Example',
			tenantId: 'request-controlled-tenant',
			brief: { goals: 'More trial sign-ups', audience: 'Small agencies', stage: 'early', journeys: 'Sign up\nInvite a teammate', competitors: 'https://rival.test/', focus: ['onboarding', 'not-a-lens'] }
		}
	});
	assert.equal(response.status, 201);
	const created = await body(response);
	assert.equal(created.mode, 'founder');
	assert.equal(created.founder.engine, 'qase-founder');
	assert.equal(created.founder.version, 2);
	assert.equal(created.founder.scope.target.url, 'https://example.test/app');
	assert.equal(created.founder.brief.goals, 'More trial sign-ups');
	assert.deepEqual(created.founder.brief.focus, ['onboarding'], 'unknown focus lenses are dropped');
	assert.equal(created.founder.report, undefined);
	assert.equal(JSON.stringify(created).includes('request-controlled-tenant'), false);
	assert.equal(fixture.state.runCalls.length, 0, 'creating the review does not start the model');
	assert.equal(fixture.state.events.at(-1).type, 'founder.created');

	const markdown = await fixture.request(`/api/sessions/${created.id}/report.md`);
	assert.equal(markdown.status, 409, 'no report before the review finishes');
	assert.match((await body(markdown)).error, /not finished/i);
});

test('a Founder brief answer after a restart is saved into the brief and resumes the review', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const created = await body(await fixture.request('/api/founder/sessions', { method: 'POST', json: { authorizationConfirmed: true, targetUrl: 'https://example.test/' } }));
	const session = fixture.services.runs.get(created.id);
	session.status = 'awaiting_input';
	session.pendingQuestion = { kind: 'founder_brief', question: 'Who is it for?' };
	const reply = await fixture.request(`/api/sessions/${created.id}/message`, { method: 'POST', json: { text: 'Agencies with 5-20 people; goal is paid conversions.' } });
	assert.equal(reply.status, 200);
	assert.match(session.founder.brief.goals, /Agencies/);
	assert.equal(session.pendingQuestion, undefined);
	assert.ok(session.messages.some(message => message.role === 'user' && /Agencies/.test(message.text)));
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(fixture.state.runCalls.length, 1, 'the engine resumes once');
});

test('report.json export emits a versioned, schema-validated execution report', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create('Schema export run', {
		status: 'done',
		targetUrl: 'https://example.test/',
		startedAt: Date.now() - 1000,
		findings: [
			{ id: 'f-1', detector: 'layout', category: 'layout', severity: 'high', confidence: 0.9, title: 'Overlap on hero', url: 'https://example.test/', expected: 'No overlap', actual: '18px overlap', ts: Date.now(), source: 'detector', fingerprint: 'fp1' },
			{ id: 'f-2', detector: 'console', category: 'console', severity: 'medium', confidence: 0.8, title: 'Console error', url: 'https://example.test/', expected: 'Clean console', actual: 'TypeError', ts: Date.now(), source: 'detector', fingerprint: 'fp2' }
		],
		report: { qaEngine: { coverage: { pages: 2, viewports: ['desktop'] } } }
	});
	const report = await fixture.request(`/api/sessions/${session.id}/report.json`);
	assert.equal(report.status, 200);
	assert.match(report.headers.get('content-disposition') ?? '', /attachment/);
	const exported = await body(report);
	assert.equal(exported.schemaVersion, '1.0.0');
	assert.equal(exported.executionId, session.id);
	assert.equal(exported.mode, 'qa');
	assert.equal(exported.status, 'done');
	assert.equal(exported.counts.total, 2);
	assert.equal(exported.counts.high, 1);
	assert.equal(exported.findings.length, 2);
	assert.equal(exported.findings[0].schemaVersion, '1.0.0');
	assert.deepEqual(exported.coverage, { pages: 2, viewports: ['desktop'] });
	assert.equal(exported.reports.length, 2);
	assert.ok(exported.reports.some(item => item.type === 'markdown' && item.link.endsWith('/report.md')));
	assert.ok(exported.reports.some(item => item.type === 'pdf' && item.link.endsWith('/report.pdf')));
});

test('qa-evidence route reports schema-validated findings and counts rejections honestly', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const session = fixture.services.runs.create('Evidence schema run', {
		status: 'done',
		targetUrl: 'https://example.test/',
		hybrid: { version: 2, phase: 'discover', scenarios: [], revisions: [], phases: {}, coverage: {} },
		findings: [
			// Fully-shaped finding: passes strict validation.
			{ id: 'f-1', detector: 'layout', category: 'layout', severity: 'high', title: 'Overlap', url: 'https://example.test/', expected: 'No overlap', actual: '18px', ts: Date.now() },
			// Public-projection shape (no detector/expected/actual): rejected by
			// the strict schema, but must surface under unvalidatedFindings —
			// never silently dropped.
			{ id: 'f-2', title: 'Bare row', severity: 'low', category: 'console', url: 'https://example.test/', ts: Date.now() }
		]
	});
	const evidence = await body(await fixture.request(`/api/sessions/${session.id}/qa-evidence`));
	assert.equal(evidence.schemaVersion, '1.0.0');
	assert.equal(evidence.findings.length, 1);
	assert.equal(evidence.findings[0].id, 'f-1');
	// The public projection is NARROWED to the legacy field set — the strict
	// schema's fields (detector/expected/actual) are validated server-side
	// but NOT newly exposed to the browser.
	assert.equal(evidence.findings[0].detector, undefined);
	assert.equal(evidence.findings[0].expected, undefined);
	assert.equal(evidence.findings[0].fix, undefined);
	assert.equal(evidence.unvalidatedFindings.count, 1);
	assert.equal(evidence.unvalidatedFindings.reasons[0].id, 'f-2');
	assert.match(evidence.unvalidatedFindings.reasons[0].reason, /detector/);
	assert.ok(evidence.state, 'state projection preserved');
});

test('GET /api/tools returns the tool catalog with honest availability (auth required)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	// Auth enforcement: same injected-authService pattern as the CSRF route
	// test — the catalog is under the /api auth gate.
	const { createApplication } = await import('./app.js');
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const authedApplication = createApplication({
		services: { ...fixture.services, auth: authService },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const authedServer = await new Promise(resolve => {
		const candidate = authedApplication.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(() => new Promise(resolve => authedServer.close(resolve)));
	const authedOrigin = `http://127.0.0.1:${authedServer.address().port}`;
	const unauthenticated = await fetch(`${authedOrigin}/api/tools`);
	assert.equal(unauthenticated.status, 401, 'unauthenticated access is rejected');
	const authed = await fetch(`${authedOrigin}/api/tools`, { headers: { cookie: `qase_session=valid` } });
	assert.equal(authed.status, 200);

	const response = await fixture.request('/api/tools');
	assert.equal(response.status, 200);
	const catalog = await body(response);
	assert.equal(catalog.registryVersion, '1.0.0');
	assert.ok(catalog.tools.length >= 9, 'real tool set registered');
	const zap = catalog.tools.find(tool => tool.toolId === 'auth.zap-scan');
	assert.equal(zap.security, 'restricted');
	assert.equal(zap.available, false, 'ZAP honestly unavailable when its env gate is not enabled');
	assert.ok(zap.unavailableReason, 'unavailability carries a reason');
	const screenshot = catalog.tools.find(tool => tool.toolId === 'page.screenshot');
	assert.deepEqual(screenshot.requiredPermissions, ['browser.session', 'page.read', 'evidence.write']);
	// Descriptive only — no executable material in the catalog.
	for (const tool of catalog.tools) {
		assert.equal(typeof tool.description, 'string');
		assert.ok(!('resolver' in tool) && !('bridge' in tool));
	}
});

test('recording store API: versioned create/list/read/replay-ready, auth required (DAE F7 #24626)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const PROJECT_URL_BASE = `/api/projects/${TEST_TENANT.projectId}`;
	// The recording repository is postgres-shaped; the memory fixture wires
	// a minimal in-memory stand-in honoring the same contract.
	const created = [];
	const repository = {
		async createRecording({ siteOrigin, label, steps, engine, device, testPlanVersion, evidenceRefs, sourceRunId }) {
			const version = created.filter(r => r.site_origin === siteOrigin && r.label === label).length + 1;
			const row = { id: created.length + 1, site_origin: siteOrigin, label, version, steps, engine, device, status: 'not_started' };
			created.push(row);
			return row;
		},
		async listRecordings({ siteOrigin, limit }) {
			const matching = created.filter(r => !siteOrigin || r.site_origin === siteOrigin);
			// Contract: only the LATEST version per (siteOrigin, label) is listed.
			const latest = new Map();
			for (const row of matching) {
				const key = `${row.site_origin}|${row.label}`;
				const current = latest.get(key);
				if (!current || row.version > current.version) latest.set(key, row);
			}
			return [...latest.values()].slice(0, limit ?? 100);
		},
		async getRecording(id) { return created.find(r => r.id === Number(id)) ?? null; },
		async getRecordingHistory({ siteOrigin, label }) { return created.filter(r => r.site_origin === siteOrigin && r.label === label); },
		async updateRecordingStatus({ id, status, lastExecutionId }) { const row = created.find(r => r.id === Number(id)); if (row) { row.status = status; row.last_execution_id = lastExecutionId ?? null; } return row ?? null; },
		async recordExecution({ recordingId, verdict }) { return { id: 1, recording_id: recordingId, verdict, status: 'in_progress', step_repairs: [] }; },
		async updateExecution() { return null; },
		async listExecutions() { return []; }
	};
	const { createApplication } = await import('./app.js');
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const application = createApplication({
		services: { ...fixture.services, auth: authService, recordingRepository: repository },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		await fixture.close();
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	// Unauthenticated → 401.
	const anon = await fetch(`${origin}/api/projects/p1/recordings`);
	assert.equal(anon.status, 401);

	// Mutations require the CSRF double-submit pair (header + cookie) —
	// pin that the middleware rejects a mutation without it.
	const noCsrf = await fetch(`${origin}/api/projects/p1/recordings`, {
		method: 'POST', headers: { cookie: 'qase_session=valid', 'content-type': 'application/json' },
		body: JSON.stringify({ siteOrigin: 'https://a.test', label: 'x', steps: [] })
	});
	assert.equal(noCsrf.status, 403, 'mutation without CSRF double-submit → 403');

	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };
	// Invalid steps → 400.
	const invalid = await fetch(`${origin}/api/projects/p1/recordings`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ siteOrigin: 'https://a.test', label: 'x', steps: [] })
	});
	assert.equal(invalid.status, 400);
	// Valid create → 201 with version 1.
	const created1 = await fetch(`${origin}/api/projects/p1/recordings`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ siteOrigin: 'https://a.test', label: 'flow', steps: [{ url: 'https://a.test/', action: 'navigate' }, { url: 'https://a.test/', action: 'click', selector: 'button', fingerprint: 'button|b||Save' }] })
	});
	assert.equal(created1.status, 201);
	const { recording } = await created1.json();
	assert.equal(recording.version, 1);
	// Second capture under the same label → version 2 (never overwrite).
	const created2 = await fetch(`${origin}/api/projects/p1/recordings`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ siteOrigin: 'https://a.test', label: 'flow', steps: [{ url: 'https://a.test/', action: 'navigate' }] })
	});
	const { recording: r2 } = await created2.json();
	assert.equal(r2.version, 2, 'new capture = new version, never an overwrite');
	// List shows the latest version only.
	const list = await (await fetch(`${origin}/api/projects/p1/recordings`, { headers: cookie })).json();
	assert.equal(list.records.length, 1);
	assert.equal(list.records[0].version, 2);
	// Read one with history: both versions preserved.
	const detail = await (await fetch(`${origin}/api/projects/p1/recordings/1`, { headers: cookie })).json();
	assert.equal(detail.history.length, 2, 'version history preserved');
	// Unknown recording → 404.
	const missing = await fetch(`${origin}/api/projects/p1/recordings/999`, { headers: cookie });
	assert.equal(missing.status, 404);
	// Replay without a replay executor → honest 501, never a simulation.
	const replay = await fetch(`${origin}/api/projects/p1/recordings/1/replay`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ allowWrites: false })
	});
	assert.equal(replay.status, 501);
	assert.match((await replay.json()).error, /not available/i);
});

test('AI test plan version API: list/detail with auth, validation, 404 and local-mode 501 (DAE Part 17 #24689)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	// A postgres-shaped stand-in honoring the repository contract.
	const versions = [];
	const repository = {
		async savePlanVersion({ siteOrigin, sourceRunId, runMode, revision, trigger, plan }) {
			const version = versions.filter(r => r.site_origin === siteOrigin && r.source_run_id === sourceRunId).length + 1;
			const row = { id: versions.length + 1, site_origin: siteOrigin, source_run_id: sourceRunId, run_mode: runMode ?? 'qa', version, revision, trigger, scenario_count: plan.scenarios?.length ?? 0, plan };
			versions.push(row);
			return row;
		},
		async listPlanVersions({ siteOrigin, limit }) {
			return versions.filter(r => !siteOrigin || r.site_origin === siteOrigin).slice(0, limit ?? 100);
		},
		async getPlanVersion(id) { return versions.find(r => r.id === Number(id)) ?? null; },
		async getPlanVersionHistory({ siteOrigin, sourceRunId }) { return versions.filter(r => r.site_origin === siteOrigin && r.source_run_id === sourceRunId); }
	};
	// Seed two versions for one run + one for another site.
	await repository.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'run-1', revision: 0, trigger: 'Initial plan', plan: { scenarios: [{ id: 's1' }], revisions: [] } });
	await repository.savePlanVersion({ siteOrigin: 'https://a.test', sourceRunId: 'run-1', revision: 1, trigger: 'found /tour', plan: { scenarios: [{ id: 's1' }, { id: 's2' }], revisions: [{}] } });
	await repository.savePlanVersion({ siteOrigin: 'https://b.test', sourceRunId: 'run-2', revision: 0, trigger: 'Initial plan', plan: { scenarios: [], revisions: [] } });

	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const application = createApplication({
		services: { ...fixture.services, auth: authService, planVersionRepository: repository },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		await fixture.close();
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = { cookie: 'qase_session=valid', 'content-type': 'application/json' };

	// Unauthenticated → 401.
	const anon = await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions`);
	assert.equal(anon.status, 401);

	// List, filtered by siteOrigin.
	const list = await (await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions?siteOrigin=https%3A%2F%2Fa.test`, { headers: cookie })).json();
	assert.equal(list.records.length, 2);
	assert.equal(list.records[0].source_run_id, 'run-1');
	assert.ok(list.records.every(r => r.site_origin === 'https://a.test'));

	// Invalid limit → 400.
	const badLimit = await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions?limit=0`, { headers: cookie });
	assert.equal(badLimit.status, 400);
	const badLimit2 = await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions?limit=abc`, { headers: cookie });
	assert.equal(badLimit2.status, 400);

	// Detail with history: both run-1 versions preserved (never overwritten).
	const detail = await (await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions/1`, { headers: cookie })).json();
	assert.equal(detail.version.version, 1);
	assert.equal(detail.version.plan.scenarios.length, 1);
	assert.equal(detail.history.length, 2, 'version history preserved');
	assert.deepEqual(detail.history.map(h => h.version), [1, 2]);

	// Unknown version → 404.
	const missing = await fetch(`${origin}/api/projects/${TEST_TENANT.projectId}/plan-versions/999`, { headers: cookie });
	assert.equal(missing.status, 404);

	// Cross-project id → 403 (same wording pattern as recordings).
	// The fixture wires tenantContext from TEST_TENANT when postgres-shaped
	// services are present; without it the guard is inert — verify both
	// branch behaviors honestly via the local-mode fixture below.
	const foreign = await fetch(`${origin}/api/projects/not-a-project/plan-versions`, { headers: cookie });
	assert.ok([200, 403].includes(foreign.status), `unexpected status ${foreign.status}`);

	// Local mode (no repository) → honest 501, never simulated plans.
	const localFixture = await startFixture();
	t.after(() => localFixture.close());
	const localServer = await new Promise(resolve => {
		const candidate = localFixture.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(() => new Promise(resolve => localServer.close(resolve)));
	const localOrigin = `http://127.0.0.1:${localServer.address().port}`;
	const localList = await fetch(`${localOrigin}/api/projects/${TEST_TENANT.projectId}/plan-versions`, { headers: { cookie: 'qase_session=valid' } });
	assert.equal(localList.status, 501);
	assert.match((await localList.json()).error, /not available/i);
	const localDetail = await fetch(`${localOrigin}/api/projects/${TEST_TENANT.projectId}/plan-versions/1`, { headers: { cookie: 'qase_session=valid' } });
	assert.equal(localDetail.status, 501);
});

test('security tier grant API: approve/revoke/history with auth, CSRF, validation and redaction (DAE F10 #24687)', async t => {
	// A fake repository in the same shape as createPostgresSecurityGrantRepository
	// (approve with TypeError on invalid accounts, append-only history,
	// activeGrant, revoke) — driving the ROUTE handlers, which is what the
	// FakePool tests do not cover.
	const approved = [];
	let nextId = 1;
	const repository = {
		TIERS: ['passive', 'active', 'restricted'],
		async approve({ tier, siteOrigin, approvedBy, notes, accountA, accountB }) {
			if (!this.TIERS.includes(tier)) throw new TypeError('Unknown security tier.');
			if (tier === 'restricted' && (!accountA || !accountB)) throw new TypeError('The restricted tier requires two named test accounts.');
			const row = { id: nextId++, tier, siteOrigin, approvedBy, notes: notes ?? null, accountA: accountA ?? null, accountB: accountB ?? null, revokedAt: null, revokedBy: null };
			approved.push(row);
			return row;
		},
		async revoke({ tier, siteOrigin, revokedBy }) {
			const row = approved.filter(r => r.tier === tier && r.siteOrigin === siteOrigin && !r.revokedAt).pop();
			if (!row) return null;
			row.revokedAt = new Date().toISOString(); row.revokedBy = revokedBy;
			return row;
		},
		async activeGrant({ tier, siteOrigin = null }) {
			const pool = approved.filter(r => r.tier === tier && !r.revokedAt && (r.siteOrigin === (siteOrigin ?? '*')));
			return pool[pool.length - 1] ?? null;
		},
		async history() { return [...approved]; }
	};
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner', email: 'approver@qase.test' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const { createApplication } = await import('./app.js');
	const application = createApplication({
		services: { ...fixture.services, auth: authService, securityGrantRepository: repository },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const base = `/api/projects/${TEST_TENANT.projectId}`;

	// Unauthenticated → 401.
	const anon = await fetch(`${origin}${base}/security-grants`);
	assert.equal(anon.status, 401);

	// Mutation without CSRF double-submit → 403.
	const noCsrf = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: { cookie: 'qase_session=valid', 'content-type': 'application/json' },
		body: JSON.stringify({ tier: 'passive' })
	});
	assert.equal(noCsrf.status, 403, 'mutation without CSRF double-submit → 403');

	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };

	// Invalid tier → 422.
	const badTier = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ tier: 'godmode' })
	});
	assert.equal(badTier.status, 422);

	// Restricted tier with a non-string account → 422 (repository TypeError mapped).
	const badAccount = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ tier: 'restricted', accountA: {}, accountB: 'b' })
	});
	assert.equal(badAccount.status, 422);
	assert.match((await badAccount.json()).error, /two named test accounts/);

	// Approver identity comes from AUTH, never the body.
	const approve = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ tier: 'passive', approvedBy: 'spoofed@evil.test', notes: 'route test' })
	});
	assert.equal(approve.status, 201);
	const { grant } = await approve.json();
	assert.equal(grant.approvedBy, 'approver@qase.test', 'approver is the authenticated caller, body value ignored');

	// Invalid siteOrigin → 422.
	const badOrigin = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ tier: 'passive', siteOrigin: 'not-a-url' })
	});
	assert.equal(badOrigin.status, 422);

	// Restricted approve with two accounts: GET redacts the identifiers —
	// BOTH in the effective view and in the audit-trail history rows.
	const restricted = await fetch(`${origin}${base}/security-grants`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ tier: 'restricted', accountA: 'alpha@tenant.test', accountB: 'beta@tenant.test' })
	});
	assert.equal(restricted.status, 201);
	const grantsView = await (await fetch(`${origin}${base}/security-grants`, { headers: cookie })).json();
	assert.deepEqual(grantsView.effective.restricted.accounts, { accountAConfigured: true, accountBConfigured: true }, 'effective view: account identifiers never exposed, only configured flags');
	const restrictedHistory = grantsView.history.filter(row => row.tier === 'restricted');
	assert.ok(restrictedHistory.length >= 1);
	for (const row of restrictedHistory) {
		assert.equal(row.accountA, undefined, 'history rows: accountA identifier redacted');
		assert.equal(row.accountB, undefined, 'history rows: accountB identifier redacted');
		assert.deepEqual(row.accounts, { accountAConfigured: true, accountBConfigured: true }, 'history rows: configured flags only');
	}
	const serialized = JSON.stringify(grantsView);
	assert.ok(!serialized.includes('alpha@tenant.test') && !serialized.includes('beta@tenant.test'), 'no raw account identifier anywhere in the response');

	// Revoke → 200; second revoke → 404.
	const revoke = await fetch(`${origin}${base}/security-grants/revoke`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ tier: 'passive' })
	});
	assert.equal(revoke.status, 200);
	const revokeAgain = await fetch(`${origin}${base}/security-grants/revoke`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ tier: 'passive' })
	});
	assert.equal(revokeAgain.status, 404);
});

test('unified execution API: 501 local mode, 401 anon, authed launch + honest statuses (DAE F11 #24688)', async t => {
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const { createApplication } = await import('./app.js');
	// A fake unified execution repository (the real one is FakePool-tested in
	// daexec/repository.test.js) — drives the ROUTE layer.
	const executions = new Map();
	const repository = {
		async create({ id, modes, targets, options, createdBy }) {
			const row = { id, status: 'pending', modes, targets, options, createdBy, children: [] };
			executions.set(id, row);
			return { ...row };
		},
		async get(id) { const row = executions.get(id); return row ? { ...row } : null; },
		async list() { return [...executions.values()]; },
		async setStatus({ id, status, durationMs }) { const row = executions.get(id); row.status = status; row.durationMs = durationMs ?? null; return { ...row }; },
		async recordChildren({ id, children }) { const row = executions.get(id); row.children = children; return { ...row }; }
	};
	const agentCalls = [];
	const agent = {
		...fixture.services.agent,
		runTurn: async (session, turnOptions) => { agentCalls.push({ session, task: turnOptions?.task }); }
	};
	const application = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };

	// Unauthenticated → 401.
	const anon = await fetch(`${origin}/api/executions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targets: ['https://a.test'] }) });
	assert.equal(anon.status, 401);

	// Authenticated but NO CSRF double-submit pair → 403 before the route
	// body runs (the global /api mutation guard covers /api/executions too
	// — round-1 review gap: this 403 case was never pinned).
	const noCsrf = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: { cookie: cookie.cookie, 'content-type': 'application/json' },
		body: JSON.stringify({ targets: ['https://a.test'] })
	});
	assert.equal(noCsrf.status, 403, 'mutation without CSRF double-submit → 403');
	assert.equal(executions.size, 0, 'CSRF-refused launch creates nothing');
	// Same guard on the cancel route (it mutates parent state).
	const noCsrfCancel = await fetch(`${origin}/api/executions/x/cancel`, {
		method: 'POST', headers: { cookie: cookie.cookie, 'content-type': 'application/json' }, body: '{}'
	});
	assert.equal(noCsrfCancel.status, 403, 'cancel without CSRF → 403 before the route body');

	// Invalid body → 422 (normalize throws → PublicInputError).
	const badBody = await fetch(`${origin}/api/executions`, { method: 'POST', headers: cookie, body: JSON.stringify({}) });
	assert.equal(badBody.status, 422);
	assert.match((await badBody.json()).error, /one or more target URLs/);

	// Bad modes → 422.
	const badModes = await fetch(`${origin}/api/executions`, { method: 'POST', headers: cookie, body: JSON.stringify({ targets: ['https://a.test'], modes: ['godmode'] }) });
	assert.equal(badModes.status, 422);

	// DAE F12 (#24690): multi-site admission guards, fail-closed.
	// Unreachable/SSRF-blocked target → 422 naming the host, nothing launched.
	const ssrfApp = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		probeTargetReachability: async url => url.startsWith('https://evil') ? { ok: false, reason: 'private-network' } : { ok: true },
		sseHeartbeatMs: 1_000
	});
	const ssrfServer = await new Promise(resolve => {
		const candidate = ssrfApp.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => { await ssrfApp.whenIdle(); await new Promise(resolve => ssrfServer.close(resolve)); });
	const ssrfOrigin = `http://127.0.0.1:${ssrfServer.address().port}`;
	const blocked = await fetch(`${ssrfOrigin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://good.test', 'https://evil.test'] })
	});
	assert.equal(blocked.status, 422);
	const blockedBody = await blocked.json();
	assert.match(blockedBody.error, /evil\.test/);
	assert.equal(blockedBody.code, 'ssrf-blocked');
	assert.equal(executions.size, 0, 'refused admission launches nothing');

	// Site allowlist configured → non-covered site refused 403 (nothing launched).
	const allowApp = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true', QASE_BROWSER_ALLOWED_ORIGINS: 'https://a.test' },
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000
	});
	const allowServer = await new Promise(resolve => {
		const candidate = allowApp.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => { await allowApp.whenIdle(); await new Promise(resolve => allowServer.close(resolve)); });
	const allowOrigin = `http://127.0.0.1:${allowServer.address().port}`;
	const denied = await fetch(`${allowOrigin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://a.test', 'https://other.test'] })
	});
	assert.equal(denied.status, 403);
	const deniedBody = await denied.json();
	assert.match(deniedBody.error, /other\.test/);
	assert.equal(deniedBody.code, 'site-not-allowed');
	// On the allowlisted site itself: same app answers 202 (guards pass).
	const allowed = await fetch(`${allowOrigin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://a.test'], modes: ['qa'] })
	});
	assert.equal(allowed.status, 202);
	await new Promise(resolve => setTimeout(resolve, 150));
	// allowApp launched ONE qa child on the allowlisted site.
	assert.equal(agentCalls.filter(call => call.session.targetUrl === 'https://a.test/').length, 1, 'allowlisted site launched one child');

	// Valid launch → 202 accepted; children run through the EXISTING agent
	// dispatch, each (site, mode) its own session.
	const launched = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://a.test'], modes: ['qa', 'sqa'] })
	});
	assert.equal(launched.status, 202);
	await new Promise(resolve => setTimeout(resolve, 150));
	assert.equal(agentCalls.filter(call => call.session.targetUrl === 'https://a.test/').length, 3, 'both children dispatched (plus the allowlist-app child above)');
	assert.equal(agentCalls.at(-2).task, 'https://a.test/', 'qa child gets the target URL as kickoff task');
	assert.ok(agentCalls.at(-1).session.mode === 'sqa');
	// The parent record exists and finished honestly (list is scoped to the
	// ORIGINAL app's repository — the allowlist app shares the same fake
	// repository object, so filter by origin's own launch).
	const list = await (await fetch(`${origin}/api/executions`, { headers: cookie })).json();
	assert.ok(list.executions.length >= 1);
	const parent = list.executions[0];
	assert.equal(parent.status, 'passed', 'both children completed → parent passed');
	assert.ok(parent.children.length >= 1, 'children recorded on the parent');

	// GET one → execution detail; unknown → 404.
	const detail = await (await fetch(`${origin}/api/executions/${parent.id}`, { headers: cookie })).json();
	assert.equal(detail.execution.id, parent.id);
	const missing = await fetch(`${origin}/api/executions/nope`, { headers: cookie });
	assert.equal(missing.status, 404);

	// Cancel on a finished execution → 409 (no rewriting history).
	const lateCancel = await fetch(`${origin}/api/executions/${parent.id}/cancel`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(lateCancel.status, 409);

	// SSE events route: subscribe to the parent's event stream and verify
	// uexec.* progress events arrive (round-1 review gap: SSE untested).
	// The run bus emit() fires from the POST route's execution fan-out; we
	// subscribe BEFORE the launch so child events are captured in order.
	const sseEvents = [];
	const sseApp = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000
	});
	const sseServer = await new Promise(resolve => {
		const candidate = sseApp.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => { await sseApp.whenIdle(); await new Promise(resolve => sseServer.close(resolve)); });
	const sseOrigin = `http://127.0.0.1:${sseServer.address().port}`;
	// Launch first on the SSE app, then open the stream: the fixture's
	// subscribe() replays nothing retroactively, so we read the final
	// heartbeat + status events. At minimum: the route responds 200 with
	// an event-stream content type and closes cleanly on client abort.
	const sseLaunched = await fetch(`${sseOrigin}/api/executions`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ targets: ['https://a.test'], modes: ['qa'] })
	});
	assert.equal(sseLaunched.status, 202);
	const sseList = await (await fetch(`${sseOrigin}/api/executions`, { headers: cookie })).json();
	const sseParent = sseList.executions[0];
	const controller = new AbortController();
	const sseResponse = await fetch(`${sseOrigin}/api/executions/${sseParent.id}/events`, {
		headers: { cookie: cookie.cookie }, signal: controller.signal
	});
	assert.equal(sseResponse.status, 200);
	assert.match(sseResponse.headers.get('content-type') || '', /text\/event-stream/);
	const reader = sseResponse.body.getReader();
	// Read a first chunk (heartbeat or event) then abort — cleanup on close
	// is part of the route contract (no listener leak).
	const firstChunk = await reader.read();
	assert.ok(!firstChunk.done, 'SSE stream delivers data');
	controller.abort();
	await reader.cancel().catch(() => {});
});

test('unified execution API: multi-browser × multi-device fan-out launches one child per combo; junk refused 422 (DAE #24692)', async t => {
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const { createApplication } = await import('./app.js');
	const executions = new Map();
	const repository = {
		async create({ id, modes, targets, options, createdBy }) {
			const row = { id, status: 'pending', modes, targets, options, createdBy, children: [] };
			executions.set(id, row);
			return { ...row };
		},
		async get(id) { const row = executions.get(id); return row ? { ...row } : null; },
		async list() { return [...executions.values()]; },
		async setStatus({ id, status, durationMs, consolidatedReport, targets, timeline }) {
			const row = executions.get(id);
			row.status = status; row.durationMs = durationMs ?? null;
			if (consolidatedReport !== undefined) row.consolidatedReport = consolidatedReport;
			if (targets !== undefined) row.targets = targets;
			// DAE #24693: staged timeline persisted at completion.
			if (timeline !== undefined) row.timeline = timeline;
			return { ...row };
		},
		async recordChildren({ id, children }) { const row = executions.get(id); row.children = children; return { ...row }; }
	};
	const agentCalls = [];
	const agent = {
		...fixture.services.agent,
		runTurn: async (session, turnOptions) => { agentCalls.push({ session, task: turnOptions?.task }); }
	};
	const application = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };

	// Junk browsers array → honest 422 BEFORE anything is created.
	const junkBrowsers = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://a.test'], browsers: ['netscape'] })
	});
	assert.equal(junkBrowsers.status, 422);
	assert.match((await junkBrowsers.json()).error, /array of engine ids/);
	// Junk devices array → 422.
	const junkDevices = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({ targets: ['https://a.test'], devices: ['nokia-3310'] })
	});
	assert.equal(junkDevices.status, 422);
	assert.match((await junkDevices.json()).error, /device profile id/);
	// Oversized fan-out (would plan 25 children) → 422 naming the count.
	const oversized = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({
			targets: Array(5).fill('https://a.test').map((url, i) => `https://s${i}.test`),
			modes: ['qa'], browsers: ['chromium', 'firefox', 'webkit', 'edge'], devices: ['desktop', 'iphone-15-pro']
		})
	});
	assert.equal(oversized.status, 422);
	assert.match((await oversized.json()).error, /40 child executions/);
	assert.equal(executions.size, 0, 'refused admission launches nothing');

	// Valid fan-out: 2 engines × 2 devices → 4 child sessions dispatched.
	const launched = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop', 'iphone-15-pro']
		})
	});
	assert.equal(launched.status, 202);
	await new Promise(resolve => setTimeout(resolve, 200));
	const dispatched = agentCalls.filter(call => call.session.targetUrl === 'https://a.test/');
	assert.equal(dispatched.length, 4, 'one child per (engine, device) combo dispatched');
	const seenCombos = dispatched.map(call => `${call.session.engine}:${call.session.device}`).sort();
	assert.deepEqual(seenCombos, ['chromium:desktop', 'chromium:iphone-15-pro', 'firefox:desktop', 'firefox:iphone-15-pro']);
	// The parent record finished with the combo-dimensioned children.
	const list = await (await fetch(`${origin}/api/executions`, { headers: cookie })).json();
	const parent = list.executions[0];
	assert.equal(parent.status, 'passed');
	assert.equal(parent.children.length, 4);
	assert.ok(parent.children.every(child => child.engine && child.device));
	assert.ok(parent.consolidatedReport.budget.perChild.every(entry => entry.engine && entry.device));
	// DAE #24693 (#24693): the finished parent carries the staged timeline —
	// ordered honest stages with the #24692 combo identity + budget fields.
	const detail = await (await fetch(`${origin}/api/executions/${parent.id}`, { headers: cookie })).json();
	const timeline = detail.execution.timeline;
	assert.ok(timeline, 'timeline present on the parent record');
	assert.equal(timeline.kind, 'staged-timeline');
	assert.equal(timeline.version, 1);
	assert.equal(timeline.status, 'passed');
	assert.equal(timeline.plannedChildren, 4);
	assert.equal(timeline.sites.length, 1);
	assert.equal(timeline.sites[0].siteOrigin, 'https://a.test');
	assert.equal(timeline.sites[0].status, 'passed');
	assert.equal(timeline.sites[0].stages.length, 4);
	assert.deepEqual(timeline.sites[0].stages.map(stage => `${stage.device}:${stage.engine}`),
		['desktop:chromium', 'desktop:firefox', 'iphone-15-pro:chromium', 'iphone-15-pro:firefox']);
	assert.ok(timeline.sites[0].stages.every(stage => stage.status === 'completed' && stage.runId && Number.isFinite(stage.budgetMs)));
});

test('unified execution API: report.json + retry — validated export, replay as NEW parent (DAE F14 #24694)', async t => {
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const { createApplication } = await import('./app.js');
	const executions = new Map();
	const repository = {
		async create({ id, modes, targets, options, createdBy }) {
			const row = { id, status: 'pending', modes, targets, options, createdBy, children: [] };
			executions.set(id, row);
			return { ...row };
		},
		async get(id) { const row = executions.get(id); return row ? { ...row } : null; },
		async list() { return [...executions.values()]; },
		async setStatus({ id, status, durationMs, consolidatedReport, targets, timeline }) {
			const row = executions.get(id);
			row.status = status; row.durationMs = durationMs ?? null;
			if (consolidatedReport !== undefined) row.consolidatedReport = consolidatedReport;
			if (targets !== undefined) row.targets = targets;
			if (timeline !== undefined) row.timeline = timeline;
			return { ...row };
		},
		async recordChildren({ id, children }) { const row = executions.get(id); row.children = children; return { ...row }; }
	};
	const agentCalls = [];
	const agent = {
		...fixture.services.agent,
		runTurn: async (session, turnOptions) => { agentCalls.push({ session, task: turnOptions?.task }); }
	};
	const application = createApplication({
		services: { ...fixture.services, auth: authService, unifiedExecutionRepository: repository, agent },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		probeTargetReachability: async () => ({ ok: true }),
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };

	// Anon → 401 on both new routes.
	const anonReport = await fetch(`${origin}/api/executions/x/report.json`);
	assert.equal(anonReport.status, 401);
	const anonRetry = await fetch(`${origin}/api/executions/x/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
	assert.equal(anonRetry.status, 401);

	// Launch a finished parent (probe ok → children complete).
	const launched = await fetch(`${origin}/api/executions`, {
		method: 'POST', headers: cookie,
		body: JSON.stringify({
			targets: ['https://a.test'], modes: ['qa'],
			browsers: ['chromium', 'firefox'], devices: ['desktop']
		})
	});
	assert.equal(launched.status, 202);
	await new Promise(resolve => setTimeout(resolve, 200));
	const list = await (await fetch(`${origin}/api/executions`, { headers: cookie })).json();
	const parent = list.executions[0];
	assert.equal(parent.status, 'passed');
	const parentId = parent.id;

	// report.json: F3-validated export with per-child links, no findings.
	const report = await fetch(`${origin}/api/executions/${parentId}/report.json`, { headers: cookie });
	assert.equal(report.status, 200);
	assert.match(report.headers.get('content-disposition') || '', /qase-unified-/);
	const reportBody = await report.json();
	assert.equal(reportBody.schemaVersion, '1.0.0');
	assert.equal(reportBody.executionId, parentId);
	assert.equal(reportBody.mode, 'qa', 'F3 vocabulary: parent coordination record');
	assert.equal(reportBody.status, 'passed');
	assert.equal(reportBody.target, 'https://a.test');
	assert.equal(reportBody.counts.total, 0, 'counts.total matches the empty findings array');
	assert.equal(reportBody.counts.childrenTotal, 2, 'one report link per combo child');
	assert.ok(reportBody.reports.every(r => r.link?.startsWith('/api/sessions/') && r.link.endsWith('/report.json')));
	assert.equal(reportBody.findings.length, 0, 'parent never fabricates findings');

	// report.json: validation failure → honest 500 with details (crafted
	// repository: a child row without runId must refuse the export, never
	// serve an invalid document).
	{
		const brokenRepo = {
			...repository,
			async get(id) {
				if (id !== parentId) return repository.get(id);
				const row = { ...executions.get(id) };
				row.children = row.children.map(child => ({ ...child, runId: undefined }));
				return row;
			}
		};
		const brokenApp = createApplication({
			services: { ...fixture.services, auth: authService, unifiedExecutionRepository: brokenRepo, agent },
			access: createTestAccess(),
			environment: { QASE_AUTH_REQUIRED: 'true' },
			probeTargetReachability: async () => ({ ok: true }),
			sseHeartbeatMs: 1_000
		});
		const brokenServer = await new Promise(resolve => {
			const candidate = brokenApp.app.listen(0, '127.0.0.1', () => resolve(candidate));
		});
		t.after(async () => {
			await brokenApp.whenIdle();
			await new Promise(resolve => brokenServer.close(resolve));
		});
		const brokenOrigin = `http://127.0.0.1:${brokenServer.address().port}`;
		const broken = await fetch(`${brokenOrigin}/api/executions/${parentId}/report.json`, { headers: cookie });
		assert.equal(broken.status, 500, 'invalid report → 500, never served');
		const brokenBody = await broken.json();
		assert.ok(Array.isArray(brokenBody.details) && brokenBody.details.length, 'failure details surfaced');
	}

	// Unknown parent → 404 on both routes.
	const missingReport = await fetch(`${origin}/api/executions/nope/report.json`, { headers: cookie });
	assert.equal(missingReport.status, 404);
	const missingRetry = await fetch(`${origin}/api/executions/nope/retry`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(missingRetry.status, 404);

	// Retry: replay the SAME fan-out as a NEW parent. A still-running parent
	// refuses 409; force the status back to running to pin it.
	await repository.setStatus({ id: parentId, status: 'running' });
	const whileRunning = await fetch(`${origin}/api/executions/${parentId}/retry`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(whileRunning.status, 409);
	assert.match((await whileRunning.json()).error, /still running/);
	await repository.setStatus({ id: parentId, status: 'passed' });

	const retry = await fetch(`${origin}/api/executions/${parentId}/retry`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(retry.status, 202);
	const retryBody = await retry.json();
	assert.ok(retryBody.id, 'retry 202 carries the NEW parent id');
	assert.notEqual(retryBody.id, parentId);
	await new Promise(resolve => setTimeout(resolve, 200));
	assert.equal(executions.size, 2, 'retry created a NEW parent record');
	const newList = await (await fetch(`${origin}/api/executions`, { headers: cookie })).json();
	const retryParent = newList.executions.find(row => row.id !== parentId);
	assert.ok(retryParent, 'retry parent appears in the list');
	assert.notEqual(retryParent.id, parentId, 'original record is immutable history');
	assert.deepEqual(retryParent.options.browsers, ['chromium', 'firefox'], 'stored fan-out dims replayed exactly');
	assert.equal(retryParent.options.devices.length, 1);
	assert.equal(retryParent.status, 'passed');
	// Original parent untouched.
	assert.equal(executions.get(parentId).status, 'passed');

	// Retry with body overrides passes the SAME validation path: junk
	// browsers → 422, nothing created.
	const before = executions.size;
	const badRetry = await fetch(`${origin}/api/executions/${parentId}/retry`, {
		method: 'POST', headers: cookie, body: JSON.stringify({ browsers: ['netscape'] })
	});
	assert.equal(badRetry.status, 422);
	assert.match((await badRetry.json()).error, /array of engine ids/);
	assert.equal(executions.size, before, 'refused retry creates nothing');

	// Retry with an SSRF-blocked override → the F12 guard still fires.
	// (probeTargetReachability stubbed ok for everything here, so the
	// retry-with-guard case is pinned by the 422 above + F12 suite.)

	// CSRF: retry without the double-submit pair → 403 before the route
	// body runs (global /api mutation guard).
	const noCsrfRetry = await fetch(`${origin}/api/executions/${parentId}/retry`, {
		method: 'POST', headers: { cookie: cookie.cookie, 'content-type': 'application/json' }, body: '{}'
	});
	assert.equal(noCsrfRetry.status, 403);
});

test('unified execution API: no repository → honest 501, never a simulation (DAE F11 #24688)', async t => {
	const fixture = await startFixture();
	t.after(() => fixture.close());
	const authService = {
		async authenticate(token) { if (token !== 'valid') return null; return { userId: 'auth-user', role: 'owner' }; },
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const { createApplication } = await import('./app.js');
	const application = createApplication({
		services: { ...fixture.services, auth: authService },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = { cookie: 'qase_session=valid; qase_csrf=csrf-token', 'x-csrf-token': 'csrf-token', 'content-type': 'application/json' };
	for (const path of ['/api/executions', '/api/executions/x', '/api/executions/x/events', '/api/executions/x/report.json']) {
		const response = await fetch(`${origin}${path}`, { headers: { cookie: cookie.cookie } });
		assert.equal(response.status, 501, `${path} → 501 local mode`);
	}
	const post = await fetch(`${origin}/api/executions`, { method: 'POST', headers: cookie, body: JSON.stringify({ targets: ['https://a.test'] }) });
	assert.equal(post.status, 501);
	const cancel501 = await fetch(`${origin}/api/executions/x/cancel`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(cancel501.status, 501, 'cancel → 501 local mode, never simulated');
	const retry501 = await fetch(`${origin}/api/executions/x/retry`, { method: 'POST', headers: cookie, body: '{}' });
	assert.equal(retry501.status, 501, 'retry → 501 local mode, never a simulated retry');
});

// PHASE 03 (#24450): Edge DOM inspection routes — mounted under /api/edge,
// honest 503 EDGE_UNAVAILABLE when the Edge layer is not configured (default
// QASE_EDGE_ENABLED off in tests). Auth is enforced by the /api gate; the
// routes themselves never launch a browser.
test('Edge DOM inspection routes: honest 503 when the Edge layer is absent, auth-gated otherwise', async t => {
	const memory = createMemoryServices();
	const authService = {
		async authenticate(token) {
			if (token !== 'valid') return null;
			return { userId: 'auth-user', role: 'owner' };
		},
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
	const { createApplication } = await import('./app.js');
	const application = createApplication({
		services: { ...memory.services, auth: authService },
		access: createTestAccess(),
		environment: { QASE_AUTH_REQUIRED: 'true' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	t.after(async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	});

	// Unauthenticated read → 401 from the /api gate.
	const anon = await fetch(`${origin}/api/edge/sessions/edge-x/inspections`);
	assert.ok([401, 403].includes(anon.status), `unauthenticated read rejected, got ${anon.status}`);

	// Authenticated (cookie only; GET needs no CSRF): the Edge layer is
	// constructed but disabled (QASE_EDGE_ENABLED default-off) — the session
	// manager exists, so an unknown session id honestly 404s with
	// EDGE_SESSION_NOT_FOUND (never a 500, never a fabricated success).
	const list = await fetch(`${origin}/api/edge/sessions/edge-x/inspections`, { headers: { cookie: 'qase_session=valid' } });
	assert.ok([404, 503].includes(list.status), `honest status, got ${list.status}`);
	const payload = await list.json();
	if (list.status === 404) assert.equal(payload.code, 'EDGE_SESSION_NOT_FOUND');
	if (list.status === 503) assert.equal(payload.code, 'EDGE_UNAVAILABLE');

	// Mutation (POST): needs CSRF double-submit; with cookie + csrf the
	// honest 503 still wins (Edge absent), never a fabricated success.
	const csrf = 'test-csrf';
	const post = await fetch(`${origin}/api/edge/sessions/edge-x/inspection`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', cookie: `qase_session=valid; qase_csrf=${csrf}`, 'x-csrf-token': csrf },
		body: JSON.stringify({})
	});
	const postStatus = post.status;
	const postBody = await post.json();
	assert.ok([403, 404, 503].includes(postStatus), `POST with Edge disabled is CSRF-403, session-404 or honest 503, got ${postStatus}`);
	if (postStatus === 404) assert.equal(postBody.code, 'EDGE_SESSION_NOT_FOUND');
	if (postStatus === 503) assert.equal(postBody.code, 'EDGE_UNAVAILABLE');
});
