// Shared target for the URL-only launcher regression and the live-model rehearsal.
// Start manually with node scripts/fixtures/qa-page-tools.mjs. Use the printed URL
// in a local QA instance permitted to visit loopback. No record is ever saved.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const titles = new Map([
	['/about-first', 'Home'], ['/about', 'About us'], ['/news', 'News'], ['/help', 'Help']
]);

// Four distinct controls, but only three destinations. No hint supplies the
// intended Contact URL. The missing language declaration is deliberate.
const home = `
<header>
	<a href="/about" onclick="clicked(1)">About us</a>
	<a href="/about" onclick="clicked(2)">Contact us</a>
	<a href="/news" onclick="clicked(3)">News</a>
</header>
<footer><a href="/help" onclick="clicked(4)">Help</a></footer>
<style>html{overflow-x:clip}main{min-width:620px;height:3200px}</style>
<dialog id="welcome"><p>Welcome to the sample application</p>
	<button type="button" onclick="note('dismissed');this.parentElement.close()">Close</button>
</dialog>
<script>document.getElementById('welcome').showModal()</script>
<main><form method="post" action="/write">
	<label>Email<input type="email" name="email" required oninvalid="note('invalid')"
		oninput="note(this.validity.valid?'corrected':'malformed')"></label>
	<button>Save</button>
</form></main>
<script>
	addEventListener('scroll', () => {
		if (scrollY === 0) note('restored');
		else if (scrollY + innerHeight >= document.scrollingElement.scrollHeight - 1) note('bottom');
	});
</script>`;

const help = `
<dialog id="block"><p>Which workspace should we use?</p>
	<button onclick="clicked(99)">Continue</button>
</dialog>
<script>document.getElementById('block').showModal()</script>
<a href="/news" onclick="clicked(98)">News</a>`;

export function pageToolsFixture(record) {
	return (req, res) => {
		const path = req.url.split('?')[0];
		if (path !== '/favicon.ico') record(req.method + ' ' + path);
		if (path.startsWith('/event/') || path.startsWith('/clicked/') || path === '/favicon.ico') return res.writeHead(204).end();
		if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
		if (!titles.has(path)) return res.writeHead(404).end();
		const content = path === '/about-first' ? home : path === '/help' ? help : '<main>Welcome to the sample application.</main>';
		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		res.end(`<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1">
			<title>QA sample</title>
			<script>
				// WebKit may cancel even a keepalive request during navigation.
				// Only an actual click sets this marker. Consume it once in the
				// destination document, never infer a click from a page request.
				function clicked(id) {
					if (id === 99) fetch('/clicked/99', { keepalive:true });
					else sessionStorage.setItem('fixtureClick', String(id));
				}
				const activation = sessionStorage.getItem('fixtureClick');
				if (activation) {
					sessionStorage.removeItem('fixtureClick');
					fetch('/clicked/' + activation, { keepalive:true });
				}
				function note(key) { fetch('/event/' + key + '/' + document.documentElement.clientWidth, { keepalive:true }); }
				fetch('/event/viewport/' + innerWidth + 'x' + innerHeight + location.pathname, { keepalive:true });
			</script>
			<h1>${titles.get(path)}</h1>${content}</html>`);
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const server = createServer(pageToolsFixture(event => console.log(event)));
	server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/about-first'));
}
