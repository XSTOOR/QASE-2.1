'use strict';
/**
 * PHASE 09 · #24369: Edge Dynamic DOM & Animation — evidence + rerun REST surface.
 *
 *   POST /api/sessions/:id/edge-dynamic/rerun
 *        body: { findingId?, subcategoryId?, routePath? }
 *
 * Re-executes the ONE subcategory route that produced a finding (or, for a
 * subcategory-level rerun, every route of that subcategory) against a REAL
 * fresh browser — the same createQaBrowser the QA engine uses, Edge branded
 * binary when the session's environment selected Edge. Modeled on the
 * networkRuntime rerun contract (Phase 10N #24359): bounded (failed findings
 * or non-passing route results only, retry cap per route), never
 * auto-retrying clean/passed tests, result recorded as a NEW cycle with
 * rerunOf linkage — the original cycle is never mutated.
 *
 * The rerun appends to session.domIntelPhaseReports.edgeDynamic as a new
 * cycle whose routes carry rerunOf; collectEdgeDynamicFindings folds rerun
 * findings into the ORIGINAL row as revalidation evidence (occurrences +
 * revalidatedAt), so the panel shows the new result alongside the old one.
 */
import { runEdgeDynSuite, EDGE_DYN_SUBCATEGORY_ROUTES } from './runner.js';
import { EDGE_DYN_SUBCATEGORY_IDS } from '../../public/edgeDynScope.js';
import { startDynamicFixture } from '../dynamic/fixtures.js';
import { createQaBrowser } from '../qa/browser.js';
import { requireExecutionRole } from '../security/accessGuard.js';

/** Honest retry bound per rerun target (matches MAX_ITEM_RETRIES spirit). */
const MAX_RERUN_ATTEMPTS_PER_ROUTE = 5;

/**
 * Normalize a rerun request against the session's REAL edge-dynamic cycles:
 *   finding rerun  → { mode: 'finding', subcategoryId, routePath, fingerprint }
 *   subcategory    → { mode: 'subcategory', subcategoryId }
 * Bounded: a finding rerun requires a finding whose route did not PASS
 * (status failed / completed-with-findings / falsePositiveRisk); a
 * subcategory rerun requires at least one non-passing route. A clean PASS
 * everywhere is refused with 409 — never force-rerun passing tests.
 */
