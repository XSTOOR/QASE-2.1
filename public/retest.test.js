import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRetestButton } from './retest.js';

const doc = { createElement: () => ({ setAttribute() {}, removeAttribute() {} }) };

test('Retest is enabled once the run has its report, even if its status was left as running or queued', () => {
	for (const status of ['running', 'awaiting_input', 'queued']) {
		assert.equal(renderRetestButton({ id: 'r', status }, { id: 'f' }, { document: doc }).disabled, true, `${status} without a report`);
		assert.notEqual(renderRetestButton({ id: 'r', status, report: { verdict: 'fail' } }, { id: 'f' }, { document: doc }).disabled, true, `${status} with a report`);
	}
	assert.notEqual(renderRetestButton({ id: 'r', status: 'done' }, { id: 'f' }, { document: doc }).disabled, true);
});
