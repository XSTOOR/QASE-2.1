/**
 * Tests: qaBrowserStatus Safari availability states (Phase 13 S2, #23581).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { qaBrowserStatus, browserExecutionEngine } from '../public/qaBrowserStatus.js';

const base = {
  fetchState: 'loaded',
  configurations: [],
  envIds: ['env-safari'],
  mode: 'hybrid'
};

function safariRow(overrides = {}) {
  return {
    envId: 'env-safari',
    browser: 'Safari',
    browserCode: 'safari',
    browserVersion: '26',
    device: 'MacBook Pro',
    os: 'macOS',
    osVersion: 'Tahoe',
    platform: 'macos',
    availability: 'AVAILABLE',
    executionType: 'browser_emulation',
    browserSupport: {
      status: 'engine_equivalent',
      reason: 'Executed on the Playwright WebKit engine — engine-equivalent to Safari.',
      engine: 'webkit',
      provider: 'local-playwright'
    },
    ...overrides
  };
}

test('S2: engine-equivalent Safari rows show the honest engine-equivalent detail', () => {
  const model = qaBrowserStatus({
    ...base,
    configurations: [safariRow()],
    config: { hybridQa: { status: 'enabled', available: true } }
  });
  assert.equal(model.state, 'ready');
  assert.match(model.title, /Safari/);
  assert.match(model.detail, /Safari engine label|browser emulation|Browser emulation|WebKit/i);
});

test('S2: real-Safari rows (realSafari) show the REAL Safari + WebDriver detail, never CDP', () => {
  const model = qaBrowserStatus({
    ...base,
    configurations: [safariRow({
      browserSupport: {
        status: 'supported',
        reason: 'REAL Safari on the remote macOS WebDriver endpoint (Safari uses WebDriver, never CDP).',
        engine: 'webkit',
        provider: 'safari-webdriver',
        realSafari: true
      }
    })],
    config: { hybridQa: { status: 'enabled', available: true } }
  });
  assert.equal(model.state, 'ready');
  assert.match(model.title, /Safari/);
  assert.match(model.detail, /REAL Safari/i);
  assert.match(model.detail, /WebDriver/);
  // The text may say "never CDP" (honest disclaimer); it must never claim a
  // CDP/DevTools session as the execution path.
  assert.doesNotMatch(model.detail, /(CDP|DevTools) (session|connection|execution)/i);
});

test('S2: unavailable real-Safari carries the endpoint reason as the blocking detail', () => {
  const model = qaBrowserStatus({
    ...base,
    configurations: [safariRow({
      availability: 'UNAVAILABLE',
      availabilityReason: 'Cannot reach the remote Safari WebDriver endpoint (ECONNREFUSED).',
      browserSupport: {
        status: 'engine_equivalent',
        reason: 'Executed on the Playwright WebKit engine.',
        engine: 'webkit',
        provider: 'local-playwright',
        realSafariRequest: true
      }
    })],
    config: { hybridQa: { status: 'enabled', available: true } }
  });
  assert.equal(model.state, 'blocked');
  assert.match(model.detail, /Cannot reach the remote Safari WebDriver endpoint/);
});

test('S2: browserExecutionEngine still maps safari rows to webkit — engine vocabulary untouched', () => {
  assert.equal(browserExecutionEngine(safariRow()), 'webkit');
  assert.equal(browserExecutionEngine(safariRow({ browserSupport: { engine: 'webkit', realSafari: true } })), 'webkit');
});

test('S2: chrome rows render exactly as before (regression guard)', () => {
  const chromeRow = {
    envId: 'env-chrome',
    browser: 'Chrome',
    browserCode: 'chrome',
    browserVersion: '151',
    device: 'Windows Desktop',
    os: 'Windows',
    osVersion: '11',
    platform: 'windows',
    availability: 'AVAILABLE',
    executionType: 'browser_emulation',
    browserSupport: { status: 'supported', engine: 'chromium', provider: 'local-playwright' }
  };
  const model = qaBrowserStatus({
    fetchState: 'loaded',
    configurations: [chromeRow],
    envIds: ['env-chrome'],
    mode: 'hybrid',
    config: { hybridQa: { status: 'enabled', available: true } }
  });
  assert.equal(model.state, 'ready');
  assert.equal(model.title, 'Chrome 151');
  assert.match(model.detail, /Browser emulation/);
});
