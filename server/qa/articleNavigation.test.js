import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { navigationAdapter, navigationSnapshot } from './navigationTool.js';
import { reviewNavigationIntent } from './navigationIntent.js';

const card = 'Coastal Habitat Is More Than Sandy Beaches';
const summary = 'Preserving beaches also requires protecting biodiversity and restoring vegetation around dunes.';
const heading = 'A New Approach to Coastal Habitat';
const body = 'Coastal habitat depends on biodiversity and vegetation. Private body detail.';

async function exercise(t, cases) {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	const sourceUrl = 'https://fixture.test/news/';
	const session = { id: 'run', mode: 'qa', selectedTests: ['navigation'] };
	const selection = { runId: session.id, sourceUrl, section: 'main', checkId: 'navigation:/news/' };
	await page.route('**/*', route => {
		const path = new URL(route.request().url()).pathname;
		const item = cases.find(c => c.path === path);
		const html = path === '/news/' ? '<main>' + cases.map(({ tag = 'h2', path, teaser = summary, caption = card }, index) =>
			`<a href="${path}"><span>Story ${index} · 3 min read</span> <${tag}>${caption}</${tag}> <span>${teaser}</span></a>`
		).join('') + '</main>' : `<title>${item.title ?? heading} | Journal</title><article><h1>${item.headline ?? heading}</h1>${item.html ?? '<p>' + body + '</p>'}</article>`;
		return route.fulfill({ contentType: 'text/html', body: html });
	});
	await page.goto(sourceUrl);
	const nav = navigationAdapter({
		browser: { inScope: () => true, activate: link => link.click(), interact: fn => fn(), settle: async () => {},
			goto: (p, url) => p.goto(url) },
		request: {}, isSignInPage: async () => false, save: async (bytes, _, meta) => bytes && 'shot-' + meta.controlIndex
	});
	const navigation = await nav(selection, { page, deadline: Date.now() + 30000, signal: AbortSignal.timeout(30000) });
	const check = { id: selection.checkId, state: 'inconclusive', unit: 'navigation', navigation };
	const review = async answer => {
		const requests = [];
		const models = { reasonerModel: 'fixture', reasonerAvailable: () => true, json: async messages => {
			assert.doesNotMatch(messages[1].content, /Private body detail/);
			const batch = JSON.parse(messages[1].content);
			requests.push(...batch);
			return { matches: batch.filter(answer).map(r => r.id) };
		} };
		await reviewNavigationIntent({ session, checks: [check], models, callsLeft: 3, deadline: Date.now() + 10000, redact: x => x });
		return requests;
	};
	return { navigation, review };
}

test('extended article headlines require independent arrival evidence and an affirmative review', async t => {
	const list = 'AI code review: what it catches and what it misses';
	const { navigation, review } = await exercise(t, [
		{ path: '/news/is-coastal-habitat-safe/', caption: 'Is coastal habitat safe? The real risks',
			headline: 'Is coastal habitat safe? The real risks of erosion', title: 'Is Coastal Habitat Safe? Real Risks of Erosion' },
		{ path: '/news/ai-code-review-what-it-catches-and-what-it-misses/', caption: list, title: list,
			headline: 'AI code review: what it catches, what it misses, and when you need an engineer' },
		{ path: '/news/unrelated/', caption: list, title: list,
			headline: 'AI code review: what it catches, what it misses, and when you need an engineer' },
		{ path: '/news/is-coastal-habitat-safe/', caption: 'Is coastal habitat safe? The real dangers' }
	]);
	const batch = await review(() => false);
	assert.equal(batch.length, 2);
	assert.match(batch[0].proof, /visible article paragraph/);
	assert.match(batch[1].proof, /expands the same list/);
	assert.ok(navigation.controls.every(c => c.verdict === 'inconclusive'));
	await review(() => true);
	assert.deepEqual(navigation.controls.map(c => c.verdict), ['passed', 'passed', 'inconclusive', 'inconclusive']);
});

test('two differently formatted cards require their own topic proof and affirmative review', async t => {
	const { navigation, review } = await exercise(t, [{ path: '/essay/' }, { path: '/essay/', tag: 'span' }]);
	assert.deepEqual(navigation.controls.map(c => c.artifactId), ['shot-0', 'shot-1']);
	assert.equal(navigation.verdict, 'inconclusive');
	const batch = await review(() => false);
	assert.equal(batch.length, 2);
	for (const row of batch) {
		assert.equal(row.cardHeadline, card);
		assert.match(row.proof, /biodiversity.*vegetation/);
		assert.doesNotMatch(row.proof, /Different headlines|Topic verified/);
	}
	assert.equal(navigationSnapshot(navigation).verdict, 'inconclusive');
	await review(r => r.label.includes('Story 0'));
	assert.deepEqual(navigation.controls.map(c => c.verdict), ['passed', 'inconclusive']);
	await review(() => true);
	assert.equal(navigationSnapshot(navigation).verdict, 'passed');
	for (const c of navigation.controls) {
		assert.match(c.intent.proof, /biodiversity.*vegetation/);
		assert.match(c.intent.proof, /different headline/i);
	}
});

test('shared titles alone, hidden text, unrelated regions and conflicting titles cannot prove article arrival', async t => {
	const { navigation, review } = await exercise(t, [
		{ path: '/generic/', html: '<p>Coastal habitat and vegetation.</p>' },
		{ path: '/hidden/', html: '<p hidden>' + body + '</p>' },
		{ path: '/transparent/', html: '<p>Coastal habitat <span style="opacity:0">biodiversity and vegetation</span></p>' },
		{ path: '/related/', html: '<aside><p>' + body + '</p></aside>' },
		{ path: '/other/', html: '</article><article><p>' + body + '</p>' },
		{ path: '/conflict/', title: 'New wildlife photography' },
		{ path: '/missing/', teaser: 'Read more' }
	]);
	assert.equal(navigation.controls.length, 7);
	assert.ok(navigation.controls.every(c => c.status === 200));
	assert.deepEqual(await review(() => true), []);
	assert.ok(navigation.controls.every(c => c.verdict === 'inconclusive'));
});

test('paragraph matches preserve the existing title review when the document title already matches the card', async t => {
	const { navigation, review } = await exercise(t, [{ path: '/expanded/', title: card }]);
	assert.ok(navigation.controls[0].articleMatch);
	const [row] = await review(() => true);
	assert.equal(row.cardHeadline, undefined);
	assert.equal(row.proof, 'The card contains the destination title.');
	assert.equal(navigationSnapshot(navigation).verdict, 'passed');
});
