import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { finishedRunMs, runCompletedAtOf } from './runTiming.js';

const start = Date.UTC(2026, 11, 1, 0, 20, 59);
const completed = start + (15 * 60 + 18) * 1000;

test('a finished run lasts from start to completion, whatever happened after', () => {
	// The drytis.com run e4180926: three "hi" messages after it finished moved updatedAt by 37 minutes.
	const session = { status: 'done', runStartedAt: start, runCompletedAt: completed, updatedAt: start + 37 * 60_000 };
	assert.equal(finishedRunMs(session), (15 * 60 + 18) * 1000);
	assert.equal(runCompletedAtOf(session), completed);
});

test('the stored active duration wins when present; running runs are not "finished"', () => {
	assert.equal(finishedRunMs({ status: 'done', runStartedAt: start, runCompletedAt: completed, durationSeconds: 900 }), 900_000);
	assert.equal(finishedRunMs({ status: 'running', runStartedAt: start, runCompletedAt: completed }), undefined);
	assert.equal(finishedRunMs({ status: 'awaiting_input', runStartedAt: start }), undefined);
	assert.equal(finishedRunMs({ status: 'done', runStartedAt: start }), undefined, 'no completion time: fall back to the live timer');
	assert.equal(finishedRunMs({ status: 'done', startedAt: start, completedAt: completed }), (15 * 60 + 18) * 1000);
});

test('the header never ends a finished run at its last update', () => {
	const app = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
	assert.match(app, /const finished = finishedRunMs\(state\.session\);\s*if \(finished !== undefined\) return finished;/);
	assert.match(app, /runCompletedAtOf\(session\) \?\? session\.updatedAt/);
	assert.match(app, /timer\.endedAt = runCompletedAtOf\(state\.session\) \?\? Date\.now\(\)/);
});
