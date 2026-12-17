/**
 * DAE F5 (#24624): crawl-loop unit tests — priority ordering, stop
 * conditions, bounded retry, honest limitation reporting, inventory feeding.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pagePriority, createCrawlLoop, createInventoryFeeder, PRIORITY_BUCKETS } from './crawlLoop.js';

test('pagePriority scores per the Part 21 order', () => {
	assert.equal(pagePriority('/login').bucket, 'auth');
	assert.equal(pagePriority('/register').bucket, 'auth');
	assert.equal(pagePriority('/checkout').bucket, 'forms');
	assert.equal(pagePriority('/contact').bucket, 'forms');
	assert.equal(pagePriority('/').bucket, 'homepage');
	assert.equal(pagePriority('/dashboard').bucket, 'business');
	assert.equal(pagePriority('/api/health').bucket, 'api-health');
	assert.equal(pagePriority('/about/team').bucket, 'remaining');
	// Higher weight = higher priority.
	assert.ok(pagePriority('/login').weight > pagePriority('/').weight);
	assert.ok(pagePriority('/').weight > pagePriority('/about/team').weight);
});

test('PRIORITY_BUCKETS has a terminal catch-all and unique buckets', () => {
	const buckets = PRIORITY_BUCKETS.map(rule => rule.bucket);
	assert.equal(new Set(buckets).size, buckets.length);
	assert.equal(buckets[buckets.length - 1], 'remaining');
});

test('loop dequeues in priority order, not FIFO', async () => {
	const order = [];
	const loop = createCrawlLoop({
		maxPages: 20,
		deadline: Date.now() + 5000,
		audit: async url => { order.push(url); return 'ok'; },
		auditedCount: () => order.filter(u => true).length
	});
	// Enqueued in FIFO-hostile order.
	for (const url of ['https://x.test/about/team', 'https://x.test/', 'https://x.test/login', 'https://x.test/blog/post']) loop.enqueue(url);
	await loop.run();
	// /blog/post and /about/team are both 'remaining' — stable FIFO within
	// the same bucket; priority buckets themselves are respected.
	assert.deepEqual(order, ['https://x.test/login', 'https://x.test/', 'https://x.test/about/team', 'https://x.test/blog/post']);
});

test('loop exhausts the queue and reports exhausted (honest completion)', async () => {
	let audited = 0;
	const loop = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async () => { audited++; return 'ok'; },
		auditedCount: () => audited
	});
	loop.enqueue('https://x.test/a');
	loop.enqueue('https://x.test/b');
	const result = await loop.run();
	assert.equal(result.audited, 2);
	assert.equal(result.stoppedBy, 'exhausted');
	assert.equal(result.remaining, 0);
});

test('loop stops at maxPages and reports the budget stop honestly', async () => {
	let audited = 0;
	const loop = createCrawlLoop({
		maxPages: 2,
		deadline: Date.now() + 5000,
		audit: async () => { audited++; return 'ok'; },
		auditedCount: () => audited
	});
	for (const url of ['https://x.test/a', 'https://x.test/b', 'https://x.test/c', 'https://x.test/d']) loop.enqueue(url);
	const result = await loop.run();
	assert.equal(result.audited, 2);
	assert.equal(result.stoppedBy, 'maxPages');
	assert.equal(result.remaining, 2, 'unprocessed pages are counted, never silently dropped');
});

test('loop stops at the deadline and reports deadline', async () => {
	let audited = 0;
	const loop = createCrawlLoop({
		maxPages: 100,
		deadline: Date.now(),
		audit: async () => { audited++; return 'ok'; },
		auditedCount: () => audited
	});
	loop.enqueue('https://x.test/a');
	loop.enqueue('https://x.test/b');
	const result = await loop.run();
	assert.equal(result.audited, 0, 'deadline already passed before the first audit');
	assert.equal(result.stoppedBy, 'deadline');
});

test('cancellation stops the loop immediately and reports cancelled', async () => {
	let audited = 0;
	let stop = false;
	const loop = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async () => {
			await new Promise(resolve => setTimeout(resolve, 5)); // slow enough to interleave
			audited++;
			return 'ok';
		},
		stopped: () => stop,
		auditedCount: () => audited
	});
	loop.enqueue('https://x.test/a');
	loop.enqueue('https://x.test/b');
	const run = loop.run();
	setTimeout(() => { stop = true; }, 2);
	const result = await run;
	assert.equal(result.stoppedBy, 'cancelled');
});

test('retryable failures are retried ONCE, then recorded failed honestly', async () => {
	const attempts = new Map();
	const loop = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async url => {
			attempts.set(url, (attempts.get(url) ?? 0) + 1);
			return attempts.get(url) === 1 ? 'error' : 'ok'; // fails once, then passes
		},
		auditedCount: () => [...attempts.values()].filter(count => count > 1 || true).length
	});
	loop.enqueue('https://x.test/flaky');
	const result = await loop.run();
	assert.equal(attempts.get('https://x.test/flaky'), 2, 'one bounded retry');
	assert.equal(result.retried, 1);
	assert.equal(result.audited, 1);

	// A page that fails BOTH attempts records failed — never passed.
	const alwaysBad = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async () => 'error',
		auditedCount: () => 1
	});
	alwaysBad.enqueue('https://x.test/broken');
	const failedResult = await alwaysBad.run();
	assert.equal(failedResult.failed, 1);
	assert.equal(failedResult.audited, 0, 'untested page never marked audited/passed');
});

test('onDiscovery fires for discovered links and never breaks on hook errors', async () => {
	const discovered = [];
	const loop = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async () => 'ok',
		onDiscovery: url => { discovered.push(url); if (discovered.length === 1) throw new Error('hook boom'); },
		auditedCount: () => 1
	});
	loop.enqueue('https://x.test/a', { discovered: true });
	await loop.run();
	assert.deepEqual(discovered, ['https://x.test/a']);
});

test('createInventoryFeeder: no repository → null hooks (local mode honest)', () => {
	const feeder = createInventoryFeeder(null, { runId: 'r1' });
	assert.equal(feeder.onDiscovery, null);
	assert.equal(feeder.onAudited, null);
	assert.deepEqual(feeder.warnings, []);
});

test('createInventoryFeeder: feeds discovery + status best-effort, collects warnings', () => {
	const calls = [];
	const repository = {
		upsertDiscovered: async input => { if (input.url.includes('boom')) throw new Error('db down'); calls.push(['discover', input]); },
		markStatus: async input => { calls.push(['status', input]); }
	};
	const feeder = createInventoryFeeder(repository, { runId: 'run-42' });
	feeder.onDiscovery('https://x.test/login');
	feeder.onDiscovery('https://x.test/boom');
	feeder.onAudited('https://x.test/login', 'ok');
	feeder.onAudited('https://x.test/flake', 'retry');
	feeder.onAudited('https://x.test/dead', 'error');
	assert.deepEqual(calls.map(call => call[0]), ['discover', 'status', 'status', 'status']);
	assert.equal(calls[0][1].sourceRunId, 'run-42');
	assert.equal(calls[1][1].status, 'tested');
	assert.equal(calls[2][1].status, 'untested');
	assert.equal(calls[3][1].status, 'failed');
	// The rejected upsert promise is caught — give microtasks a tick.
	return new Promise(resolve => setImmediate(() => {
		assert.ok(feeder.warnings.some(warning => /db down/.test(warning)), 'failure collected honestly: ' + feeder.warnings.join(','));
		resolve();
	}));
});

test('duplicate enqueues are deduped', async () => {
	const order = [];
	const loop = createCrawlLoop({
		maxPages: 10,
		deadline: Date.now() + 5000,
		audit: async url => { order.push(url); return 'ok'; },
		auditedCount: () => order.length
	});
	loop.enqueue('https://x.test/a');
	loop.enqueue('https://x.test/a');
	await loop.run();
	assert.deepEqual(order, ['https://x.test/a']);
});
