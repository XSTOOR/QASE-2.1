/**
 * Test cases with multi-environment assignment (Phase 4).
 *
 * A test case is a reusable QA scenario (title, steps, expected result, tags)
 * assigned to one or more testing environments. Runs reference a case via
 * testCaseId; the case + environment pair identifies an execution.
 *
 * Two persistence backends behind one service facade (mirrors environmentService):
 * local JSON file (.qase/test-cases.json) and PostgreSQL (migration 017).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export class TestCaseValidationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'TestCaseValidationError';
		this.code = 'QASE_TESTCASE_INVALID';
	}
}

export class TestCaseConflictError extends Error {
	constructor(caseNumber) {
		super(`Test case ${caseNumber} already exists.`);
		this.name = 'TestCaseConflictError';
		this.code = 'QASE_TESTCASE_CONFLICT';
		this.caseNumber = caseNumber;
	}
}

const TITLE_MAX = 300;
const DESCRIPTION_MAX = 4000;
const EXPECTED_MAX = 4000;
const MAX_STEPS = 50;
const STEP_MAX = 1000;
const MAX_ENVIRONMENTS = 200;
const MAX_TAGS = 12;
// P13-4 (#24992) · audit gap 3: queryable generation context vocabularies.
// Channels: the Edge release channel NAMES (server/qa/browserChannelSelection.js
// EDGE_RUN_CHANNEL_NAMES). Generation sources: the domTestGen schema enum
// (server/qa/domTestGen/schema.js GENERATION_SOURCES). domModule: bounded free
// text — launcher DOM ids and EDGE-xx registry ids both flow through it.
const MAX_CHANNEL_LENGTH = 16;
const MAX_VERSION_LENGTH = 40;
const MAX_DOM_MODULE_LENGTH = 40;
const EDGE_CHANNEL_VALUES = ['stable', 'beta', 'dev', 'canary'];
const GENERATION_SOURCE_VALUES = ['dom', 'requirement', 'existing-test-case', 'a11y-finding', 'interaction-evidence', 'ai-inference'];

/**
 * P13-4 (#24992): extract + validate the four generation-context fields.
 * These describe GENERATION only (generated ≠ executed). Values come from the
 * server side (domTestGen persist stamping); client-supplied values are
 * stripped by the API layer. Absent/invalid → null (honest "not recorded").
 */
function normalizeEdgeMetadataInput(input = {}) {
	const channel = typeof input.browserChannel === 'string' ? input.browserChannel.trim().toLowerCase() : '';
	const version = typeof input.browserVersion === 'string' ? input.browserVersion.trim() : '';
	const domModule = typeof input.domModule === 'string' ? input.domModule.trim() : '';
	const generationSource = typeof input.generationSource === 'string' ? input.generationSource.trim() : '';
	return {
		browserChannel: EDGE_CHANNEL_VALUES.includes(channel) ? channel : null,
		browserVersion: version ? version.slice(0, MAX_VERSION_LENGTH) || null : null,
		domModule: domModule ? domModule.slice(0, MAX_DOM_MODULE_LENGTH) || null : null,
		generationSource: GENERATION_SOURCE_VALUES.includes(generationSource) ? generationSource : null,
	};
}

