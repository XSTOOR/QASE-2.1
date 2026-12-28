import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG } from 'pngjs';
import { createPlayerModels, playerModelSettings } from './models.js';
import { captureReview, locateHeading, reviewScreenshots } from './screenshotReview.js';

const challenge = { digits: '6132', background: 'blue', bytes: Buffer.from('challenge') };
const clip = { x: 30, y: 20, width: 42, height: 18 };
const expected = { heading: 'About', horizontal: 'left', vertical: 'top', clip };
const correct = { heading: 'About', viewportHeading: 'About', visibility: 'clear' };
const env = { QASE_API_KEY: 'test-key', QASE_PLAYER_VISION_MODEL: 'vision-fixture', QASE_QA_REASONER_CALLS: '3' };

function setup(answers, overrides = {}) {
	const requests = [], trace = [], gaps = [], coverage = { visualReviews: 0 };
	const settings = playerModelSettings({ ...env, ...overrides });
	let stage = 'triage';
	const models = createPlayerModels({ settings, sessionId: 'test', phase: () => stage, trace,
		fetchImpl: async (_url, options) => {
			requests.push(JSON.parse(options.body));
			const answer = await answers.shift();
			if (answer instanceof Response) return answer;
			return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }],
				usage: { prompt_tokens: 19, completion_tokens: 7 } });
		} });
	const record = {};
	const shots = [{ expected, position: clip, record, artifactId: 'shot-1', detailId: 'detail-1', bytes: [Buffer.from('public-image'), Buffer.from('detail')] }];
	const review = () => reviewScreenshots({ vision: models.vision, challenge, shots, coverage, deadline: () => Date.now() + 5000,
		stopped: () => false, limitation: (phase, message, affectsCoverage) => gaps.push({ phase, message, affectsCoverage }) });
	return { models, trace, requests, gaps, coverage, review, record, shots, publish: () => { stage = 'publish'; } };
}

test('reviewer needs explicit configuration and cannot route images to either text model', () => {
	for (const overrides of [{ QASE_PLAYER_VISION_MODEL: '' }, { QASE_PLAYER_VISION_MODEL: 'z-ai/glm-5.2' },
		{ QASE_PLAYER_VISION_MODEL: 'jev-1.13' }, { QASE_REASONER_VISION: 'false' }, { QASE_QA_REASONER: 'false' }]) {
		assert.equal(playerModelSettings({ ...env, ...overrides }).visionModel, undefined);
	}
});

test('review starts at final verification, withholds answers and shares the text report budget', async () => {
	const { models, trace, requests, review, record, gaps, coverage, publish } = setup([challenge, correct, { summary: 'done' }]);
	assert.equal(await models.vision.read(challenge.bytes, 'premature'), undefined);
	const final = models.beginFinalReview();
	await review();
	assert.equal(coverage.visualReviews, 1);
	assert.equal(record.screenshotReview.verified, true);
	assert.equal(record.screenshotReview.artifactId, 'shot-1');
	assert.equal(record.screenshotReview.detailId, 'detail-1');
	assert.deepEqual(requests.map(request => request.messages[0].content.filter(part => part.type === 'image_url').length), [1, 2]);
	assert.deepEqual(gaps, []);
	assert.doesNotMatch(JSON.stringify(requests), /6132|About/);
	assert.equal(models.vision.available(), false);
	assert.equal(final.reasonerAvailable(), false);
	publish();
	assert.equal((await final.json([{ role: 'user', content: 'report' }])).summary, 'done');
	assert.equal(final.reasonerAvailable(), false);
	assert.deepEqual(trace.map(call => call.role), ['vision', 'vision', 'reasoner']);
	assert.deepEqual(requests.map(request => request.model), ['vision-fixture', 'vision-fixture', 'z-ai/glm-5.2']);
	assert.doesNotMatch(JSON.stringify(requests[2]), /image_url/);
});

test('failed image proof sends no site pixels and leaves the reasoning model available', async () => {
	for (const failure of [{ digits: '9999', background: 'blue' }, { digits: '6132', background: 'red' }, new Response('', { status: 503 })]) {
		const { models, requests, review, gaps, coverage, record } = setup([failure]);
		const final = models.beginFinalReview();
		await review();
		assert.equal(requests.length, 1);
		assert.equal(record.screenshotReview.artifactId, 'shot-1');
		assert.equal(record.screenshotReview.detailId, 'detail-1');
		assert.equal(record.screenshotReview.verified, false);
		assert.equal(gaps[0].affectsCoverage, true);
		assert.equal(coverage.visualReviews, 0);
		assert.equal(final.reasonerAvailable(), true);
	}
});

