import http from 'node:http';
import { randomUUID } from 'node:crypto';

const stagingPath = '/workspace/notes';
const loginPath = '/account/sign-in';
const createPath = '/api/field-notes';
const escape = value => value.replace(/[&<>"']/g, char => ({
	'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function stagedEntry({ id, title }) {
	return '<li data-reference="' + id + '"><strong class="entry-heading">' + escape(title) + '</strong> · Reference ' + id + '</li>';
}

function stagedNotebook(account, entries) {
	return `<section class="field-workspace" data-document-id="${randomUUID()}">
		<p id="field-account" data-account="${account}">Signed in as ${account}</p>
		<form id="field-entry" action="${createPath}" method="post">
			<label>Entry title <input name="title" maxlength="100" required></label>
			<button type="submit">Save entry</button>
		</form>
		<output role="status" id="entry-receipt"></output>
		<h2>Saved field entries</h2>
		<ol id="saved-entries" data-ready="true" data-complete="true" aria-busy="false">${entries.map(stagedEntry).join('')}</ol>
	</section>
	<script>
		const form = document.querySelector('#field-entry');
		const list = document.querySelector('#saved-entries');
		const receipt = document.querySelector('#entry-receipt');
		form.addEventListener('submit', async event => {
			event.preventDefault();
			const button = form.querySelector('button');
			if (button.disabled) return;
			button.disabled = true;
			list.dataset.ready = 'false';
			list.setAttribute('aria-busy', 'true');
			receipt.textContent = '';
			try {
				const response = await fetch(form.action, {method: 'POST', headers: {'Content-Type': 'application/json'},
					body: JSON.stringify({title: form.elements.title.value})});
				if (response.status !== 201) throw new Error('Save failed');
				const note = await response.json();
				const row = document.createElement('li');
				row.dataset.reference = note.id;
				const heading = document.createElement('strong');
				heading.className = 'entry-heading';
				heading.textContent = note.title;
				row.append(heading, ' · Reference ' + note.id);
				list.append(row);
				receipt.textContent = 'Note saved. Reference ' + note.id;
				form.reset();
			} catch {
				receipt.textContent = 'Entry not confirmed.';
			} finally {
				list.dataset.ready = 'true';
				list.setAttribute('aria-busy', 'false');
				button.disabled = false;
			}
		});
	</script>`;
}

async function requestBody(req) {
	let body = '';
	for await (const chunk of req) {
		body += chunk;
		if (body.length > 2048) return null;
	}
	return body;
}

// A second disposable QA target. Evidence stays in the caller, outside the
// application served to the agent. Saving a note never replaces the document.
export async function startFieldNotes({ staging } = {}) {
	if (staging !== undefined && !['healthy', 'missing'].includes(staging)) throw new Error('Unknown Field Notes staging variant.');
	const records = [];
	const observations = [];
	const attempts = [];
	const accounts = ['A', 'B'].map(alias => ({
		alias, email: 'field-' + randomUUID() + '@example.test', password: randomUUID()
	}));
	const sessions = new Map();
	const cookieName = 'qa_field_' + randomUUID();
	let origin;
	const routes = new Map([
		['/', ['Field notes', '<p>Keep track of work in the field.</p><ul><li><a href="' + (staging ? stagingPath : '/notes') +
			'">Notebook</a></li><li><a href="/labels">Browse labels</a></li><li><a href="/guide">Field guide</a></li></ul>']],
		['/labels', ['Labels', '<details><summary>Locations</summary><p>Office · On site · Remote</p></details>']],
		['/guide', ['Field guide', '<details><summary>How do I organize notes?</summary><p>Use short, descriptive titles.</p></details>']],
		['/notes', ['Notebook', `<form method="post" action="/api/notes"><label>Note title <input name="title" required maxlength="100"></label>
			<button>Add note</button></form><p role="status"></p><ul id="saved"></ul>
			<script>
			const docId = crypto.randomUUID();
			function observe(kind, details) {
				const params = new URLSearchParams({kind, docId, ...details});
				void fetch('/observed?' + params).catch(() => {});
			}
			const form = document.forms[0], title = form.elements.title;
			observe('opened', {});
			title.addEventListener('invalid', () => observe('invalid', {empty: String(!title.value), message: title.validationMessage}));
			form.addEventListener('submit', async event => {
				event.preventDefault();
				const status = document.querySelector('[role=status]');
				const response = await fetch(form.action, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({title:title.value})});
				if (!response.ok) {status.textContent = 'Unable to save note.';return;}
				const note = await response.json();
				const row = document.createElement('li'); row.textContent = note.title;
				document.querySelector('#saved').append(row);
				status.textContent = 'Note saved. Reference ' + note.id;
				observe('receipt displayed', {id:note.id}); form.reset();
			});
			</script>`]]
	]);
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, 'http://localhost');
		function html(title, content) {
			observations.push({ kind: 'page requested', path: url.pathname, at: Date.now() });
			res.writeHead(200, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'});
			res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>' + title +
				'</title><nav><a href="/">Home</a></nav><main><h1>' + title + '</h1>' + content + '</main></html>');
		}
		const cookie = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(cookieName + '='));
		const account = sessions.get(cookie?.slice(cookieName.length + 1));
		if (staging && req.method === 'GET' && url.pathname === stagingPath) {
			if (!account) return res.writeHead(302, { Location: loginPath, 'Cache-Control': 'no-store' }).end();
			const saved = records.filter(note => note.account === account);
			return html('Field Notes workspace', stagedNotebook(account, staging === 'missing' ? saved.slice(0, -1) : saved));
		}
		if (staging && url.pathname === loginPath) {
			if (req.method === 'GET') return html('Field Notes sign-in',
				'<form method="post" action="' + loginPath + '"><label>Email <input name="email" type="email" required></label>' +
				'<label>Password <input name="password" type="password" required></label><button>Sign in</button></form>');
			if (req.method === 'POST' && req.headers.origin === origin) {
				const data = new URLSearchParams(await requestBody(req));
				const found = accounts.find(item => item.email === data.get('email') && item.password === data.get('password'));
				if (!found) return res.writeHead(403).end();
				const token = randomUUID();
				sessions.set(token, found.alias);
				return res.writeHead(303, { Location: stagingPath, 'Cache-Control': 'no-store',
					'Set-Cookie': cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/' }).end();
			}
		}
		if (req.method === 'GET' && routes.has(url.pathname) && !(staging && url.pathname === '/notes')) {
			return html(...routes.get(url.pathname));
		}
		if (req.method === 'GET' && url.pathname === '/observed') {
			const params = url.searchParams;
			if (['opened','invalid','receipt displayed'].includes(params.get('kind'))) {
				observations.push({kind:params.get('kind'),docId:params.get('docId'),id:params.get('id'),message:params.get('message'),empty:params.get('empty') === 'true',at:Date.now()});
			}
			res.writeHead(204).end(); return;
		}
		if (req.method === 'POST' && url.pathname === (staging ? createPath : '/api/notes')) {
			if (staging) {
				attempts.push({ account: account ?? null, path: url.pathname });
				if (!account) return res.writeHead(401).end();
				if (req.headers.origin !== origin || req.headers['x-notebook-account'] !== account) return res.writeHead(403).end();
			}
			const body = await requestBody(req);
			if (body === null) return res.writeHead(413).end();
			let title;
			try { title = JSON.parse(body)?.title; } catch { res.writeHead(400).end(); return; }
			if (typeof title !== 'string' || !title.trim() || title.length > 100) { res.writeHead(422).end(); return; }
			const note = {id:randomUUID(), title:title.trim(), at:Date.now()};
			records.push(staging ? { ...note, account } : note);
			res.writeHead(201, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(note)); return;
		}
		res.writeHead(404).end();
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	origin = 'http://127.0.0.1:' + server.address().port;
	return {url:origin + (staging ? stagingPath : '/'), records, observations,
		...(staging && { accounts: structuredClone(accounts), getWriteSnapshot: () => structuredClone({ attempts, records }) }),
		close:() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); }};
}
