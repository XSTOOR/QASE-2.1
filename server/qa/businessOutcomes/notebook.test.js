import assert from 'node:assert/strict';
import test from 'node:test';
import { startBusinessOutcomeNotebook } from '../../../scripts/fixtures/business-outcome-notebook.mjs';

async function fixture(t, options) {
	const notebook = await startBusinessOutcomeNotebook(options);
	t.after(() => notebook.close());
	const origin = new URL(notebook.url).origin;
	const login = account => fetch(origin + '/login', {
		method: 'POST', redirect: 'manual', headers: { Origin: origin },
		body: new URLSearchParams({ email: account.email, password: account.password })
	});
	const signIn = async account => {
		const response = await login(account);
		assert.equal(response.status, 303);
		assert.equal(response.headers.get('location'), '/notes');
		const cookie = response.headers.get('set-cookie');
		assert.match(cookie, /HttpOnly; SameSite=Strict/);
		await response.text();
		return cookie.split(';')[0];
	};
	const create = (cookie, body, headers = {}) => fetch(origin + '/api/notes', {
		method: 'POST',
		headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...headers },
		body
	});
	const list = async (cookie, query = '') => {
		const response = await fetch(notebook.url + query, { headers: { Cookie: cookie } });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		return response.text();
	};
	return { ...notebook, origin, login, signIn, create, list };
}

