import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = text => text.replace(/[&<>"']/g, char => htmlEntities[char]);

function document(title, content) {
	return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width, initial-scale=1">' +
		'<title>' + title + '</title></head><body><main><h1>' + title + '</h1>' + content + '</main></body></html>';
}

const loginPage = document('Sign in', '<form action="/login" method="post">' +
	'<label>Email <input type="email" name="email" autocomplete="username" required></label> ' +
	'<label>Password <input type="password" name="password" autocomplete="current-password" required></label> ' +
	'<button type="submit">Sign in</button></form>');

const notebookScript = String.raw`
	const form = document.querySelector('#add-note');
	const button = form.querySelector('button');
	const status = document.querySelector('#note-receipt');
	const list = document.querySelector('#notes');

	function renderRow(note) {
		const row = document.createElement('li');
		const title = document.createElement('span');
		row.dataset.reference = note.id;
		title.className = 'note-title';
		title.textContent = note.title;
		row.append(title, ' · Reference ' + note.id);
		return row;
	}

	form.addEventListener('submit', async event => {
		event.preventDefault();
		if (button.disabled) return;
		button.disabled = true;
		status.textContent = '';
		list.dataset.ready = 'false';
		list.dataset.complete = 'false';
		list.setAttribute('aria-busy', 'true');
		try {
			const response = await fetch(form.action, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ title: form.elements.title.value })
			});
			if (!response.ok) {
				status.textContent = 'Unable to save note.';
				return;
			}
			const note = await response.json();
			list.replaceChildren(...note.notes.map(renderRow));
			list.dataset.complete = 'true';
			document.querySelector('#notes-unavailable')?.remove();
			form.reset();
			status.textContent = 'Note saved. Reference ' + note.id;
		} catch {
			status.textContent = 'Could not confirm the save. Reload to check your notes.';
		} finally {
			list.dataset.ready = 'true';
			list.setAttribute('aria-busy', 'false');
			button.disabled = false;
		}
	});
`;

// Apply faults only to the list rendered by a document load after a save.
function notesForPage(notes, variant) {
	if (notes.length === 0) return { notes, ready: true };
	switch (variant) {
		case 'missing': return { notes: notes.slice(0, -1), ready: true };
		case 'duplicate': return { notes: [...notes, notes.at(-1)], ready: true };
		case 'unavailable': return { notes: [], ready: false };
		default: return { notes, ready: true };
	}
}

function notebookPage(account, { notes, ready }) {
	const rows = notes.map(note =>
		'<li data-reference="' + note.id + '"><span class="note-title">' + escapeHtml(note.title) +
		'</span> · Reference ' + note.id + '</li>').join('');
	return document('Notebook', '<section data-document-id="' + randomUUID() + '">' +
		'<p id="notebook-account" data-account="' + account + '">Signed in as ' + account + '</p>' +
		'<form id="add-note" action="/api/notes" method="post">' +
		'<label>Note title <input name="title" required></label> <button type="submit">Add note</button></form>' +
		'<p id="note-receipt" role="status"></p>' +
		(ready ? '' : '<p id="notes-unavailable" role="status">Saved notes are unavailable.</p>') +
		'<ul id="notes" aria-label="Saved notes" data-ready="' + ready + '" data-complete="' + ready + '" aria-busy="false">' +
		rows + '</ul></section><script>' + notebookScript + '</script>');
}

async function readBody(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > 4096) {
			request.resume();
			return null;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/** Start an isolated, in-memory BO-001 target. The caller owns the server lifetime. */
export async function startBusinessOutcomeNotebook({ variant = 'healthy', afterStore } = {}) {
	if (!['healthy', 'missing', 'duplicate', 'unavailable'].includes(variant)) {
		throw new RangeError('Unknown BO-001 notebook variant.');
	}
	const accounts = ['A', 'B'].map(alias => ({
		alias,
		email: 'notebook-' + randomUUID() + '@example.test',
		password: randomUUID()
	}));
	const sessions = new Map();
	const cookieName = 'bo_notebook_' + randomUUID();
	const notesByAccount = new Map(accounts.map(({ alias }) => [alias, []]));
	const attempts = [];
	let origin;

	function getAccount(request) {
		const prefix = cookieName + '=';
		const cookie = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
		return cookie && sessions.get(cookie.slice(prefix.length));
	}

	const server = createServer(async (request, response) => {
		const send = (status, body = '', headers = {}) =>
			response.writeHead(status, { 'Cache-Control': 'no-store', ...headers }).end(body);
		const sendHtml = (status, page) => send(status, page, { 'Content-Type': 'text/html; charset=utf-8' });
		if (request.headers.host !== new URL(origin).host) return send(400);
		const path = request.url.split('?')[0];
		const account = getAccount(request);

		if (request.method === 'GET') {
			if (path === '/') return send(302, '', { Location: '/notes' });
			if (path === '/login') return sendHtml(200, loginPage);
			if (path === '/notes') {
				if (!account) return send(302, '', { Location: '/login' });
				return sendHtml(200, notebookPage(account, notesForPage(notesByAccount.get(account), variant)));
			}
		}

		const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
		const sameOrigin = request.headers.origin === origin;
		if (request.method === 'POST' && path === '/login') {
			if (!sameOrigin) return send(403);
			if (type !== 'application/x-www-form-urlencoded') return send(415);
			const body = await readBody(request).catch(() => null);
			if (body === null) return send(413);
			const fields = new URLSearchParams(body);
			const approved = accounts.find(item => fields.get('email') === item.email && fields.get('password') === item.password);
			if (!approved) return sendHtml(403, document('Sign in rejected', '<a href="/login">Try again</a>'));
			const token = randomUUID();
			sessions.set(token, approved.alias);
			return send(303, '', {
				Location: '/notes',
				'Set-Cookie': cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/'
			});
		}

		if (request.method === 'POST' && path === '/api/notes') {
			const attempt = { account: account ?? null, status: null, reference: null };
			attempts.push(attempt);
			const finish = (status, data) => {
				attempt.status = status;
				return data ? send(status, JSON.stringify(data), { 'Content-Type': 'application/json' }) : send(status);
			};
			if (!account) return finish(401);
			if (!sameOrigin) return finish(403);
			// The browser may still show the old account after a session switch in another tab.
			const expected = request.headers['x-notebook-account'];
			if (expected !== undefined && expected !== account) return finish(403);
			if (type !== 'application/json') return finish(415);
			const raw = await readBody(request).catch(() => null);
			if (raw === null) return finish(413);
			let title;
			try { title = JSON.parse(raw)?.title; } catch { return finish(400); }
			if (typeof title !== 'string' || !/\S/u.test(title) || Array.from(title).length > 100) return finish(422);

			const note = { id: randomUUID(), title };
			const notes = notesByAccount.get(account);
			notes.push(note);
			attempt.reference = note.id;
			// Test seam between committing the record and sending any response bytes.
			if (afterStore && await afterStore() === 'drop') return response.destroy();
			return finish(201, { ...note, notes });
		}
		return send(404);
	});

	const listening = once(server, 'listening');
	server.listen(0, '127.0.0.1');
	await listening;
	origin = 'http://127.0.0.1:' + server.address().port;
	return {
		url: origin + '/notes',
		accounts: structuredClone(accounts),
		getWriteSnapshot: () => structuredClone({
			attempts,
			records: [...notesByAccount].flatMap(([account, notes]) => notes.map(note => ({ account, ...note })))
		}),
		close: () => new Promise((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
			server.closeAllConnections();
		})
	};
}
