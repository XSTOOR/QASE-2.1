/**
 * Layout analysis browser fixtures (Phase 5, #22034).
 */
import http from 'node:http';

const PORT = Number(process.env.QASE_LAYOUT_FIXTURE_PORT ?? 3318);

// Phase XB3: a real 60x40 RGB PNG served as the fixture image. Built with
// pngjs so every chunk CRC is valid — the earlier hand-rolled PNG had bad
// CRCs, which Chromium silently rejects (naturalWidth decodes to 0).
import { PNG } from 'pngjs';

const PNG_60x40 = PNG_60x40_BASE64();
function PNG_60x40_BASE64() {
	const png = new PNG({ width: 60, height: 40 });
	for (let y = 0; y < png.height; y++) {
		for (let x = 0; x < png.width; x++) {
			const idx = (png.width * y + x) << 2;
			png.data[idx] = 180;      // R
			png.data[idx + 1] = 90;   // G
			png.data[idx + 2] = 200;  // B
			png.data[idx + 3] = 255;  // A
		}
	}
	return PNG.sync.write(png).toString('base64');
}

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
	// Phase XB3 (Gap 6): image rendering fixtures. /image-defects serves a
	// broken src (404 → naturalWidth 0, complete true), a healthy PNG (200),
	// and a forced aspect distortion (600×200 natural-ish rendered 300×100).
	// The image bytes are inline data URIs so the fixture needs no disk files;
	// the broken one points at a URL the fixture server 404s.
	'/image-defects': `<!doctype html><html><head><style>
		img { display: block; }
		#distorted { width: 300px; height: 100px; }
	</style></head><body>
		<img id="broken" src="/images/missing.png" alt="broken">
		<img id="healthy" src="/images/ok.png" alt="healthy">
		<img id="distorted" src="/images/ok.png" alt="distorted">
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
		// Phase XB3 image fixtures: a real 60×40 PNG for the healthy and
		// distorted <img>s; /images/missing.png 404s on purpose.
		if (url.pathname === '/images/ok.png') {
			res.writeHead(200, { 'Content-Type': 'image/png' });
			res.end(Buffer.from(PNG_60x40, 'base64'));
			return;
		}
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('not found');
	});
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	return server;
}

// --- #22118: 20-scenario matrix fixtures ---

const matrixPages = {
	'/m/hidden': `<!doctype html><html><head><style>
		#hidden-button { display: none; }
	</style></head><body>
		<div><button id="hidden-button">Never Visible</button><button id="visible-button">Visible</button></div>
	</body></html>`,
	'/m/container-escape': `<!doctype html><html><head><style>
		.outer { width: 300px; height: 60px; overflow: visible; position: relative; }
		#escapee { position: absolute; left: 0; top: 0; width: 600px; height: 40px; }
	</style></head><body>
		<div class="outer"><div id="escapee">Child wider than its container</div></div>
	</body></html>`,
	'/m/scroll-areas': `<!doctype html><html><head><style>
		.legit { width: 200px; height: 100px; overflow: auto; }
		#bad { width: 200px; height: 40px; overflow: hidden; white-space: nowrap; }
	</style></head><body>
		<div class="legit"><table><tr><td>Column A</td><td>Column B</td><td>Column C</td><td>Column D</td></tr></table></div>
		<div id="bad">Content that is genuinely wider than the box and clipped without ellipsis</div>
	</body></html>`,
	'/m/flex-grid': `<!doctype html><html><head><style>
		.flexrow { display: flex; gap: 8px; }
		.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
		.item { padding: 12px; background: #eee; }
	</style></head><body>
		<div class="flexrow"><div class="item">One</div><div class="item">Two</div><div class="item">Three</div></div>
		<div class="grid"><div class="item">G1</div><div class="item">G2</div><div class="item">G3</div><div class="item">G4</div></div>
	</body></html>`,
	'/m/sticky-nav': `<!doctype html><html><head><style>
		nav { position: sticky; top: 0; background: #fff; border-bottom: 1px solid #ccc; padding: 8px; }
		.spacer { height: 3000px; }
	</style></head><body>
		<nav><button id="nav-home">Home</button><button id="nav-about">About</button></nav>
		<div class="spacer"><p>Long scrollable content below the sticky nav</p></div>
	</body></html>`,
	'/m/animated': `<!doctype html><html><head><style>
		@keyframes slide { from { transform: translateX(0); } to { transform: translateX(80px); } }
		#mover { animation: slide 3s ease-in-out infinite alternate; width: 100px; height: 40px; background: #ccf; }
	</style></head><body>
		<div id="mover">Animated</div><button id="static-btn">Static</button>
	</body></html>`,
	'/m/large-dom': (() => {
		const items = Array.from({ length: 1200 }, (_, i) => `<button id="btn-${i}">Item ${i}</button>`).join('');
		return `<!doctype html><html><head><style>.wrap { width: 640px; }</style></head><body><div class="wrap">${items}</div></body></html>`;
	})(),
	'/m/misaligned': `<!doctype html><html><head><style>
		.row button { display: inline-block; vertical-align: top; width: 120px; height: 32px; }
		#al-off { margin-top: 18px; }
	</style></head><body>
		<div class="row"><button id="al-a">A</button><button id="al-b">B</button><button id="al-off" style="margin-top: 18px">Off</button></div>
	</body></html>`,
	'/m/password': `<!doctype html><html><head><style>
		form { width: 300px; }
		#user, #pass { width: 260px; }
	</style></head><body>
		<form><label>User<input id="user" value="user@example.com"></label>
		<label>Pass<input id="pass" type="password" value="supersecret-value"></label>
		<button type="submit">Sign in</button></form>
	</body></html>`,
	'/m/stacking-conflict': `<!doctype html><html><head><style>
		/* Phase 06 §11: a dropdown (intent) painted BEHIND later ordinary
		   positioned content with a higher z-index — the classic stacking
		   bug the raw z-index-only rules miss/misjudge. */
		.menu { position: relative; z-index: auto; }
		.dropdown-menu { position: absolute; top: 30px; left: 0; width: 140px; height: 90px; background: #ffd; border: 1px solid #999; }
		.content-block { position: relative; z-index: 3; width: 400px; height: 300px; background: #eee; }
	</style></head><body>
		<div class="menu"><button id="dd-trigger">Open</button>
			<div class="dropdown-menu" id="dd"><button id="dd-item">Item</button></div>
		</div>
		<div class="content-block" id="content-block">Ordinary page content that should never cover a dropdown.</div>
	</body></html>`,
	'/m/sticky-obstruction': `<!doctype html><html><head><style>
		/* Phase 06 §6.5: sticky nav overlapping an interactive control —
		   the control is pushed up INTO the nav band via negative margin
		   and stays obstructed at every scroll offset. */
		nav { position: sticky; top: 0; height: 48px; background: #fff; border-bottom: 1px solid #ccc; z-index: 10; }
		.spacer { height: 3000px; }
		#victim { position: fixed; left: 20px; top: 20px; width: 140px; height: 30px; z-index: 1; }
	</style></head><body>
		<nav><button id="nav-a">A</button><button id="nav-b">B</button></nav>
		<div class="spacer">
			<p>Long content.</p>
			<button id="victim">Obstructed by nav</button>
			<button id="free" style="margin-top: 900px;">Free button far below</button>
		</div>
	</body></html>`,
	'/m/sticky-clean': `<!doctype html><html><head><style>
		nav { position: sticky; top: 0; height: 48px; background: #fff; border-bottom: 1px solid #ccc; z-index: 10; }
		.spacer { height: 3000px; padding-top: 100px; }
	</style></head><body>
		<nav><button id="nav-a">A</button></nav>
		<div class="spacer"><button id="below">Below the nav</button></div>
	</body></html>`,
};

Object.assign(pages, matrixPages);
