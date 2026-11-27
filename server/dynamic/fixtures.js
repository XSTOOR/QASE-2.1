/**
 * Browser fixtures for the Phase 8 dynamic engine matrix (8.6).
 *
 * Dedicated deterministic pages exercising each monitored behavior —
 * expected dynamic behavior (spinner, carousel, live counter) with ZERO
 * defects, plus seeded defects for every detector family. Served via
 * http.createServer on 127.0.0.1:0, mirroring the QA Lab fixture pattern.
 */

export function createDynamicFixture() {
	const state = { hitCounts: new Map() };

	const handler = (req, res) => {
		const url = req.url ?? '/';
		if (url.startsWith('/api/delay')) {
			// Delayed content API: 1200ms.
			setTimeout(() => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ items: [{ name: 'Widget A' }, { name: 'Widget B' }] }));
			}, 1200);
			return true;
		}
		if (url.startsWith('/api/fail')) {
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'boom' }));
			return true;
		}
		const pages = {
			'/': PAGE_HOME,
			'/accordion': PAGE_ACCORDION,
			'/spinner': PAGE_SPINNER,
			'/expected-noise': PAGE_EXPECTED_NOISE,
			'/flicker': PAGE_FLICKER,
			'/disappear': PAGE_DISAPPEAR,
			'/delayed-content': PAGE_DELAYED,
			'/stuck-loading': PAGE_STUCK_LOADING,
			'/autocomplete': PAGE_AUTOCOMPLETE,
			'/nav-drawer': PAGE_NAV_DRAWER,
			'/waapi': PAGE_WAAPI,
			'/spa': PAGE_SPA,
			'/never-appears': PAGE_NEVER_APPEARS,
			'/layout-shift': PAGE_LAYOUT_SHIFT,
			'/broken-nav': PAGE_BROKEN_NAV,
		};
		const page = pages[url.split('?')[0]] ?? pages['/'];
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(page);
		return true;
	};

	const listen = () => new Promise(resolve => {
		const server = require_http().createServer(handler);
		server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
	});

	return { listen };
}

// Node http via ESM import (kept at bottom to keep fixture strings readable).
import http from 'node:http';
function require_http() { return http; }

// ------------------------------------------------------------------ pages

const STYLE = `<style>
body { font-family: sans-serif; margin: 20px; }
.spinner { width: 40px; height: 40px; border: 5px solid #28d; border-radius: 50%; border-top-color: transparent; animation: qspin 1.2s linear infinite; }
@keyframes qspin { to { transform: rotate(360deg); } }
.carousel { display: flex; overflow: hidden; width: 200px; height: 60px; }
.carousel-track { display: flex; animation: qslide 6s linear infinite; }
@keyframes qslide { to { transform: translateX(-33%); } }
.acc-panel { max-height: 0; overflow: hidden; transition: max-height 2.4s ease; }
.acc.open .acc-panel { max-height: 200px; }
.nav-drawer { position: fixed; left: -240px; top: 0; bottom: 0; width: 240px; background: #235; transition: left 0.4s ease; }
.nav-drawer.open { left: 0; }
.suggestion-box { display: none; }
.suggest-open .suggestion-box { display: block; }
</style>`;

/** Home: everything expected — spinner resolves, carousel rotates, live counter ticks. NO defects. */
const PAGE_HOME = `<!doctype html><html><head>${STYLE}</head><body>
<h1>Dynamic QA fixture</h1>
<nav><a href="/accordion">Accordion</a> <a href="/flicker">Flicker</a> <a href="/delayed-content">Delayed</a></nav>
<div id="live-counter" aria-live="polite">Count: 0</div>
<div class="carousel"><div class="carousel-track"><span>Slide 1</span><span>Slide 2</span><span>Slide 3</span><span>Slide 4</span></div></div>
<div id="busy" class="spinner" hidden aria-hidden="true"></div>
<button id="load">Load</button>
<div id="out"></div>
<script>
  let n = 0;
  setInterval(() => { document.getElementById('live-counter').textContent = 'Count: ' + (++n); }, 700);
  document.getElementById('load').addEventListener('click', () => {
    document.getElementById('busy').hidden = false;
    fetch('/api/delay').then(r => r.json()).then(d => {
      document.getElementById('out').textContent = d.items.map(i => i.name).join(', ');
      document.getElementById('busy').hidden = true;
    }).catch(() => {});
  });
</script>
</body></html>`;

