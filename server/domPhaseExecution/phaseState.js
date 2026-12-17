/**
 * DOM Phase Execution Controller — Phase A (#23200): phase state store.
 *
 * Live registry state for the 14 phases: the single source of execution
 * information (Prompt 01 §Phase 02). The catalog (phaseCatalog.js) holds the
 * DEFINITIONS; this store holds the STATE — created, updated and read through
 * the same contract in local JSON mode and postgres mode so no duplicate or
 * conflicting status records exist.
 *
 * Phase-state rows are keyed by the catalog's phase numbers and are the ONLY
 * mutable part; execution history (executionLogger.js, Phase B) is append-only
 * and never overwritten on resume or retry.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PHASE_CATALOG } from './phaseCatalog.js';

const STATE_VERSION = 1;
const MAX_ISSUES = 100;
const MAX_HISTORY = 200;

/**
 * Derive the track label from the catalog (backwards compatible): a catalog
 * whose phases carry `safari-dom-*` ids is the Safari track; `edge-dom-*`
 * ids are the Edge track. Explicit `track` construction options always win.
 */
function safariTrackFor(catalog) {
	const first = catalog?.phases?.[0]?.phaseId ?? '';
	if (typeof first === 'string' && first.startsWith('edge-dom-')) return 'edge';
	return 'safari';
}

/** Shape one issue entry defensively (unknown shapes dropped, never fabricated). */
export function normalizeIssue(entry) {
	if (!entry || typeof entry !== 'object') return null;
	const issue = {
		issueId: typeof entry.issueId === 'string' && entry.issueId ? entry.issueId : randomUUID(),
		description: typeof entry.description === 'string' ? entry.description.slice(0, 500) : '',
		affectedPhase: Number.isInteger(entry.affectedPhase) ? entry.affectedPhase : undefined,
		severity: ['low', 'medium', 'high', 'critical'].includes(entry.severity) ? entry.severity : 'medium',
		status: ['open', 'in-progress', 'resolved'].includes(entry.status) ? entry.status : 'open',
	};
	if (!issue.description) return null;
	return issue;
}

/** Bound the developer execution history (append-only, last MAX_HISTORY). */
export function normalizeHistory(list) {
	if (!Array.isArray(list)) return [];
	return list.slice(-MAX_HISTORY).map(entry => ({
		executionId: typeof entry?.executionId === 'string' ? entry.executionId : null,
		action: typeof entry?.action === 'string' ? entry.action.slice(0, 32) : '',
		actor: typeof entry?.actor === 'string' ? entry.actor.slice(0, 128) : '',
		timestamp: entry?.timestamp ?? null,
		outcome: typeof entry?.outcome === 'string' ? entry.outcome.slice(0, 32) : '',
	})).filter(entry => entry.executionId);
}

/** Canonical state row from a catalog phase (the seed). */
export function seedRowFor(phase) {
	const now = new Date().toISOString();
	return {
		phaseId: phase.phaseId,
		phaseNumber: phase.phaseNumber,
		phaseName: phase.phaseName,
		dependencies: [...phase.dependencies],
		implementationStatus: phase.seedStatus.implementation,
		integrationStatus: phase.seedStatus.integration,
		testingStatus: phase.seedStatus.testing,
		primaryStatus: primaryFromSubStatuses(
			phase.seedStatus.implementation,
			phase.seedStatus.integration,
			phase.seedStatus.testing,
		),
		executionId: null,
		createdDate: now,
		lastUpdated: now,
		completionDate: null,
		filesChanged: [],
		dependenciesUsed: [],
		evidence: [],
		knownIssues: [],
		executionStartTime: null,
		executionEndTime: null,
		executionDurationMs: null,
		lastExecutionAttempt: null,
		retryCount: 0,
		lastError: null,
		lastSuccessfulValidation: null,
		executionHistory: [],
	};
}

/**
 * Primary status derived from the three sub-statuses — a completed code change
 * is never treated as a validated phase (Prompt 01 §Phase 05).
 */
