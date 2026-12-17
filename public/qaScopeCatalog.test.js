import test from 'node:test';
import assert from 'node:assert/strict';
import { QA_SCOPE_OPTIONS, BROWSER_ONLY_SCOPE_VALUES, buildQaKickoffMessage, normalizeQaScopeSelection, normalizeNetworkRuntimeSelection, normalizeEdgeDynSelection, normalizeBackendDbSelection } from '../public/qaScopeCatalog.js';

test('catalogue groups the UI & User Experience options', () => {
	const uiux = QA_SCOPE_OPTIONS.filter(option => option.group === 'uiux').map(option => option.value);
	assert.deepEqual(uiux, ['desktop-layout', 'mobile-layout', 'ui-consistency', 'content-validation', 'browser-compatibility', 'dom-intelligence', 'dom-inspection', 'dom-snapshots', 'dom-css-layout', 'dom-accessibility', 'dom-interactions', 'dom-dynamic', 'dom-runtime', 'dom-testgen', 'dom-bug-detection', 'network-runtime', 'edge-dynamic', 'cross-page-consistency']);
	const other = QA_SCOPE_OPTIONS.filter(option => option.group === 'other').map(option => option.value);
	assert.deepEqual(other, ['forms', 'console-errors', 'navigation', 'accessibility', 'security', 'backend-db']);
});

test('buildQaKickoffMessage never emits browser-compatibility to the agent', () => {
	const message = buildQaKickoffMessage(['desktop-layout', 'browser-compatibility']);
	assert.equal(message, 'Test this website, focusing on: desktop layout and responsive behaviour across viewport widths.');
});

test('buildQaKickoffMessage never emits DOM module scopes to the agent (Phase 13.1)', () => {
	// Individual DOM module scopes are engine-side capabilities; the agent
	// kickoff only sees non-DOM instructions (and the umbrella label).
	const message = buildQaKickoffMessage(['dom-snapshots', 'dom-css-layout', 'forms']);
	assert.equal(message, 'Test this website, focusing on: forms and input validation (required fields, invalid input handling, submission feedback).');
});

test('buildQaKickoffMessage with only DOM scopes and the umbrella keeps the umbrella label', () => {
	const message = buildQaKickoffMessage(['dom-inspection', 'dom-intelligence']);
	assert.ok(message.startsWith('Test this website, focusing on: DOM Intelligence Engine'));
});

test('normalizeQaScopeSelection whitelists, de-duplicates and drops junk', () => {
	assert.deepEqual(normalizeQaScopeSelection(['forms', 'junk', 'forms']), ['forms']);
	assert.deepEqual(normalizeQaScopeSelection([]), []);
	assert.deepEqual(normalizeQaScopeSelection('forms'), undefined);
	assert.deepEqual(normalizeQaScopeSelection(null), undefined);
});

test('normalizeQaScopeSelection accepts the DOM module scope values (Phase 13.1)', () => {
	assert.deepEqual(normalizeQaScopeSelection(['dom-snapshots', 'dom-snapshots', 'junk']), ['dom-snapshots']);
	assert.deepEqual(normalizeQaScopeSelection(['dom-accessibility', 'dom-inspection']), ['dom-accessibility', 'dom-inspection']);
});

// ── UCB-08 (#24467): Backend & Database Validation selection ───────────

test('the backend-db category is selectable with exactly 4 subcategories', () => {
	const category = QA_SCOPE_OPTIONS.find(option => option.value === 'backend-db');
	assert.ok(category, 'backend-db scope value exists');
	assert.equal(category.subcategories.length, 4);
	assert.deepEqual(category.subcategories.map(sub => sub.id), ['connectivity', 'schema', 'integrity', 'persistence']);
});

test('normalizeBackendDbSelection whitelists subcategory ids', () => {
	assert.deepEqual(normalizeBackendDbSelection(['connectivity', 'junk', 'schema', 'schema']), ['connectivity', 'schema']);
	assert.equal(normalizeBackendDbSelection('nonsense'), undefined);
	assert.equal(normalizeBackendDbSelection(null), undefined);
});

test('normalizeBackendDbSelection treats all-4 as a full scan (undefined)', () => {
	assert.equal(normalizeBackendDbSelection(['connectivity', 'schema', 'integrity', 'persistence']), undefined);
});

test('buildQaKickoffMessage full sweep stays null with backend-db present (engine-side)', () => {
	const message = buildQaKickoffMessage(['forms', 'backend-db']);
	assert.ok(message.startsWith('Test this website, focusing on:'));
	assert.ok(!message.includes('backend'), 'engine-side category never reaches the agent kickoff');
});

// ── PHASE 10N (#24353): Network & Runtime Validation selection ─────────

