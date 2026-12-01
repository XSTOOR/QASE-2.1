/**
 * Accessibility browser fixtures (Phase 6, #22035).
 */
import http from 'node:http';

const PORT = Number(process.env.QASE_A11Y_FIXTURE_PORT ?? 3319);

const pages = {
	'/accessible': `<!doctype html><html lang="en"><head><title>Accessible control page</title><style>
		a:focus, button:focus, input:focus { outline: 2px solid #1d4ed8; }
	</style></head><body>
		<header><nav aria-label="Main"><a href="#main">Home</a></nav></header>
		<main id="main">
			<h1>Accessible page</h1>
			<h2>Form</h2>
			<form>
				<label for="email">Email address</label>
				<input id="email" type="email">
				<label for="pwd">Password</label>
				<input id="pwd" type="password">
				<button type="submit">Sign in</button>
			</form>
			<h2>Images</h2>
			<img id="dog" alt="A dog running on a beach" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
			<img id="deco" role="presentation" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
		</main>
		<footer><p>© 2026</p></footer>
	</body></html>`,
	'/inaccessible': `<!doctype html><html><head><title>Bad page</title><style>
		button:focus { outline: none; }
	</style></head><body>
		<div>
			<h1>Title</h1>
			<h4>Skipped straight to four</h4>
			<button id="nameless" type="button"></button>
			<input id="unlabeled" type="text">
			<img id="noalt" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
			<img id="filealt" alt="hero.jpg" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
			<button id="t3" tabindex="3">Jump the queue</button>
			<a id="fakebtn" href="/somewhere" role="button">Pretend button</a>
		</div>
	</body></html>`,
	'/csp': `<!doctype html><html><head>
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'">
		<title>CSP page</title></head><body>
		<h1>CSP-locked page</h1>
		<button id="anon-btn"></button>
	</body></html>`,
};

export async function startA11yFixtureServer() {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
		const html = pages[url.pathname];
		if (html) {
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end(html);
			return;
		}
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('not found');
	});
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	return server;
}
