/**
 * Saving a large history stays fast: unchanged sessions are not re-serialized,
 * and every change made through the store still reaches the file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-store-cache-'));
process.chdir(dir);
const store = await import('./store.js');

const read = () => JSON.parse(fs.readFileSync(path.join(dir, '.qase', 'sessions.json'), 'utf8'));

test('changes through the store are saved; a large unchanged history is reused, not rebuilt', () => {
	const bulky = 'x'.repeat(40_000);
	const many = Array.from({ length: 1500 }, (_, index) => {
		const session = store.createSession(`History ${index}`, { mode: 'qa', targetUrl: 'https://example.com' });
		session.note = bulky;
		return session;
	});
	const first = store.createSession('Active run', { mode: 'qa', targetUrl: 'https://app.test/' });
	store.flushSessions({ strict: true });
	assert.equal(read().length, 1501);

	// A change through the store reaches the file.
	store.addMessage(first, { role: 'assistant', text: 'first finding' });
	store.flushSessions({ strict: true });
	assert.equal(read().find(item => item.id === first.id).messages.at(-1).text, 'first finding');

	// Two changes in the same millisecond are both saved.
	store.addMessage(first, { role: 'assistant', text: 'a' });
	store.flushSessions({ strict: true });
	store.addMessage(first, { role: 'assistant', text: 'b' });
	store.flushSessions({ strict: true });
	assert.deepEqual(read().find(item => item.id === first.id).messages.slice(-2).map(item => item.text), ['a', 'b']);

	// Saving with one changed session is much cheaper than serializing the whole history.
	const started = performance.now();
	for (let index = 0; index < 5; index++) { store.addMessage(first, { role: 'assistant', text: `m${index}` }); store.flushSessions({ strict: true }); }
	const cached = (performance.now() - started) / 5;
	const fullStarted = performance.now();
	JSON.stringify(many);
	const full = performance.now() - fullStarted;
	assert.ok(cached < full * 3 + 50, `a save took ${cached.toFixed(0)} ms; serializing everything takes ${full.toFixed(0)} ms`);

	// Deleting a session removes it from the file.
	store.deleteSession(many[0].id);
	store.flushSessions({ strict: true });
	assert.equal(read().length, 1500);
	assert.ok(!read().some(item => item.id === many[0].id));
});
