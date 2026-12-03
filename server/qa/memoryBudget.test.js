import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryStatus, defaultParallel, underPressure } from './memoryBudget.js';
import { engineOptions } from './engine.js';

const GIB = 1024 ** 3;
const files = map => file => { if (!(file in map)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return map[file]; };

test('reads the cgroup v2 limit and usage', () => {
	const status = memoryStatus({ read: files({ '/sys/fs/cgroup/memory.max': `${4 * GIB}\n`, '/sys/fs/cgroup/memory.current': `${3 * GIB}\n` }) });
	assert.deepEqual(status, { limit: 4 * GIB, used: 3 * GIB, source: 'cgroup' });
});

test('reads cgroup v1, and treats "max" or a huge v1 number as no limit', () => {
	assert.equal(memoryStatus({ read: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(2 * GIB), '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(GIB) }) }).limit, 2 * GIB);
	const os = { totalmem: () => 16 * GIB, freemem: () => 10 * GIB };
	assert.deepEqual(memoryStatus({ read: files({ '/sys/fs/cgroup/memory.max': 'max\n', '/sys/fs/cgroup/memory.current': '1' }), ...os }), { limit: 16 * GIB, used: 6 * GIB, source: 'os' });
	assert.equal(memoryStatus({ read: files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712', '/sys/fs/cgroup/memory/memory.usage_in_bytes': '1' }), ...os }).source, 'os');
});

test('side-by-side checks follow the memory: 1 under 3 GiB, 2 under 6 GiB, else 3', () => {
	assert.equal(defaultParallel(2 * GIB), 1);
	assert.equal(defaultParallel(4 * GIB), 2);
	assert.equal(defaultParallel(8 * GIB), 3);
	assert.equal(defaultParallel(undefined), 3);
});

test('pressure starts at 85% of a container limit', () => {
	assert.equal(underPressure({ limit: 4 * GIB, used: 3.3 * GIB, source: 'cgroup' }), false);
	assert.equal(underPressure({ limit: 4 * GIB, used: 3.5 * GIB, source: 'cgroup' }), true);
	assert.equal(underPressure(undefined), false);
});

test('a laptop without a container limit is never "nearly full" (macOS reports cache as used)', () => {
	assert.equal(underPressure({ limit: 16 * GIB, used: 15.5 * GIB, source: 'os' }), false);
});

test('QASE_QA_PARALLEL still wins over the memory default; the guard can be switched off', () => {
	assert.equal(engineOptions({ QASE_QA_PARALLEL: '5' }).parallel, 5);
	assert.equal(engineOptions({}).parallel, defaultParallel(memoryStatus().limit));
	assert.equal(engineOptions({}).memoryGuard, true);
	assert.equal(engineOptions({ QASE_QA_MEMORY_GUARD: 'false' }).memoryGuard, false);
});
