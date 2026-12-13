import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { auditPage } from './page.js';
import { triage } from '../triage.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function audit(html) {
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	try {
		await page.setContent('<!doctype html><html lang="en"><title>Text fixture</title><body style="font:16px Arial;color:black;background:white"><main><h1>Text fixture</h1>' + html + '</main></body></html>');
		const result = await auditPage(page, { url: 'https://fixture.test/', viewport: 'desktop', save: async () => 'shot', maxScreens: 1 });
		return { ...result, kinds: result.candidates.map(c => c.detector) };
	} finally { await page.close(); }
}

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