/** Normalize + validate a create/update payload. Returns the case record fields. */
export function normalizeTestCaseInput(input = {}) {
	const title = typeof input.title === 'string' ? input.title.trim() : '';
	if (!title) throw new TestCaseValidationError('title is required.');
	if (title.length > TITLE_MAX) throw new TestCaseValidationError(`title must be at most ${TITLE_MAX} characters.`);
	const description = input.description === undefined || input.description === null
		? null
		: String(input.description).trim() || null;
	if (description && description.length > DESCRIPTION_MAX) {
		throw new TestCaseValidationError(`description must be at most ${DESCRIPTION_MAX} characters.`);
	}
	const expected = input.expected === undefined || input.expected === null
		? null
		: String(input.expected).trim() || null;
	if (expected && expected.length > EXPECTED_MAX) {
		throw new TestCaseValidationError(`expected must be at most ${EXPECTED_MAX} characters.`);
	}
	const steps = Array.isArray(input.steps) ? input.steps.map((step) => String(step).trim()).filter(Boolean) : [];
	if (steps.length > MAX_STEPS) throw new TestCaseValidationError(`steps is limited to ${MAX_STEPS} entries.`);
	if (steps.some((step) => step.length > STEP_MAX)) {
		throw new TestCaseValidationError(`each step must be at most ${STEP_MAX} characters.`);
	}
	const tags = Array.isArray(input.tags)
		? [...new Set(input.tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))]
		: [];
	if (tags.length > MAX_TAGS) throw new TestCaseValidationError(`tags is limited to ${MAX_TAGS} entries.`);
	const environmentIds = Array.isArray(input.environmentIds)
		? [...new Set(input.environmentIds.map((id) => String(id).trim()))].filter(Boolean)
		: [];
	if (environmentIds.length > MAX_ENVIRONMENTS) {
		throw new TestCaseValidationError(`environmentIds is limited to ${MAX_ENVIRONMENTS} entries.`);
	}
	return {
		title,
		description,
		expected,
		steps,
		tags,
		environmentIds,
		// Provenance: 'manual' (default) vs 'auto' (agent-generated from a run).
		// The public API can only create manual records; the autogen engine sets
		// these through testCases.create with source passed explicitly.
		...(input.source === 'auto' && input.generation ? {generation: input.generation} : {}),
		source: input.source === 'auto' ? 'auto' : 'manual',
		sourceRunId: typeof input.sourceRunId === 'string' ? input.sourceRunId.slice(0, 128) : null,
		sourceUrl: typeof input.sourceUrl === 'string' ? input.sourceUrl.slice(0, 2048) : null,
		// P13-4 (#24992) · generation context (migration 088): channel /
		// version / domModule / generationSource. Only the auto-generation
		// path stamps these; manual creation keeps them null.
		...(input.source === 'auto' ? normalizeEdgeMetadataInput(input) : {}),
		// Review lifecycle (DOM Intelligence Phase 10, migration 050): only the
		// agent path creates drafts; anything else stays 'approved'.
		reviewStatus: ['draft', 'approved', 'rejected'].includes(input.reviewStatus) ? input.reviewStatus : 'approved',
		reviewedBy: typeof input.reviewedBy === 'string' ? input.reviewedBy.slice(0, 128) : null,
		reviewedAt: typeof input.reviewedAt === 'string' ? input.reviewedAt : null,
		reviewNote: typeof input.reviewNote === 'string' ? input.reviewNote.trim().slice(0, 500) || null : null,
		domTarget: input.domTarget && typeof input.domTarget === 'object' && !Array.isArray(input.domTarget) ? input.domTarget : null
	};
}

