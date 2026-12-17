/**
 * PROMPT C · C2 (#25047) — Investigation record store.
 *
 * INV-XXXX entities with the prompt's full field set (30+ fields), dual
 * persistence (local JSON .qase/edgeInvestigations.json + PostgreSQL
 * migration 085), append-only history/events, and immutable original
 * failure evidence (revalidation evidence is APPENDED, never overwrites).
 *
 * Mirrors bugService's two-backend facade. The store never creates bugs,
 * never auto-resolves, never invents fields: every required field must be
 * supplied from the audit's real failure records.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
	INVESTIGATION_STATUSES, INVESTIGATION_PRIORITIES, isLegalTransition,
} from './vocabularies.js';

export class InvestigationValidationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'InvestigationValidationError';
		this.code = 'QASE_INV_INVALID';
	}
}

const MAX_EVENTS = 200;
const MAX_REVALIDATIONS = 20;
const MAX_EVIDENCE_REFS = 20;
const MAX_TEXT = 4000;
const MAX_REOPEN_HISTORY = 50;

/**
 * The prompt's 30+ field record. Fields are the failure's REAL observed
 * data — the store validates shape but never fabricates content.
 */
export function normalizeInvestigationInput(input = {}) {
	const text = (v) => (v === undefined || v === null ? null : String(v).trim() || null);
	const failureDescription = text(input.failureDescription);
	if (!failureDescription) throw new InvestigationValidationError('failureDescription is required.');
	if (failureDescription.length > MAX_TEXT) throw new InvestigationValidationError(`failureDescription must be at most ${MAX_TEXT} characters.`);

	const affectedPhase = text(input.affectedPhase);
	if (!affectedPhase) throw new InvestigationValidationError('affectedPhase is required.');

	const failureCategory = text(input.failureCategory);
	if (!failureCategory) throw new InvestigationValidationError('failureCategory is required.');

	const sourceKey = text(input.sourceKey);
	if (!sourceKey) throw new InvestigationValidationError('sourceKey is required (the investigation source that observed the failure).');

	const status = input.status === undefined || input.status === null ? 'New' : String(input.status);
	if (!INVESTIGATION_STATUSES.includes(status)) {
		throw new InvestigationValidationError(`status must be one of: ${INVESTIGATION_STATUSES.join(', ')}.`);
	}

	const priority = input.priority === undefined || input.priority === null ? 'requires-review' : String(input.priority).toLowerCase();
	if (!INVESTIGATION_PRIORITIES.includes(priority)) {
		throw new InvestigationValidationError(`priority must be one of: ${INVESTIGATION_PRIORITIES.join(', ')}.`);
	}

	const refs = (v, max) => Array.isArray(v) ? v.filter(Boolean).map(String).slice(0, max) : [];
	const browser = input.browser && typeof input.browser === 'object' ? {
		name: text(input.browser.name),
		channel: text(input.browser.channel),
		version: text(input.browser.version),
		os: text(input.browser.os),
	} : null;

	return {
		// Failure identity & provenance
		originalQaRunId: text(input.originalQaRunId),
		failedTestCaseId: text(input.failedTestCaseId),
		executionId: text(input.executionId),
		sourceKey,
		failureFingerprint: text(input.failureFingerprint),

		// Browser / environment facts
		browserName: browser?.name ?? text(input.browserName),
		browserChannel: browser?.channel ?? text(input.browserChannel),
		browserVersion: browser?.version ?? text(input.browserVersion),
		os: browser?.os ?? text(input.os),

		// Failure classification
		affectedPhase,
		affectedModule: text(input.affectedModule),
		failureCategory,
		failureDescription,
		expectedResult: text(input.expectedResult),
		actualResult: text(input.actualResult),
		errorMessage: text(input.errorMessage),
		stackTrace: text(input.stackTrace),
		pageUrl: text(input.pageUrl),

		// Evidence (immutable originals)
		screenshotRef: text(input.screenshotRef),
		domSnapshotRef: text(input.domSnapshotRef),
		relatedLogRefs: refs(input.relatedLogRefs, MAX_EVIDENCE_REFS),

		// Analysis (filled by later phases — never fabricated here)
		rootCause: null,
		rootCauseCategory: null,
		rootCauseConfidence: null,
		resolutionDescription: null,
		regressionTestRef: null,
		verificationResult: null,

		// Workflow state
		status,
		priority,
		assignedUser: text(input.assignedUser),
		resolutionClassification: null,

		// Cross-links (references, never duplicates)
		relatedBugId: text(input.relatedBugId),
		relatedFindingId: text(input.relatedFindingId),

		createdAt: text(input.createdAt) ?? new Date().toISOString(),
		updatedAt: text(input.updatedAt) ?? new Date().toISOString(),
	};
}

