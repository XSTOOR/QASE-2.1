import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { auditPage } from './page.js';
import { triage } from '../triage.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function audit(html, maxScreens = 1) {
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	try {
		await page.setContent('<!doctype html><html lang="en"><title>Text fixture</title><body style="font:16px Arial;color:black;background:white"><main><h1>Text fixture</h1>' + html + '</main></body></html>');
		const result = await auditPage(page, { url: 'https://fixture.test/', viewport: 'desktop', save: async () => 'shot', maxScreens });
		return { ...result, kinds: result.candidates.map(c => c.detector) };
	} finally { await page.close(); }
}

test('a late load event does not mislabel an early or missing largest contentful paint', async () => {
	const results = async (lcpMs, loadMs) => {
		const page = {
			viewportSize: () => ({ width: 1440, height: 900 }),
			waitForTimeout: async () => {},
			evaluate: async (_fn, input) => input?.viewportWidth
				? { issues: [], metrics: { lcpMs, loadMs, mixedContent: [] } } : 900
		};
		return (await auditPage(page, { url: 'https://fixture.test/', viewport: 'desktop', maxScreens: 1 })).candidates;
	};
	const [late] = await results(1104, 12093);
	assert.match(late.title, /load event.*12\.1\s*s/i);
	assert.equal(late.detector, 'page.late_load_event');
	assert.match(late.actual, /1104 ms.*12093 ms/);
	assert.match(late.expected, /8 s/);
	assert.equal((await results(undefined, 8100))[0].detector, 'page.late_load_event');
	const slow = await results(5100, 12100);
	assert.equal(slow.length, 1);
	assert.equal(slow[0].detector, 'page.slow_load');
	assert.match(slow[0].title, /main content.*5\.1\s*s/);
	assert.deepEqual(await results(4000, 8000), []);
});

test('tight lines and a filled badge have overlapping font rectangles but separate painted text', async () => {
	const result = await audit('<div style="font: bold 96px/.88 Arial"><span>Tools</span><br><span>can</span></div>' +
		'<p style="margin-top:80px"><span style="display:inline-block;background:cyan;font:bold 92px/.94 Arial">humans</span></p>');
	assert.ok(!result.kinds.includes('page.text_overlap'));
	assert.ok(!result.kinds.includes('page.text_overflow_box'));
	assert.match(result.visualEvidence.join(' '), /glyph/i);
});

test('real overlapping letters, clipped labels and overflowing badges still produce candidates', async () => {
	const result = await audit('<div style="position:relative;height:180px;font:bold 84px Arial"><span style="position:absolute;top:0">One</span><span style="position:absolute;top:20px">Two</span></div>' +
		'<div style="background:cyan;font:60px Arial;height:18px;width:300px">Spill</div>' +
		'<div style="margin-top:90px;white-space:nowrap;overflow:hidden;width:65px">Label that cannot fit</div>');
	for (const kind of ['text_overlap','text_overflow_box','text_clipped']) assert.ok(result.kinds.includes('page.' + kind), kind);
});

test('recheck moving text and fading contrast once the finite reveal finishes', async () => {
	const result = await audit('<style>@keyframes reveal{0%,55%{transform:translateY(-60px);color:#ccc}100%{transform:none;color:black}}</style>' +
		'<div style="font:bold 50px/60px Arial">First</div><div style="font:bold 50px/60px Arial;animation:reveal 750ms linear both">Second</div>');
	assert.ok(!result.kinds.includes('page.text_overlap'));
	assert.ok(!result.kinds.includes('page.low_contrast'));
	assert.match(result.visualEvidence.join(' '), /animation/i);
	assert.equal(result.visualGap, undefined);
});

test('poor contrast that remains after a transition is measured on screen', async () => {
	const result = await audit('<style>@keyframes fade{from{color:black}to{color:#bbb}}</style><div style="font-size:30px;animation:fade 600ms linear both">Unreadable after animation</div>');
	const issue = result.candidates.find(c => c.detector === 'page.low_contrast');
	assert.match(issue?.actual ?? '', /measured on screen/);
});

test('small text just under 4.5 retains matching browser proof even if the model disagrees', async () => {
	const result = await audit('<span style="font:bold 16px Arial;color:#1c8a4e">Ready now</span><p style="color:#767676">Readable</p>');
	const issue = result.candidates.find(c => c.detector === 'page.low_contrast');
	assert.match(issue?.actual ?? '', /Ready now.*4\.38:1/);
	assert.doesNotMatch(issue.actual, /Readable/);
	assert.ok(issue.artifactId);
	const options = { models: { jevAvailable: () => true, decide: async () => ({ g0: { noul: 0 } }) }, context: {} };
	const noShot = await triage({ candidates: [{ ...issue, artifactId: undefined }], ...options });
	assert.equal(noShot.dismissed[0]?.verification?.by, 'jev');
	const checked = await triage({ candidates: [issue], ...options });
	assert.equal(checked.findings[0]?.verification?.by, 'browser');
});