function nextCaseNumber(records) {
	let max = 0;
	for (const record of records.values()) {
		const match = /^TC-(\d+)$/.exec(record.caseNumber ?? '');
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `TC-${String(max + 1).padStart(4, '0')}`;
}

function rowToTestCase(row) {
	if (!row) return null;
	return {
		id: row.id,
		caseNumber: row.case_number ?? row.caseNumber,
		title: row.title,
		description: row.description ?? null,
		steps: row.steps ?? [],
		expected: row.expected ?? null,
		tags: row.tags ?? [],
		environmentIds: row.environment_ids ?? row.environmentIds ?? [],
		...(row.generation ? { generation: row.generation } : {}),
		source: row.source ?? 'manual',
		sourceRunId: row.source_run_id ?? row.sourceRunId ?? null,
		sourceUrl: row.source_url ?? row.sourceUrl ?? null,
		// Review lifecycle (migration 050): preserved in both storage modes.
		reviewStatus: row.review_status ?? row.reviewStatus ?? 'approved',
		reviewedBy: row.reviewed_by ?? row.reviewedBy ?? null,
		reviewedAt: row.reviewed_at ?? row.reviewedAt ?? null,
		reviewNote: row.review_note ?? row.reviewNote ?? null,
		domTarget: row.dom_target ?? row.domTarget ?? null,
		// P13-4 (#24992) · generation context (migration 088) in both storage
		// modes; absence = "not recorded".
		browserChannel: row.browser_channel ?? row.browserChannel ?? null,
		browserVersion: row.browser_version ?? row.browserVersion ?? null,
		domModule: row.dom_module ?? row.domModule ?? null,
		generationSource: row.generation_source ?? row.generationSource ?? null,
		// UCB-10 (#24469): last stamped execution (11-field block, migration 071).
		lastExecution: row.lastExecution ?? row.last_execution ?? null,
		deleted: Boolean(row.deleted),
		createdAt: row.created_at ?? row.createdAt ?? null,
		updatedAt: row.updated_at ?? row.updatedAt ?? null
	};
}

/** Validate that every envId exists and is active; throws with the first problem. */
async function assertEnvironmentsAssignable(environmentsService, envIds, { allowMissing = [] } = {}) {
	if (!environmentsService || envIds.length === 0) return;
	const unknown = [];
	const inactive = [];
	for (const envId of envIds) {
		if (allowMissing.includes(envId)) continue;
		const env = await environmentsService.get(envId);
		if (!env) unknown.push(envId);
		else if (env.active === false) inactive.push(envId);
	}
	if (unknown.length) throw new TestCaseValidationError(`Unknown environment(s): ${unknown.join(', ')}.`);
	if (inactive.length) throw new TestCaseValidationError(`Inactive environment(s) cannot be assigned: ${inactive.join(', ')}.`);
}

// ---------------------------------------------------------------------------
// Local JSON backend
// ---------------------------------------------------------------------------

export function createLocalTestCaseBackend(options = {}) {
	const stateDir = options.stateDir ?? path.join(process.cwd(), '.qase');
	const stateFile = options.stateFile ?? path.join(stateDir, 'test-cases.json');
	/** @type {Map<string, any>} */
	const byCaseNumber = new Map();
	// Only build the tag index when a caller requests a multi-tag lookup.
	let byTag;
	let loaded = false;

	function recordsWithTags(tags) {
		if (!byTag) {
			byTag = new Map();
			for (const record of byCaseNumber.values()) {
				if (record.deleted || !Array.isArray(record.tags)) continue;
				for (const tag of record.tags) {
					if (!byTag.has(tag)) byTag.set(tag, new Set());
					byTag.get(tag).add(record);
				}
			}
		}
		const matches = new Set();
		for (const tag of tags) for (const record of byTag.get(tag) ?? []) matches.add(record);
		return matches;
	}

	function loadFromDisk() {
		if (loaded) return;
		try {
			const raw = fs.readFileSync(stateFile, 'utf8');
			const parsed = JSON.parse(raw);
			for (const record of Array.isArray(parsed) ? parsed : []) {
				if (record?.caseNumber) byCaseNumber.set(record.caseNumber, record);
			}
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
		loaded = true;
	}

	function persistNow() {
		try {
			fs.mkdirSync(stateDir, { recursive: true });
			const tmp = `${stateFile}.tmp-${process.pid}-${randomUUID()}`;
			fs.writeFileSync(tmp, JSON.stringify([...byCaseNumber.values()], undefined, '\t'), { mode: 0o600 });
			fs.renameSync(tmp, stateFile);
		} catch (error) {
			loaded = false;
			byCaseNumber.clear();
			byTag = undefined;
			throw error;
		}
	}

	return {
		async list(_tenant, filters = {}) {
			loadFromDisk();
			const term = filters.search ? String(filters.search).toLowerCase() : '';
			const tag = filters.tag ? String(filters.tag).toLowerCase() : '';
			const environmentId = filters.environmentId ?? '';
			const records = filters.anyTags ? recordsWithTags(filters.anyTags) : byCaseNumber.values();
			return [...records]
				.filter((record) => !record.deleted)
				.filter((record) => (term
					? `${record.caseNumber} ${record.title} ${(record.tags ?? []).join(' ')}`.toLowerCase().includes(term)
					: true))
				.filter((record) => (tag ? (record.tags ?? []).includes(tag) : true))
				.filter((record) => (environmentId ? (record.environmentIds ?? []).includes(environmentId) : true))
		.filter((record) => (filters.source ? (record.source ?? 'manual') === filters.source : true))
			.filter((record) => (filters.sourceRunId ? record.sourceRunId === filters.sourceRunId : true))
				.filter((record) => !filters.reviewStatus || (record.reviewStatus ?? (filters.anyTags ? null : 'approved')) === filters.reviewStatus)
				// P13-4 (#24992) · generation-context filters (audit Table D
				// traceability: query cases by channel/module/generation source).
				.filter((record) => (filters.browserChannel ? record.browserChannel === filters.browserChannel : true))
				.filter((record) => (filters.domModule ? record.domModule === filters.domModule : true))
				.filter((record) => (filters.generationSource ? record.generationSource === filters.generationSource : true))
				.sort((left, right) => String(left.caseNumber).localeCompare(String(right.caseNumber)));
		},
		async get(_tenant, caseNumber) {
			loadFromDisk();
			const record = byCaseNumber.get(String(caseNumber));
			return record && !record.deleted ? record : null;
		},
		/** P13-5 (#24993): raw record accessor for the local history sink. */
		getRecord(caseNumber) {
			loadFromDisk();
			const record = byCaseNumber.get(String(caseNumber));
			return record && !record.deleted ? record : null;
		},
		/** P13-5 (#24993): persistence hook for the local history sink. */
		persistNow() { persistNow(); },
		async create(_tenant, input) {
			loadFromDisk();
			if (input.generation && [...byCaseNumber.values()].some(r => !r.deleted && r.generation?.key === input.generation.key)) throw new TestCaseConflictError(input.title);
			const record = {
				id: randomUUID(),
				caseNumber: nextCaseNumber(byCaseNumber),
				...normalizeTestCaseInput(input),
				// Review lifecycle (migration 050): drafts start unreviewed;
				// anything created without an explicit status is approved
				// (manual + autogen cases are runnable as before).
				reviewStatus: input.reviewStatus === 'draft' || input.reviewStatus === 'rejected' ? input.reviewStatus : 'approved',
				reviewedBy: input.reviewedBy ?? null,
				reviewedAt: input.reviewedAt ?? null,
				reviewNote: input.reviewNote ?? null,
				domTarget: input.domTarget ?? null,
				deleted: false,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString()
			};
			byCaseNumber.set(record.caseNumber, record);
			byTag = undefined;
			persistNow();
			return record;
		},
		async update(_tenant, caseNumber, patch) {
			loadFromDisk();
			const record = byCaseNumber.get(String(caseNumber));
			if (!record || record.deleted) return null;
			for (const key of ['reviewStatus', 'reviewedBy', 'reviewedAt', 'reviewNote', 'domTarget', 'lastExecution',
				// P13-4 (#24992): generation-context metadata (server-stamped
				// only; the classic PATCH never carries these).
				'browserChannel', 'browserVersion', 'domModule', 'generationSource']) {
				if (patch[key] !== undefined) record[key] = patch[key];
			}
			// Push-SQA reviewed-case generation contract: a review must apply to
			// the version the reviewer saw, and generation updates are accepted.
			if (patch.previousVersion !== undefined && record.generation?.version !== patch.previousVersion) throw new TestCaseValidationError('The case changed. Refresh and review the latest version.');
			if (patch.generation) record.generation = patch.generation;
			if (patch.title !== undefined || patch.description !== undefined
				|| patch.expected !== undefined || patch.steps !== undefined || patch.tags !== undefined) {
				if (patch.tags !== undefined) byTag = undefined;
				const merged = normalizeTestCaseInput({
					title: patch.title !== undefined ? patch.title : record.title,
					description: patch.description !== undefined ? patch.description : record.description,
					expected: patch.expected !== undefined ? patch.expected : record.expected,
					steps: patch.steps !== undefined ? patch.steps : record.steps,
					tags: patch.tags !== undefined ? patch.tags : record.tags,
					source: record.source, sourceRunId: record.sourceRunId, sourceUrl: record.sourceUrl,
					// P13-4: preserve the generation context on content edits.
					...(record.source === 'auto' ? {
						browserChannel: record.browserChannel, browserVersion: record.browserVersion,
						domModule: record.domModule, generationSource: record.generationSource,
					} : {}),
					environmentIds: record.environmentIds
				});
				// Content-only edit: never touch the review lifecycle or the
				// DOM target anchor (a rename cannot approve a draft).
				const { reviewStatus, reviewedBy, reviewedAt, reviewNote, domTarget,
					browserChannel, browserVersion, domModule, generationSource, ...contentOnly } = merged;
				Object.assign(record, contentOnly);
			}
			if (Array.isArray(patch.addEnvironmentIds)) {
				const additions = patch.addEnvironmentIds.map((id) => String(id).trim()).filter(Boolean);
				record.environmentIds = [...new Set([...(record.environmentIds ?? []), ...additions])];
			}
			if (Array.isArray(patch.removeEnvironmentIds)) {
				const removals = new Set(patch.removeEnvironmentIds.map((id) => String(id).trim()));
				record.environmentIds = (record.environmentIds ?? []).filter((id) => !removals.has(id));
			}
			record.updatedAt = new Date().toISOString();
			persistNow();
			return record;
		},
		/** Soft delete — history keeps resolving the title. */
		async remove(_tenant, caseNumber) {
			loadFromDisk();
			const record = byCaseNumber.get(String(caseNumber));
			if (!record || record.deleted) return null;
			record.deleted = true;
			byTag = undefined;
			record.updatedAt = new Date().toISOString();
			persistNow();
			return record;
		}
	};
}

// ---------------------------------------------------------------------------
// P13-5 (#24993): local-mode execution-history sink
// ---------------------------------------------------------------------------

/** Bounded in-record history (append-only, newest-first, cap 50). */
const LOCAL_HISTORY_CAP = 50;

/**
 * Local-mode history sink over the SAME local backend record set. Each row
 * carries the bounded execution record plus the P13-5 fields (moduleStatus,
 * source, rerunOfExecutionId). The rows live on the case record's
 * `executions` array — durable exactly as long as the record itself
 * (.qase/test-cases.json). The executionId is `runId` when present (a
 * QA-run stamps at most one history row per run — fingerprint dedup at the
 * engine seam already guarantees one stamp per case×run×browser×url), else
 * a generated id.
 */
export function createLocalExecutionHistory(backend) {
	return {
		async appendExecution(caseNumber, record, extra = {}) {
			const target = backend.getRecord?.(caseNumber) ?? null;
			if (!target) return { created: false, reason: 'unknown-case' };
			const executions = Array.isArray(target.executions) ? target.executions : [];
			const executionId = String(record.runId ?? `local-${randomUUID()}`);
			const row = {
				executionId,
				...record,
				moduleStatus: extra.moduleStatus ?? null,
				source: extra.source ?? 'qa-run',
				rerunOfExecutionId: extra.rerunOfExecutionId ?? null,
				executedAt: record.executedAt ?? new Date().toISOString(),
			};
			// Append-only: same executionId never double-writes (idempotent).
			if (executions.some(existing => existing.executionId === executionId)) {
				return { created: false, reason: 'duplicate' };
			}
			executions.unshift(row);
			target.executions = executions.slice(0, LOCAL_HISTORY_CAP);
			try { backend.persistNow?.(); } catch { /* best-effort */ }
			return { created: true, executionId };
		},
		async listExecutions(caseNumber, { limit } = {}) {
			const target = backend.getRecord?.(caseNumber) ?? null;
			if (!target) return [];
			const bound = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), LOCAL_HISTORY_CAP) : LOCAL_HISTORY_CAP;
			return (Array.isArray(target.executions) ? target.executions : []).slice(0, bound);
		},
		async executionLineage(executionId) {
			// The local sink keeps per-case arrays only — a cross-record walk
			// would need an index the local mode does not keep. Honest null.
			return null;
		},
	};
}

