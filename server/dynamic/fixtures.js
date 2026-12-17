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
			// Phase 09 Stage 4 (#23933): the four service-validation routes the
			// SF suites previously built inline — now first-class fixture pages.
			'/infinite-scroll': PAGE_INFINITE_SCROLL,
			'/skeleton': PAGE_SKELETON,
			'/lazy-images': PAGE_LAZY_IMAGES,
			'/soft-nav': PAGE_SOFT_NAV,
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

/** Infinite scroll: sentinel appends bounded batches on intersection (expected behavior). */
const PAGE_INFINITE_SCROLL = `<!doctype html><html><head>${STYLE}<style>
.batch { border: 1px solid #abc; margin: 6px 0; padding: 10px; }
#sentinel { height: 10px; }
</style></head><body>
<main id="feed"><div class="batch">Batch 0</div></main>
<div id="sentinel"></div>
<script>
  let batchCount = 0;
  const limit = 8; // bounded — the feed terminates honestly
  const io = new IntersectionObserver((entries) => {
    if (!entries[0].isIntersecting || batchCount >= limit) return;
    batchCount += 1;
    const batch = document.createElement('div');
    batch.className = 'batch';
    batch.textContent = 'Batch ' + batchCount;
    document.getElementById('feed').appendChild(batch);
  }, { rootMargin: '0px' });
  io.observe(document.getElementById('sentinel'));
</script>
</body></html>`;

/** Skeleton: skeleton placeholders resolve to real content (expected behavior). */
const PAGE_SKELETON = `<!doctype html><html><head>${STYLE}<style>
.skeleton { background: #d5dbe5; border-radius: 4px; height: 16px; width: 200px; animation: qpulse 1.2s ease-in-out infinite; }
@keyframes qpulse { 0%,100% { opacity: 1; } 50% { opacity: 0.55; } }
</style></head><body>
<main id="content">
  <div class="skeleton" id="sk-1"></div>
  <div class="skeleton" id="sk-2"></div>
</main>
<script>
  setTimeout(() => {
    const main = document.getElementById('content');
    main.innerHTML = '<h1 id="real-title">Loaded article</h1><p id="real-body">The real content replaced the skeleton placeholders after loading completed.</p>';
  }, 900);
</script>
</body></html>`;

/** Lazy images: below-the-fold img elements gain real src on intersection (expected behavior). */
const PAGE_LAZY_IMAGES = `<!doctype html><html><head>${STYLE}<style>
img.lazy { min-height: 60px; width: 120px; background: #cce; display: block; margin: 8px 0; }
</style></head><body>
<main id="gallery">
  <img class="lazy" data-src="/img/one.svg" alt="Lazy one">
  <img class="lazy" data-src="/img/two.svg" alt="Lazy two">
  <img class="lazy" data-src="/img/three.svg" alt="Lazy three">
</main>
<script>
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target;
      if (!img.src && img.dataset.src) img.src = img.dataset.src;
      io.unobserve(img);
    }
  });
  document.querySelectorAll('img.lazy').forEach(img => io.observe(img));
</script>
</body></html>`;

/** Soft navigation: URL + content change without a real navigation event (SPA). */
const PAGE_SOFT_NAV = `<!doctype html><html><head>${STYLE}</head><body>
<nav id="soft-nav"><a href="#" id="soft-link">Open results</a></nav>
<main id="soft-view"><h1 id="soft-title">Listing view</h1><p id="soft-body">All products on the listing page with categories and stock levels</p></main>
<script>
  document.getElementById('soft-link').addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState({}, '', '/soft-results');
    document.getElementById('soft-title').textContent = 'Results view';
    document.getElementById('soft-body').textContent = 'Filtered search results with relevance and price ordering';
  });
</script>
</body></html>`;

/** Never-starts: a declared transition that never runs (Phase 09 D4).
 * The element declares a 0.5s opacity transition but nothing ever triggers it
 * — no class is ever added, no style changes. The CSS-declared reader sees the
 * declaration; no WAAPI/completion/CDP record ever appears. */
const PAGE_NEVER_STARTS = `<!doctype html><html><head>${STYLE}</head><body>
<div id="never-starts-target" style="opacity:1;transition:opacity 0.5s;">Never animates</div>
<script>
  // Intentionally never triggered (seeded defect).
</script>
</body></html>`;

/** Flicker on an id-less container (Phase 09 D8): the flickering element has
 * NO id and NO unique class — only its text and a shared class. The engine
 * must build a selector from the fingerprint without an #id. */
const PAGE_FLICKER_CLASSLESS = `<!doctype html><html><head>${STYLE}</head><body>
<div class="box shared">Classless flickering box</div>
<div class="box shared">Classless stable box</div>
<script>
  let on = true;
  setInterval(() => { on = !on; document.querySelector('.box').style.visibility = on ? 'visible' : 'hidden'; }, 120);
</script>
</body></html>`;

/** Shadow DOM mutations (Phase 09 B): a custom element with an OPEN shadow
 * root that mutates on demand (child add, attribute flip, text change), a
 * custom element that ATTACHES its root only after a click (dynamic attach),
 * and a CLOSED-root element (must be reported inaccessible, never bypassed). */