export function normalizeEdgeDynRerunRequest(raw, session) {
	if (!raw || typeof raw !== 'object') return { valid: false, error: 'rerun request must be an object', status: 422 };
	const cycles = Array.isArray(session?.domIntelPhaseReports?.edgeDynamic)
		? session.domIntelPhaseReports.edgeDynamic.filter(Boolean)
		: [];
	if (!cycles.length) return { valid: false, error: 'No Edge Dynamic DOM cycles recorded for this session.', status: 404 };

	const rawFingerprint = raw.findingId != null ? String(raw.findingId) : null;
	const fingerprint = rawFingerprint?.startsWith('edyn-') ? rawFingerprint.slice(5) : rawFingerprint;

	if (fingerprint) {
		// Locate the exact finding + its route + subcategory in the real cycles.
		// A finding can only exist on a non-passing route (findings or a
		// false-positive flag make a route non-passing by definition), so the
		// pass-refusal below is the subcategory-level guard; a fingerprint that
		// matches NOTHING on a clean run is an honest 404, never a rerun.
		for (const cycle of cycles) {
			for (const sub of cycle.subcategories ?? []) {
				for (const route of sub.routes ?? []) {
					for (const finding of route.cycleReport?.findings ?? []) {
						if (String(finding?.fingerprint ?? finding?.id ?? '') !== fingerprint) continue;
						return {
							valid: true, mode: 'finding', subcategoryId: sub.subcategoryId,
							routePath: route.path, fingerprint, rerunCount: route.rerunCount ?? 0
						};
					}
				}
			}
		}
		return { valid: false, error: 'No such Edge Dynamic DOM finding on this session.', status: 404 };
	}

	const subcategoryId = String(raw.subcategoryId ?? '');
	if (!EDGE_DYN_SUBCATEGORY_IDS.includes(subcategoryId)) {
		return { valid: false, error: `subcategoryId must be one of the 20 Edge Dynamic subcategories (got "${subcategoryId || 'none'}").`, status: 422 };
	}
	const mapping = EDGE_DYN_SUBCATEGORY_ROUTES[subcategoryId];
	if (!mapping?.routes?.length) {
		return { valid: false, error: mapping?.note ?? 'That subcategory has no live monitor to rerun.', status: 422 };
	}
	// Subcategory rerun: allowed only when the recorded cycle shows at least
	// one non-passing route (bounded, honest — never re-run clean passes).
	let hasNonPassing = false;
	let rerunCount = 0;
	for (const cycle of cycles) {
		for (const sub of cycle.subcategories ?? []) {
			if (sub.subcategoryId !== subcategoryId) continue;
			for (const route of sub.routes ?? []) {
				rerunCount = Math.max(rerunCount, route.rerunCount ?? 0);
				const findings = route.cycleReport?.findings ?? [];
				if (route.status !== 'completed' || findings.length > 0 || route.falsePositiveRisk === true) hasNonPassing = true;
			}
		}
	}
	if (!hasNonPassing) {
		return { valid: false, error: 'Every route of that subcategory passed; only failed or flagged tests can be rerun.', status: 409 };
	}
	return { valid: true, mode: 'subcategory', subcategoryId, routePaths: mapping.routes.map(r => r.path), rerunCount };
}

/**
 * Append the rerun result as a NEW cycle with rerunOf linkage, incrementing
 * the original route's honest rerunCount (bound-checked by the caller).
 * Pure append — the original cycle is never mutated apart from rerunCount.
 */
export function recordEdgeDynRerunCycle(session, normalized, suiteReport) {
	if (!session || typeof session !== 'object') return null;
	session.domIntelPhaseReports ??= {};
	session.domIntelPhaseReports.edgeDynamic ??= [];
	const cycle = {
		...suiteReport,
		rerunId: crypto.randomUUID(),
		rerunOf: {
			mode: normalized.mode,
			...(normalized.mode === 'finding'
				? { subcategoryId: normalized.subcategoryId, routePath: normalized.routePath, fingerprint: normalized.fingerprint }
				: { subcategoryId: normalized.subcategoryId }),
			requestedAt: new Date().toISOString(),
		},
	};
	session.domIntelPhaseReports.edgeDynamic.push(cycle);
	// Honest retry counter on the original route (bounded upstream).
	for (const prior of session.domIntelPhaseReports.edgeDynamic) {
		if (prior === cycle) continue;
		for (const sub of prior.subcategories ?? []) {
			if (sub.subcategoryId !== normalized.subcategoryId) continue;
			for (const route of sub.routes ?? []) {
				if (normalized.mode === 'finding' && route.path !== normalized.routePath) continue;
				if (prior.rerunId) continue; // only count on ORIGINAL cycles, not other reruns
				route.rerunCount = (route.rerunCount ?? 0) + 1;
			}
		}
	}
	return cycle;
}

