import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRuntimeApplicationServices } from './localServices.js';
import { currentRequestActor } from './requestActor.js';
import { DEFAULT_DEVICE_ID, isDeviceId } from './deviceProfiles.js';
import { isEngineId } from './browserEngines.js';
import { aggregateSessionFindings, applyStatusTiming, setFindingStatus, timingForEvent, markReportPhase, markExecutionStarted } from './store.js';
import { invalidTransition, recordLifecyclePhase } from './runLifecycle.js';
import { createPostgresFeedbackRepository } from './postgres/feedbackRepository.js';
import { normalizeQaScopeSelection, normalizeDomModuleSelection, normalizeNetworkRuntimeSelection, normalizeEdgeDynSelection, normalizeBackendDbSelection, normalizeUiConsistencySelection } from '../public/qaScopeCatalog.js';
import { normalizeBrowserChannelSelection } from './qa/browserChannelSelection.js';
import { resolveEdgeDynRunOptions } from './edgeDyn/runner.js';
import { resolveNetworkRuntimeRunOptions } from './networkRuntime/scope.js';

function clone(value) {
	return structuredClone(value);
}

function restore(target, snapshot) {
	for (const key of Object.keys(target)) delete target[key];
	Object.assign(target, clone(snapshot));
}

function createSession(title, now, options = {}) {
	if (options.qaExecutionMode !== undefined && !['legacy', 'hybrid'].includes(options.qaExecutionMode)) throw new TypeError('Unknown QA execution mode.');
	const timestamp = now();
	const session = {
		id: options.id ?? randomUUID(),
		title: title || 'New test run',
		createdAt: timestamp,
		updatedAt: timestamp,
		status: 'idle',
		mode: 'qa',
		targetUrl: options.targetUrl,
		engine: isEngineId(options.engine) ? options.engine : 'chromium',
		device: isDeviceId(options.device) ? options.device : DEFAULT_DEVICE_ID,
		deviceLandscape: options.deviceLandscape === true,
		cohort: options.cohort === 'pilot' ? 'pilot' : undefined,
		messages: [],
		activities: [],
		findings: structuredClone(options.findings ?? []),
		todos: [],
		report: undefined,
		pendingQuestion: undefined,
		contextUsage: undefined,
		tokenUsage: undefined,
		secretNames: [],
		/** Selected standard QA test ids; undefined = full coverage. */
		selectedTests: options.selectedTests ? [...options.selectedTests] : undefined,
		qaExecutionMode: options.qaExecutionMode === 'hybrid' ? 'hybrid' : undefined,
		/** Security testing authorization for runs with security checks. */
		securityAuthorization: options.securityAuthorization
			? structuredClone(options.securityAuthorization)
			: undefined,
		/** Compatibility environment this run executes in (frozen snapshot). */
		environmentId: options.environmentId,
		environmentSnapshot: options.environmentSnapshot ? structuredClone(options.environmentSnapshot) : undefined,
		/** Test case this run executes (frozen snapshot). */
		testCaseId: options.testCaseId,
		/** #14633 (NI02 Phase 1): matrix run that spawned this session, if any. */
		matrixRunId: options.matrixRunId,
		/** Admin control plane (Phase 5): origin run of a retry replay, if any. */
		retriedFromRunId: typeof options.retriedFromRunId === 'string' ? options.retriedFromRunId : undefined,
		/** P13-2 (#24990): Edge release channel pin (parity with the local store). */
		browserChannel: normalizeBrowserChannelSelection(options.browserChannel, { engine: options.engine }),
		/** QA scope selection (parity with the local store's createSession). */
		scopeSelection: normalizeQaScopeSelection(options.scopeSelection) ?? undefined,
		/** Per-module DOM Intelligence selection (parity with the local store). */
		domModuleSelection: normalizeDomModuleSelection(options.domModuleSelection) ?? undefined,
		/** PHASE 10N (#24353): Network & Runtime subcategory selection (parity with the local store). */
		networkRuntimeSelection: normalizeNetworkRuntimeSelection(options.networkRuntimeSelection) ?? undefined,
		/** PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory selection (parity with the local store). */
		edgeDynSelection: normalizeEdgeDynSelection(options.edgeDynSelection) ?? undefined,
		backendDbSelection: normalizeBackendDbSelection(options.backendDbSelection) ?? undefined,
		/** UIC-01 (#24543): Cross-Page UI Consistency subcategory selection (parity with the local store). */
		uiConsistencySelection: normalizeUiConsistencySelection(options.uiConsistencySelection) ?? undefined,
		/** PHASE 09 (#24367): Edge Dynamic DOM run-level options, clamped (parity with the local store). */
		edgeDynRunOptions: options.edgeDynRunOptions ? resolveEdgeDynRunOptions(options.edgeDynRunOptions).clamped : undefined,
		/** #24513 P2: Network & Runtime run-level options, clamped (parity with the local store). */
		networkRuntimeRunOptions: resolveNetworkRuntimeRunOptions(options.networkRuntimeRunOptions) ?? undefined,
		ownerUserId: options.ownerUserId ?? currentRequestActor()?.actorUserId ?? options.tenantContext?.actorUserId
	};
	if (options.drytisIntegration !== undefined) {
		session.drytisIntegration = structuredClone(options.drytisIntegration);
	}
	return session;
}

