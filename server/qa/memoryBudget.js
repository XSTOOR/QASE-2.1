/**
 * Memory budget for QA runs.
 *
 * Each parallel check opens its own browser tab, and a container that runs out
 * of memory has its server killed mid-run (the run is lost, the UI shows
 * "Reconnecting"). So the default number of side-by-side checks follows the
 * memory the container actually has, and a run drops to one check at a time
 * while memory is nearly full.
 *
 * Reads the cgroup limit (v2: memory.max / memory.current, v1:
 * memory.limit_in_bytes / memory.usage_in_bytes); falls back to the machine's
 * total and free memory when there is no limit.
 */
import fs from 'node:fs';
import os from 'node:os';

const GIB = 1024 ** 3;
const CGROUP_FILES = [
	['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current'],
	['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes']
];
// Above this a cgroup v1 "limit" means "no limit" (it reports a huge page-aligned number).
const NO_LIMIT = 2 ** 60;

function readNumber(file, read) {
	try {
		const text = String(read(file)).trim();
		if (!text || text === 'max') return undefined;
		const value = Number(text);
		return Number.isFinite(value) && value > 0 && value < NO_LIMIT ? value : undefined;
	} catch { return undefined; }
}

/** { limit, used } in bytes: the container's limit when it has one, else the machine. */
export function memoryStatus({ read = file => fs.readFileSync(file, 'utf8'), totalmem = os.totalmem, freemem = os.freemem } = {}) {
	for (const [limitFile, usedFile] of CGROUP_FILES) {
		const limit = readNumber(limitFile, read);
		if (!limit) continue;
		const used = readNumber(usedFile, read);
		if (used !== undefined) return { limit, used, source: 'cgroup' };
	}
	const limit = totalmem();
	return { limit, used: limit - freemem(), source: 'os' };
}

/** Side-by-side checks the memory allows: 1 under 3 GiB, 2 under 6 GiB, else 3. */
export function defaultParallel(limitBytes) {
	if (!Number.isFinite(limitBytes) || limitBytes <= 0) return 3;
	if (limitBytes < 3 * GIB) return 1;
	if (limitBytes < 6 * GIB) return 2;
	return 3;
}

/** Share of the limit in use above which new checks run one at a time. */
export const PRESSURE_SHARE = 0.85;

/**
 * True when memory is nearly full, so the run should not open more tabs.
 * Only a container limit counts: that is where the server is killed when memory
 * runs out (Drytis). On a laptop the OS figure is not a real limit; macOS in
 * particular reports most memory as used because it keeps it as cache.
 */
export function underPressure(status = memoryStatus()) {
	return status?.source === 'cgroup' && Boolean(status.limit) && status.used / status.limit >= PRESSURE_SHARE;
}
