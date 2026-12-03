import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCrossBrowser } from './crossBrowserView.js';

test('no grid until two browsers have results', () => {
	assert.equal(renderCrossBrowser({ browsers: [{ id: 'a', ran: true }], rows: [{ id: 'x', cells: {} }], summary: { browsersRun: 1 } }, { document: {} }), undefined);
	assert.equal(renderCrossBrowser(undefined, { document: {} }), undefined);
});