export function createEdgeDynamicRerunRoutes({ services, env = process.env, onError, auditLog = null, authRequired = true }) {
	return app => {
		app.post('/api/sessions/:id/edge-dynamic/rerun', async (request, response) => {
			try {
				// Phase 14 P14-1 (#25128): role gate BEFORE any browser launch —
				// a denied viewer must never start an Edge process.
				if (!requireExecutionRole({
					request, response, auditLog,
					operation: 'edge-dynamic-rerun',
					resourceType: 'session', resourceId: request.params.id,
					authRequired,
				})) return;
				const session = await services.runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'No such session.' });

				const normalized = normalizeEdgeDynRerunRequest(request.body ?? {}, session);
				if (!normalized.valid) return response.status(normalized.status ?? 422).json({ error: normalized.error });
				if ((normalized.rerunCount ?? 0) >= MAX_RERUN_ATTEMPTS_PER_ROUTE) {
					return response.status(409).json({ error: `Rerun limit reached (${MAX_RERUN_ATTEMPTS_PER_ROUTE} attempts).` });
				}

				// The rerun ALWAYS executes on a REAL browser: a fresh
				// createQaBrowser (Edge branded binary when the session's
				// environmentSnapshot selected Edge, honest fallback otherwise
				// — brand facts recorded in the new cycle's runContext). The
				// original run's browser is long gone; nothing is simulated.
				let browser = null;
				let fixture = null;
				try {
					fixture = await startDynamicFixture();
					browser = await createQaBrowser({
						session,
						env,
						runId: session.id,
						allowWrites: false,
						// Run-scoped trusted origin: QASE's own fixture server.
						...(fixture ? { trustedOrigins: [fixture.url] } : {}),
					});
					// Narrow to the rerun target: a finding rerun runs ONE
					// subcategory (its route set — the fixture routes are the
					// subcategory's real scenarios, so the finding's route is
					// exercised); a subcategory rerun runs the subcategory as-is.
					// openPage contract mirrors the QA engine's: open a fresh
					// page, navigate to the fixture route URL, hand back
					// { page, log } — the runner closes the page in its finally.
					const openPage = async (url, opts = {}) => {
						const opened = await browser.openPage({}, opts);
						await browser.goto(opened.page, url, opened.log).catch(() => {});
						return opened;
					};
					const subcategoryIds = [normalized.subcategoryId];
					const suiteReport = await runEdgeDynSuite({
						session,
						openPage,
						subcategoryIds,
						browser,
						runLevelOptions: session.edgeDynRunOptions ?? null,
						fixture,
						repository: services.domSnapshotRepository ?? null,
						artifactStore: null,
						env,
						runStore: services.runs,
						signal: null
					});

					const cycle = recordEdgeDynRerunCycle(session, normalized, suiteReport);
					// Persist through the SAME queued commit path every other
					// session mutation uses (networkRuntime rerun precedent).
					await services.runs.commit(session, 'edge-dynamic-rerun', { rerunId: cycle?.rerunId, mode: normalized.mode });
					response.set('Cache-Control', 'no-store').status(200).json({
						rerun: {
							id: cycle?.rerunId,
							mode: normalized.mode,
							...(normalized.mode === 'finding' ? { findingId: `edyn-${normalized.fingerprint}`, subcategoryId: normalized.subcategoryId, routePath: normalized.routePath } : { subcategoryId: normalized.subcategoryId }),
							status: suiteReport?.status ?? 'unknown',
							findings: suiteReport?.summary?.findings ?? 0,
							summary: suiteReport?.summary ?? null,
							rerunCount: (normalized.rerunCount ?? 0) + 1
						},
						// The refreshed session lets the panel fold the rerun
						// cycle in immediately (app.js onEdgeDynamicRerun).
						session: publicSessionFor(session)
					});
				} finally {
					if (browser?.close) await browser.close().catch(() => {});
					// The rerun API OWNS this fixture — always closed here.
					if (fixture?.close) await fixture.close().catch(() => {});
				}
			} catch (error) {
				onError?.(error, request, response);
				return response.status(500).json({ error: 'The rerun failed while executing.' });
			}
		});
	};
}

/** Session shape safe for the client (no secrets, no live handles). */
function publicSessionFor(session) {
	return {
		id: session.id,
		status: session.status,
		domIntelPhaseReports: session.domIntelPhaseReports ?? null,
		edgeDynIssueStatuses: session.edgeDynIssueStatuses ?? {},
		updatedAt: session.updatedAt ?? null
	};
}