export function primaryFromSubStatuses(implementation, integration, testing) {
	const subs = [implementation, integration, testing];
	if (subs.includes('Failed')) return 'Failed';
	if (subs.includes('Blocked')) return 'Blocked';
	if (subs.includes('Requires Revalidation')) return 'Requires Revalidation';
	if (subs.includes('In Progress')) return 'In Progress';
	if (subs.some(s => s === 'N/A')) {
		// N/A counts as satisfied for that track (e.g. Phase 01 testing).
		const rest = subs.filter(s => s !== 'N/A');
		if (rest.every(s => s === 'Completed' || s === 'Verified')) return 'Completed';
		// A track that never started while others are N/A stays Not Started
		// UNLESS every non-N/A track is genuinely done — covered above.
		return 'Not Started';
	}
	if (subs.every(s => s === 'Completed' || s === 'Verified')) return 'Completed';
	// Any track not started (and none failed/blocked/running) → Not Started.
	return 'Not Started';
}

/**
 * Shift persisted rows from the pre-2026-12-09 numbers to the current ladder
 * (old 5–13 → 6–14, old 14 E2E → 15), preserving live state. A row is shifted
 * when its (phaseId, phaseName) pair matches the OLD ladder entry for its
 * number — the name is required because old 14 (E2E validation) and new 14
 * (Central orchestration) share the id 'safari-dom-14'. Matching rows move
 * WITH their full state (statuses, history, executionId): the phase content
 * did not change, only its number, so its history follows it — leaving a
 * live row in place would misattribute it to whatever phase now occupies
 * the old number. Any row whose identity does NOT match the old ladder is a
 * foreign/mismatched row: preserved untouched and reported honestly, never
 * guessed. Phases 1–4 are never touched. Pure function — exported for tests.
 */
export function reconcilePhaseNumbers(rows, catalog) {
	const map = rows instanceof Map ? new Map(rows) : new Map([...rows].map(r => [r.phaseNumber, r]));
	const preserved = [];
	const shifted = [];
	// The pre-shift ladder: old number → {id, name} for 5..14 (1–4 kept their
	// identities across the 2026-12-08 title edit).
	const oldLadder = new Map([
		[5, { id: 'safari-dom-05', name: 'CSS/layout' }],
		[6, { id: 'safari-dom-06', name: 'Accessibility' }],
		[7, { id: 'safari-dom-07', name: 'Interaction testing' }],
		[8, { id: 'safari-dom-08', name: 'Dynamic DOM/animation' }],
		[9, { id: 'safari-dom-09', name: 'Network/runtime' }],
		[10, { id: 'safari-dom-10', name: 'AI test generation' }],
		[11, { id: 'safari-dom-11', name: 'Bug detection & evidence' }],
		[12, { id: 'safari-dom-12', name: 'Integration & optimization' }],
		[13, { id: 'safari-dom-13', name: 'Central orchestration' }],
		[14, { id: 'safari-dom-14', name: 'E2E validation' }],
	]);

	// Iterate descending (14→5) so each +1 shift lands on a cleared slot —
	// old 14 → 15 clears 14 for old 13, and so on down the chain.
	for (let oldNumber = 14; oldNumber >= 5; oldNumber -= 1) {
		const row = map.get(oldNumber);
		if (!row) continue;
		const expected = oldLadder.get(oldNumber);
		const newNumber = oldNumber + 1;
		const identityMatches = row.phaseId === expected.id && row.phaseName === expected.name;
		if (identityMatches && !map.has(newNumber)) {
			map.delete(oldNumber);
			map.set(newNumber, { ...row, phaseNumber: newNumber });
			shifted.push({ from: oldNumber, to: newNumber, phaseId: row.phaseId });
		} else {
			let reason;
			if (!identityMatches) {
				reason = `recorded identity (id "${row.phaseId}", name "${row.phaseName}") does not match the pre-shift ladder entry (id "${expected.id}", name "${expected.name}") — preserved untouched, never guessed`;
			} else {
				reason = `target phase number ${newNumber} is already occupied — preserved untouched to avoid overwriting`;
			}
			preserved.push({ phaseNumber: oldNumber, phaseId: row.phaseId, reason });
		}
	}
	lastReconciliation = { shifted, preserved, checkedAt: new Date().toISOString() };
	return map;
}