test('vision may transcribe typographic quotes as straight quotes', async () => {
	const text = "Your code is yours. Here's exactly how we handle it.";
	const { models, shots, record, coverage, review } = setup([challenge, {
		heading: text, viewportHeading: text, visibility: 'clear'
	}]);
	shots[0].expected = { ...expected, heading: text.replace("'", '’') };
	models.beginFinalReview();
	await review();
	assert.equal(record.screenshotReview.verified, true);
	assert.equal(coverage.visualReviews, 1);
});

test('an HTTP 200 without a visible, matching heading and position earns no verification', async () => {
	for (const result of [{}, { ...correct, heading: 'Changed' }, { ...correct, viewportHeading: 'Other' },
		{ ...correct, visibility: 'obscured' }, { ...correct, visibility: 'clipped' }]) {
		const { models, review, record, gaps, coverage } = setup([challenge, result]);
		models.beginFinalReview();
		await review();
		assert.equal(gaps[0].affectsCoverage, true);
		assert.equal(record.screenshotReview.verified, false);
		assert.equal(coverage.visualReviews, 0);
	}
});

test('a correct transcription cannot override a missing or displaced pixel match on either axis', async () => {
	for (const position of [undefined, { ...clip, x: 180 }, { ...clip, y: 140 }]) {
		const { models, review, shots, record, coverage, gaps } = setup([challenge, correct]);
		shots[0].position = position;
		models.beginFinalReview();
		await review();
		assert.equal(coverage.visualReviews, 0);
		assert.equal(record.screenshotReview.verified, false);
		assert.equal(gaps.length, 1);
	}
});

test('locate the crop by its pixels alone and reject blank, missing or repeated headings', () => {
	const viewport = new PNG({ width: 220, height: 96 });
	const detail = new PNG({ width: clip.width, height: clip.height });
	const locate = () => locateHeading(PNG.sync.write(viewport), PNG.sync.write(detail));
	assert.equal(locate(), undefined);
	for (let i = 0; i < detail.data.length; i += 4) {
		detail.data[i] = (i * 13 + Math.floor(i / 36) * 101) % 251;
		detail.data[i + 3] = 255;
	}
	assert.equal(locate(), undefined);
	detail.bitblt(viewport, 0, 0, clip.width, clip.height, clip.x, clip.y);
	assert.deepEqual(locate(), clip);
	detail.bitblt(viewport, 0, 0, clip.width, clip.height, 120, 63);
	assert.equal(locate(), undefined);
});

test('a noisy sample does not outweigh the full set of heading edges', () => {
	const detail = new PNG({ width: 100, height: 64 });
	const viewport = new PNG({ width: 150, height: 100 });
	for (let i = 0; i < detail.data.length; i += 4) {
		detail.data[i] = (i * 13 + Math.floor(i / 36) * 101) % 251;
		detail.data[i + 3] = 255;
	}
	detail.bitblt(viewport, 0, 0, 100, 64, 15, 23);
	const edges = [];
	for (let y = 0; y < 64; y++) {
		for (let x = 0; x < 98; x++) {
			const i = (y * 100 + x) * 4;
			if (Math.abs(detail.data[i] - detail.data[i + 8]) >= 48) edges.push([x, y]);
		}
	}
	// Concentrate changes at 10 of the original 64 sample points.
	for (let k = 0; k < 10; k++) {
		const [x, y] = edges[Math.floor(k * edges.length / 64)];
		viewport.data[((y + 23) * 150 + x + 15) * 4 + 1] = 255;
	}
	const locate = () => locateHeading(PNG.sync.write(viewport), PNG.sync.write(detail));
	assert.deepEqual(locate(), { x: 15, y: 23, width: 100, height: 64 });
	// A larger change must still fail the 90% full-edge test.
	for (const [x, y] of edges.slice(0, Math.ceil(edges.length * 0.15))) {
		viewport.data[((y + 23) * 150 + x + 15) * 4 + 1] = 255;
	}
	assert.equal(locate(), undefined);
});

test('a transient capture mismatch retries only the image pair and preserves the two matching files', async () => {
	const detail = new PNG({ width: clip.width, height: clip.height });
	const viewport = new PNG({ width: 140, height: 90 });
	const blank = PNG.sync.write(viewport);
	for (let i = 0; i < detail.data.length; i += 4) {
		detail.data[i] = (i * 13 + Math.floor(i / 36) * 101) % 251;
		detail.data[i + 3] = 255;
	}
	detail.bitblt(viewport, 0, 0, clip.width, clip.height, clip.x, clip.y);
	const full = PNG.sync.write(viewport), crop = PNG.sync.write(detail);
	const frames = [blank, crop, full, crop], saved = [];
	const page = {
		url: () => 'https://fixture.example/',
		locator: () => ({ count: async () => 0 }),
		evaluate: async fn => fn.toString().includes('timeOrigin') ? 12 : expected,
		screenshot: async () => frames.shift()
	};
	const shot = await captureReview({ page, record: { auth: 'public' }, origin: 'https://fixture.example',
		checkId: 'page-0', save: async bytes => saved.push(bytes) });
	assert.deepEqual(shot.position, clip);
	assert.deepEqual(saved, [full, crop]);
	assert.equal(frames.length, 0);
});