export function newInvestigationId() {
	const n = randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
	return `INV-${n}`;
}

/**
 * Dual-mode store. repository = null → local JSON file mode (fail-soft on
 * write errors, honest persistenceUnavailable flag); repository ≠ null →
 * PG mode (migration 085 tables).
 */
export function createInvestigationStore({
	repository = null,
	localPath = '.qase/edgeInvestigations.json',
	logger = () => {},
	clock = () => Date.now(),
} = {}) {
	const store = { persistenceMode: repository ? 'postgres' : 'local', persistenceAvailable: repository !== null };

	function nowIso() { return new Date(clock()).toISOString(); }

	async function load() {
		if (repository) return repository.listAll();
		try {
			if (!fs.existsSync(localPath)) return [];
			const raw = JSON.parse(fs.readFileSync(localPath, 'utf8'));
			return Array.isArray(raw) ? raw : [];
		} catch (error) {
			logger({ event: 'investigation-store-load-failed', error: String(error?.message ?? error) });
			return [];
		}
	}

	async function persist(records) {
		if (repository) return; // rows written per-operation in PG mode
		try {
			fs.mkdirSync(path.dirname(path.resolve(localPath)), { recursive: true });
			fs.writeFileSync(localPath, JSON.stringify(records, null, 2), 'utf8');
			store.persistenceAvailable = true;
		} catch (error) {
			store.persistenceAvailable = false;
			logger({ event: 'investigation-store-persist-failed', error: String(error?.message ?? error) });
		}
	}

	/** Create an investigation from a REAL failure record (audit output). */
	async function create(input, { actor = 'system' } = {}) {
		const fields = normalizeInvestigationInput(input);
		const record = {
			id: newInvestigationId(),
			...fields,
			rootCause: null, rootCauseCategory: null, rootCauseConfidence: null,
			resolutionDescription: null, regressionTestRef: null, verificationResult: null,
			resolutionClassification: null,
			events: [{ at: nowIso(), actor, event: 'created', from: null, to: 'New', note: fields.failureDescription.slice(0, 300) }],
			revalidations: [],
		};
		if (repository) {
			await repository.create(record);
			record.eventsPersisted = (record.events ?? []).length;
		} else {
			const records = await load();
			records.push(record);
			await persist(records);
		}
		return record;
	}

	async function get(id) {
		if (repository) return repository.read(id);
		const records = await load();
		return records.find(r => r.id === id) ?? null;
	}

	async function list({ status, phase, category, priority, limit } = {}) {
		const records = await load();
		let out = records;
		if (status) out = out.filter(r => r.status === status);
		if (phase) out = out.filter(r => r.affectedPhase === phase || r.affectedModule === phase);
		if (category) out = out.filter(r => r.failureCategory === category);
		if (priority) out = out.filter(r => r.priority === priority);
		out = out.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
		const n = Number(limit);
		if (Number.isFinite(n) && n > 0) out = out.slice(0, Math.floor(n));
		return out;
	}

	/**
	 * Lifecycle transition — the ONLY way status changes. Enforces the
	 * legal transition table; New→Resolved style skips are rejected.
	 */
	async function transition(id, toStatus, { actor = 'system', note = null, evidence = null } = {}) {
		if (!INVESTIGATION_STATUSES.includes(toStatus)) {
			throw new InvestigationValidationError(`unknown status '${toStatus}'`);
		}
		const record = await get(id);
		if (!record) throw new InvestigationValidationError(`investigation '${id}' not found`);
		const from = record.status;
		if (from === toStatus) {
			throw new InvestigationValidationError(`investigation '${id}' is already '${toStatus}'`);
		}
		if (!isLegalTransition(from, toStatus)) {
			throw new InvestigationValidationError(`illegal transition ${from} → ${toStatus}: investigations must follow the 14-status lifecycle (no New→Resolved skips)`);
		}
		// Verified requires a passing revalidation that actually ran on a
		// real Edge browser (engine-authored provenance). A hand-written
		// 'Passed' from the manual append route with no browser facts
		// (C5 review WARN 1) does not satisfy the gate.
		if (toStatus === 'Verified') {
			const last = record.revalidations?.[record.revalidations.length - 1];
			const passing = last && (last.status === 'Passed' || last.status === 'Verified')
				&& last.attemptedOn === 'real-edge'
				&& last.browser && typeof last.browser === 'object'
				&& (last.browser.browser === 'edge' || last.browser.engine === 'edge');
			if (!passing) {
				throw new InvestigationValidationError(`cannot mark ${id} Verified without a passing engine-authored real-Edge revalidation on record (last: ${last ? `${last.status} on ${last.attemptedOn}` : 'none'})`);
			}
		}
		// Resolved only from Verified (a human verdict after regression).
		if (toStatus === 'Resolved' && from !== 'Verified') {
			throw new InvestigationValidationError('Resolved requires Verified first — no skipping verification');
		}
		record.status = toStatus;
		record.updatedAt = nowIso();
		record.events = (record.events ?? []).slice(-MAX_EVENTS + 1).concat([{
			at: nowIso(), actor, event: 'transition', from, to: toStatus,
			note: note ? String(note).slice(0, 500) : null,
			evidence: evidence ? String(evidence).slice(0, 200) : null,
		}]);
		await save(record);
		return record;
	}

	/**
	 * Append a revalidation record — original evidence is NEVER
	 * overwritten; revalidations are append-only (capped).
	 */
	async function appendRevalidation(id, revalidation, { actor = 'system' } = {}) {
		const record = await get(id);
		if (!record) throw new InvestigationValidationError(`investigation '${id}' not found`);
		const entry = {
			id: `reval-${randomUUID().slice(0, 8)}`,
			at: nowIso(), actor,
			status: String(revalidation.status ?? 'Not Started'),
			attemptedOn: revalidation.attemptedOn ?? 'real-edge',
			strategy: revalidation.strategy ? String(revalidation.strategy).slice(0, 200) : null,
			summary: revalidation.summary ? String(revalidation.summary).slice(0, MAX_TEXT) : null,
			beforeEvidenceRef: revalidation.beforeEvidenceRef ? String(revalidation.beforeEvidenceRef).slice(0, 200) : null,
			afterEvidenceRef: revalidation.afterEvidenceRef ? String(revalidation.afterEvidenceRef).slice(0, 200) : null,
			browser: revalidation.browser ?? null,
		};
		record.revalidations = (record.revalidations ?? []).slice(-MAX_REVALIDATIONS + 1).concat([entry]);
		record.updatedAt = nowIso();
		record.events = (record.events ?? []).slice(-MAX_EVENTS + 1).concat([{
			at: nowIso(), actor, event: 'revalidation', from: null, to: entry.status,
			note: entry.summary ? entry.summary.slice(0, 300) : null,
			evidence: entry.afterEvidenceRef ?? entry.beforeEvidenceRef,
		}]);
		await save(record);
		return record;
	}

	/** Update analysis fields (root cause, fix description) — never status. */
	async function updateAnalysis(id, patch, { actor = 'system' } = {}) {
		const record = await get(id);
		if (!record) throw new InvestigationValidationError(`investigation '${id}' not found`);
		const editable = ['rootCause', 'rootCauseCategory', 'rootCauseConfidence', 'resolutionDescription', 'regressionTestRef', 'verificationResult', 'resolutionClassification', 'assignedUser', 'priority', 'relatedBugId', 'relatedFindingId'];
		const applied = {};
		for (const key of editable) {
			if (patch[key] !== undefined) {
				record[key] = patch[key] === null ? null : String(patch[key]).slice(0, MAX_TEXT);
				applied[key] = record[key];
			}
		}
		if (Object.keys(applied).length === 0) {
			throw new InvestigationValidationError('updateAnalysis: no editable fields supplied');
		}
		record.updatedAt = nowIso();
		record.events = (record.events ?? []).slice(-MAX_EVENTS + 1).concat([{
			at: nowIso(), actor, event: 'analysis-updated', from: null, to: null,
			note: `fields: ${Object.keys(applied).join(', ')}`,
		}]);
		await save(record);
		return record;
	}

	async function save(record) {
		if (repository) {
			// PG mode: the full payload (status, analysis, events, revalidations)
			// is written by update(); any events appended since the last write
			// are ALSO inserted into the append-only edge_investigation_events
			// table. We diff against the persisted event count via the record's
			// own marker (eventsPersisted) rather than trusting a caller flag.
			const newEvents = (record.events ?? []).slice(record.eventsPersisted ?? 0);
			await repository.update(record.id, record);
			for (const ev of newEvents) {
				try {
					await repository.appendEvent({
						investigationId: record.id, actor: ev.actor ?? 'system', event: ev.event,
						from: ev.from ?? null, to: ev.to ?? null, note: ev.note ?? null,
						evidence: ev.evidence ?? null, at: ev.at,
					});
				} catch (error) {
					// Audit-row write failure must never break the primary
					// record write — log honestly and continue.
					logger({ event: 'investigation-event-append-failed', investigationId: record.id, error: String(error?.message ?? error) });
				}
			}
			record.eventsPersisted = (record.events ?? []).length;
			return;
		}
		const records = await load();
		const idx = records.findIndex(r => r.id === record.id);
		if (idx === -1) throw new InvestigationValidationError(`investigation '${record.id}' not found`);
		records[idx] = record;
		await persist(records);
	}

	/** Import failure records from the C1 audit output (bulk create). */
	async function createFromAudit(records, { actor = 'system' } = {}) {
		const created = [];
		const skipped = [];
		const existing = await load();
		const seenFingerprints = new Set(existing.map(r => r.failureFingerprint).filter(Boolean));
		for (const rec of Array.isArray(records) ? records : []) {
			// Fingerprint: audit records carry a stable one; API-shaped
			// records dedupe on source+phase+category+description digest.
			const fp = rec.fingerprint ?? (rec.failureDescription
				? `${rec.sourceKey}|${rec.phaseOrModule ?? rec.affectedPhase ?? ''}|${rec.category ?? rec.failureCategory ?? ''}|${String(rec.description ?? rec.failureDescription)}`
				: null);
			if (fp && seenFingerprints.has(fp)) {
				skipped.push({ fingerprint: fp, reason: 'duplicate failure fingerprint — investigation already exists' });
				continue;
			}
			try {
				const inv = await create({
					sourceKey: rec.sourceKey,
					failureFingerprint: fp,
					originalQaRunId: rec.relatedRunId ?? rec.originalQaRunId,
					failedTestCaseId: rec.relatedTestCaseId ?? rec.failedTestCaseId,
					executionId: rec.relatedExecutionId ?? rec.executionId,
					browserName: rec.browser?.name ?? rec.browserName ?? null,
					browserChannel: rec.browser?.channel ?? rec.browserChannel ?? null,
					browserVersion: rec.browser?.version ?? rec.browserVersion ?? null,
					os: rec.browser?.os ?? rec.os ?? null,
					affectedPhase: rec.phaseOrModule ?? rec.affectedPhase,
					affectedModule: rec.phaseOrModule && String(rec.phaseOrModule).startsWith('EDGE-') ? rec.phaseOrModule : (rec.affectedModule ?? null),
					failureCategory: rec.category ?? rec.failureCategory,
					failureDescription: rec.description ?? rec.failureDescription,
					expectedResult: rec.expected,
					actualResult: rec.actual,
					errorMessage: rec.errorMessage,
					stackTrace: rec.stackTrace,
					pageUrl: rec.pageUrl,
					relatedLogRefs: rec.evidenceRefs ?? [],
					relatedBugId: rec.relatedBugId,
				}, { actor });
				created.push(inv);
				if (fp) seenFingerprints.add(fp);
			} catch (error) {
				skipped.push({ fingerprint: fp, reason: String(error?.message ?? error) });
			}
		}
		return { created, skipped };
	}

	return {
		store, create, get, list, transition, appendRevalidation, updateAnalysis, createFromAudit,
	};
}