test('separate accounts keep persisted notes and server-issued IDs isolated across reloads', async t => {
	const app = await fixture(t);
	const [alice, bob] = await Promise.all(app.accounts.map(app.signIn));
	assert.equal(new URL(app.url).hostname, '127.0.0.1');
	const before = await app.list(alice);
	assert.match(before, /data-account="A">Signed in as A/);
	assert.match(before, /data-ready="true" data-complete="true"/);
	assert.doesNotMatch(before, /data-reference="/);

	const titleA = 'A <draft> & discussion';
	const titleB = 'B private note';
	const responses = await Promise.all([
		app.create(alice, JSON.stringify({ title: titleA, account: 'B', id: 'client-id' })),
		app.create(bob, JSON.stringify({ title: titleB }))
	]);
	assert.deepEqual(responses.map(response => response.status), [201, 201]);
	const [noteA, noteB] = await Promise.all(responses.map(response => response.json()));
	for (const note of [noteA, noteB]) {
		assert.match(note.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
		assert.deepEqual(note.notes, [{ id: note.id, title: note.title }]);
	}
	assert.notEqual(noteA.id, noteB.id);
	assert.equal(noteA.title, titleA);
	assert.equal(noteB.title, titleB);

	const [pageA, pageB] = await Promise.all([app.list(alice, '?account=B&variant=missing'), app.list(bob)]);
	const documentId = page => page.match(/data-document-id="([^"]+)"/)?.[1];
	assert.ok(documentId(before) && documentId(pageA));
	assert.notEqual(documentId(before), documentId(pageA));
	assert.equal(pageA.split('data-reference="' + noteA.id + '"').length, 2);
	assert.ok(pageA.includes('A &lt;draft&gt; &amp; discussion'));
	assert.ok(!pageA.includes(noteB.id) && !pageA.includes(titleB));
	assert.match(pageB, /data-account="B">Signed in as B/);
	assert.ok(pageB.includes(noteB.id) && !pageB.includes(noteA.id));

	const snapshot = app.getWriteSnapshot();
	assert.deepEqual(snapshot.attempts.toSorted((a, b) => a.account.localeCompare(b.account)), [
		{ account: 'A', status: 201, reference: noteA.id },
		{ account: 'B', status: 201, reference: noteB.id }
	]);
	assert.deepEqual(snapshot.records, [
		{ account: 'A', id: noteA.id, title: titleA },
		{ account: 'B', id: noteB.id, title: titleB }
	]);
	snapshot.attempts.length = 0;
	assert.equal(app.getWriteSnapshot().attempts.length, 2);
	const ledgerResponse = await fetch(app.origin + '/api/ledger', { headers: { Cookie: alice } });
	assert.equal(ledgerResponse.status, 404);
});

test('access and input refusals are recorded without adding any stored notes', async t => {
	const app = await fixture(t);
	const response = await fetch(app.url, { redirect: 'manual' });
	assert.equal(response.status, 302);
	assert.equal(response.headers.get('location'), '/login');
	assert.equal(await response.text(), '');
	const rejected = await app.login({ ...app.accounts[0], password: 'incorrect' });
	assert.equal(rejected.status, 403);
	assert.equal(rejected.headers.get('set-cookie'), null);
	await rejected.text();
	const cookie = await app.signIn(app.accounts[0]);
	assert.deepEqual(app.getWriteSnapshot(), { attempts: [], records: [] });

	for (const [session, body, headers, status] of [
		[null, '{"title":"note"}', {}, 401],
		[cookie, '{"title":"note"}', { Origin: 'http://127.0.0.1:1' }, 403],
		[cookie, 'title=note', { 'Content-Type': 'text/plain' }, 415],
		[cookie, '{', {}, 400],
		[cookie, '{"title":"   "}', {}, 422],
		[cookie, JSON.stringify({ title: 'x'.repeat(101) }), {}, 422],
		[cookie, JSON.stringify({ title: 'x'.repeat(5000) }), {}, 413]
	]) {
		const create = await app.create(session, body, headers);
		assert.equal(create.status, status);
		await create.text();
	}
	assert.deepEqual(app.getWriteSnapshot(), {
		attempts: [401, 403, 415, 400, 422, 422, 413].map(status => ({
			account: status === 401 ? null : 'A', status, reference: null
		})),
		records: []
	});
	assert.doesNotMatch(await app.list(cookie), /data-reference="/);
});

test('fresh fixture starts empty with new accounts and sessions', async t => {
	const first = await fixture(t);
	const cookie = await first.signIn(first.accounts[0]);
	const save = await first.create(cookie, JSON.stringify({ title: 'Previous run' }));
	assert.equal(save.status, 201);
	await save.json();
	const second = await fixture(t);
	assert.notDeepEqual(first.accounts, second.accounts);
	const oldSession = await fetch(second.url, { redirect: 'manual', headers: { Cookie: cookie } });
	assert.equal(oldSession.headers.get('location'), '/login');
	await oldSession.text();
	const freshCookie = await second.signIn(second.accounts[0]);
	assert.doesNotMatch(await second.list(freshCookie), /data-reference="/);
	assert.deepEqual(second.getWriteSnapshot(), { attempts: [], records: [] });
});

for (const { variant, ready, rowCount } of [
	{ variant: 'missing', ready: true, rowCount: 0 },
	{ variant: 'duplicate', ready: true, rowCount: 2 },
	{ variant: 'unavailable', ready: false, rowCount: 0 }
]) {
	test(variant + ' changes the reloaded display while the save still creates one record', async t => {
		const app = await fixture(t, { variant });
		const [alice, bob] = await Promise.all(app.accounts.map(app.signIn));
		const before = await app.list(alice);
		assert.match(before, /data-ready="true" data-complete="true"/);
		assert.doesNotMatch(before, /<li data-reference=/);
		const title = 'One notebook entry';
		const response = await app.create(alice, JSON.stringify({ title }));
		assert.equal(response.status, 201);
		const note = await response.json();
		assert.deepEqual(note, { id: note.id, title, notes: [{ id: note.id, title }] });
		const expectedSnapshot = {
			attempts: [{ account: 'A', status: 201, reference: note.id }],
			records: [{ account: 'A', id: note.id, title }]
		};
		assert.deepEqual(app.getWriteSnapshot(), expectedSnapshot);

		// A second read should show the same fault without creating any extra writes.
		for (const page of [await app.list(alice), await app.list(alice, '?variant=healthy')]) {
			assert.match(page, /data-account="A">Signed in as A/);
			assert.ok(page.includes('data-ready="' + ready + '" data-complete="' + ready + '"'));
			assert.equal(page.includes('Saved notes are unavailable.'), !ready);
			const rows = [...page.matchAll(/<li data-reference="([^"]+)"[^>]*><span class="note-title">([^<]*)/g)];
			assert.deepEqual(rows.map(match => match.slice(1)), Array.from({ length: rowCount }, () => [note.id, title]));
		}
		const otherAccount = await app.list(bob);
		assert.match(otherAccount, /data-account="B">Signed in as B/);
		assert.match(otherAccount, /data-ready="true" data-complete="true"/);
		assert.doesNotMatch(otherAccount, /<li data-reference=/);
		assert.deepEqual(app.getWriteSnapshot(), expectedSnapshot);
	});
}

test('rejects an unknown notebook variant before starting a server', async () => {
	await assert.rejects(startBusinessOutcomeNotebook({ variant: 'typo' }), RangeError);
});