test('signed-in, login and cross-origin pages cannot enter the image queue', async () => {
	const origin = 'https://fixture.example';
	for (const [auth, login, url] of [['signed-in', false, origin], ['public', true, origin], ['public', false, 'https://other.example']]) {
		const page = { url: () => url };
		assert.equal(await captureReview({ page, record: { auth, login }, origin }), undefined);
	}
});

test('an exhausted review budget marks remaining screenshots incomplete without consuming the report call', async () => {
	const { models, review, shots, gaps, coverage, requests, publish } = setup([challenge, correct, { summary: 'done' }]);
	shots.push({ ...shots[0], record: {} });
	const final = models.beginFinalReview();
	await review();
	assert.equal(coverage.visualReviews, 1);
	assert.equal(shots[1].record.screenshotReview.verified, false);
	assert.match(shots[1].record.screenshotReview.evidence, /not sent/);
	assert.equal(gaps[0].affectsCoverage, true);
	assert.equal(requests.length, 2);
	publish();
	assert.equal((await final.json([{ role: 'user', content: 'report' }])).summary, 'done');
});

test('a truncated first reply does not cancel later pages or consume the reserved report call', async () => {
	const delayed = Promise.withResolvers();
	const { models, review, shots, gaps, coverage, requests, publish, trace } = setup([
		challenge, delayed.promise, { ...correct, heading: 'Second', viewportHeading: 'Second' },
		{ ...correct, heading: 'Third', viewportHeading: 'Third' }, { summary: 'done' }
	], { QASE_PLAYER_VISION_MODEL: 'z-ai/glm-4.6v', QASE_QA_REASONER_CALLS: '5' });
	for (const heading of ['Second', 'Third']) shots.push({ ...shots[0], expected: { ...expected, heading },
		record: {}, artifactId: heading, detailId: heading + '-detail' });
	const final = models.beginFinalReview();
	const pending = review();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(requests.length, 4);
	assert.equal(final.reasonerAvailable(), false);
	assert.equal(coverage.visualReviews, 2);
	delayed.resolve(Response.json({ choices: [{ finish_reason: 'length', message: { content: JSON.stringify(correct) } }] }));
	await pending;
	assert.deepEqual(shots.map(shot => shot.record.screenshotReview.verified), [false, true, true]);
	assert.deepEqual(shots.map(shot => shot.record.screenshotReview.artifactId), ['shot-1', 'Second', 'Third']);
	assert.equal(trace[1].failure, 'Response limit reached');
	assert.equal(gaps.length, 1);
	assert.ok(requests.every(req => req.max_tokens === 2304 && req.thinking.type === 'disabled'));
	publish();
	assert.equal((await final.json([{ role: 'user', content: 'report' }])).summary, 'done');
	assert.equal(requests[4].model, 'z-ai/glm-5.2');
	assert.deepEqual(requests[4].thinking, { type: 'disabled' });
	assert.equal(requests[4].reasoning_effort, 'none');
	assert.doesNotMatch(JSON.stringify(requests[4]), /image_url/);
});

test('a timed out page releases its worker and the queue never dispatches more than three image pairs at once', async () => {
	const shots = Array.from({ length: 5 }, (_, i) => ({ bytes: i, expected, position: clip, record: {}, artifactId: 'shot-' + i }));
	let active = 0, peak = 0;
	const vision = { available: () => true, read: async bytes => {
		if (bytes === challenge.bytes) return challenge;
		peak = Math.max(peak, ++active);
		await new Promise(resolve => setImmediate(resolve));
		active--;
		if (bytes === 1) throw new DOMException('timeout', 'TimeoutError');
		return correct;
	} };
	const coverage = { visualReviews: 0 }, gaps = [];
	await reviewScreenshots({ vision, challenge, shots, coverage, deadline: () => Date.now() + 5000,
		stopped: () => false, limitation: (_, reason) => gaps.push(reason) });
	assert.equal(peak, 3);
	assert.equal(coverage.visualReviews, 4);
	assert.equal(gaps.length, 1);
	assert.deepEqual(shots.map(shot => shot.record.screenshotReview.verified), [true, false, true, true, true]);
});

test('no saved image means no review calls and no visual credit', async () => {
	const { models, review, shots, gaps, coverage, requests } = setup([]);
	shots.length = 0;
	models.beginFinalReview();
	await review();
	assert.equal(requests.length, 0);
	assert.equal(coverage.visualReviews, 0);
	assert.equal(gaps[0].affectsCoverage, true);
});
