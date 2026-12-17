import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/**
 * #24925 (Phase 10.2): launcher run-options wiring for the Network & Runtime
 * scope. The panel logic itself is tested in networkRuntimeFindings.test.js;
 * this suite covers the launcher surface: option inputs exist, visibility
 * follows the scope checkbox, the mode gates its companion fields, collected
 * options POST with the run, and the server route admits them.
 */

const read = name => readFile(new URL(name, import.meta.url), 'utf8');

test('#24925 launcher: option inputs exist for mode, duration and thresholds', async () => {
	const html = await read('./index.html');
	for (const id of [
		'qa-network-runtime-options', 'qa-network-runtime-mode', 'qa-network-runtime-request-url',
		'qa-network-runtime-baseline', 'qa-network-runtime-duration', 'qa-network-runtime-timeout',
		'qa-network-runtime-slow-response', 'qa-network-runtime-slow-resource', 'qa-network-runtime-large-resource'
	]) {
		assert.ok(html.includes(`id="${id}"`), `input ${id} present in the launcher`);
	}
	// All six run modes are selectable (full-scan = default empty option).
	for (const mode of ['runtime-only', 'individual-request', 'api-validation', 'regression']) {
		assert.ok(html.includes(`value="${mode}"`), `mode option ${mode} selectable`);
	}
});

test('#24925 launcher: the options block follows the network-runtime scope checkbox', async () => {
	const source = await read('./app.js');
	const syncIdx = source.indexOf('const syncNetworkRuntimeVisibility = () =>');
	const syncBlock = source.slice(syncIdx, syncIdx + 2200);
	assert.ok(syncIdx > 0, 'syncNetworkRuntimeVisibility exists');
	assert.match(syncBlock, /qa-network-runtime-options/, 'the sync toggles the options block');
	assert.match(syncBlock, /nrOptions\.hidden = !on/, 'options hidden unless scope checked');
	assert.match(syncBlock, /syncNetworkRuntimeModeFields/, 'mode-field sync hooked');
	// Mode gates companion fields.
	assert.match(source, /urlWrap\.hidden = mode !== 'individual-request'/, 'request URL only in individual-request mode');
	assert.match(source, /baselineWrap\.hidden = mode !== 'regression'/, 'baseline only in regression mode');
});

test('#24925 launcher: networkRuntimeRunOptions() collects mode + clamped thresholds', async () => {
	const source = await read('./app.js');
	const fnIdx = source.indexOf('function networkRuntimeRunOptions()');
	assert.ok(fnIdx > 0, 'reader function exists');
	const fn = source.slice(fnIdx, source.indexOf('\n}', fnIdx) + 2);
	assert.match(fn, /mode/, 'mode collected');
	assert.match(fn, /baselineRunId/, 'regression baseline collected');
	assert.match(fn, /requestUrl/, 'individual-request URL collected');
	assert.match(fn, /monitoringDurationMs/, 'duration → ms');
	assert.match(fn, /requestTimeoutMs/, 'timeout → ms');
	assert.match(fn, /slowResponseMs/, 'slow response threshold');
	assert.match(fn, /slowResourceMs/, 'slow resource threshold');
	assert.match(fn, /largeResourceBytes/, 'large resource threshold → bytes');
	// Undefined when nothing is set (POST body stays lean).
	assert.match(fn, /Object\.keys\(options\)\.length \? options : undefined/, 'empty → undefined');
});

test('#24925 launcher: the options POST with the run on both paths', async () => {
	const source = await read('./app.js');
	assert.match(source, /networkRuntimeRunOptions: networkRuntimeOptions/, 'form submit collects the options');
	// Hybrid direct path.
	const createIdx = source.indexOf('async function createQaRun({');
	const createBlock = source.slice(createIdx, createIdx + 2200);
	assert.match(createBlock, /networkRuntimeRunOptions \? \{ networkRuntimeRunOptions \} : \{\}/, 'createQaRun forwards the options');
	// Matrix path.
	const submitIdx = source.indexOf("qaUi.form.onsubmit");
	const submitBlock = source.slice(submitIdx, submitIdx + 12000);
	assert.ok(submitBlock.includes('networkRuntimeRunOptions: networkRuntimeOptions'), 'matrix POST body carries the options');
});

test('#24925 server: POST /api/sessions and /api/qa-matrix-runs admit the options', async () => {
	const source = await read('../server/app.js');
	assert.match(source, /request\.body\?\.networkRuntimeRunOptions/, 'direct route reads body.networkRuntimeRunOptions');
	assert.match(source, /Network & Runtime run options must be an object/, 'honest 422 on junk shape');
	assert.match(source, /matrixRun\.networkRuntimeRunOptions \?\? undefined/, 'matrix spawn forwards options to sessions');
});

test('#24925 scope: regression and api-validation are admitted run modes', async () => {
	const { NETWORK_RUNTIME_RUN_MODES } = await import('../server/networkRuntime/scope.js');
	assert.deepEqual([...NETWORK_RUNTIME_RUN_MODES], [
		'full-scan', 'selected-categories', 'runtime-only', 'individual-request',
		'api-validation', 'regression'
	], 'all six engine modes are launchable');
});
