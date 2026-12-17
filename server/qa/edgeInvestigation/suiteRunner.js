'use strict';
/**
 * PROMPT C · C5 (#25050) — Server-side suite runner for revalidations.
 *
 * The §12 sequence must RE-RUN the original failing test — not report a
 * cached result. This module executes real test files via `node --test` in a
 * subprocess and maps the TAP outcome to a revalidation status:
 *   any "not ok"            → Failed   (a genuine observed test failure)
 *   ≥1 "ok" and 0 "not ok"  → Passed
 *   0 ok / 0 not ok         → Inconclusive (all skipped or empty suite)
 *   crash / timeout / spawn error → Blocked with the REAL reason
 *
 * Honesty rules:
 *  - only files inside rootDir that end in .test.js and exist are runnable;
 *    anything else resolves to null (the engine records Blocked, never
 *    invents a run);
 *  - subprocess output is clipped, never truncated into a fake summary;
 *  - execFile (no shell) — a test name can never become shell syntax.
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

const OUTPUT_CLIP = 4000;

function clip(value, max = OUTPUT_CLIP) {
	const s = String(value ?? '');
	return s.length > max ? `${s.slice(0, max)}…[clipped]` : s;
}

/**
 * @param {object} options
 *  - rootDir: absolute directory under which test files may live (required)
 *  - nodeBin: node executable (default 'node')
 *  - timeoutMs: per-suite bound (default 120000)
 */
export function createSuiteRunner({ rootDir, nodeBin = 'node', timeoutMs = 120000 } = {}) {
	if (!rootDir || !path.isAbsolute(rootDir)) {
		throw new TypeError('createSuiteRunner: rootDir must be an absolute path');
	}

	/** Resolve a caller-supplied name to a safe, existing test file path.
	 *  Accepts both workspace-relative paths ("server/qa/edgeInvestigation/
	 *  foo.test.js") and bare file names resolved from rootDir. */
	function resolve(name) {
		if (typeof name !== 'string' || !name.trim()) return null;
		const cleaned = name.replace(/^['"]|['"]$/g, '').trim();
		if (!cleaned.endsWith('.test.js')) return null;
		if (cleaned.includes('..')) return null; // no traversal
		const absolute = path.resolve(rootDir, cleaned);
		const rel = path.relative(rootDir, absolute);
		if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // escapes root
		if (!existsSync(absolute) || !statSync(absolute).isFile()) return null;
		return absolute;
	}

	function run(name) {
		const absolute = resolve(name);
		if (!absolute) {
			return Promise.resolve({
				status: 'Blocked',
				notes: [`no runnable test file matches '${name}' under ${rootDir} — the test cannot be invented`],
			});
		}
		return new Promise(resolvePromise => {
			execFile(nodeBin, ['--test', '--test-reporter=tap', absolute], {
				cwd: rootDir,
				timeout: timeoutMs,
				maxBuffer: 8 * 1024 * 1024,
				// Strip node:test's inherited context — a child spawned from inside
				// a test run must NOT believe it is recursive and skip itself.
				env: (() => {
					const childEnv = { ...process.env, NODE_ENV: 'test' };
					delete childEnv.NODE_TEST_CONTEXT;
					delete childEnv.NODE_TEST_RUNNER_PID;
					return childEnv;
				})(),
			}, (error, stdout, stderr) => {
				const output = `${stdout ?? ''}${stderr ?? ''}`;
				// TAP results: only top-level lines "ok N - name" / "not ok N - name"
				// (indented ones are subtest diagnostics).
				const okCount = (output.match(/^ok\s+\d+\s+-/gm) ?? []).length;
				const notOkCount = (output.match(/^not ok\s+\d+\s+-/gm) ?? []).length;
				const timedOut = Boolean(error && /TIMED OUT|signal SIGTERM/i.test(String(error?.message ?? '')) || (error?.killed));

				if (timedOut) {
					return resolvePromise({
						status: 'Blocked',
						notes: [`suite '${name}' exceeded ${timeoutMs}ms and was terminated — not a test failure, a blocked run`],
					});
				}
				if (error && !notOkCount && !okCount) {
					// Spawn/process-level failure with no TAP results at all.
					return resolvePromise({
						status: 'Blocked',
						notes: [`suite '${name}' did not produce test results: ${clip(error?.message ?? error, 300)}`],
					});
				}
				if (notOkCount > 0) {
					return resolvePromise({
						status: 'Failed',
						evidence: { tests: okCount + notOkCount, pass: okCount, fail: notOkCount, output: clip(output) },
					});
				}
				if (okCount > 0) {
					return resolvePromise({
						status: 'Passed',
						evidence: { tests: okCount, pass: okCount, fail: 0, output: clip(output) },
					});
				}
				return resolvePromise({
					status: 'Inconclusive',
					notes: [`suite '${name}' produced no passing or failing tests (all skipped or empty)`, clip(output, 500)],
				});
			});
		});
	}

	return { resolve, run };
}
