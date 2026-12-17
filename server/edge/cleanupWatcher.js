/**
 * Phase 14 P14-5 (#25132) — runtime cleanup watcher.
 *
 * Promotes the leakCheck TEST pattern (server/dom/leakCheck.browser.test.js)
 * to an opt-in RUNTIME metric: count live browser processes before/after a
 * run, report a failed-cleanup count honestly. The watcher never throws,
 * never blocks a run, and never fabricates a leak — an unmeasurable count
 * is reported as null with a reason, not as zero.
 *
 * Opt-in: QASE_CLEANUP_WATCHER=1 (off by default; zero runtime cost when
 * off — the watcher is not even constructed).
 */

export const EDGE_CLEANUP_WATCHER_VERSION = '1.0.0';

/** Live browser process count on this host (honest null when unmeasurable). */
export async function countBrowserProcesses({ exec = defaultExec, platform = process.platform } = {}) {
	try {
		if (platform === 'win32') {
			const { stdout } = await exec('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq msedge.exe']);
			const rows = String(stdout).trim().split(/\r?\n/);
			if (rows.length === 1 && /^INFO:/i.test(rows[0])) return { ok: true, total: 0, zombies: 0 };
			if (!rows.every(row => /^"msedge\.exe",/i.test(row))) throw new Error('Unexpected tasklist output');
			return { ok: true, total: rows.length, zombies: 0 };
		}
		const { stdout } = await exec('pgrep', ['-a', 'msedge']);
		// Count non-zombie entries; any brand suffices for a general count
		// but the split is reported so callers can see composition.
		const lines = String(stdout).split('\n').filter(line => line.trim() && !line.includes('<defunct>'));
		return {
			ok: true,
			total: lines.length,
			zombies: String(stdout).split('\n').filter(line => line.includes('<defunct>')).length,
		};
	} catch (error) {
		// pgrep exits 1 when nothing matched — that is a count of zero,
		// not a measurement failure.
		const message = String(error?.message ?? error);
		if (platform !== 'win32' && error?.code === 1) return { ok: true, total: 0, zombies: 0 };
		return { ok: false, total: null, zombies: null, reason: `process count unmeasurable: ${message}` };
	}
}

function defaultExec(file, args) {
	// Lazy dynamic import — works in ESM without a top-level dependency.
	return import('node:child_process').then(({ execFile }) =>
		new Promise((resolve, reject) => {
			execFile(file, args, { timeout: 5000 }, (error, stdout, stderr) => {
				if (error) { error.message = `${error.message} (status ${error.code ?? '?'})`; reject(error); return; }
				resolve({ stdout, stderr });
			});
		}));
}

/**
 * @param {object} options
 * @param {string} [options.runId]  attributed run
 * @param {object} [options.logger]  structured logger (default: no-op)
 * @param {() => Promise<{ok,total,zombies,reason?}>} [options.counter] injectable process counter
 */
export function createCleanupWatcher({ runId = 'unknown', logger = () => {}, counter = countBrowserProcesses } = {}) {
	const state = {
		enabled: true,
		runId,
		startCount: null,
		startUnmeasurable: null,
		failedCleanups: 0,
		observations: [],
	};

	async function beforeRun() {
		const before = await counter();
		state.startCount = before.ok ? before.total : null;
		state.startUnmeasurable = before.ok ? null : (before.reason ?? 'unmeasurable');
		logger({ event: 'cleanup-watcher-before', runId, count: state.startCount });
		return state.startCount;
	}

	/**
	 * After-run observation. The browser pool may legitimately retain
	 * processes (warm pool), so a leak verdict needs the caller's closed
	 * context signal: when closeCompleted=true and the live count exceeds
	 * the before-run count by more than tolerance, that is a failed cleanup.
	 */
	async function afterRun({ closeCompleted = true, tolerance = 1 } = {}) {
		const after = await counter();
		const afterCount = after.ok ? after.total : null;
		let verdict = 'unmeasurable';
		if (state.startCount !== null && afterCount !== null) {
			const delta = afterCount - state.startCount;
			if (delta > tolerance && closeCompleted) {
				verdict = 'failed-cleanup';
				state.failedCleanups += 1;
			} else if (delta > tolerance && !closeCompleted) {
				verdict = 'expected-processes-live'; // close not finished — no leak claim
			} else {
				verdict = 'clean';
			}
		}
		const observation = {
			at: new Date().toISOString(),
			runId,
			before: state.startCount,
			after: afterCount,
			reason: after.ok ? undefined : (after.reason ?? state.startUnmeasurable ?? 'unmeasurable'),
			verdict,
			closeCompleted,
		};
		state.observations.push(observation);
		logger({ event: 'cleanup-watcher-after', runId, ...observation });
		return observation;
	}

	function metrics() {
		return {
			failed_cleanup_total: state.failedCleanups,
			observations: state.observations.length,
			measurable: state.startCount !== null,
		};
	}

	return Object.freeze({ beforeRun, afterRun, metrics, state: () => ({ ...state, observations: [...state.observations] }) });
}
