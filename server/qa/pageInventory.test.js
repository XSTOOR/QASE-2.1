import test from 'node:test';
import assert from 'node:assert/strict';
import {
	categorizeUrl, createInventory, exclusionReason, summarize,
	INVENTORY_STATUSES, URL_CATEGORIES, ELIGIBLE_STATUSES, DEFAULT_RULES
} from './pageInventory.js';

test('categorizes URLs into all required categories', () => {
	const cases = [
		['https://app.test/', 'homepage'],
		['https://app.test/login', 'auth'],
		['https://app.test/signup', 'registration'],
		['https://app.test/admin/users', 'admin'],
		['https://app.test/dashboard', 'dashboard'],
		['https://app.test/api/v1/users', 'api'],
		['https://app.test/contact', 'form'],
		['https://app.test/video.mp4', 'media'],
		['https://app.test/static.js', 'static'],
		['https://app.test/404', 'error'],
		['https://app.test/about', 'internal'],
		['https://other.example/page', 'external']
	];
	for (const [url, expected] of cases) {
		const { category, normalized } = categorizeUrl(url, { origin: 'https://app.test' });
		assert.equal(category, expected, url);
		assert.ok(normalized, `normalized for ${url}`);
	}
	assert.equal(URL_CATEGORIES.length, 13);
});

test('classification rules are configurable', () => {
	const rules = [{ category: 'admin', test: ({ pathname }) => pathname.startsWith('/cms') }, ...DEFAULT_RULES];
	assert.equal(categorizeUrl('https://app.test/cms/posts', { rules }).category, 'admin');
	assert.equal(categorizeUrl('https://app.test/about', { rules }).category, 'internal');
});

test('normalizeUrl reuse: hash stripped, invalid rejected, dedup normalization', () => {
	const { normalized: a } = categorizeUrl('https://app.test/page#section', { origin: 'https://app.test' });
	assert.equal(a, 'https://app.test/page');
	assert.equal(categorizeUrl('javascript:alert(1)').normalized, undefined);
	assert.equal(categorizeUrl('ftp://app.test/x').normalized, undefined);
});

test('inventory records exclusions with reasons, never silently', () => {
	const inv = createInventory({ siteOrigin: 'https://app.test' });
	const logout = inv.discover('https://app.test/logout');
	assert.equal(logout.status, 'excluded');
	assert.match(logout.exclusionReason, /destructive/);
	const pdf = inv.discover('https://app.test/report.pdf');
	assert.equal(pdf.status, 'excluded');
	assert.match(pdf.exclusionReason, /binary or asset/);
	assert.equal(exclusionReason('https://app.test/logout'), exclusionReason('https://app.test/logout')); // stable
	assert.equal(exclusionReason('https://app.test/about'), null);
});

test('status transitions follow the ladder; excluded stays excluded', () => {
	const inv = createInventory({ siteOrigin: 'https://app.test' });
	const page = inv.discover('https://app.test/pricing');
	assert.equal(page.status, 'untested');
	assert.equal(inv.mark('https://app.test/pricing', 'in_progress', { runId: 'run-1' }).status, 'in_progress');
	const done = inv.mark('https://app.test/pricing', 'tested', { http: 200, runId: 'run-1' });
	assert.equal(done.status, 'tested');
	assert.equal(done.firstTestedAt > 0, true);
	assert.equal(done.lastTestedAt >= done.firstTestedAt, true);
	assert.equal(done.lastStatusHttp, 200);
	assert.equal(done.sourceRunId, 'run-1');
	// excluded page ignores mark()
	const out = inv.discover('https://app.test/logout');
	inv.mark('https://app.test/logout', 'tested');
	assert.equal(out.status, 'excluded');
	assert.throws(() => inv.mark('https://app.test/pricing', 'bogus'), /invalid inventory status/);
});

test('duplicate marking records the canonical URL', () => {
	const inv = createInventory({ siteOrigin: 'https://app.test' });
	inv.discover('https://app.test/page');
	const dup = inv.discover('https://app.test/other');
	inv.markDuplicate('https://app.test/other', 'https://app.test/page');
	assert.equal(dup.status, 'duplicate');
	assert.match(dup.exclusionReason, /duplicate of https:\/\/app\.test\/page/);
});

test('re-discovering an existing URL updates lastSeen, never resets state', () => {
	const inv = createInventory({ siteOrigin: 'https://app.test' });
	const first = inv.discover('https://app.test/a', { discoveredBy: 'crawl' });
	inv.mark('https://app.test/a', 'tested');
	const again = inv.discover('https://app.test/a', { discoveredBy: 'sitemap' });
	assert.equal(again.status, 'tested'); // state preserved
	assert.deepEqual(again.discoveredBy, ['crawl', 'sitemap']);
	assert.ok(again.lastSeenAt >= first.discoveredAt);
});

test('summary never claims completion while eligible pages remain', () => {
	const inv = createInventory({ siteOrigin: 'https://app.test' });
	for (const p of ['/a', '/b', '/c', '/d']) inv.discover(`https://app.test${p}`);
	inv.mark('https://app.test/a', 'tested', { http: 200 });
	inv.mark('https://app.test/b', 'failed', { http: 500 });
	const summary = summarize(inv.entries());
	assert.equal(summary.discovered, 4);
	assert.equal(summary.tested, 1);
	assert.equal(summary.failed, 1);
	assert.equal(summary.untested, 3); // c, d untested + b failed counts as untested-work
	assert.equal(summary.eligible, 3);
	assert.equal(summary.complete, false);
	assert.ok(summary.coverageRatio > 0 && summary.coverageRatio < 1);
	// finish everything → complete true, but ONLY when something was actually tested
	for (const p of ['/c', '/d', '/b']) inv.mark(`https://app.test${p}`, 'tested');
	const done = summarize(inv.entries());
	assert.equal(done.complete, true);
	assert.equal(done.eligible, 0);
	// empty inventory is not "complete"
	assert.equal(summarize([]).complete, false);
});

test('ladder vocabularies are frozen and consistent', () => {
	assert.equal(INVENTORY_STATUSES.length, 8);
	for (const status of ELIGIBLE_STATUSES) assert.ok(INVENTORY_STATUSES.includes(status));
});
