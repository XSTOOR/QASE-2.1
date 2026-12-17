/**
 * Browser-gated integration: static a11y checks over REAL Phase 3 DOM records
 * extracted from a real page (Phase 6, Ticket #21672). Run with:
 *   QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 *
 * Uses the Phase 3 extraction pipeline (extract.js collectRaw + assemble)
 * to prove the checks consume the genuine record shape — not synthetic ones.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { extractDomHierarchy } from '../../dom/extract.js';
import { checkNames } from './names.js';
import { checkImages } from './images.js';
import { checkForms } from './forms.js';
import { checkHeadings } from './headings.js';
import { checkLandmarks } from './landmarks.js';
import { checkAria } from './aria.js';
import { checkInteractive } from './interactive.js';
import { buildDomJoinIndex, joinAxNodeToDom } from './elementMap.js';

const ENV = { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>checks fixture</title>
<style>.card{cursor:pointer}</style></head><body>
<header><h1>Checkout</h1></header>
<nav aria-label="Primary"><a href="/cart">Cart</a></nav>
<main id="main">
  <h2>Payment details</h2>
  <h4>Card number</h4>
  <form>
    <label for="cc">Card number</label>
    <input id="cc" type="text" required>
    <label>Expiry</label>
    <input id="exp" type="text" aria-label="Expiry date">
    <input type="text" id="broken-lbl" aria-labelledby="nope">
    <button type="submit" class="btn primary">Submit payment</button>
    <button id="icon-btn"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""></button>
    <span role="checkbox" tabindex="0" aria-label="Save card"></span>
    <div role="navigaton">broken role</div>
    <div class="card" onclick="void 0">Clickable card without role</div>
  </form>
  <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
  <img src="chart.jpg" alt="photo_2231.jpg">
</main>
<footer><nav><a href="/terms">Terms</a></nav></footer>
</body></html>`;

let server; let url;

async function startFixture() {
  if (server) return;
  await new Promise(resolve => {
    server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FIXTURE); });
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${server.address().port}/`;
}

async function extractRecords(page) {
  const result = await extractDomHierarchy(page, { limit: 5000 });
  return result.records;
}

test('static checks against real extracted DOM records', { skip: ENV_GATE() }, async () => {
  await startFixture();
  const browser = await chromium.launch({ env: ENV });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const records = await extractRecords(page);
    assert.ok(records.length > 20, `expected a real inventory, got ${records.length}`);

    const ctx = { pageUrl: url, stepId: 's1' };

    // names: unlabeled input + broken labelledby ref from a real page
    const names = checkNames(records, ctx);
    assert.ok(names.findings.some(f => f.rule === 'names.interactive_unnamed'), 'expected unnamed interactive finding');
    assert.ok(names.findings.some(f => f.rule === 'names.aria_labelledby_broken' && f.data.missingRef === 'nope'));

    // images: decorative empty-alt NOT flagged, filename-alt flagged
    const images = checkImages(records, ctx);
    assert.equal(images.findings.filter(f => f.rule === 'images.alt_filename').length, 1, JSON.stringify(images.findings.map(f => f.title)));
    assert.equal(images.findings.filter(f => f.rule === 'images.alt_missing').length, 0, 'decorative empty alt must not be flagged');

    // forms: cc labeled via for=, exp labeled via aria-label → NOT flagged
    const forms = checkForms(records, ctx);
    const unlabeled = forms.findings.filter(f => f.rule === 'forms.field_unlabeled');
    assert.ok(unlabeled.every(f => !['#cc', '#exp'].some(sel => (f.evidence ?? '').includes(sel))), 'labeled fields must not be flagged');
    // the icon-only button with empty-alt img is caught by images check
    assert.ok(images.findings.some(f => f.rule === 'images.image_control_unnamed'));

    // headings: h2 → h4 jump flagged as best practice
    const headings = checkHeadings(records, ctx);
    assert.ok(headings.findings.some(f => f.rule === 'headings.level_jump' && f.classification === 'best_practice'));

    // landmarks: valid structure (header/nav/main/footer + labeled primary nav)
    // → no missing-main; the unlabeled footer nav is flagged best practice
    const landmarks = checkLandmarks(records, ctx);
    assert.equal(landmarks.findings.filter(f => f.rule === 'landmarks.no_main').length, 0);
    assert.ok(landmarks.findings.some(f => f.rule === 'landmarks.duplicate_ambiguous_nav'));
    assert.ok(landmarks.findings.some(f => f.rule === 'landmarks.invalid_role' && f.data.role === 'navigaton'));

    // aria: role=checkbox without aria-checked flagged
    const aria = checkAria(records, ctx);
    assert.ok(aria.findings.some(f => f.rule === 'aria.required_attribute_missing' && f.data.role === 'checkbox'));

    // interactive: pointer-cursor card without role flagged
    const interactive = checkInteractive(records, ctx);
    assert.ok(interactive.findings.some(f => f.rule === 'interactive.nonsemantic_control'));

    // element join works end-to-end on the real records: the submit button
    // has a backendDOMNodeId-free join via role+name heuristic
    const joinIndex = buildDomJoinIndex(records);
    const join = joinAxNodeToDom({ role: 'button', name: 'Submit payment' }, joinIndex);
    assert.ok(join.domRecord || join.limitation, 'join must produce a record or an honest limitation');
  } finally {
    await browser.close();
    if (server) { server.close(); server = null; }
  }
});

function ENV_GATE() {
  return process.env.QASE_RUN_BROWSER_TESTS === '1' ? false : 'set QASE_RUN_BROWSER_TESTS=1';
}
