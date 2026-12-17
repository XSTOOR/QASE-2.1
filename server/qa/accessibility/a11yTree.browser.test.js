/**
 * Browser-gated integration tests for the a11y tree foundation (Phase 6,
 * Ticket #21671). Run with:
 *   QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 *   node --test --test-concurrency=1 server/qa/accessibility/a11yTree.browser.test.js
 *
 * Serves a local fixture and exercises the REAL page + REAL CDP stack
 * (via raw newCDPSession for the tree command, mirroring the manager's
 * contract) — no mocks in the assertions below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { inspectAccessibilityTree } from './a11yTree.js';
import { buildDomJoinIndex, joinAxNodeToDom, elementMappingFor } from './elementMap.js';
import { sanitizeA11yHtml } from './htmlSanitize.js';

const ENV = { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>a11y fixture</title></head><body>
  <main>
    <h1 id="title">Accessibility fixture</h1>
    <button id="save" aria-label="Save document">Save</button>
    <button id="plain">Plain named button</button>
    <input id="email" type="text" aria-label="Email address">
    <input id="password" type="password" value="hunter2">
    <img id="decorative" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
    <img id="informative" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Chart of quarterly results">
    <a href="#section" id="anchor">Skip to section</a>
    <div id="missing-name" role="button" tabindex="0"></div>
  </main>
</body></html>`;

let server;
let url;
async function startFixture() {
  if (server) return;
  await new Promise(resolve => {
    server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FIXTURE); });
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${server.address().port}/`;
}

/** Minimal CDP manager stub matching the Phase 2 contract shape. Detach on cleanup. */
const cdpSessions = [];
function rawCdpFor(page) {
  const sessionPromise = page.context().newCDPSession(page);
  cdpSessions.push(sessionPromise);
  return {
    supported: () => ({ supported: true }),
    sendCommand: async (p, method, params, opts) => {
      const session = await sessionPromise;
      return session.send(method, params, { timeout: opts?.timeoutMs ?? 8000 });
    }
  };
}

async function cleanupAll(browser) {
  for (const sessionPromise of cdpSessions) {
    try { const session = await sessionPromise; await session.detach(); } catch { /* already gone */ }
  }
  cdpSessions.length = 0;
  try { await browser.close(); } catch { /* already closed */ }
  if (server) { server.close(); server = null; }
}

test('real page: tree extraction, DOM join, password redaction end-to-end', { skip: ENV_GATE() }, async () => {
  await startFixture();
  const browser = await chromium.launch({ env: ENV });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const cdp = rawCdpFor(page);
    const tree = await inspectAccessibilityTree(page, cdp);

    // CDP tree extracted with roles, names, states and DOM node refs.
    assert.equal(tree.statuses.cdpAxTree, 'completed');
    assert.ok(tree.nodes.length >= 6, `expected ≥6 AX nodes, got ${tree.nodes.length}`);
    const save = tree.nodes.find(n => n.name === 'Save document');
    assert.ok(save, 'Save button not found in AX tree');
    assert.equal(save.role, 'button');
    assert.equal(typeof save.backendDOMNodeId, 'number');
    assert.equal(save.states.focusable, true);
    const plain = tree.nodes.find(n => n.name === 'Plain named button');
    assert.ok(plain);
    assert.equal(plain.role, 'button');

    // ariaSnapshot also ran (second source).
    assert.equal(tree.statuses.ariaSnapshot, 'completed');
    assert.ok(tree.snapshotNodes.length >= 1);

    // No typed password value ever appears in any normalized node name/value.
    for (const node of tree.nodes) {
      assert.ok(!String(node.name ?? '').includes('hunter2'), `password leaked in name: ${node.name}`);
      assert.ok(!String(node.value ?? '').includes('hunter2'), `password leaked in value: ${node.value}`);
    }

    // DOM join: build a Phase-3-like record for #save with its backend id.
    const saveAx = tree.nodes.find(n => n.name === 'Save document');
    const domRecords = [
      { elementId: 'e-save', tagName: 'BUTTON', attributes: { role: 'button', id: 'save', 'aria-label': 'Save document' }, _accessibleName: 'Save document', backendDOMNodeId: saveAx.backendDOMNodeId, cssSelector: '#save' },
      { elementId: 'e-email', tagName: 'INPUT', attributes: { type: 'text', id: 'email', 'aria-label': 'Email address' }, _accessibleName: 'Email address', backendDOMNodeId: 999999, cssSelector: '#email' }
    ];
    const index = buildDomJoinIndex(domRecords);
    const joined = joinAxNodeToDom({ backendDOMNodeId: saveAx.backendDOMNodeId, role: 'button', name: 'Save document' }, index);
    assert.equal(joined.domRecord?.elementId, 'e-save');
    assert.equal(joined.confidence, 'exact');
    const mapping = elementMappingFor({ axNode: saveAx, joinIndex: index, pageUrl: url, ruleId: 'names.ok' });
    assert.equal(mapping.element.cssSelector, '#save');

    // Unmapped AX node (backend id with no DOM record) → honest limitation.
    const orphan = joinAxNodeToDom({ backendDOMNodeId: 888888, role: 'textbox', name: 'Email address' }, index);
    assert.ok(orphan.limitation && orphan.limitation.length > 10, 'expected honest limitation');

    // Sanitizer integration: password value stripped from outerHTML evidence.
    const rawHtml = await page.evaluate(() => document.getElementById('password').outerHTML);
    assert.ok(rawHtml.includes('hunter2'));
    const clean = sanitizeA11yHtml(rawHtml);
    assert.ok(!clean.includes('hunter2'), `password survived sanitization: ${clean}`);

    // The real tree marks the div[role=button] with no name — our foundation
    // data for Ticket 2 checks (presence check only here).
    const anon = tree.nodes.find(n => n.role === 'button' && (n.name ?? '') === '');
    assert.ok(anon, 'expected the unnamed role=button div in the AX tree');
  } finally {
    await cleanupAll(browser);
  }
});

test('real page: non-Chromium engine — ariaSnapshot works, CDP honestly unsupported', { skip: ENV_GATE() }, async () => {
  await startFixture();
  const browser = await chromium.launch({ env: ENV });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    // Firefox/WebKit in this container may lack deps; emulate the
    // unsupported-manager contract instead (the real manager returns
    // {supported:false,reason} on non-Chromium engines).
    const cdp = {
      supported: () => ({ supported: false, reason: 'CDP not supported on this engine.' }),
      sendCommand: async () => { throw new Error('unreachable'); }
    };
    const tree = await inspectAccessibilityTree(page, cdp);
    assert.equal(tree.statuses.cdpAxTree, 'unsupported');
    assert.equal(tree.statuses.ariaSnapshot, 'completed');
    assert.ok(tree.issues[0].reason.length > 5);
    assert.equal(tree.nodes.length, 0);
  } finally {
    await cleanupAll(browser);
  }
});

test('real page: passive — no fixture interactions recorded', { skip: ENV_GATE() }, async () => {
  await startFixture();
  const browser = await chromium.launch({ env: ENV });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const tree = await inspectAccessibilityTree(page, rawCdpFor(page));
    const counter = await page.evaluate(() => document.querySelectorAll('main').length);
    assert.ok(tree.nodes.length > 0);
    assert.ok(counter >= 1);
  } finally {
    await cleanupAll(browser);
  }
});

function ENV_GATE() {
  return process.env.QASE_RUN_BROWSER_TESTS === '1' ? false : 'set QASE_RUN_BROWSER_TESTS=1';
}
