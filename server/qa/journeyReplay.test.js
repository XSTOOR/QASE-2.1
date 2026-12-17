import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { planReplay, runReadOnlyJourney } from './journeyReplay.js';
import { demoSite } from '../../scripts/demo-qa-replay.mjs';

test('journey plans retain only approved public navigation fields and reject expanded scope', async t => {
	const site = await demoSite();
	t.after(site.close);
	const spec = structuredClone(site.spec);
	spec.cookie = 'must-stay-private';
	spec.steps[0].storage = 'must-stay-private';
	const saved = { ...planReplay(spec), runId: randomUUID() };
	assert.ok(!JSON.stringify(saved).includes('must-stay-private'));
	for (const change of [
		s => { s.engine = 'chromium'; },
		s => { s.access = 'signed-in'; },
		s => { s.start += '?secret=private'; },
		s => { s.start = s.start.replace('://', '://user:secret@'); },
		s => { s.steps[1].id = 'catalog'; },
		s => { s.steps[0].expected = '//other'; },
		s => { s.steps[0].expected = '/other'; },
		s => { s.steps[0].heading = 'New heading'; },
		s => { s.steps.reverse(); }
	]) {
		const changed = structuredClone(spec);
		change(changed);
		assert.throws(() => planReplay(changed, saved));
	}
});

test('fresh evidence on original and repeat, only an explicitly revised label advances its step', async t => {
	const site = await demoSite();
	t.after(site.close);
	const artifacts = new Set();
	const save = async ({ runId, stepId, bytes }) => {
		assert.ok(bytes?.length);
		const key = runId + '/' + stepId;
		assert.ok(!artifacts.has(key));
		artifacts.add(key);
		return key;
	};
	const run = (saved, spec = site.spec) => runReadOnlyJourney({ spec, env: site.env, saved, save });
	const original = await run();
	assert.ok(original.recording);
	const copy = JSON.stringify(original.recording);
	site.setMode('footer-duplicate');
	const replay = await run(JSON.parse(copy));
	assert.equal(replay.parentRunId, original.runId);
	assert.deepEqual(replay.recording.steps, original.recording.steps);
	assert.equal(artifacts.size, 4);
	site.setMode('renamed');
	const stale = await run(replay.recording);
	assert.deepEqual(stale.results.map(s => s.state), ['passed', 'blocked']);
	assert.equal(stale.recording, undefined);
	const revised = structuredClone(site.spec);
	revised.steps[1].label = 'View details';
	const changed = await run(replay.recording, revised);
	assert.deepEqual(changed.recording.steps[0], original.recording.steps[0]);
	assert.deepEqual(changed.recording.steps[1], { ...revised.steps[1], revision: 2 });
	assert.equal(JSON.stringify(original.recording), copy);
	assert.equal(artifacts.size, 7);
	assert.deepEqual(site.events.map(v => v[1]), ['/', '/catalog','/details','/','/catalog','/details','/','/catalog','/','/catalog','/details']);
});

test('a duplicate, unexpected heading, missing screenshot or write cannot earn a replay pass', async t => {
	const site = await demoSite();
	t.after(site.close);
	const saved = { ...planReplay(site.spec), runId: randomUUID() };
	for (const [mode, expected] of [
		['duplicate', ['passed','blocked']], ['wrong', ['passed','failed']],
		['no-shot', ['blocked','not_executed']], ['write', ['blocked','not_executed']]
	]) {
		site.setMode(mode);
		site.events.length = 0;
		const result = await runReadOnlyJourney({ spec: site.spec, saved, env: site.env,
			save: async ({runId, stepId}) => mode === 'no-shot' ? undefined : runId + '/' + stepId });
		assert.deepEqual(result.results.map(r => r.state), expected, mode);
		assert.equal(result.recording, undefined);
		assert.ok(site.events.every(([method]) => method === 'GET'));
		assert.equal(site.events.filter(([, path]) => path === '/details').length, mode === 'wrong' ? 1 : 0);
		if (mode === 'write') assert.match(result.results[0].reason, /disallowed request/);
	}
});
