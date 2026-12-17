/**
 * Safari DOM inspection store provider (Phase 03 · ticket #23535).
 *
 * Read-only adapter over the EXISTING persistence seams — no new tables:
 *  - runStore list/get of run sessions (the 'dom-inspection' checkpoints
 *    and session.domIntelInspections payloads the inspection service
 *    commits via dom/records.js persistInspection).
 *  - The provider surfaces only inspections whose payload carries the
 *    Safari identity (browser 'Safari' / engine 'safari' — artifacts and
 *    payloads are tagged by the inspection service). A Chrome DOM
 *    inspection payload is NEVER surfaced through this API.
 *
 * Honesty: when nothing is on record, latest()/elements()/restrictions()
 * resolve null — the API renders an explicit empty state, never mock data.
 */
import { createSafariLogger } from './logging.js';

/**
 * @param {object} deps
 * @param {object} deps.runs   the runs store (services.runs — list/get/getAny).
 * @param {object} [deps.logger]
 */
export function createSafariInspectionStore({ runs, logger = null } = {}) {
	const log = logger ?? createSafariLogger({ env: {} });

	/** Enumerate candidate run sessions (most-recent first). */
	async function listCandidateSessions({ limit = 200 } = {}) {
		if (!runs) return [];
		try {
			const listAll = typeof runs.listAll === 'function' ? runs.listAll() : (typeof runs.list === 'function' ? runs.list() : []);
			const sessions = await Promise.all(
				(listAll ?? []).slice(0, limit).map(row => {
					const get = typeof runs.getAny === 'function' ? runs.getAny : (typeof runs.get === 'function' ? runs.get : null);
					return get ? get(row.id ?? row.runId ?? row.sessionId).catch(() => null) : null;
				})
			);
			return sessions.filter(Boolean);
		} catch (error) {
			log.event('inspection-store.list-failed', 'initialization_failed', { error: String(error?.message ?? error) });
			return [];
		}
	}

	/** True when a stored payload is a SAFARI inspection (identity check). */
	function isSafariPayload(payload) {
		if (!payload || typeof payload !== 'object') return false;
		const identity = payload.identity ?? payload.browserIdentity ?? null;
		const browser = identity?.browser ?? payload.browser ?? null;
		const engine = identity?.launchedEngine ?? payload.launchedEngine ?? null;
		// The inspection service tags payloads' session runtimeFacts with
		// brand 'Safari' / engine 'safari'; artifacts carry the same sidecar.
		return browser === 'Safari' || engine === 'safari';
	}

	/** Latest Safari inspection payload across runs (or null). */
	async function latest() {
		const sessions = await listCandidateSessions();
		for (const session of sessions) {
			const payload = latestSafariInspectionForSession(session);
			if (payload) return payload;
		}
		return null;
	}

	function latestSafariInspectionForSession(session) {
		const entries = Array.isArray(session?.domInspections) ? session.domInspections : [];
		if (!entries.length) return null;
		// walk newest → oldest, return the first SAFARI-tagged payload
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			const payload = session?.domIntelInspections?.[entry.inspectionId] ?? null;
			if (payload && isSafariPayload(payload)) return payload;
		}
		return null;
	}

	async function elements({ page = 1, pageSize = 50 } = {}) {
		const payload = await latest();
		if (!payload) return null;
		const all = Array.isArray(payload.elements) ? payload.elements : (Array.isArray(payload.records) ? payload.records : []);
		const start = (page - 1) * pageSize;
		return {
			inspectionId: payload.inspectionId ?? null,
			status: payload.status?.inspectionStatus ?? 'initialized',
			elements: all.slice(start, start + pageSize),
			total: all.length,
			page,
			pageSize
		};
	}

	async function restrictions() {
		const payload = await latest();
		if (!payload) return null;
		return {
			inspectionId: payload.inspectionId ?? null,
			status: payload.status?.inspectionStatus ?? 'initialized',
			restrictions: Array.isArray(payload.restrictions) ? payload.restrictions : []
		};
	}

	/**
	 * Phase 04 advanced inspection data (shadow DOM / frames / navigation /
	 * changes / hierarchy). Only Safari-tagged payloads with a phase4
	 * section are surfaced; a Phase 03 payload resolves null (honest: not
	 * recorded).
	 */
	async function phase4() {
		const payload = await latest();
		if (!payload || !payload.phase4) return null;
		return {
			inspectionId: payload.inspectionId ?? null,
			status: payload.status?.inspectionStatus ?? 'initialized',
			documentUrl: payload.pageUrl ?? payload.documentUrl ?? null,
			extractedAt: payload.extractedAt ?? payload.finishedAt ?? null,
			phase4: payload.phase4
		};
	}

	/** Phase 04 navigation events (paginated, honest when none). */
	async function phase4Navigation({ page = 1, pageSize = 100 } = {}) {
		const data = await phase4();
		if (!data) return null;
		const events = Array.isArray(data.phase4?.navigation?.events) ? data.phase4.navigation.events : [];
		const start = (page - 1) * pageSize;
		return {
			inspectionId: data.inspectionId,
			navigation: { ...data.phase4.navigation, events: events.slice(start, start + pageSize), total: events.length },
			page,
			pageSize
		};
	}

	/** Phase 04 dynamic change events (paginated, honest when none). */
	async function phase4Changes({ page = 1, pageSize = 100 } = {}) {
		const data = await phase4();
		if (!data) return null;
		const events = Array.isArray(data.phase4?.changes?.events) ? data.phase4.changes.events : [];
		const start = (page - 1) * pageSize;
		return {
			inspectionId: data.inspectionId,
			changes: { ...data.phase4.changes, events: events.slice(start, start + pageSize), total: events.length },
			page,
			pageSize
		};
	}

	/**
	 * Phase 07 accessibility scan data (findings / checks / report / severity
	 * summary). Only Safari-tagged payloads with a phase-7 accessibility
	 * section are surfaced; anything else resolves null (honest: not on
	 * record). The service layer commits under a separate
	 * `safariA11yScans` section to keep inspections and scans distinct.
	 */
	async function phase7() {
		const sessions = await listCandidateSessions();
		for (const session of sessions) {
			const entries = Array.isArray(session?.safariA11yScans) ? session.safariA11yScans : [];
			if (!entries.length) continue;
			for (let i = entries.length - 1; i >= 0; i--) {
				const payload = session?.safariA11yInspections?.[entries[i].scanId] ?? entries[i];
				if (payload && isSafariPayload(payload)) return payload;
			}
		}
		return null;
	}

	return { latest, elements, restrictions, phase4, phase4Navigation, phase4Changes, phase7 };
}
