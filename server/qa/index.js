/**
 * Entry point used by agent.runTurn for QA-mode sessions.
 *
 * Owns the live-record contract the rest of the server relies on:
 *   record.running / record.controller / record.userStopRequested
 *   record.bridge.getLastFrame() for the live view
 *   record.dispose() for cleanup
 */
import { runQaEngine } from './engine.js';

export { publicQaState, ENGINE_VERSION, isQaEngineSession } from './engine.js';

export async function runQaTurn(session, input, runStore) {
	const record = runStore.liveFor(session.id);
	if (record.running) throw new Error('This session is already running. Stop it first.');
	const controller = new AbortController();
	record.running = true;
	record.controller = controller;
	record.userStopRequested = false;
	record.dispose = () => { record.controller?.abort(); };
	try {
		await runQaEngine({
			session, runStore, record, signal: controller.signal,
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
				: undefined
		});
	} finally {
		record.running = false;
		record.controller = undefined;
		record.bridge?.stopFrames?.();
	}
}