/** Accordion: 2.4s transition, opens on click — expected animation lifecycle. */
const PAGE_ACCORDION = `<!doctype html><html><head>${STYLE}</head><body>
<h1>Accordion</h1>
<div class="acc" id="acc">
  <button aria-expanded="false" id="acc-btn">Section</button>
  <div class="acc-panel" id="acc-panel"><p>Hidden content body text for the accordion panel</p></div>
</div>
<script>
  document.getElementById('acc-btn').addEventListener('click', () => {
    const acc = document.getElementById('acc');
    acc.classList.toggle('open');
    document.getElementById('acc-btn').setAttribute('aria-expanded', acc.classList.contains('open') ? 'true' : 'false');
  });
</script>
</body></html>`;

/** Spinner page: legitimate wait with in-flight request, then resolution. */
const PAGE_SPINNER = `<!doctype html><html><head>${STYLE}</head><body>
<div id="busy" class="spinner" hidden aria-hidden="true"></div>
<button id="go">Fetch</button>
<div id="result"></div>
<script>
  document.getElementById('go').addEventListener('click', () => {
    document.getElementById('busy').hidden = false;
    fetch('/api/delay').then(r => r.json()).then(d => {
      document.getElementById('result').textContent = 'loaded';
      document.getElementById('busy').hidden = true;
    }).catch(() => {});
  });
</script>
</body></html>`;

/** Expected noise: timestamp text + live counter + carousel — zero findings. */
const PAGE_EXPECTED_NOISE = `<!doctype html><html><head>${STYLE}</head><body>
<div id="clock">00:00:00</div>
<div id="live-counter" aria-live="polite">Count: 0</div>
<div class="carousel"><div class="carousel-track"><span>A</span><span>B</span><span>C</span><span>D</span></div></div>
<script>
  setInterval(() => { document.getElementById('clock').textContent = new Date().toTimeString().slice(0, 8); }, 500);
  let n = 0;
  setInterval(() => { document.getElementById('live-counter').textContent = 'Count: ' + (++n); }, 600);
</script>
</body></html>`;

/** Flicker: seeded defect — visibility toggles every 120ms. */
const PAGE_FLICKER = `<!doctype html><html><head>${STYLE}</head><body>
<div id="flicker">Flickering box</div>
<div id="stable">Stable box</div>
<script>
  let on = true;
  setInterval(() => { on = !on; document.getElementById('flicker').style.visibility = on ? 'visible' : 'hidden'; }, 120);
</script>
</body></html>`;

/** Disappearance: element fades out mid-animation and stays gone. */
const PAGE_DISAPPEAR = `<!doctype html><html><head>${STYLE}</head><body>
<div id="target" style="width:80px;height:40px;background:#d47;transition:opacity 1.5s;">Disappearing</div>
<script>
  setTimeout(() => { document.getElementById('target').style.opacity = '0'; }, 200);
  setTimeout(() => { document.getElementById('target').style.display = 'none'; }, 900);
</script>
</body></html>`;

