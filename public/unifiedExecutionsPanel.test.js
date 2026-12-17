/**
 * DAE F14 (#24694): unified executions PANEL controller tests (list, detail,
 * 501 honesty, cancel/retry wiring, SSE lifecycle). Runs under node with a
 * minimal DOM + EventSource shim (same approach as qaMatrixResultsView.test).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

class Element {
	constructor(tag) {
		this.tagName = tag.toUpperCase();
		this.children = [];
		this.attributes = {};
		this.dataset = {};
		this._text = '';
		this.hidden = false;
		this.disabled = false;
		this.type = '';
		this.title = '';
		this.href = '';
		this.className = '';
		this._listeners = new Map();
	}
	set textContent(v) { this._text = String(v); }
	get textContent() { return this._text; }
	setAttribute(name, value) { this.attributes[name] = String(value); }
	getAttribute(name) { return this.attributes[name] ?? null; }
	append(...nodes) { for (const n of nodes) this._push(n); }
	appendChild(n) { this._push(n); return n; }
	_push(n) { if (n && typeof n === 'object') { n.parentNode = this; this.children.push(n); } else this.children.push({ text: String(n) }); }
	replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
	addEventListener(type, fn) { this._listeners.set(type, fn); }
	fire(type) { this._listeners.get(type)?.({ preventDefault() {}, target: this }); }
	queryAll(predicate) {
		const out = [];
		const walk = (node) => {
			for (const child of node.children ?? []) {
				if (child.tagName) {
					if (predicate(child)) out.push(child);
					walk(child);
				}
			}
		};
		walk(this);
		return out;
	}
	text() {
		return [this._text, ...this.children.map((c) => (c.tagName ? c.text() : c.text ?? ''))].filter(s => s !== '').join(' ');
	}
}
globalThis.document = {
	createElement: tag => new Element(tag)
};

const { createUnifiedExecutionsPanel } = await import('./unifiedExecutionsView.js');

const execution = {
	id: 'uexec-1', status: 'passed', modes: ['qa'],
	targets: [{ url: 'https://a.test/', siteOrigin: 'https://a.test', status: 'passed' }],
	children: [{ mode: 'qa', runId: 'run-1', status: 'completed', engine: 'chromium', device: 'desktop', siteOrigin: 'https://a.test', durationMs: 1000 }],
	options: { browsers: ['chromium'], devices: ['desktop'] },
	consolidatedReport: null,
	durationMs: 1000,
	createdAt: '2026-12-15T10:00:00.000Z'
};

function makeApi(routes) {
	return async (path, options = {}) => {
		const handler = routes.find(r => r.path === path && (r.method ?? 'GET') === (options.method ?? 'GET'));
		if (!handler) throw Object.assign(new Error(`no route for ${path}`), { status: 404 });
		return handler.respond(options);
	};
}

test('panel: list renders rows, onExecutionsLoaded fires', async () => {
	const container = new Element('div');
	let loaded = null;
	const panel = createUnifiedExecutionsPanel({
		api: makeApi([{ path: '/executions', respond: () => ({ executions: [execution] }) }]),
		container,
		openChildRun: () => {},
		onExecutionsLoaded: rows => { loaded = rows; }
	});
	await panel.refreshList();
	assert.deepEqual(loaded, [execution]);
	assert.match(container.text(), /Unified executions/);
	assert.match(container.text(), /a\.test/);
	assert.match(container.text(), /passed/);
});

test('panel: 501 local mode → honest empty state, nothing fabricated', async () => {
	const container = new Element('div');
	const error = Object.assign(new Error('unavailable'), { status: 501 });
	const panel = createUnifiedExecutionsPanel({
		api: async () => { throw error; },
		container,
		openChildRun: () => {},
		onExecutionsLoaded: () => {}
	});
	await panel.refreshList();
	assert.match(container.text(), /Postgres run store/);
	assert.ok(!container.text().match(/a\.test/), 'no fabricated execution rows');
});

test('panel: detail loads, renders children, cancel and retry fire the api', async () => {
	const container = new Element('div');
	const calls = [];
	const routes = [
		{ path: '/executions/uexec-1', respond: () => execution },
		{ path: '/executions/uexec-1/cancel', method: 'POST', respond: () => ({ cancelled: true, execution: { ...execution, status: 'cancelled' } }) },
		{ path: '/executions/uexec-1/retry', method: 'POST', respond: () => ({ accepted: true, id: 'uexec-2' }) },
		{ path: '/executions/uexec-2', respond: () => ({ ...execution, id: 'uexec-2' }) }
	];
	const api = async (path, options = {}) => {
		calls.push(`${options.method ?? 'GET'} ${path}`);
		return makeApi(routes)(path, options);
	};
	const panel = createUnifiedExecutionsPanel({ api, container, openChildRun: () => {}, onExecutionsLoaded: () => {} });
	await panel.openDetail('uexec-1');
	assert.match(container.text(), /Unified execution/);
	assert.match(container.text(), /a\.test — passed/);
	assert.match(container.text(), /run-1|Open/);
	// Cancel + retry buttons wired to the api.
	const buttons = container.queryAll(e => e.tagName === 'BUTTON');
	const cancel = buttons.find(b => /Cancel execution/.test(b.textContent));
	const retry = buttons.find(b => /Retry as new/.test(b.textContent));
	assert.ok(cancel && retry);
	cancel.fire('click');
	await new Promise(r => setTimeout(r, 20));
	assert.ok(calls.includes('POST /executions/uexec-1/cancel'), 'cancel fired the api');
	retry.fire('click');
	await new Promise(r => setTimeout(r, 20));
	assert.ok(calls.includes('POST /executions/uexec-1/retry'), 'retry fired the api');
	// Retry result id opens the NEW parent's detail.
	assert.ok(calls.includes('GET /executions/uexec-2'), 'retry opened the new parent');
});

test('panel: SSE onmessage refreshes the open detail; stop() closes the stream', async t => {
	const container = new Element('div');
	let fetchCount = 0;
	const api = async (path, options = {}) => {
		if (path === '/executions/uexec-1' && (options.method ?? 'GET') === 'GET') {
			fetchCount++;
			return execution;
		}
		throw Object.assign(new Error('unplanned route'), { status: 404 });
	};
	const messageHandlers = [];
	class FakeEventSource {
		constructor(url) { this.url = url; this.closed = false; }
		set onmessage(fn) { messageHandlers.push(fn); }
		close() { this.closed = true; }
	}
	globalThis.EventSource = FakeEventSource;
	t.after(() => { delete globalThis.EventSource; });
	const panel = createUnifiedExecutionsPanel({ api, container, openChildRun: () => {}, onExecutionsLoaded: () => {} });
	await panel.openDetail('uexec-1');
	// Detail is pending/running? This execution is passed — but the panel
	// subscribes only when pending|running. Re-open with a running record.
	let runningFetches = 0;
	const apiRunning = async () => { runningFetches++; return { ...execution, status: 'running' }; };
	const runningPanel = createUnifiedExecutionsPanel({ api: apiRunning, container, openChildRun: () => {}, onExecutionsLoaded: () => {} });
	await runningPanel.openDetail('uexec-1');
	assert.ok(messageHandlers.length >= 1, 'SSE stream opened for the running detail');
	const stream = messageHandlers[messageHandlers.length - 1];
	const before = runningFetches;
	// An unnamed data: frame dispatches as message → refresh the detail.
	await stream({});
	await new Promise(r => setTimeout(r, 20));
	assert.ok(runningFetches > before, 'SSE frame triggered a detail refresh');
	// stop() closes the stream and forgets the open id.
	runningPanel.stop();
	// After stop, further frames refresh nothing.
	const after = runningFetches;
	await stream({});
	await new Promise(r => setTimeout(r, 20));
	assert.equal(runningFetches, after, 'frame after stop() does not refresh');
});

test('panel: 404 detail → honest not-found message', async () => {
	const container = new Element('div');
	const api = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
	const panel = createUnifiedExecutionsPanel({ api, container, openChildRun: () => {}, onExecutionsLoaded: () => {} });
	await panel.openDetail('uexec-missing');
	assert.match(container.text(), /not found/i);
});
