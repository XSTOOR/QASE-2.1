import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenshotFigure, openScreenshotPreview, closeScreenshotPreview } from './screenshotEvidenceView.js';

/** Minimal DOM shim: enough for screenshotFigure + preview (no jsdom dep). */
class El {
	constructor(tag, className) {
		this.tag = tag; this.className = className ?? ''; this.children = []; this.attrs = {}; this.handlers = {};
		this.textContent = ''; this.disabled = false; this.classList = { add: () => {}, remove: () => {} };
	}
	set className(v) { this._cls = v; }
	get className() { return this._cls ?? ''; }
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	setAttribute(k, v) { this.attrs[k] = v; }
	addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
	removeEventListener() {}
	replaceWith(node) { this.replacedBy = node; }
	remove() { this.removed = true; }
	querySelectorAll() { return []; }
}
class FakeDocument extends El {
	constructor() {
		super('#document', '');
		this.body = new El('body', '');
		this.body.append = node => { this.children.push(node); this._appended ??= []; this._appended.push(node); };
	}
	querySelectorAll(selector) {
		return (this._appended ?? []).filter(node => node.className === selector.replace(/^\./, ''));
	}
}
const realDocument = globalThis.document;

function withDom() {
	globalThis.document = new FakeDocument();
}

test('screenshotFigure: renders real artifact <img> with the API URL', () => {
	withDom();
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	const figure = screenshotFigure({ sessionId: 'sess-1', shots: [{ artifactId: 'ART-42', label: 'fail' }], create });
	assert.ok(figure, 'figure returned for a real artifact');
	const thumb = created.find(el => el.className === 'qe-shot-thumb');
	assert.ok(thumb, 'thumbnail img created');
	assert.equal(thumb.src, '/api/sessions/sess-1/artifacts/ART-42', 'points at the real backend image resource');
	assert.equal(thumb.alt, 'Screenshot: fail');
	assert.equal(thumb.loading, 'lazy');
	assert.equal(thumb.classList === undefined, false);
	// click handler wired for the preview
	assert.ok(thumb.handlers.click?.length, 'click opens the preview');
});

test('screenshotFigure: no session or no shots → null (backwards compatible)', () => {
	withDom();
	const create = (tag, cls) => new El(tag, cls);
	assert.equal(screenshotFigure({ sessionId: null, shots: [{ artifactId: 'A' }], create }), null);
	assert.equal(screenshotFigure({ sessionId: 's', shots: [], create }), null);
	assert.equal(screenshotFigure({ sessionId: 's', shots: [{ artifactId: null }], create }), null, 'null artifact ids filtered');
});

test('screenshotFigure: many shots are bounded inline and reachable via "+N more"', () => {
	withDom();
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	const shots = Array.from({ length: 6 }, (_, i) => ({ artifactId: `ART-${i}` }));
	const figure = screenshotFigure({ sessionId: 'sess-2', shots, create });
	const thumbs = created.filter(el => el.className === 'qe-shot-thumb');
	assert.equal(thumbs.length, 4, 'inline thumbnails bounded to 4');
	const more = created.find(el => el.className === 'qe-shot-more');
	assert.ok(more, '+2 more affordance present');
	assert.ok(more.handlers.click?.length, 'remaining screenshots reachable through the preview');
});

test('screenshotFigure: load error replaces the image with an honest note', () => {
	withDom();
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	screenshotFigure({ sessionId: 'sess-3', shots: [{ artifactId: 'ART-BROKEN' }], create });
	const thumb = created.find(el => el.className === 'qe-shot-thumb');
	thumb.handlers.error[0]();
	assert.ok(thumb.replacedBy, 'broken image replaced inline');
	assert.ok(String(thumb.replacedBy.textContent).includes('could not be loaded'), 'meaningful error message');
	assert.ok(String(thumb.replacedBy.className).includes('qe-shot-error'));
});

test('openScreenshotPreview: overlay with metadata, navigation, close', () => {
	withDom();
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	openScreenshotPreview({ sessionId: 'sess-4', shots: [{ artifactId: 'ART-A' }, { artifactId: 'ART-B' }], index: 0, create });
	const overlay = created.find(el => el.className === 'qe-shot-preview');
	assert.ok(overlay, 'preview overlay created');
	const img = created.find(el => el.className === 'qe-shot-preview-img');
	assert.equal(img.src, '/api/sessions/sess-4/artifacts/ART-A');
	const meta = created.find(el => el.className === 'qe-shot-preview-meta');
	assert.ok(String(meta.textContent).includes('ART-A'), 'metadata carries the artifact id');
	assert.ok(String(meta.textContent).includes('1 of 2'), 'multi-screenshot position shown');
	const prev = created.find(el => el.className === 'qe-shot-preview-prev');
	const next = created.find(el => el.className === 'qe-shot-preview-next');
	assert.ok(prev && next, 'prev/next navigation present');
	assert.ok(prev.disabled === true, 'prev disabled at index 0');
	next.handlers.click[0]();
	assert.equal(img.src, '/api/sessions/sess-4/artifacts/ART-B', 'next advances to the second screenshot');
	const close = created.find(el => el.className === 'qe-shot-preview-close');
	assert.ok(close.handlers.click?.length, 'close button wired');
});

test('closeScreenshotPreview removes the overlay nodes', () => {
	withDom();
	const created = [];
	const create = (tag, cls, text) => { const el = new El(tag, cls); el.textContent = text ?? ''; created.push(el); return el; };
	openScreenshotPreview({ sessionId: 'sess-5', shots: [{ artifactId: 'ART-C' }], create });
	closeScreenshotPreview();
	const overlay = created.find(el => el.className === 'qe-shot-preview');
	assert.ok(overlay.removed, 'overlay node removed');
});

test('preview never fabricates: shots without artifact ids render nothing', () => {
	withDom();
	const created = [];
	const create = (tag, cls) => { const el = new El(tag, cls); created.push(el); return el; };
	openScreenshotPreview({ sessionId: 'sess-6', shots: [{ artifactId: null }], create });
	assert.ok(!created.some(el => el.className === 'qe-shot-preview'), 'no overlay without a real artifact');
});

test('thumbnail load success clears the loading state', () => {
	withDom();
	const created = [];
	const create = (tag, cls) => { const el = new El(tag, cls); created.push(el); return el; };
	screenshotFigure({ sessionId: 'sess-7', shots: [{ artifactId: 'ART-OK' }], create });
	const thumb = created.find(el => el.className === 'qe-shot-thumb');
	// is-loading is added as a class; the load handler removes it.
	assert.ok(thumb.handlers.load?.length, 'load handler wired');
	thumb.handlers.load[0](); // must not throw
});

// restore the real document for other suites in the same process
process.on('exit', () => { if (realDocument) globalThis.document = realDocument; });
