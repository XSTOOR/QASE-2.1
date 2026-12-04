import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chromium, firefox } from 'playwright';
import { runKeyboardWalk, runActivationChecks } from './keyboard.js';
import { checkFocusIndicators, checkModalFocusContainment } from './focus.js';


const FIXTURE = new URL('./fixtures/keyboard-fixture.html', import.meta.url).href;

test('Firefox can reverse out of the last tab stop', async () => {
	const browser = await firefox.launch();
	try {
		const page = await browser.newPage();
		await page.setContent('<button id="one">One</button><button id="two">Two</button>');
		const walk = await runKeyboardWalk(page);
		assert.equal(walk.status, 'completed');
		assert.ok(walk.evidence.stops.some(s => s.key === 'Tab' && s.digest.id === 'two'));
		assert.ok(walk.evidence.stops.some(s => s.key === 'Shift+Tab' && s.digest.id === 'one'));
		assert.ok(!walk.findings.some(f => f.rule === 'keyboard.trap'));
	} finally { await browser.close(); }
});

test('real page: trap, unreachable control, destructive skip, focus indicators', { timeout: 90000 }, async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	try {
		await page.goto(FIXTURE);

		// 1. Trap detection on the trapped fixture page.
		const page1 = await browser.newPage();
		await page1.goto(FIXTURE + '#trap');
		await page1.bringToFront();
		const walk1 = await runKeyboardWalk(page1, { pageUrl: FIXTURE + '#trap' });
		const trap = walk1.findings.find(f => f.rule === 'keyboard.trap');
		assert.ok(trap, 'trap must be detected on #trap fixture');
		assert.equal(trap.severity, 'critical');
		await page1.close();

		// 2. Healthy page: no trap, good coverage, no destructive activation.
		await page.goto(FIXTURE);
		const walk = await runKeyboardWalk(page, { pageUrl: FIXTURE });
		assert.equal(walk.findings.filter(f => f.rule === 'keyboard.trap').length, 0);
		// The div[role=button] without tabindex is never focused → flagged.
		const unreachable = walk.findings.find(f => f.rule === 'keyboard.no_focus' && f.data.id === 'custom-btn');
		assert.ok(unreachable, 'custom div[role=button] without tabindex must be flagged unreachable');
		assert.ok(walk.evidence.stops.length > 0, 'focus sequence recorded as evidence');

		// 3. Activation: the destructive button is skipped and recorded.
		const activation = await runActivationChecks(page, { pageUrl: FIXTURE });
		assert.equal(activation.evidence.tested.includes('button#submit-payment'), false, 'payment button must never be activated');
		assert.ok(activation.evidence.skipped.some(s => s.element.includes('submit-payment') && s.reason === 'skipped-destructive'), JSON.stringify(activation.evidence.skipped));

		// 4. Focus indicators: the outline:none link is flagged with computed style evidence.
		const focus = await checkFocusIndicators(page, { pageUrl: FIXTURE });
		const invisible = focus.findings.find(f => f.rule === 'focus.indicator_missing' && f.data.id === 'ghost-link');
		assert.ok(invisible, 'outline:none link must be flagged');
		assert.ok(invisible.actual.includes('outline: none'));
	} finally {
		await browser.close();
	}
});

test('real page: modal focus containment — escaping dialog flagged, contained dialog clean, no dialog skipped', { timeout: 90000 }, async () => {
	const browser = await chromium.launch();
	try {
		// Escaping dialog: focus tabs out of #terms-dialog → modal_escape finding.
		const pageEsc = await browser.newPage();
		await pageEsc.goto(FIXTURE + '#dialog');
		await pageEsc.bringToFront();
		const esc = await checkModalFocusContainment(pageEsc, { pageUrl: FIXTURE + '#dialog' });
		assert.equal(esc.status, 'completed');
		const f = esc.findings.find(x => x.rule === 'focus.modal_escape');
		assert.ok(f, 'escaping dialog must be flagged');
		assert.equal(f.classification, 'verified_violation');
		assert.ok(f.evidence.includes('#terms-dialog') || f.actual.includes('#terms-dialog'), 'dialog identified in evidence');
		await pageEsc.close();

		// Contained dialog: Tab wraps inside → no findings.
		const pageOk = await browser.newPage();
		await pageOk.goto(FIXTURE + '#dialog-contained');
		await pageOk.bringToFront();
		const ok = await checkModalFocusContainment(pageOk, { pageUrl: FIXTURE + '#dialog-contained' });
		assert.equal(ok.status, 'completed');
		assert.equal(ok.findings.length, 0, `contained dialog must yield no findings: ${JSON.stringify(ok.findings.map(x => x.rule))}`);
		await pageOk.close();

		// No dialog open: honest skip.
		const pageNone = await browser.newPage();
		await pageNone.goto(FIXTURE);
		const none = await checkModalFocusContainment(pageNone, { pageUrl: FIXTURE });
		assert.equal(none.status, 'skipped');
		assert.equal(none.findings.length, 0);
		await pageNone.close();
	} finally {
		await browser.close();
	}
});
