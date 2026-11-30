/**
 * Layout analysis browser fixtures (Phase 5, #22034).
 */
import http from 'node:http';

const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

const pages = {
	'/clean': `<!doctype html><html><head><style>
		body { font-family: sans-serif; margin: 0; }
		nav button { margin: 4px; padding: 8px 12px; }
	</style></head><body>
		<nav><button id="home">Home</button><button id="about">About</button><button id="contact">Contact</button></nav>
		<main><p>Clean layout. Nothing overlaps, nothing clips, everything fits.</p></main>
	</body></html>`,
	'/overlap': `<!doctype html><html><head><style>
		body { font-family: sans-serif; margin: 0; }
		.bad { position: absolute; width: 140px; height: 40px; }
		#b1 { left: 20px; top: 20px; }
		#b2 { left: 80px; top: 20px; }
	</style></head><body>
		<button id="b1" class="bad">One</button>
		<button id="b2" class="bad">Two</button>
	</body></html>`,
	'/clipped': `<!doctype html><html><head><style>
		body { font-family: sans-serif; }
		#box { width: 120px; height: 20px; overflow: hidden; }
	</style></head><body>
		<div id="box">This is a very long line of text that will be cut off by the overflow hidden container because it is far wider than the box</div>
	</body></html>`,
	'/off-viewport': `<!doctype html><html><head><style>
		#off { position: fixed; left: 1400px; top: 0; width: 100px; height: 50px; }
	</style></head><body>
		<button id="off">Offscreen</button>
	</body></html>`,
	'/overflow': `<!doctype html><html><head><style>
		#wide { width: 2000px; height: 50px; background: #eee; }
	</style></head><body>
		<div id="wide">Wide content forcing horizontal scroll</div>
	</body></html>`,
	'/responsive-break': `<!doctype html><html><head><style>
		#desk { min-width: 700px; background: #eee; padding: 10px; }
	</style></head><body>
		<div id="desk">Desktop-only navigation bar with min-width 700px</div>
	</body></html>`,
};

export async function startLayoutFixtureServer() {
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
