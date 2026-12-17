'use strict';
/**
 * PROMPT C · C6 (#25051) — Real cross-browser regression sweep results.
 *
 * Report D must show REAL Chrome/Safari/Edge suite numbers or an honest
 * 'not run'. This module (a) records sweep results as they actually happen
 * (written by the leader's verified sweep runs or by tests), and (b) serves
 * the last recorded results to the reports route via a provider function.
 *
 * Honesty rules:
 *  - results are NEVER computed or guessed here — only read back;
 *  - a missing/invalid file yields null → Report D reports 'not run';
 *  - each entry carries the exact source command + timestamp so a reader
 *    can re-run it.
 */
import * as fs from 'node:fs';
import * as pathModule from 'node:path';

const DEFAULT_PATH = '.qase/edgeInvestigationCrossBrowser.json';

function safeParse(text) {
	try { return JSON.parse(text); } catch { return null; }
}

/**
 * Record one real suite result. Idempotent per engine key.
 * @param {object} entry { engine, suite, tests, pass, fail, skipped, source, at }
 */
export function recordCrossBrowserResult(entry, { path = DEFAULT_PATH } = {}) {
	if (!entry || !['edge', 'chrome', 'safari'].includes(entry.engine)) {
		throw new TypeError('recordCrossBrowserResult: engine must be edge|chrome|safari');
	}
	const numbers = ['tests', 'pass', 'fail', 'skipped'].map(k => Number(entry[k] ?? 0));
	if (numbers.some(n => !Number.isFinite(n) || n < 0)) {
		throw new TypeError('recordCrossBrowserResult: counts must be non-negative numbers');
	}
	let current = null;
	try { current = safeParse(fs.readFileSync(path, 'utf8')); } catch { current = null; }
	if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
	current[entry.engine] = {
		suite: String(entry.suite ?? ''),
		tests: numbers[0], pass: numbers[1], fail: numbers[2], skipped: numbers[3],
		source: String(entry.source ?? ''),
		at: String(entry.at ?? new Date().toISOString()),
	};
	fs.mkdirSync(pathModule.dirname(path) || '.', { recursive: true });
	fs.writeFileSync(path, JSON.stringify(current, null, 2));
	return current;
}

/**
 * Provider for the reports route: reads the last recorded REAL results.
 * Missing/unreadable file → null (Report D: 'not run in this session').
 */
export function createCrossBrowserProvider({ path = DEFAULT_PATH } = {}) {
	return async () => {
		try {
			const parsed = safeParse(fs.readFileSync(path, 'utf8'));
			if (!parsed || typeof parsed !== 'object') return null;
			// Only pass through entries that look complete — partial/corrupt
			// entries are dropped rather than half-reported.
			const out = {};
			for (const engine of ['edge', 'chrome', 'safari']) {
				const entry = parsed[engine];
				if (entry && typeof entry === 'object' && typeof entry.tests === 'number' && typeof entry.fail === 'number') {
					out[engine] = {
						suite: entry.suite ?? null,
						tests: entry.tests, pass: entry.pass ?? null, fail: entry.fail, skipped: entry.skipped ?? null,
					};
				}
			}
			return Object.keys(out).length ? out : null;
		} catch {
			return null;
		}
	};
}

/**
 * The sweep command map: the exact commands that produce each suite's
 * numbers. Used by the leader (and recorded in entries' `source`) — the
 * provider never RUNS these (running suites on every report request would
 * be absurd); it only reads back what actually ran.
 */
export const CROSS_BROWSER_SWEEP_COMMANDS = {
	edge: 'QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true QASE_BROWSER_TESTS=1 NODE_ENV=test node --test server/qa/edgeInvestigation/ server/edgeOrchestration/ server/networkRuntime/*.edge.browser.test.js',
	chrome: 'QASE_RUN_BROWSER_TESTS=1 NODE_ENV=test node --test server/qa/xb5.matrix.test.js server/inlineScreenshot.e2e.test.js',
	safari: 'node --test server/safari/ server/sqa/ server/qa/dom/ server/qa/accessibility/',
};