/** Delayed content: slow API, then render — server-slow, works. */
const PAGE_DELAYED = `<!doctype html><html><head>${STYLE}</head><body>
<div id="busy" class="spinner" hidden aria-hidden="true"></div>
<button id="load">Load data</button>
<div id="results" hidden><ul id="results-list"></ul></div>
<script>
  document.getElementById('load').addEventListener('click', () => {
    document.getElementById('busy').hidden = false;
    fetch('/api/delay').then(r => r.json()).then(data => {
      const list = document.getElementById('results-list');
      list.innerHTML = '';
      for (const item of data.items) { const li = document.createElement('li'); li.textContent = item.name; list.appendChild(li); }
      document.getElementById('results').hidden = false;
      document.getElementById('busy').hidden = true;
    }).catch(() => {});
  });
</script>
</body></html>`;

/** Stuck loading: spinner shows, response ok, spinner NEVER dismissed. */
const PAGE_STUCK_LOADING = `<!doctype html><html><head>${STYLE}</head><body>
<div id="busy" class="spinner" hidden aria-hidden="true"></div>
<button id="load-stuck">Load (stuck)</button>
<script>
  document.getElementById('load-stuck').addEventListener('click', () => {
    document.getElementById('busy').hidden = false;
    fetch('/api/delay').then(() => {}).catch(() => {});
  });
</script>
</body></html>`;

/** Autocomplete: suggestions appear in time on typing — expected component. */
const PAGE_AUTOCOMPLETE = `<!doctype html><html><head>${STYLE}</head><body>
<div class="suggest" id="suggest">
  <input id="q" aria-autocomplete="list" placeholder="Search widgets" autocomplete="off">
  <ul class="suggestion-box" id="suggestions" role="listbox"></ul>
</div>
<script>
  document.getElementById('q').addEventListener('input', (e) => {
    const box = document.getElementById('suggestions');
    const ul = document.getElementById('suggestions');
    ul.innerHTML = '';
    for (const word of ['widget', 'wrench', 'wizard']) {
      if (word.startsWith(e.target.value.toLowerCase()) && e.target.value) {
        const li = document.createElement('li'); li.textContent = word; ul.appendChild(li);
      }
    }
    document.getElementById('suggest').classList.add('suggest-open');
  });
</script>
</body></html>`;

/** Nav drawer: mobile responsive nav, opens via hamburger. */
const PAGE_NAV_DRAWER = `<!doctype html><html><head>${STYLE}</head><body>
<button id="hamburger" class="hamburger" aria-expanded="false">☰ Menu</button>
<div class="nav-drawer" id="drawer"><nav><a href="/">Home</a> <a href="/accordion">Accordion</a></nav></div>
<script>
  document.getElementById('hamburger').addEventListener('click', () => {
    const drawer = document.getElementById('drawer');
    drawer.classList.toggle('open');
    document.getElementById('hamburger').setAttribute('aria-expanded', drawer.classList.contains('open') ? 'true' : 'false');
  });
</script>
</body></html>`;

/** WAAPI: script-driven animation with keyframes. */
const PAGE_WAAPI = `<!doctype html><html><head>${STYLE}</head><body>
<div id="waapi-box" style="width:80px;height:80px;background:#4a8;">WAAPI</div>
<button id="animate">Animate</button>
<script>
  document.getElementById('animate').addEventListener('click', () => {
    document.getElementById('waapi-box').animate(
      [{ transform: 'translateX(0px)' }, { transform: 'translateX(200px)' }],
      { duration: 1000, iterations: 1, fill: 'forwards' }
    );
  });
</script>
</body></html>`;

/** SPA: pushState navigation with content swap. */
const PAGE_SPA = `<!doctype html><html><head>${STYLE}</head><body>
<nav id="app-nav"><a href="#" id="spa-link">SPA route</a></nav>
<main id="view"><h1 id="page-title">Home view</h1><p id="page-body">Products catalog list of all items for sale with prices</p></main>
<script>
  document.getElementById('spa-link').addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState({}, '', '/results');
    document.getElementById('page-title').textContent = 'Results view';
    document.getElementById('page-body').textContent = 'Search results with filters and sorting options';
  });
</script>
</body></html>`;