test('contrast keeps newly revealed text even when an earlier screen had a different sample', async () => {
	const result = await audit('<span style="color:#aaa">First label</span><div style="height:1100px"></div>' +
		'<span id="badge" style="opacity:0;color:#1c8a4e">Second label</span><div style="height:1000px"></div>' +
		'<script>addEventListener("scroll",()=>{if(scrollY>700)badge.style.opacity=1})</script>', 2);
	const issues = result.candidates.filter(c => c.detector === 'page.low_contrast');
	assert.equal(issues.length, 1);
	const [issue] = issues;
	const { contrastProof } = issue.data;
	assert.equal(contrastProof.length, 2);
	for (const { readings, required } of contrastProof) {
		assert.equal(required, 4.5);
		assert.equal(readings.length, 2);
		assert.ok(readings.every(reading => reading >= 1 && reading < required), issue.actual);
	}
	// Glyph antialiasing varies across platforms. Check that both labels report
	// their own measured contrast and that the revealed label keeps its sample.
	const [first, revealed] = contrastProof.map(({ readings }) => Math.max(...readings));
	assert.ok(revealed > first, issue.actual);
	assert.ok(issue.actual.includes(`"First label" ${first.toFixed(2)}:1`), issue.actual);
	assert.ok(issue.actual.includes(`"Second label" ${revealed.toFixed(2)}:1`), issue.actual);
	assert.match(result.visualEvidence.join(' '), /2 scroll positions.*Distinct targets sent for pixel checks: 2/);
});

test('a replaced contrast target needs the original label and two new readings', async t => {
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	t.after(() => page.close());
	const evaluate = page.evaluateHandle.bind(page);
	let swaps = 0;
	page.evaluateHandle = async (fn, item) => {
		const handle = await evaluate(fn, item);
		if (item?.selector === '#badge' && !swaps++) {
			await page.evaluate(() => document.querySelector('#badge').replaceWith(document.querySelector('#badge').cloneNode(true)));
		}
		return handle;
	};
	await page.setContent('<body style="background:white;font:16px Arial"><span id="badge" style="color:#aaa">Ready now</span></body>');
	const result = await auditPage(page, { url: 'https://fixture.test/', viewport: 'desktop', save: async () => 'shot', maxScreens: 1 });
	assert.equal(swaps, 2);
	assert.equal(result.visualGap, undefined);
	assert.equal(result.candidates.find(c => c.detector === 'page.low_contrast')?.data.contrastProof[0].readings.length, 2);
});

test('scroll-driven text is rechecked in view after its class and colour change', async () => {
	const result = await audit('<style>.dim{color:#bbb}#word{transition:color 300ms}</style><div style="height:650px"></div>' +
		'<span id="word" class="dim">Moving label</span><div style="height:1500px"></div>' +
		'<script>window.addEventListener("scroll",()=>{if(word.getBoundingClientRect().top<400)word.classList.remove("dim")})</script>');
	assert.ok(!result.kinds.includes('page.low_contrast'));
	// Pixel samples include antialiased edges, which vary by platform and font.
	const evidence = result.visualEvidence.join(' ');
	const ratio = Number(/Moving label” measured ([\d.]+):1 on screen after settling/.exec(evidence)?.[1]);
	assert.ok(ratio >= 4.5 && ratio <= 21, evidence);
	assert.equal(result.visualGap, undefined);
});

test('similar cards identify the actual low-contrast label even under five shared ancestors', async () => {
	const card = (text, colour) => '<section>' + '<div>'.repeat(6) + '<span style="color:' + colour + '">' + text + '</span>' + '</div>'.repeat(6) + '</section>';
	const result = await audit(card('First', 'black') + card('Second', '#bbb'));
	const issue = result.candidates.find(c => c.detector === 'page.low_contrast');
	assert.match(issue?.actual ?? '', /Second/);
	assert.match(issue.selector, /section:nth-of-type\(2\)/);
	assert.equal(result.visualGap, undefined);
});

test('unsettled text is left for review when a finite animation exceeds the wait budget', async () => {
	const result = await audit('<style>@keyframes move{from{transform:translateY(1px)}to{transform:translateY(100px)}}</style><p style="animation:move 20s linear">Still moving</p>' +
		'<div style="white-space:nowrap;overflow:hidden;width:65px">Unrelated clipped label</div>');
	assert.match(result.visualGap ?? '', /animation/i);
	assert.ok(result.kinds.includes('page.text_clipped'));
});

test('text settling follows a finite 1.75s reveal through its last frame', async () => {
	const result = await audit('<style>@keyframes reveal{from{transform:translateY(20px)}to{transform:translateY(0)}}</style>' +
		'<p style="animation:reveal 1.75s linear">Visible headline</p>');
	assert.equal(result.visualGap, undefined);
	assert.match(result.visualEvidence.join(' '), /finite animation/);
});