/** Result of the most recent phase-number reconciliation (diagnostic, honest). */
let lastReconciliation = null;
export function lastPhaseNumberReconciliation() {
	return lastReconciliation;
}

/**
 * Local JSON backend — the bugService local-backend pattern: lazy loadFromDisk,
 * atomic persistNow (tmp file + rename, 0o600), state file under `.qase/`.
 *
 * Track support (Edge DOM controller, #24337): the backend is constructed per
 * browser track — the Safari track keeps `domPhaseState.json` (default,
 * byte-identical behavior incl. the Safari ladder reconciliation); the Edge
 * track uses its own file (e.g. `edgeDomPhaseState.json`) and NEVER runs the
 * Safari phase-number reconciliation (the 05→06-14 ladder shift is a Safari
 * roadmap data change; Edge rows must never be shifted by it).
 */
export function createLocalPhaseStateBackend({ stateDirectory = '.qase', stateFile = 'domPhaseState.json', catalog = PHASE_CATALOG, track = safariTrackFor(catalog), now = () => new Date().toISOString() } = {}) {
	const filePath = path.join(stateDirectory, stateFile);
	let state = null;
	let loaded = false;

	async function load() {
		if (loaded) return state;
		try {
			const raw = await fs.readFile(filePath, 'utf8');
			const parsed = JSON.parse(raw);
			if (parsed && parsed.stateVersion === STATE_VERSION && Array.isArray(parsed.phases)) {
				state = new Map(parsed.phases.filter(row => row && Number.isInteger(row.phaseNumber)).map(row => [row.phaseNumber, row]));
			}
		} catch (error) {
			if (error?.code !== 'ENOENT') {
				// Corrupt state must never be silently treated as absent or as a
				// reseed — surface it, keep the in-memory state empty-but-failed.
				state = new Map();
				loaded = true;
				loadError = error;
				return state;
			}
		}
		if (!state) state = new Map();
		loaded = true;
		// Phase-number reconciliation (2026-12-09, Phase 05 prompt ladder
		// shift): SAFARI TRACK ONLY. The old 5–14 ladder shift is a Safari
		// roadmap data change; the Edge track (and any future track) never
		// re-keys its rows by it. The default track is 'safari' for any
		// catalog whose phases carry safari-dom-* ids (backwards compatible —
		// existing constructions pass no track and behave exactly as before).
		state = track === 'safari'
			? reconcilePhaseNumbers(state, catalog)
			: state;
		// Catalog reconciliation (data-change convention, 2026-12-08): a
		// persisted row keeps its LIVE state (statuses, dates, evidence,
		// history) but its identity fields (name/description-bearing fields
		// seeded from the catalog) are refreshed from the catalog when the
		// catalog entry changed. This is how a catalog title/description
		// update propagates without reseeding or overwriting any execution
		// state. Idempotent; never touches statuses. A row whose phaseId does
		// NOT belong to this catalog's phase family is FOREIGN (e.g. a
		// Safari-ladder row in the Edge track's file): preserved untouched and
		// reported honestly, never guessed or rewritten.
		const foreignPrefix = track === 'edge' ? 'edge-dom-' : 'safari-dom-';
		foreignRows = [];
		for (const phase of catalog.phases) {
			const row = state.get(phase.phaseNumber);
			if (!row) continue;
			if (typeof row.phaseId === 'string' && !row.phaseId.startsWith(foreignPrefix)) {
				foreignRows.push({ phaseNumber: row.phaseNumber, phaseId: row.phaseId, reason: `foreign row (id "${row.phaseId}") in the ${track} track state — preserved untouched, never guessed` });
				continue;
			}
			if (row.phaseName !== phase.phaseName || row.phaseId !== phase.phaseId) {
				row.phaseId = phase.phaseId;
				row.phaseName = phase.phaseName;
				row.dependencies = [...phase.dependencies];
			}
		}
		// Seed any catalog phases missing from disk (idempotent: existing rows
		// keep their live state — seeding never overwrites).
		for (const phase of catalog.phases) {
			if (!state.has(phase.phaseNumber)) {
				state.set(phase.phaseNumber, seedRowFor(phase));
			}
		}
		await persist();
		return state;
	}

	let loadError = null;
	let foreignRows = [];

	async function persist() {
		try {
			await fs.mkdir(stateDirectory, { recursive: true });
			const tmp = `${filePath}.tmp`;
			await fs.writeFile(tmp, JSON.stringify({ stateVersion: STATE_VERSION, updatedAt: now(), phases: [...state.values()] }, null, 2), { mode: 0o600 });
			await fs.rename(tmp, filePath);
		} catch {
			// Keep the in-memory state usable; the failure is observable via
			// persistFailure (never silently fabricated as persisted).
			persistFailure = true;
		}
	}
	let persistFailure = false;

	function row(number) {
		return state.get(number) ?? null;
	}

	return {
		backend: 'local',
		track,
			/** Foreign rows found at load (preserved untouched, reported honestly). */
			foreignRows: () => foreignRows.slice(),
			/** Truthful persistence health — surfaced to callers, never hidden. */
			persistFailed: () => persistFailure,
			loadFailed: () => Boolean(loadError),
			/** Result of the load-time phase-number reconciliation, if any ran. */
			phaseNumberReconciliation: () => lastReconciliation,
		async list() {
			await load();
			return catalog.phases.map(phase => state.get(phase.phaseNumber)).filter(Boolean);
		},
		async get(number) {
			await load();
			return row(number);
		},
		async seedIfMissing() {
			await load();
			return state.size;
		},
		/** Apply a partial update to one phase's state row (transactional to the row). */
		async update(number, patch) {
			await load();
			const current = row(number);
			if (!current) throw new Error(`Phase ${number} is not registered in the catalog.`);
			const next = { ...current, ...patch, phaseNumber: number, lastUpdated: now() };
			next.knownIssues = (Array.isArray(patch.knownIssues) ? patch.knownIssues : current.knownIssues).slice(0, MAX_ISSUES).map(normalizeIssue).filter(Boolean);
			next.executionHistory = normalizeHistory(Array.isArray(patch.executionHistory) ? patch.executionHistory : current.executionHistory);
			// Primary status is DERIVED from the three sub-statuses — the single
			// honest source. A caller passing primaryStatus can only tighten it
			// to Blocked/Failed when the derivation would not (e.g. an
			// execution-level block), never loosen or fabricate a better one.
			const derived = primaryFromSubStatuses(next.implementationStatus, next.integrationStatus, next.testingStatus);
			const override = patch.primaryStatus;
			next.primaryStatus = (override === 'Blocked' && derived !== 'Failed')
				|| (override === 'Failed' && derived !== 'Blocked')
				|| override === derived
				? override
				: derived;
			state.set(number, next);
			await persist();
			return { ...next };
		},
		async appendHistory(number, entry) {
			await load();
			const current = row(number);
			if (!current) throw new Error(`Phase ${number} is not registered in the catalog.`);
			const history = normalizeHistory([...current.executionHistory, entry]);
			const next = { ...current, executionHistory: history, lastUpdated: now() };
			state.set(number, next);
			await persist();
			return { ...next };
		},
	};
}

/**
 * Service facade over a backend (local now; postgres repository in Phase C
 * wiring). The contract is backend-independent — Phase B's controller codes
 * against this, not against JSON files or SQL.
 */
export function createPhaseStateService(backend, { catalog = PHASE_CATALOG } = {}) {
	if (!backend || typeof backend.list !== 'function' || typeof backend.get !== 'function' || typeof backend.update !== 'function') {
		throw new TypeError('A phase-state backend with list/get/update is required.');
	}
	return {
		backend: backend.backend ?? 'unknown',
		catalogVersion: catalog.version,
		async listPhases() {
			return backend.list();
		},
		async getPhase(number) {
			return backend.get(number);
		},
		async updatePhase(number, patch) {
			return backend.update(number, patch);
		},
		async appendExecutionHistory(number, entry) {
			return backend.appendHistory(number, entry);
		},
		health() {
			return {
				backend: backend.backend ?? 'unknown',
				...(typeof backend.persistFailed === 'function' ? { persistFailed: backend.persistFailed() } : {}),
				...(typeof backend.loadFailed === 'function' ? { loadFailed: backend.loadFailed() } : {}),
			};
		},
	};
}
