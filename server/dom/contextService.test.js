/**
 * DOMContextService unit tests (Phase 04 A, #22498).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	createDomContextService, CONTEXT_KIND, CONTEXT_STATUS, MAIN_FRAME_ID,
} from './contextService.js';

test('MAIN_FRAME_ID keeps the Phase 03 compatibility value', () => {
	assert.equal(MAIN_FRAME_ID, 'main');
});

test('page context registers once and is the tree root', () => {
	const service = createDomContextService({ pageUrl: 'https://example.com/' });
	const page1 = service.registerPage({ pageUrl: 'https://example.com/' });
	const page2 = service.registerPage({ pageUrl: 'https://example.com/' });
	assert.equal(page1, page2);
	const tree = service.tree();
	assert.equal(tree.length, 1);
	assert.equal(tree[0].contextId, page1);
	assert.equal(tree[0].kind, CONTEXT_KIND.PAGE);
	assert.strictEqual(service.get(page1).parentContextId, null);
	assert.equal(tree[0].status, CONTEXT_STATUS.PENDING);
});

test('frame and shadow contexts nest under the page context with distinct ids', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page, frameUrl: 'https://example.com/embed' });
	const shadowCtx = service.registerShadow({ hostId: 'sh1', hostSelector: '#host', parentContextId: page });
	assert.match(frameCtx, /^ctx-frame-1$/);
	assert.match(shadowCtx, /^ctx-shadow-1$/);
	assert.notEqual(frameCtx, shadowCtx);
	const tree = service.tree();
	assert.equal(tree[0].children.length, 2);
	const kinds = tree[0].children.map(c => c.kind).sort();
	assert.deepEqual(kinds, ['frame', 'shadow']);
});

test('registerFrame is idempotent per frameId and never duplicates contexts', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const a = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	const b = service.registerFrame({ frameId: 'pw:1', parentContextId: page, frameUrl: 'https://example.com/x' });
	assert.equal(a, b);
	assert.equal(service.list().filter(c => c.kind === 'frame').length, 1);
	assert.equal(service.getByFrameId('pw:1').contextId, a);
});

test('registerShadow is idempotent per hostId', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const a = service.registerShadow({ hostId: 'sh1', parentContextId: page });
	const b = service.registerShadow({ hostId: 'sh1', hostSelector: '#host', parentContextId: page });
	assert.equal(a, b);
	assert.ok(service.getByHostId('sh1'));
});

test('10-status lifecycle: legal transitions apply', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.PENDING);
	const init = service.setStatus(frameCtx, CONTEXT_STATUS.INITIALIZING);
	assert.equal(init.ok, true);
	assert.ok(service.setStatus(frameCtx, CONTEXT_STATUS.IN_PROGRESS).ok);
	assert.ok(service.completeContext(frameCtx, { elementCount: 5 }).ok);
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.COMPLETED);
	assert.equal(service.get(frameCtx).elementCount, 5);
});

test('illegal transitions are rejected and the status stays unchanged', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	service.setStatus(frameCtx, CONTEXT_STATUS.IN_PROGRESS);
	const result = service.setStatus(frameCtx, CONTEXT_STATUS.INITIALIZING);
	assert.equal(result.ok, false);
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.IN_PROGRESS);
	// Terminal status cannot move to a different status
	service.completeContext(frameCtx, {});
	const after = service.setStatus(frameCtx, CONTEXT_STATUS.IN_PROGRESS);
	assert.equal(after.ok, false);
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.COMPLETED);
});

test('markRestricted records the restriction without bypassing and statuses reflect it', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const closedCtx = service.registerShadow({ hostId: 'sh9', hostSelector: 'x-widget', parentContextId: page });
	const result = service.markUnsupported(closedCtx, 'Closed shadow root.');
	assert.equal(result.ok, true);
	assert.equal(service.get(closedCtx).status, CONTEXT_STATUS.UNSUPPORTED);
	assert.ok(service.get(closedCtx).errors.some(e => e.category === 'unsupported'));
	// counts() reflects the 10-status vocabulary
	assert.equal(service.counts()[CONTEXT_STATUS.UNSUPPORTED], 1);
});

test('removeContext detaches live contexts and records the removal; page cannot be removed', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	const removed = service.removeContext(frameCtx, { reason: 'frame detached during inspection' });
	assert.equal(removed.ok, true);
	assert.equal(removed.detachedStatus, CONTEXT_STATUS.DETACHED);
	assert.equal(service.get(frameCtx), null);
	const pageRemoval = service.removeContext(page);
	assert.equal(pageRemoval.ok, false);
});

test('advanceGeneration invalidates every live non-page context and bumps the generation', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const f1 = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	const f2 = service.registerFrame({ frameId: 'pw:2', parentContextId: page });
	service.setStatus(f1, CONTEXT_STATUS.IN_PROGRESS);
	const result = service.advanceGeneration('document navigation');
	assert.equal(result.generation, 1);
	assert.deepEqual(result.invalidated, [f1, f2]);
	assert.equal(service.get(f1).status, CONTEXT_STATUS.DETACHED);
	assert.equal(service.get(f2).status, CONTEXT_STATUS.DETACHED);
});

test('setElementCount rejects invalid counts and addElementCount accumulates', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	assert.equal(service.setElementCount(frameCtx, -1), false);
	assert.equal(service.setElementCount(frameCtx, 3.5), false);
	assert.equal(service.setElementCount(frameCtx, 12), true);
	assert.equal(service.addElementCount(frameCtx, 2), true);
	assert.equal(service.get(frameCtx).elementCount, 14);
	assert.equal(service.addElementCount('nope'), false);
});

test('registerFrame requires a non-empty string frameId', () => {
	const service = createDomContextService({});
	assert.throws(() => service.registerFrame({ frameId: '' }));
	assert.throws(() => service.registerFrame({}));
	assert.throws(() => service.registerShadow({ hostId: '' }));
});

test('setStatus rejects unknown statuses and unknown contexts', () => {
	const service = createDomContextService({});
	assert.throws(() => service.setStatus('ctx-frame-1', 'bogus'));
	assert.equal(service.setStatus('ctx-frame-99', CONTEXT_STATUS.FAILED).ok, false);
});

test('restricted context can resume and complete (restriction cleared in a later generation)', () => {
	const service = createDomContextService({});
	const page = service.registerPage({});
	const frameCtx = service.registerFrame({ frameId: 'pw:1', parentContextId: page });
	service.markRestricted(frameCtx, 'cross-origin frame unreachable');
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.RESTRICTED);
	// Restricted → in-progress → completed is legal (restriction cleared).
	const resume = service.setStatus(frameCtx, CONTEXT_STATUS.IN_PROGRESS);
	assert.equal(resume.ok, true);
	assert.ok(service.completeContext(frameCtx, { elementCount: 4 }).ok);
	assert.equal(service.get(frameCtx).status, CONTEXT_STATUS.COMPLETED);
});