function summary(session) {
	return {
		id: session.id,
		title: session.title,
		status: session.status,
		mode: ['sqa', 'founder', 'full'].includes(session.mode) ? session.mode : 'qa',
		targetUrl: session.targetUrl,
		engine: isEngineId(session.engine) ? session.engine : 'chromium',
		device: isDeviceId(session.device) ? session.device : DEFAULT_DEVICE_ID,
		deviceLandscape: session.deviceLandscape === true,
		/** P13-2 (#24990): Edge channel pin (omitted for legacy/other runs). */
		...(typeof session.browserChannel === 'string' && session.browserChannel ? { browserChannel: session.browserChannel } : {}),
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		startedAt: session.startedAt,
		completedAt: session.completedAt,
		pausedAt: session.pausedAt,
		pausedSeconds: session.pausedSeconds ?? 0,
		durationSeconds: liveDurationSeconds(session),
		findingCount: session.findings.length,
		messageCount: session.messages.length,
		...(session.report?.verdict ? { reportVerdict: session.report.verdict } : {}),
		...(session.qaExecutionMode === 'hybrid' ? {
			qaExecutionMode: 'hybrid',
			...(session.report?.notCovered?.length ? { coverageIncomplete: true } : {})
		} : {}),
		...(session.mode === 'sqa' && session.sqa?.assessment?.verdict ? { sqaVerdict: session.sqa.assessment.verdict } : {}),
		tokenUsage: session.tokenUsage
	};
}

/** Live active-execution seconds (paused time excluded), from server stamps. */
export function liveDurationSeconds(session, now = Date.now()) {
	if (session.startedAt === undefined) return undefined;
	const pausedSeconds = session.pausedSeconds ?? 0;
	if (session.pausedAt !== undefined) {
		return Math.max(0, Math.floor((session.pausedAt - session.startedAt) / 1000 - pausedSeconds));
	}
	const end = session.completedAt ?? now;
	return Math.max(0, Math.floor((end - session.startedAt) / 1000 - pausedSeconds));
}

function eventActor(type, payload, tenantContext) {
	const messageRole = payload?.message?.role;
	if (payload?.message?.kind === 'integration') {
		return { actorType: 'system', actorUserId: undefined };
	}
	if (messageRole === 'user' || [
		'run.created', 'session', 'secrets', 'run.stop_requested', 'founder.created'
	].includes(type)) {
		return { actorType: 'user', actorUserId: currentRequestActor()?.actorUserId ?? tenantContext.actorUserId };
	}
	if (messageRole === 'system' || type === 'run.recovered' || type?.startsWith('drytis.')) {
		return { actorType: 'system', actorUserId: undefined };
	}
	return { actorType: 'agent', actorUserId: undefined };
}

/**
 * Compatibility adapter for the current single-process browser runtime.
 *
 * PostgreSQL is authoritative: every durable mutation is awaited and its SSE
 * event is published only after the database transaction commits. Hydrated run
 * objects stay process-local because the CleanSlate runtime closes over them;
 * worker leases and cross-process runtime ownership are intentionally deferred
 * to the later distributed-execution phase.
 */
