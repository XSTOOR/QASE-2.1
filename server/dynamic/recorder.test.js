/**
 * Unit tests for the in-page mutation recorder (Phase 8.1).
 *
 * These validate the script string and the Node-side helpers against the
 * house in-page rules (self-contained, __qase-prefixed, no imports, honest
 * overflow) plus run the script in a minimal DOM-stub environment for the
 * pure-JS parts. The real-browser behavior is covered by the browser-gated
 * suite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MUTATION_RECORDER_SCRIPT, DEFAULT_RECORDER_CAP, buildRecorderScript, installRecorder, readRecorder, recorderState } from './recorder.js';

test('script is self-contained: no imports, no require, no fetch', () => {
	assert.ok(!/\bimport\s*\(/.test(MUTATION_RECORDER_SCRIPT), 'no dynamic import');
	assert.ok(!/\brequire\s*\(/.test(MUTATION_RECORDER_SCRIPT), 'no require');
	assert.ok(!/\bfetch\s*\(/.test(MUTATION_RECORDER_SCRIPT), 'no fetch');
});

test('script is __qase-prefixed and guarded against double install', () => {
	assert.match(MUTATION_RECORDER_SCRIPT, /window\.__qaseMutRec/);
	assert.match(MUTATION_RECORDER_SCRIPT, /already:\s*true/);
	// SF8 recorder fix: a DISCONNECTED recorder (previous cycle cleanup) is
	// dead and must be replaced; only a live one short-circuits the install.
	assert.match(MUTATION_RECORDER_SCRIPT, /if \(window\.__qaseMutRec && !window\.__qaseMutRec\.state\(\)\.disconnected\) return/);
});

test('script observes childList+attributes+characterData+subtree with old values', () => {
	assert.match(MUTATION_RECORDER_SCRIPT, /childList:\s*true/);
	assert.match(MUTATION_RECORDER_SCRIPT, /subtree:\s*true/);
	assert.match(MUTATION_RECORDER_SCRIPT, /attributes:\s*true/);
	assert.match(MUTATION_RECORDER_SCRIPT, /attributeOldValue:\s*true/);
	assert.match(MUTATION_RECORDER_SCRIPT, /characterData:\s*true/);
	assert.match(MUTATION_RECORDER_SCRIPT, /characterDataOldValue:\s*true/);
});

test('script never modifies the observed document (no appendChild/innerHTML writes, no classList.add)', () => {
	assert.ok(!/\.innerHTML\s*=/.test(MUTATION_RECORDER_SCRIPT));
	assert.ok(!/\.appendChild\s*\(/.test(MUTATION_RECORDER_SCRIPT));
	assert.ok(!/\.classList\.add\(/.test(MUTATION_RECORDER_SCRIPT));
	assert.ok(!/document\.write/.test(MUTATION_RECORDER_SCRIPT));
});

test('buildRecorderScript embeds cap and scope options', () => {
	const script = buildRecorderScript({ cap: 7, scope: '#scope-root' });
	assert.ok(script.includes('7'), 'cap embedded');
	assert.ok(script.includes('#scope-root'), 'scope embedded');
	const default_ = buildRecorderScript();
	assert.ok(default_.includes(String(DEFAULT_RECORDER_CAP)), 'default cap embedded');
	assert.doesNotMatch(default_, /__QASE_SCOPE__/, 'placeholder fully substituted');
});

test('generated script parses as a standalone program', () => {
	const script = buildRecorderScript({ cap: 10 });
	assert.doesNotThrow(() => new Function(script));
	assert.doesNotThrow(() => new Function(buildRecorderScript({ cap: 10, scope: '#x' })));
});

test('built script contains no leftover interpolation artifacts', () => {
	assert.doesNotMatch(buildRecorderScript({ cap: 10 }), /__QASE_CAP__/);
	assert.doesNotMatch(buildRecorderScript({ cap: 10, scope: '#x' }), /__QASE_SCOPE__/);
});

/** Minimal in-page environment: runs the recorder's pure functions. */
function runScriptEnv() {
	const window = {};
	// Build a minimal document stub with the pieces the recorder touches.
	const makeEl = (tag, attrs = {}) => {
		const el = {
			nodeType: 1, tagName: tag.toUpperCase(),
			attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
			classList: { length: 0, [Symbol.iterator]: function* () {} },
			_textContent: '',
			childNodes: [],
			parentNode: null,
			parentElement: null,
			getAttribute(name) { const found = this.attributes.find(a => a.name === name); return found ? found.value : null; },
		};
		Object.defineProperty(el, 'textContent', { get() { return this._textContent; } });
		return el;
	};
	// Run the recorder script body with stubs (no MutationObserver in Node:
	// the install path degrades honestly).
	const document = {
		documentElement: makeEl('html'),
		body: makeEl('body'),
		querySelector: () => null,
	};
	const location = { href: 'https://stub.test/page' };
	const MutationObserver = class {
		observe() {}
		disconnect() {}
	};
	// eval (unlike new Function) returns statement completion values, so the
	// IIFE's return object is visible. eval runs inside the function scope and
	// sees the stub parameters.
	const fn = new Function('window', 'document', 'location', 'MutationObserver', `return eval(${JSON.stringify(buildRecorderScript({ cap: 3 }))})`);
	const result = fn(window, document, location, MutationObserver);
	return { window, document, makeEl, result };
}