// ---------------------------------------------------------------------------
// Service facade (validation + numbering over either backend)
// ---------------------------------------------------------------------------

export function createTestCaseService(backend, options = {}) {
	const environmentsService = options.environments ?? null;
	const tenantContext = options.tenantContext;
	// P13-5 (#24993): per-case execution-history sink. Postgres mode wires the
	// migration-089 repository; local mode uses the backend's in-record
	// executions array (bounded). Null → recordExecution writes only the
	// lastExecution snapshot (exactly the pre-P13-5 behavior).
	const history = options.executionHistory ?? null;
	const withTenant = (tenant) => tenant ?? tenantContext ?? {};

	return {
		async list(filters = {}) {
			return (await backend.list(withTenant(), filters)).map(rowToTestCase);
		},
		async get(caseNumber) {
			return rowToTestCase(await backend.get(withTenant(), caseNumber));
		},
		async create(input) {
			const normalized = normalizeTestCaseInput(input);
			await assertEnvironmentsAssignable(environmentsService, normalized.environmentIds);
			return rowToTestCase(await backend.create(withTenant(), normalized));
		},
		async markOutdated(record) {
			const g = record.generation;
			return backend.update(withTenant(), record.caseNumber, {previousVersion:g.version, generation:{...g, stale:true, version:g.version+1}});
		},
		async review(caseNumber, { decision, version, riskApproval }, actor) {
			if (!['owner','admin'].includes(actor?.role)) throw new TestCaseValidationError('An authorized project reviewer is required.');
			const c = rowToTestCase(await backend.get(withTenant(), caseNumber));
			if (!c?.generation || c.generation.version !== version) throw new TestCaseValidationError('Refresh the case before review.');
			if (!['approve','reject'].includes(decision)) throw new TestCaseValidationError('Invalid review decision.');
			if (decision === 'approve' && (c.generation.stale || !c.expected?.trim() || !c.steps?.length)) throw new TestCaseValidationError('A current selector, steps and explicit expected result are required.');
			// Phase 11 (#22676): cases with demoted/uncertain expectation sources
			// (requirement/specification claims that did not resolve to cited
			// evidence) must be edited or rejected, not approved as-is.
			if (decision === 'approve' && c.generation.expectationDemoted === true) {
				throw new TestCaseValidationError('The expected result was demoted to "unknown" because its cited evidence did not resolve. Edit the expected result (or reject the case) before approving.');
			}
			// Phase 11 (#22676): approving High/Destructive risk requires the
			// reviewer's explicit risk acknowledgement.
			if (decision === 'approve' && (c.generation.risk?.level === 'High' || c.generation.risk?.level === 'Destructive' || c.generation.risk?.requiresApproval === true) && riskApproval !== true) {
				throw new TestCaseValidationError('This case is classified High/Destructive risk; acknowledge the risk explicitly to approve it.');
			}
			const g = {...c.generation, version:version+1, reviewStatus:decision === 'approve' ? 'Ready for Execution' : 'Rejected',
				reviewedBy: actor.userId ?? actor.actorUserId, reviewedAt:new Date().toISOString(), decision:decision === 'approve' ? 'Approved' : 'Rejected' };
			if (decision === 'approve' && (g.specification || g.original.expected !== c.expected || JSON.stringify(g.original.steps) !== JSON.stringify(c.steps) ||
				g.original.testData !== g.testData || ['Review disclosure behavior','Clarify button outcome'].includes(g.objective))) g.reviewStatus = 'Approved';
			if (decision === 'approve' && ['Unknown','AI-Inferred','User Provided'].includes(g.expectationSource)) { g.expectationSource = 'Confirmed Requirement'; g.confidence = 'high'; }
			return rowToTestCase(await backend.update(withTenant(), caseNumber, {previousVersion:version,generation:g}));
		},
		async update(caseNumber, patch = {}) {
			const existing = await backend.get(withTenant(), caseNumber);
			if (!existing) return null;
			if (Array.isArray(patch.addEnvironmentIds)) {
				const additions = patch.addEnvironmentIds.map((id) => String(id).trim()).filter(Boolean);
				// Validate every addition exists + active, but tolerate ids already
				// assigned (they get de-duplicated by the backends anyway).
				await assertEnvironmentsAssignable(environmentsService, additions, {
					allowMissing: existing.environmentIds ?? []
				});
			}
			// Normalize content patches so invalid values (e.g. empty title) fail
			// with 422 instead of reaching a DB CHECK as a 500.
			const normalizedPatch = { ...patch };
			delete normalizedPatch.generation;
			delete normalizedPatch.previousVersion;
			if (existing.generation) {
				if (patch.version !== existing.generation.version) throw new TestCaseValidationError('Refresh the generated case before editing.');
				if (patch.testData !== undefined && (typeof patch.testData !== 'string' || patch.testData.length > 500)) throw new TestCaseValidationError('Synthetic test data must be at most 500 characters.');
				normalizedPatch.previousVersion = patch.version;
				normalizedPatch.generation = {...existing.generation, reviewStatus:'Modified', decision:null, version:patch.version+1,
					testData:patch.testData ?? existing.generation.testData, expectationSource:patch.expected !== undefined && patch.expected !== existing.expected ? 'User Provided' : existing.generation.expectationSource};
			}
			if (patch.title !== undefined || patch.description !== undefined
				|| patch.expected !== undefined || patch.steps !== undefined || patch.tags !== undefined) {
				const merged = normalizeTestCaseInput({
					title: patch.title !== undefined ? patch.title : existing.title,
					description: patch.description !== undefined ? patch.description : existing.description,
					expected: patch.expected !== undefined ? patch.expected : existing.expected,
					steps: patch.steps !== undefined ? patch.steps : existing.steps,
					tags: patch.tags !== undefined ? patch.tags : existing.tags,
					environmentIds: existing.environmentIds ?? []
				});
				Object.assign(normalizedPatch, {
					title: merged.title, description: merged.description, expected: merged.expected,
					steps: merged.steps, tags: merged.tags
				});
				// Content-only patches must NEVER touch the review lifecycle:
				// a rename cannot approve a draft or strip its domTarget or
				// rewrite its execution history (UCB-10) — nor rewrite the
				// P13-4 generation context (server-stamped only).
				delete normalizedPatch.reviewStatus;
				delete normalizedPatch.reviewedBy;
				delete normalizedPatch.reviewedAt;
				delete normalizedPatch.reviewNote;
				delete normalizedPatch.domTarget;
				delete normalizedPatch.lastExecution;
				delete normalizedPatch.browserChannel;
				delete normalizedPatch.browserVersion;
				delete normalizedPatch.domModule;
				delete normalizedPatch.generationSource;
			}
			return rowToTestCase(await backend.update(withTenant(), caseNumber, normalizedPatch));
		},
		async remove(caseNumber) {
			return rowToTestCase(await backend.remove(withTenant(), caseNumber));
		},
		/**
		 * UCB-10 (#24469): stamp a run's execution outcome on the case record.
		 * Bounded + shaped (11-field contract from qa/testCaseExecution.js);
		 * the review lifecycle is NEVER touched. Fingerprint dedup is the
		 * caller's job (stampCaseExecution) — this method always writes what
		 * it is given.
		 */
		async recordExecution(caseNumber, execution) {
			if (!execution || typeof execution !== 'object' || Array.isArray(execution)) {
				throw new TestCaseValidationError('An execution record object is required.');
			}
			// P13-5 (#24993): Table A (audit §3) — when the caller supplies a
			// module result status (EDGE-07 interaction path, orchestration
			// module outcomes), the case-level status is derived through the
			// documented mapping BEFORE bounding. runVerdictToStatus-derived
			// statuses (the QA-run path) are already case-ladder values and
			// pass through untouched — a null/unknown module mapping never
			// overrides the caller's status (never guesses).
			// The history row carries the 6-value ladder (Cancelled is its own
			// value); the legacy lastExecution surface folds Cancelled to
			// Inconclusive (Table A) — the reason survives in the history row.
			let executionStatus = execution.executionStatus;
			let historyStatus = null;
			const moduleStatus = typeof execution.moduleStatus === 'string' ? execution.moduleStatus : null;
			if (moduleStatus !== null) {
				const { moduleStatusToCaseStatus, moduleStatusToLegacyCaseStatus } = await import('./qa/caseExecutionStatus.js');
				const legacy = moduleStatusToLegacyCaseStatus(moduleStatus);
				if (legacy) executionStatus = legacy;
				const mapped = moduleStatusToCaseStatus(moduleStatus);
				if (mapped) historyStatus = mapped;
			}
			const existing = await backend.get(withTenant(), caseNumber);
			if (!existing) return null;
			const bounded = {
				executionStatus: String(executionStatus ?? 'Inconclusive').slice(0, 40),
				caseNumber: String(execution.caseNumber ?? caseNumber).slice(0, 32),
				runId: execution.runId ? String(execution.runId).slice(0, 128) : null,
				browser: execution.browser ? String(execution.browser).slice(0, 40) : null,
				browserVersion: execution.browserVersion ? String(execution.browserVersion).slice(0, 40) : null,
				os: execution.os ? String(execution.os).slice(0, 60) : null,
				url: execution.url ? String(execution.url).slice(0, 2000) : null,
				executedAt: execution.executedAt ?? new Date().toISOString(),
				expected: execution.expected ? String(execution.expected).slice(0, 1000) : null,
				actual: execution.actual ? String(execution.actual).slice(0, 1000) : null,
				error: execution.error ? String(execution.error).slice(0, 300) : null,
				findingsCount: Number.isFinite(execution.findingsCount) ? Number(execution.findingsCount) : 0,
				...(execution.fingerprint ? { fingerprint: String(execution.fingerprint).slice(0, 64) } : {}),
			};
			// P13-5 (#24993): append the same bounded record to the per-case
			// execution history — best-effort, never throws, never changes the
			// lastExecution write (audit gap 4: single snapshot → durable
			// history). The history sink is either the postgres repository
			// (migration 089) or the local backend's executions array.
			try {
				if (history) {
					const historyRecord = historyStatus
						? { ...bounded, executionStatus: historyStatus }
						: bounded;
					await history.appendExecution(caseNumber, historyRecord, {
						moduleStatus,
						source: execution.source ?? 'qa-run',
						rerunOfExecutionId: execution.rerunOfExecutionId ?? null,
						runId: bounded.runId,
					});
				}
			} catch { /* best-effort: history failure never fails the run stamp */ }
			return rowToTestCase(await backend.update(withTenant(), caseNumber, { lastExecution: bounded }));
		},
		/**
		 * P13-5 (#24993): per-case execution history, newest-first, bounded.
		 * Each row: the bounded 11-field record + moduleStatus + source +
		 * rerunOfExecutionId (original↔rerun linkage). Honest empty array
		 * when the history sink is not wired (local mode before any
		 * execution, or pre-089 deployments) — never fabricates rows.
		 */
		async listExecutions(caseNumber, { limit } = {}) {
			if (!history) return [];
			return history.listExecutions(caseNumber, { limit: Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 200) : 50 });
		},
		/**
		 * P13-5 (#24993): original↔rerun lineage for one history row —
		 * the bounded backward walk over rerunOfExecutionId. Honest null
		 * when the row or its chain is unavailable.
		 */
		async executionLineage(executionId) {
			if (!history || typeof executionId !== 'string' || !executionId.trim()) return null;
			return history.executionLineage(executionId.trim().slice(0, 128));
		},
		/**
		 * Validate a run start against a case: case exists, not deleted, and the
		 * environment is assigned to it. Returns the case record for snapshotting.
		 */
		async resolveForRun(caseNumber, environmentId, execution = {}) {
			const record = rowToTestCase(await backend.get(withTenant(), caseNumber));
			if (!record) throw new TestCaseValidationError(`Unknown test case "${caseNumber}".`);
			if (record.generation && (record.generation.reviewStatus !== 'Ready for Execution' || record.generation.stale)) throw new TestCaseValidationError('This generated case needs current evidence and reviewer approval before execution.');
			if (record.generation) {
				if (!['owner','admin','developer'].includes(execution.role)) throw new TestCaseValidationError('Project execution permission is required for a generated case.');
				if (record.generation.requiresWrite && (!execution.allowWrites || !environmentId)) throw new TestCaseValidationError('Select a test environment and explicitly enable test writes for this case.');
				// Phase 11 (#22676): High/Destructive risk requires an explicit,
				// per-execution risk approval — the reviewer's sign-off on the
				// CASE is not enough to authorize a potentially destructive run.
				const risk = record.generation.risk;
				if (risk?.level === 'High' || risk?.level === 'Destructive' || risk?.requiresApproval === true) {
					if (execution.riskApproval !== true) {
						throw new TestCaseValidationError('This generated case is classified High/Destructive risk; explicit risk approval is required to execute it.');
					}
				}
			}
			if (environmentId && !record.environmentIds.includes(environmentId)) {
				throw new TestCaseValidationError(
					`Environment "${environmentId}" is not assigned to ${record.caseNumber}.`
				);
			}
			return record;
		}
	};
}