/** Never-appears: button that never opens its dropdown (seeded defect). */
const PAGE_NEVER_APPEARS = `<!doctype html><html><head>${STYLE}</head><body>
<div class="menu never">
  <button id="broken-btn" aria-haspopup="menu" aria-expanded="false">Broken</button>
  <ul class="dropdown" id="dd-never" role="menu" style="display:none;position:absolute;"><li role="menuitem">Nothing</li></ul>
</div>
<script>
  // The broken button never opens its dropdown (seeded defect).
</script>
</body></html>`;

/** Layout shift: content pushed down mid-view (seeded defect). */
const PAGE_LAYOUT_SHIFT = `<!doctype html><html><head>${STYLE}</head><body>
<div id="shifter" style="height:20px;background:#8ac;">Shifter</div>
<div id="pushed" style="height:40px;background:#ca8;">Pushed content below the shifter</div>
<script>
  setTimeout(() => { document.getElementById('shifter').style.height = '120px'; }, 400);
</script>
</body></html>`;

/** Broken navigation: link whose handler errors, navigation never happens. */
const PAGE_BROKEN_NAV = `<!doctype html><html><head>${STYLE}</head><body>
<a href="/accordion" id="broken-nav">Accordion</a>
<script>
  document.getElementById('broken-nav').addEventListener('click', (e) => {
    e.preventDefault();
    throw new Error('seeded broken navigation handler');
  });
</script>
</body></html>`;

/** Exported for direct use in tests that build their own server. */
export const FIXTURE_PAGES = Object.freeze({
	home: PAGE_HOME,
	accordion: PAGE_ACCORDION,
	spinner: PAGE_SPINNER,
	expectedNoise: PAGE_EXPECTED_NOISE,
	flicker: PAGE_FLICKER,
	disappear: PAGE_DISAPPEAR,
	delayed: PAGE_DELAYED,
	stuckLoading: PAGE_STUCK_LOADING,
	autocomplete: PAGE_AUTOCOMPLETE,
	navDrawer: PAGE_NAV_DRAWER,
	waapi: PAGE_WAAPI,
	spa: PAGE_SPA,
	neverAppears: PAGE_NEVER_APPEARS,
	layoutShift: PAGE_LAYOUT_SHIFT,
	brokenNav: PAGE_BROKEN_NAV,
});

export const FIXTURE_ROUTES = Object.freeze({
	'/': PAGE_HOME,
	'/accordion': PAGE_ACCORDION,
	'/spinner': PAGE_SPINNER,
	'/expected-noise': PAGE_EXPECTED_NOISE,
	'/flicker': PAGE_FLICKER,
	'/disappear': PAGE_DISAPPEAR,
	'/delayed-content': PAGE_DELAYED,
	'/stuck-loading': PAGE_STUCK_LOADING,
	'/autocomplete': PAGE_AUTOCOMPLETE,
	'/nav-drawer': PAGE_NAV_DRAWER,
	'/waapi': PAGE_WAAPI,
	'/spa': PAGE_SPA,
	'/never-appears': PAGE_NEVER_APPEARS,
	'/layout-shift': PAGE_LAYOUT_SHIFT,
	'/broken-nav': PAGE_BROKEN_NAV,
});

/**
 * Starts the dynamic fixture server.
 * Returns { url, close } on an ephemeral loopback port.
 */
export function startDynamicFixture() {
	const server = http.createServer((req, res) => {
		const path = (req.url ?? '/').split('?')[0];
		if (path.startsWith('/api/delay')) {
			setTimeout(() => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ items: [{ name: 'Widget A' }, { name: 'Widget B' }] }));
			}, 1200);
			return;
		}
		if (path.startsWith('/api/fail')) {
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'boom' }));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(FIXTURE_ROUTES[path] ?? FIXTURE_ROUTES['/']);
	});
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				url: `http://127.0.0.1:${server.address().port}/`,
				close: () => new Promise(done => server.closeAllConnections?.() ?? server.close(done)),
			});
		});
	});
}