test('script runs in a stubbed document and installs the API', () => {
	const { window, result } = runScriptEnv();
	assert.equal(result.installed, true);
	assert.equal(result.already, false);
	assert.ok(window.__qaseMutRec, 'API installed on window');
	assert.equal(typeof window.__qaseMutRec.read, 'function');
	assert.equal(typeof window.__qaseMutRec.disconnect, 'function');
	// state() reports honestly; with a real stub body the observer is live
	const state = window.__qaseMutRec.state();
	assert.equal(state.disconnected, false, 'stub body root → observer installed');
	assert.ok(state.documentKey, 'documentKey stamped');
});

test('script records mutations, batches, and honest overflow via the injected handler', () => {
	// Run the script with a captured MutationObserver class so we can push mutations through.
	const captured = [];
	const MutationObserver = class {
		constructor(cb) { this.cb = cb; }
		observe() {}
		disconnect() {}
		_trigger(mutations) { this.cb(mutations); }
	};
	const window = {};
	const document = {
		documentElement: { nodeType: 1, tagName: 'HTML', attributes: [], classList: [] },
		body: { nodeType: 1, tagName: 'BODY', attributes: [], classList: [], textContent: '' },
		querySelector: () => null,
	};
	const location = { href: 'https://stub.test/overflow' };
	const fn = new Function('window', 'document', 'location', 'MutationObserver', buildRecorderScript({ cap: 2 }));
	fn(window, document, location, MutationObserver);

	const el = { nodeType: 1, tagName: 'DIV', attributes: [], classList: [], textContent: 'x', parentNode: document.body, parentElement: document.body, getAttribute: () => null };
	const mutations = [
		{ type: 'childList', target: document.body, addedNodes: [el], removedNodes: [], previousSibling: null, nextSibling: null },
		{ type: 'childList', target: document.body, addedNodes: [el], removedNodes: [], previousSibling: null, nextSibling: null },
		{ type: 'childList', target: document.body, addedNodes: [el], removedNodes: [], previousSibling: null, nextSibling: null },
	];
	// capture the observer instance the script created (only one exists).
	const instances = [];
	const MO2 = class { constructor(cb) { this.cb = cb; instances.push(this); } observe() {} disconnect() {} trigger(mutations) { this.cb(mutations); } };
	const window2 = {};
	const fn2 = new Function('window', 'document', 'location', 'MutationObserver', `return eval(${JSON.stringify(buildRecorderScript({ cap: 2 }))})`);
	fn2(window2, document, location, MO2);
	instances[0].trigger(mutations);
	const out = window2.__qaseMutRec.read();
	assert.equal(out.records.length, 2, 'ring buffer cap enforced');
	assert.equal(out.dropped, 1, 'overflow counted honestly');
	assert.equal(out.batches, 1, 'one batch');
	assert.ok(out.records[0].documentKey, 'records carry documentKey');
});

test('Node-side helpers exist and are pure pass-throughs', async () => {
	assert.equal(typeof installRecorder, 'function');
	assert.equal(typeof readRecorder, 'function');
	assert.equal(typeof recorderState, 'function');
	// The script string must never reference Node-only globals.
	assert.ok(!MUTATION_RECORDER_SCRIPT.includes('process.'));
	assert.ok(!MUTATION_RECORDER_SCRIPT.includes('require'));
});
