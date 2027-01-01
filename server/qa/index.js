/**
 * Entry point used by agent.runTurn for QA-mode sessions.
 *
 * Owns the live-record contract the rest of the server relies on:
 *   record.running / record.controller / record.userStopRequested
 *   record.bridge.getLastFrame() for the live view
 *   record.dispose() for cleanup
 */
import { isDeviceId } from '../deviceProfiles.js';
import { runQaEngine, publicQaState as publicAdaptiveState } from './engine.js';
import { runPlayer, publicPlayerState } from './player/engine.js';
import { selectsBusinessOutcomeCase } from './player/businessOutcomeCase.js';

export { ENGINE_VERSION, isQaEngineSession } from './engine.js';

export function qaEngineFor(session, env = process.env) {
	if (selectsBusinessOutcomeCase(session.testCaseSnapshot)) return 'player';
	if (session.hybrid?.architecture === 'player') return 'player';
	if (session.hybrid?.architecture === 'adaptive' && Object.keys(session.hybrid.phases ?? {}).length) return 'adaptive';
	const choice = session.qaEngine ?? session.hybrid?.engineChoice;
	return choice === 'player' || choice === 'adaptive' ? choice : env.QASE_QA_ENGINE === 'player' ? 'player' : 'adaptive';
}

export function publicQaState(session) {
	return session.hybrid?.architecture === 'player' ? publicPlayerState(session) : publicAdaptiveState(session);
}

export function validateQaViews(value) {
	if (value == null) return [];
	if (!Array.isArray(value) || value.length > 8) throw new Error('Choose up to 8 browser and device combinations.');
	return value.map(raw => {
		const item = typeof raw === 'string' ? { size: raw } : raw;
		const engine = item?.engine ?? 'chromium';
		if (!['chromium', 'firefox', 'webkit'].includes(engine)) throw new Error('Unknown browser engine.');
		if (item?.device !== undefined && !isDeviceId(item.device)) throw new Error('Unknown device.');
		if (item?.size !== undefined && !['desktop', 'tablet', 'mobile'].includes(item.size)) throw new Error('Unknown screen size.');
		return { engine, ...(item?.device ? { device: item.device } : {}), ...(item?.size ? { size: item.size } : {}) };
	});
}

export async function runQaTurn(session, input, runStore) {
	const record = runStore.liveFor(session.id);
	if (record.running) throw new Error('This session is already running. Stop it first.');
	const controller = new AbortController();
	record.running = true;
	record.controller = controller;
	record.userStopRequested = false;
	record.dispose = () => { record.controller?.abort(); };
	try {
		if (qaEngineFor(session) === 'player') {
			return await runPlayer({ session, runStore, record, signal: controller.signal });
		}
		await runQaEngine({
			session, runStore, record, signal: controller.signal,
			// Phase 05.5: postgres-backed snapshot persistence. When the runs
			// store exposes the tenant-scoped DOM snapshot repository (serviceFactory
			// attaches it on the postgres path), the snapshot monitor persists
			// snapshot rows + diff reports there; otherwise it falls back to the
			// local runStore.commit path — behavior unchanged for local runs.
			repository: typeof runStore.domSnapshotRepository === 'function' ? runStore.domSnapshotRepository() : null,
			// DAE F5 (#24624): persistent page inventory feeding during the
			// crawl. The run-store handle exposes the tenant-scoped repository
			// when postgres persistence is wired (app.js attaches it); local
			// mode gets null and the crawl runs without inventory feeding —
			// best-effort, never a run failure.
			pageInventoryRepository: typeof runStore.pageInventoryRepository === 'function' ? runStore.pageInventoryRepository() : (runStore.pageInventoryRepository ?? null),
			// DAE Part 17 (#24689): versioned AI test plan store — the engine
			// persists every plan snapshot (initial + revisions) as immutable
			// versioned rows. Same optional-handle pattern; local mode stays
			// inert.
			planVersionRepository: typeof runStore.planVersionRepository === 'function' ? runStore.planVersionRepository() : (runStore.planVersionRepository ?? null),
			// P13-3 (#24991): the Prompt A Edge orchestration service handle.
			// app.js attaches runStore.edgeOrchestrator (services.edgeOrchestrator,
			// composed in the wiring block); absent → null and the engine's
			// orchestration cycle stays inert (Chrome/Safari runs unchanged).
			edgeOrchestrator: runStore.edgeOrchestrator ?? null,
			// Phase 11 B (#21821): cross-run duplicate detection inputs. Only
			// this session's owner's prior work is visible (multi-tenant
			// isolation preserved); failures degrade dedupe to 'new'.
			priorFindings: async () => {
				const rows = await runStore.aggregateFindings({ ownerUserId: session.ownerUserId, limit: 200 });
				return rows;
			},
			priorBugs: async () => {
				// serviceFactory attaches runStore.priorBugs (tenant-scoped,
				// read-only bug list). Absent (tests, partial harnesses) → no
				// bug matches, dedupe still works on prior findings.
				return typeof runStore.priorBugs === 'function' ? runStore.priorBugs() : [];
			},
			// Phase 12 T8: file VERIFIED DOM/a11y findings into the existing Bug
			// Tracker. The bug service rides the run-store handle (same pattern
			// as priorBugs — serviceFactory attaches runStore.fileBugs with the
			// tenant-scoped bug service). QASE_FILE_DOM_BUGS=true opts in;
			// default off = byte-identical runs.
			fileDomFindings: process.env.QASE_FILE_DOM_BUGS === 'true' && typeof runStore.fileBugs === 'function'
				? async () => runStore.fileBugs()
				: undefined,
			// UCB-10 (#24469): tenant-scoped test-case service, for stamping a
			// run's execution outcome back on the executed case (reviewed AI case
			// replay or plain testCaseId-linked run). Best-effort: absent handle →
			// runs behave exactly as before (no stamp, no failure).
			testCases: typeof runStore.testCases === 'function' ? runStore.testCases() : undefined,
			// #24925: regression-mode baseline loader for the Network & Runtime
			// engine. Owner-scoped (the same isolation priorFindings uses); a
			// missing run or a load failure → the engine records an honest
			// 'no baseline' limitation, never an invented diff.
			loadRun: async runId => {
				// Local store: peek (system-scope read); postgres store: getAny
				// (same semantics, no ambient-actor filter). Owner check happens
				// here either way, so a cross-tenant baseline can never load.
				const baseline = typeof runStore.peek === 'function'
					? await runStore.peek(String(runId).slice(0, 100))
					: (typeof runStore.getAny === 'function'
						? await runStore.getAny(String(runId).slice(0, 100)).catch(() => null)
						: null);
				return baseline && baseline.ownerUserId === session.ownerUserId ? baseline : null;
			}
		});
	} finally {
		record.running = false;
		record.controller = undefined;
		record.bridge?.stopFrames?.();
	}
}
