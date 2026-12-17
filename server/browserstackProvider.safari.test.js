/**
 * Tests: resolveExecution real-Safari gating (Phase 13 S2, #23581).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveExecution } from './browserstackProvider.js';
import { resetSafariRealAvailabilityCache } from './safari/realAvailability.js';

function safariEnv(overrides = {}) {
  return {
    device: 'MacBook Pro',
    browser: 'Safari',
    browserCode: 'safari',
    browserVersion: '26',
    platform: 'macos',
    executionProvider: 'environment',
    ...overrides
  };
}

test('S2: Safari WITHOUT realSafariRequested keeps today’s engine-equivalent WebKit path', async () => {
  resetSafariRealAvailabilityCache();
  const execution = await resolveExecution(safariEnv(), null);
  assert.equal(execution.mode, 'emulated');
  assert.equal(execution.executionEngine, 'webkit');
  assert.equal(execution.browserSupport.engineEquivalent, true);
});

test('S2: explicit realSafariRequested + unavailable endpoint → honest BLOCK, never silent WebKit substitution', async () => {
  resetSafariRealAvailabilityCache();
  const execution = await resolveExecution(safariEnv({ realSafariRequested: true }), null);
  assert.equal(execution.mode, 'blocked');
  assert.match(execution.reason, /REAL SAFARI UNAVAILABLE/);
  assert.match(execution.reason, /QASE_SAFARI_ENABLED|QASE_SAFARI_WEBDRIVER_URL/);
  assert.equal(execution.executionEngine, undefined, 'blocked plan carries no engine');
});

test('S2: chrome environments are untouched by the Safari gate', async () => {
  resetSafariRealAvailabilityCache();
  const chrome = await resolveExecution({
    device: 'Windows Desktop', browser: 'Chrome', browserCode: 'chrome',
    browserVersion: '151', platform: 'windows', executionProvider: 'environment'
  }, null);
  assert.equal(chrome.mode, 'emulated');
  assert.equal(chrome.executionEngine, 'chromium');
});