const PAGE_SHADOW_DOM = `<!doctype html><html><head>${STYLE}</head><body>
<h1>Shadow DOM fixture</h1>
<live-list id="live-list"></live-list>
<lazy-panel id="lazy-panel">Lazy host</lazy-panel>
<opaque-box id="opaque-box">Closed root host</opaque-box>
<button id="shadow-add">Add shadow item</button>
<button id="shadow-attach">Attach lazy root</button>
<script>
  class LiveList extends HTMLElement {
    constructor() { super(); this.root = this.attachShadow({ mode: 'open' }); this.root.innerHTML = '<ul><li id="s-item">Initial item</li></ul>'; }
  }
  customElements.define('live-list', LiveList);
  class LazyPanel extends HTMLElement {}
  customElements.define('lazy-panel', LazyPanel);
  class OpaqueBox extends HTMLElement {
    constructor() { super(); this.root = this.attachShadow({ mode: 'closed' }); this.root.innerHTML = '<span>secret content</span>'; }
  }
  customElements.define('opaque-box', OpaqueBox);
  document.getElementById('shadow-add').addEventListener('click', () => {
    const list = document.getElementById('live-list').root.querySelector('ul');
    const li = document.createElement('li'); li.id = 's-new'; li.textContent = 'Added ' + list.children.length;
    list.appendChild(li);
    list.firstElementChild.setAttribute('data-state', 'updated');
    // A genuine characterData mutation: nodeValue edit on the existing text node
    // (textContent replacement would be a childList remove+add pair instead).
    list.firstElementChild.firstChild.nodeValue = 'Mutated initial item';
  });
  document.getElementById('shadow-attach').addEventListener('click', () => {
    const host = document.getElementById('lazy-panel');
    if (host.shadowRoot === null) { host.root = host.attachShadow({ mode: 'open' }); host.root.innerHTML = '<p id="lazy-content">Lazy shadow content</p>'; }
  });
</script>
</body></html>`;

/** Iframe mutations (Phase 09 B): a same-origin child frame whose content
 * mutates on demand (its own document, reachable by the collector), plus a
 * dynamically-inserted second frame. */
const PAGE_IFRAME = `<!doctype html><html><head>${STYLE}</head><body>
<h1>Iframe fixture</h1>
<iframe id="frame-one" name="frame-one" src="/frame-child" title="First child frame"></iframe>
<button id="add-frame">Add second frame</button>
<div id="frame-slot"></div>
<script>
  document.getElementById('add-frame').addEventListener('click', () => {
    const f = document.createElement('iframe');
    f.id = 'frame-two'; f.name = 'frame-two'; f.src = '/frame-child-two';
    document.getElementById('frame-slot').appendChild(f);
  });
</script>
</body></html>`;

const PAGE_FRAME_CHILD = `<!doctype html><html><head>${STYLE}</head><body>
<h2 id="child-title">Frame one content</h2>
<ul id="child-list"><li id="c-item">Frame item</li></ul>
<button id="frame-mutate">Mutate inside frame</button>
<script>
  document.getElementById('frame-mutate').addEventListener('click', () => {
    const list = document.getElementById('child-list');
    const li = document.createElement('li'); li.id = 'c-new'; li.textContent = 'Frame item ' + list.children.length;
    list.appendChild(li);
    document.getElementById('child-title').textContent = 'Frame one mutated';
  });
</script>
</body></html>`;

const PAGE_FRAME_CHILD_TWO = `<!doctype html><html><head>${STYLE}</head><body>
<h2 id="child-two-title">Frame two content</h2>
<script>
  // Static second frame — attached dynamically by the parent page.
</script>
</body></html>`;

/** Cross-group move (Phase 09 B): a list item reparented from one container
 * to another with a pause between remove and add (so they land in DIFFERENT
 * mutation groups) — the cross-group fingerprint-pair heuristic's fixture. */
const PAGE_MOVE = `<!doctype html><html><head>${STYLE}</head><body>
<ul id="from-list"><li id="mover" class="task">Movable item</li></ul>
<ul id="to-list"><li class="task">Static item</li></ul>
<button id="do-move">Move item across containers</button>
<script>
  document.getElementById('do-move').addEventListener('click', () => {
    const mover = document.getElementById('mover');
    const from = document.getElementById('from-list');
    const to = document.getElementById('to-list');
    // Split the remove and the add across macrotasks so they land in
    // different mutation batches (different groups after grouping).
    from.removeChild(mover);
    setTimeout(() => { to.appendChild(mover); }, 250);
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
	neverStarts: PAGE_NEVER_STARTS,
	flickerClassless: PAGE_FLICKER_CLASSLESS,
	shadowDom: PAGE_SHADOW_DOM,
	iframe: PAGE_IFRAME,
	frameChild: PAGE_FRAME_CHILD,
	frameChildTwo: PAGE_FRAME_CHILD_TWO,
	move: PAGE_MOVE,
	infiniteScroll: PAGE_INFINITE_SCROLL,
	skeleton: PAGE_SKELETON,
	lazyImages: PAGE_LAZY_IMAGES,
	softNav: PAGE_SOFT_NAV,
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
	'/infinite-scroll': PAGE_INFINITE_SCROLL,
	'/skeleton': PAGE_SKELETON,
	'/lazy-images': PAGE_LAZY_IMAGES,
	'/soft-nav': PAGE_SOFT_NAV,
	'/never-starts': PAGE_NEVER_STARTS,
	'/flicker-classless': PAGE_FLICKER_CLASSLESS,
	'/shadow-dom': PAGE_SHADOW_DOM,
	'/iframe': PAGE_IFRAME,
	'/frame-child': PAGE_FRAME_CHILD,
	'/frame-child-two': PAGE_FRAME_CHILD_TWO,
	'/move': PAGE_MOVE,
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