test('the network-runtime category is selectable with exactly 21 subcategories', () => {
	const category = QA_SCOPE_OPTIONS.find(option => option.value === 'network-runtime');
	assert.ok(category, 'network-runtime scope value exists');
	assert.equal(category.friendly, 'Microsoft Edge Network & Runtime Validation');
	assert.equal(category.group, 'uiux');
	// Phase 10N completion (#24928): the 21st subcategory 'media-worker-resource'
	// (Media / Worker / Manifest Resource Validation) extends the original 20.
	assert.equal(category.subcategories.length, 21, 'exactly 21 subcategories (20 original + media-worker-resource)');
	// No duplicate subcategory ids.
	assert.equal(new Set(category.subcategories.map(sub => sub.id)).size, 21);
	// Every subcategory carries a label.
	assert.ok(category.subcategories.every(sub => typeof sub.label === 'string' && sub.label.length > 0));
});

test('normalizeNetworkRuntimeSelection whitelists subcategory ids', () => {
	assert.deepEqual(normalizeNetworkRuntimeSelection(['console-error', 'bogus', 'console-error']), ['console-error']);
	assert.deepEqual(normalizeNetworkRuntimeSelection(['websocket-monitoring', 'mixed-content']), ['websocket-monitoring', 'mixed-content']);
	// Invalid shapes → undefined (full scan / no narrowing).
	assert.equal(normalizeNetworkRuntimeSelection('garbage'), undefined);
	assert.equal(normalizeNetworkRuntimeSelection(null), undefined);
	assert.equal(normalizeNetworkRuntimeSelection([]), undefined);
	assert.equal(normalizeNetworkRuntimeSelection(undefined), undefined);
	// JSON string tolerated (pg drivers).
	assert.deepEqual(normalizeNetworkRuntimeSelection('["cors-validation"]'), ['cors-validation']);
});

test('normalizeNetworkRuntimeSelection treats all-20 as a full scan (undefined)', () => {
	const category = QA_SCOPE_OPTIONS.find(option => option.value === 'network-runtime');
	const allIds = category.subcategories.map(sub => sub.id);
	assert.equal(normalizeNetworkRuntimeSelection(allIds), undefined);
});

test('buildQaKickoffMessage full sweep is still null with network-runtime present', () => {
	const all = QA_SCOPE_OPTIONS.map(option => option.value);
	assert.equal(buildQaKickoffMessage(all), null, 'adding the category must not change full-sweep kickoff');
});

// ── PHASE 09 (#24366): Edge Dynamic DOM & Animation selection ─────────

test('the edge-dynamic category is selectable with exactly 20 subcategories', () => {
	const category = QA_SCOPE_OPTIONS.find(option => option.value === 'edge-dynamic');
	assert.ok(category, 'edge-dynamic scope value exists');
	assert.equal(category.friendly, 'Microsoft Edge Dynamic DOM & Animation Testing');
	assert.equal(category.group, 'uiux');
	assert.equal(category.subcategories.length, 20, 'exactly 20 subcategories (Phase 09 spec)');
	assert.equal(new Set(category.subcategories.map(sub => sub.id)).size, 20);
	assert.ok(category.subcategories.every(sub => typeof sub.label === 'string' && sub.label.length > 0));
});

test('normalizeEdgeDynSelection whitelists subcategory ids', () => {
	assert.deepEqual(normalizeEdgeDynSelection(['css-transitions', 'bogus', 'css-transitions']), ['css-transitions']);
	assert.deepEqual(normalizeEdgeDynSelection(['lazy-loading', 'infinite-scroll']), ['lazy-loading', 'infinite-scroll']);
	// Invalid shapes → undefined (full scan / no narrowing).
	assert.equal(normalizeEdgeDynSelection('garbage'), undefined);
	assert.equal(normalizeEdgeDynSelection(null), undefined);
	assert.equal(normalizeEdgeDynSelection([]), undefined);
	assert.equal(normalizeEdgeDynSelection(undefined), undefined);
	// JSON string tolerated (pg drivers).
	assert.deepEqual(normalizeEdgeDynSelection('["skeleton-screens"]'), ['skeleton-screens']);
});

test('normalizeEdgeDynSelection treats all-20 as a full scan (undefined)', () => {
	const category = QA_SCOPE_OPTIONS.find(option => option.value === 'edge-dynamic');
	const allIds = category.subcategories.map(sub => sub.id);
	assert.equal(normalizeEdgeDynSelection(allIds), undefined);
});

test('buildQaKickoffMessage with only network-runtime stays a plain full sweep (engine-side)', () => {
	// #24441 regression: network-runtime and edge-dynamic are engine-side
	// scope categories (they gate the engine, not the agent). A selection of
	// ONLY engine-side scopes leaves the plain URL as the kickoff — same
	// semantics as the DOM module scopes.
	assert.equal(buildQaKickoffMessage(['network-runtime']), null);
	assert.equal(buildQaKickoffMessage(['network-runtime', 'edge-dynamic']), null);
});
