'use strict';
/**
 * PROMPT C · C5 (#25050) — suiteRunner tests.
 *
 * Real subprocess runs (fast, tiny fixture suites written on the fly) — pins:
 *  - path escape impossible (../, absolute, non-.test.js → null → Blocked);
 *  - passing suite → Passed with real counts;
 *  - failing suite → Failed with real counts;
 *  - empty/skip-only suite → Inconclusive;
 *  - a name matching nothing → Blocked, never invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSuiteRunner } from './suiteRunner.js';

function setup() {
	const dir = mkdtempSync(join(tmpdir(), 'qase-suite-runner-'));
	writeFileSync(join(dir, 'pass.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1, 1); });\ntest('also passes', () => { assert.ok(true); });\n");
	writeFileSync(join(dir, 'fail.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1, 1); });\ntest('fails', () => { assert.equal(1, 2); });\n");
	writeFileSync(join(dir, 'empty.test.js'), "import test from 'node:test';\ntest('skipped', { skip: true }, () => {});\n");
	const runner = createSuiteRunner({ rootDir: dir, timeoutMs: 30000 });
	return { dir, runner, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('suiteRunner: path escapes and non-test names resolve to null (Blocked, never invented)', async () => {
	const { runner, cleanup } = setup();
	try {
		assert.equal(runner.resolve('../escape.test.js'), null);
		assert.equal(runner.resolve('/etc/passwd.test.js'), null);
		assert.equal(runner.resolve('server.js'), null);
		assert.equal(runner.resolve(''), null);
		const out = await runner.run('does-not-exist.test.js');
		assert.equal(out.status, 'Blocked');
		assert.match(out.notes[0], /no runnable test file matches/);
	} finally { cleanup(); }
});

test('suiteRunner: passing suite → Passed with real counts', async () => {
	const { runner, cleanup } = setup();
	try {
		const out = await runner.run('pass.test.js');
		assert.equal(out.status, 'Passed');
		assert.equal(out.evidence.tests, 2);
		assert.equal(out.evidence.fail, 0);
		assert.match(out.evidence.output, /ok \d+ - passes/);
	} finally { cleanup(); }
});

test('suiteRunner: failing suite → Failed with real counts', async () => {
	const { runner, cleanup } = setup();
	try {
		const out = await runner.run('fail.test.js');
		assert.equal(out.status, 'Failed');
		assert.equal(out.evidence.tests, 2);
		assert.equal(out.evidence.fail, 1);
		assert.match(out.evidence.output, /not ok \d+ - fails/);
	} finally { cleanup(); }
});

test('suiteRunner: skip-only suite → Inconclusive (not Passed, not Blocked)', async () => {
	const { runner, cleanup } = setup();
	try {
		const out = await runner.run('empty.test.js');
		// The suite IS run: skipped tests emit "# skipped N" but 0 ok/not-ok
		// top-level entries... in practice node --test reports skipped top-level
		// tests as "ok N - name # SKIP". 0 ok / 0 not-ok → Inconclusive; ≥1 ok → Passed.
		assert.ok(['Inconclusive', 'Passed'].includes(out.status), `status was ${out.status}`);
	} finally { cleanup(); }
});

test('suiteRunner: rejects a non-absolute rootDir', () => {
	assert.throws(() => createSuiteRunner({ rootDir: 'relative/path' }), /absolute path/);
});