export function createPostgresApplicationServices({
	repository,
	tenantContext,
	deviceRuntime,
	eventTransport,
	auth,
	hydrateAll = true,
	now = () => Date.now(),
	recoverActiveRuns = true,
	feedbackRepository
}) {
	if (!repository || typeof repository !== 'object') {
		throw new TypeError('A PostgreSQL run repository is required.');
	}
	if (!tenantContext || typeof tenantContext !== 'object') {
		throw new TypeError('A trusted tenant context is required.');
	}

	const sessions = new Map();
	const versions = new Map();
	const snapshots = new Map();
	const generations = new Map();
	const failedRuns = new Map();
	const live = new Map();
	const queues = new Map();
	const bus = new EventEmitter();
	bus.setMaxListeners(0);
	let initialized = false;
	let closing;
	let lastError;

	function liveFor(id) {
		let record = live.get(id);
		if (!record) {
			record = {};
			live.set(id, record);
		}
		return record;
	}

	function installRecord(record) {
		if (!record) return undefined;
		const incoming = record.session;
		const current = sessions.get(incoming.id);
		const currentVersion = versions.get(incoming.id);
		if (current && currentVersion !== undefined && Number(record.version) <= Number(currentVersion)) {
			return current;
		}
		let session = incoming;
		if (current && live.get(incoming.id)?.runtime) {
			restore(current, incoming);
			session = current;
		}
		sessions.set(session.id, session);
		versions.set(session.id, record.version);
		generations.set(session.id, 0);
		snapshots.set(session.id, clone(session));
		failedRuns.delete(session.id);
		return session;
	}

	function publish(session, type, payload = {}, timestamp = now()) {
		const event = { type, sessionId: session.id, ts: timestamp, ...payload };
		if (eventTransport) eventTransport.publish(event);
		else bus.emit(session.id, event);
		if (!eventTransport?.subscribeGlobal) bus.emit('*', session.id, event);
	}

	function enqueue(id, operation) {
		const previous = queues.get(id) ?? Promise.resolve();
		const current = previous.then(operation);
		const tracked = current.then(() => undefined, () => undefined).finally(() => {
			if (queues.get(id) === tracked) queues.delete(id);
		});
		queues.set(id, tracked);
		return current;
	}

	async function commit(session, type, payload = {}) {
		if (sessions.get(session.id) !== session) {
			throw new Error('Cannot persist a run outside the selected tenant and project.');
		}
		const generation = (generations.get(session.id) ?? 0) + 1;
		generations.set(session.id, generation);
		const timestamp = now();
		session.updatedAt = timestamp;
		const candidate = clone(session);
		const eventPayload = clone(payload);
		const actor = eventActor(type, eventPayload, tenantContext);
		return enqueue(session.id, async () => {
			if (failedRuns.has(session.id)) throw failedRuns.get(session.id);
			const previous = snapshots.get(session.id);
			try {
				const result = await repository.save(candidate, {
					expectedVersion: versions.get(session.id),
					eventType: type,
					payload: eventPayload,
					eventTs: timestamp,
					...actor
				});
				candidate.updatedAt = result.updatedAt;
				if (generations.get(session.id) === generation) {
					session.updatedAt = result.updatedAt;
				}
				versions.set(session.id, result.version);
				snapshots.set(session.id, candidate);
				lastError = undefined;
				publish(session, type, eventPayload, timestamp);
				return session;
			} catch (error) {
				lastError = error;
				failedRuns.set(session.id, error);
				if (previous) restore(session, previous);
				throw error;
			}
		});
	}

	const runStore = {
		// #14649: raw event-bus emitter for non-session event sources (matrix
		// orchestrator progress keyed by matrix-run id); SSE subscribes via
		// subscribe() which prefers the transport when configured.
		bus,
		async load() {
			await eventTransport?.load();
			await repository.bootstrapTenant();
			const records = hydrateAll ? await repository.loadAll() : [];
			for (const { session, version } of records) {
				sessions.set(session.id, session);
				versions.set(session.id, version);
				generations.set(session.id, 0);
				snapshots.set(session.id, clone(session));
			}
			initialized = true;

			// Phase 2 retains one execution owner. A process restart cannot resume
			// its browser/model handles, so preserve the established interrupted
			// recovery behavior and clear vault names whose values no longer exist.
			for (const session of recoverActiveRuns ? sessions.values() : []) {
				const wasRunning = session.status === 'running';
				const wasWaiting = session.status === 'awaiting_input';
				const wasActive = wasRunning || wasWaiting;
				const hadSecretNames = (session.secretNames?.length ?? 0) > 0;
				if (!wasActive && !hadSecretNames) continue;
				if (wasActive) {
					session.interruptedFromRun = wasRunning;
					if (wasRunning) {
						session.status = 'interrupted';
						session.pendingQuestion = undefined;
					}
					// A tool executing when the process died can never return; left
					// "running" it would veto report publication forever after the
					// run is resumed.
					for (const activity of Array.isArray(session.activities) ? session.activities : []) {
						if (activity && activity.status === 'running') {
							activity.status = 'failed';
							activity.error = 'Interrupted by a server restart before this tool returned.';
						}
					}
				}
				session.secretNames = [];
				await commit(session, 'run.recovered', {
					interrupted: wasRunning,
					waitingPreserved: wasWaiting,
					clearedSecretNames: hadSecretNames
				});
			}
		},
		async create(title = 'New test run', options = {}) {
			const session = createSession(title, now, { ...options, tenantContext });
			const eventType = options.eventType ?? 'run.created';
			const eventPayload = options.eventPayload ?? { title: session.title };
			const result = await repository.create(clone(session), {
				eventType,
				payload: eventPayload,
				...eventActor(eventType, eventPayload, tenantContext)
			});
			session.updatedAt = result.updatedAt;
			sessions.set(session.id, session);
			versions.set(session.id, result.version);
			generations.set(session.id, 0);
			snapshots.set(session.id, clone(session));
			publish(session, eventType, eventPayload, session.createdAt);
			return session;
		},
		async get(id) {
			const owner = currentRequestActor()?.actorUserId;
			if (owner && sessions.has(id) && sessions.get(id).ownerUserId !== owner) return undefined;
			// Keep this process's in-flight aggregate visible until its queued
			// transaction settles. Afterwards PostgreSQL is authoritative again.
			if (queues.has(id) && sessions.has(id)) return sessions.get(id);
			const record = typeof repository.get === 'function'
				? await repository.get(id)
				: (await repository.loadAll()).find(candidate => candidate.session.id === id);
			if (record) return installRecord(record);
			const runtime = live.get(id);
			if (!runtime?.running) {
				runtime?.dispose?.();
				live.delete(id);
				sessions.delete(id);
				versions.delete(id);
				snapshots.delete(id);
				generations.delete(id);
				failedRuns.delete(id);
			}
			return undefined;
		},
		async list(options) {
			if (typeof repository.list === 'function') return repository.list(options);
			return [...sessions.values()]
				.filter(session => !currentRequestActor()?.actorUserId || session.ownerUserId === currentRequestActor().actorUserId)
				.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
				.slice(0, Math.min(100, Math.max(1, Number(options?.limit) || 100)))
				.map(summary);
		},
		/**
		 * Unscoped accessors, two consumers:
		 * - Operator feedback-review endpoint (app.js /api/analytics/feedback):
		 *   request-scoped get/list filter by the current actor, which would
		 *   hide pilot users' sessions from the operator. The caller re-applies
		 *   its own role gate before use.
		 * - Coverage aggregation (Phase 7): the matrix needs every
		 *   case×environment pair's latest run. PostgreSQL is authoritative:
		 *   repository.loadAll() hydrates full records for the tenant.
		 */
		async listAll(options) {
			if (typeof repository.listAll === 'function') return repository.listAll(options);
			if (typeof repository.loadAll === 'function') {
				const records = await repository.loadAll();
				return records.map(record => record.session).filter(Boolean);
			}
			return [...sessions.values()]
				.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
				.slice(0, Math.min(100, Math.max(1, Number(options?.limit) || 100)))
				.map(summary);
		},
		async getAny(id) {
			// Same lookup as get(), minus the owner filter.
			if (queues.has(id) && sessions.has(id)) return sessions.get(id);
			const record = typeof repository.get === 'function'
				? await repository.get(id)
				: (await repository.loadAll()).find(candidate => candidate.session.id === id);
			return record ? installRecord(record) : sessions.get(id);
		},
		async delete(id) {
			const session = sessions.get(id);
			if (!session) return false;
			const requestActor = currentRequestActor();
			const deleted = await enqueue(id, () => repository.delete(id, {
				expectedVersion: versions.get(id),
				eventType: 'run.deleted',
				payload: { reasonCode: 'user_request' },
				correlationId: requestActor?.requestId,
				...eventActor('session', {}, tenantContext)
			}));
			if (!deleted) return false;
			const record = live.get(id);
			if (record) record.userStopRequested = true;
			record?.controller?.abort();
			record?.dispose?.();
			live.delete(id);
			sessions.delete(id);
			versions.delete(id);
			snapshots.delete(id);
			generations.delete(id);
			failedRuns.delete(id);
			return true;
		},
		async recordCleanup(id, options = {}) {
			if (typeof repository.recordCleanup !== 'function') {
				return { recorded: false, reason: 'unsupported', runId: id };
			}
			return repository.recordCleanup(id, options);
		},
		async durationAnalytics(options = {}) {
			if (typeof repository.durationAnalytics !== 'function') {
				return { runCount: 0, byTarget: [] };
			}
			return repository.durationAnalytics(options);
		},
		async targetDurationHistory(targetUrl, options = {}) {
			if (typeof repository.targetDurationHistory !== 'function') {
				return [];
			}
			return repository.targetDurationHistory(targetUrl, options);
		},
		/** Project-level Founder Mode state (Phase 3), tenant-scoped. */
		async getFounderProjectState() {
			if (typeof repository.getFounderProjectState !== 'function') return undefined;
			return repository.getFounderProjectState();
		},
		async saveFounderProjectState(state) {
			if (typeof repository.saveFounderProjectState !== 'function') {
				throw new TypeError('Founder project state persistence is not supported by this repository.');
			}
			return repository.saveFounderProjectState(state);
		},
		async updateFounderProjectState(work) {
			if (!repository.updateFounderProjectState) throw new TypeError('Atomic Founder persistence is unavailable.');
			return repository.updateFounderProjectState(work);
		},
		commit,
		async addMessage(session, message) {
			const entry = { id: randomUUID(), ts: now(), ...message };
			session.messages.push(entry);
			await commit(session, 'message', { message: entry });
			return entry;
		},
		async addActivity(session, activity) {
			const entry = { id: activity.id ?? randomUUID(), ts: now(), status: 'done', ...activity };
			session.activities.push(entry);
			if (session.activities.length > 500) {
				session.activities.splice(0, session.activities.length - 500);
			}
			await commit(session, 'activity', { activity: entry });
			return entry;
		},
		async updateActivity(session, id, patch) {
			const entry = session.activities.find(candidate => candidate.id === id);
			if (!entry) return undefined;
			Object.assign(entry, patch);
			await commit(session, 'activity', { activity: entry });
			return entry;
		},
	async setStatus(session, status, detail) {
	// #17932: mirror the local store's server-authoritative transition
	// validation — the persistence adapter must never accept a transition
	// the lifecycle rejected (notably terminal → another terminal).
	const invalid = invalidTransition(session.status, status);
	if (invalid) {
		console.warn(JSON.stringify({
			event: 'run_status_transition_rejected', runId: session.id,
			from: session.status, to: status,
			reason: invalid, ts: new Date().toISOString()
		}));
		return;
	}
	const before = { pausedAt: session.pausedAt, pausedSeconds: session.pausedSeconds ?? 0 };
	applyStatusTiming(session, status);
	session.status = status;
	recordLifecyclePhase(session, status, detail);
		// On resume (pausedAt cleared), tell the repository how much pause time
		// to accumulate into the persisted paused_seconds column.
		if (before.pausedAt !== undefined && session.pausedAt === undefined) {
			session.resumedPauseSeconds = Math.max(0, (Date.now() - before.pausedAt) / 1000);
		} else {
			session.resumedPauseSeconds = 0;
		}
		if (status === 'error' && detail && session.failureReason === undefined) {
			session.failureReason = String(detail);
		}
		await commit(session, 'status', { status, detail, timing: timingForEvent(session) });
	},
	async setFindingStatus(session, findingId, patch) {
		// Mutate the in-memory aggregate first (validation happens there),
		// then persist durably through the queued event log exactly like every
		// other run mutation. On version conflict the failed save restores the
		// last committed snapshot, so the optimistic lock stays sound.
		const finding = setFindingStatus(session, findingId, patch ?? {});
		await commit(session, 'finding_status', { finding });
		return finding;
	},
	async aggregateFindings(options) {
		// Aggregates over the loaded in-memory run aggregates, mirroring the
		// local store's semantics including owner scoping.
		return aggregateSessionFindings(sessions.values(), {
			...options,
			ownerUserId: options?.ownerUserId ?? currentRequestActor()?.actorUserId ?? tenantContext?.actorUserId
		});
	},
	/**
	 * Phase 11 B (#21821): cross-run occurrence append, mirroring the local
	 * store's linkOccurrence. The original finding's record (in its own run's
	 * aggregate) gains the occurrence; the original row is never deleted or
	 * rewritten. Persisted through the same queued event log.
	 */
	async linkOccurrence(currentSession, newFinding, originalRef, occurrence) {
		if (!originalRef?.id) return undefined;
		const target = originalRef.runId && originalRef.runId !== currentSession.id
			? await runStore.getAny(originalRef.runId).catch(() => sessions.get(originalRef.runId))
			: currentSession;
		if (!target?.findings) return undefined;
		const stored = target.findings.find(item => item.id === originalRef.id);
		if (!stored) return undefined;
		stored.occurrences = [...(Array.isArray(stored.occurrences) ? stored.occurrences : []), occurrence].slice(-50);
		stored.occurrenceCount = (stored.occurrenceCount ?? 1) + 1;
		if (target === currentSession) await commit(target, 'finding_occurrence', { findingId: stored.id, occurrence });
		else {
			// The original lives in another run: persist through its own queue
			// when loaded, else the new finding's dedupe metadata carries the link.
			const queued = queues.has(target.id) ? await enqueue(target.id, () => repository.save(target, { expectedVersion: versions.get(target.id), ...eventActor('session', {}, tenantContext) })).catch(() => undefined) : undefined;
			publish(target, 'finding_occurrence', { findingId: stored.id, occurrence });
		}
		return stored;
	},
	markReportPhase(session, phase) {
		markReportPhase(session, phase);
	},
	markExecutionStarted(session) {
		markExecutionStarted(session);
	},
	/** Persist execution-level facts on a run by mutating session + committing. */
	async persistExecutionFacts(runId, { executionLevel, executionProviderActual, runtimeFacts } = {}) {
		const session = sessions.get(runId);
		if (!session) return null;
		if (executionLevel !== undefined) session.executionLevel = executionLevel;
		if (executionProviderActual !== undefined) session.executionProviderActual = executionProviderActual;
		if (runtimeFacts !== undefined) session.runtimeFacts = runtimeFacts;
		try {
			await commit(session, 'execution_facts', {
				executionLevel: session.executionLevel,
				executionProviderActual: session.executionProviderActual,
				runtimeFacts: session.runtimeFacts
			});
		} catch (error) {
			console.warn('[qase] failed to persist execution facts:', error?.message ?? error);
		}
		return session;
	},
		publish,
		subscribe(sessionId, listener) {
			if (eventTransport) return eventTransport.subscribe(sessionId, listener);
			bus.on(sessionId, listener);
			return () => bus.off(sessionId, listener);
		},
		subscribeGlobal(listener) {
			if (eventTransport?.subscribeGlobal) return eventTransport.subscribeGlobal(listener);
			bus.on('*', listener);
			return () => bus.off('*', listener);
		},
		liveFor,
		peekLive(id) {
			return live.get(id);
		},
		dropLive(id) {
			return live.delete(id);
		},
		listLive() {
			return [...live.entries()].map(([id, record]) => ({ id, record }));
		},
		async check() {
			if (!initialized || closing || lastError) {
				return { ready: false, checks: { postgres: lastError ? 'error' : 'initializing' } };
			}
			try {
				await repository.check();
				const realtimeReady = eventTransport ? await eventTransport.check() : true;
				return {
					ready: realtimeReady,
					checks: { postgres: 'ready', ...(eventTransport ? { redis: realtimeReady ? 'ready' : 'error' } : {}) }
				};
			} catch (error) {
				lastError = error;
				return { ready: false, checks: { postgres: 'error' } };
			}
		},
		close() {
			closing ??= (async () => {
				await Promise.allSettled([...queues.values()]);
				for (const record of live.values()) record.dispose?.();
				live.clear();
				await eventTransport?.close();
				await repository.close();
			})();
			return closing;
		}
	};

	const services = createRuntimeApplicationServices(runStore, {
		auth,
		deviceRuntime,
		tenantContext,
		feedbackStore: feedbackRepository ?? createPostgresFeedbackRepository({ pool: repository.pool ?? repository, tenantContext })
	});
	services.tenantContext = tenantContext;
	services.realtime = eventTransport;
	return services;
}
