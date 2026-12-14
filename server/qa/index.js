/**
 * Entry point used by agent.runTurn for QA-mode sessions.
 *
 * Owns the live-record contract the rest of the server relies on:
 *   record.running / record.controller / record.userStopRequested
 *   record.bridge.getLastFrame() for the live view
 *   record.dispose() for cleanup
 */
import { runQaEngine } from './engine.js';
import { runPlayer } from './player/engine.js';

/**
 * Which engine runs a QA session: the player (default) or the earlier adaptive
 * engine. A run keeps the engine it started with, so a resumed run never switches.
 */
export function qaEngineFor(session, env = process.env) {
	if (session.hybrid?.architecture === 'player') return 'player';
	if (session.hybrid?.architecture === 'adaptive' && Object.keys(session.hybrid.phases ?? {}).length) return 'adaptive';
	const choice = session.qaEngine ?? session.hybrid?.engineChoice;
	if (['player', 'adaptive'].includes(choice)) return choice;
	return env.QASE_QA_ENGINE === 'adaptive' ? 'adaptive' : 'player';
}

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
		if (qaEngineFor(session) === 'player') await runPlayer({ session, runStore, record, signal: controller.signal });
		else await runQaEngine({ session, runStore, record, signal: controller.signal });
	} finally {
		record.running = false;
		record.controller = undefined;
		record.bridge?.stopFrames?.();
	}
}
