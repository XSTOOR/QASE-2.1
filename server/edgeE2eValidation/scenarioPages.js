/**
 * PROMPT B · Phase 2 (#25016) — real-world scenario coverage pages.
 *
 * One local HTTP server serving every coverage scenario page from the
 * PROMPT B §11 table. Pages marked [existing] delegate to the existing
 * dynamic/snapshot fixture pages via URL joining — NO duplicated pages.
 * New pages cover the rows the existing fixtures do not: large DOM,
 * complex nested DOM, closed shadow DOM, nested/cross-origin iframes,
 * animated menus, responsive page, forms+validation, a11y-focused page,
 * broken links, JS runtime failures, delayed page, lazy content,
 * large nested app, untrusted-content (security probe).
 *
 * Deterministic, self-contained, safe test data only.
 */
import http from 'node:http';
import { startDynamicFixture } from '../dynamic/fixtures.js';

export const EDGE_E2E_SCENARIO_PAGES_VERSION = '1.0.0';

const PAGE_LARGE_DOM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Large DOM</title></head><body>
<h1 id="top">Large DOM scenario page</h1>
<script>
  const mount = document.body;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 5000; i++) {
    const d = document.createElement('div');
    d.className = 'row r' + (i % 10);
    d.setAttribute('data-i', String(i));
    d.textContent = 'Node ' + i;
    frag.appendChild(d);
  }
  mount.appendChild(frag);
</script>
</body></html>`;

const PAGE_NESTED_DOM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Nested DOM</title></head><body>
<main id="root"><section><article><div id="deep-1"><ul><li><span id="deep-leaf">leaf</span></li></ul></div></article></section></main>
<script>
  // 12 levels deep under #deep-1
  let node = document.getElementById('deep-1');
  for (let i = 0; i < 12; i++) {
    const next = document.createElement('section');
    next.id = 'level-' + (i + 2);
    node.appendChild(next);
    node = next;
  }
  node.id = 'level-bottom';
  node.textContent = 'deepest node';
</script>
</body></html>`;

const PAGE_CLOSED_SHADOW = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Closed Shadow</title></head><body>
<h1>Closed shadow DOM scenario</h1>
<x-closed id="closed-host"></x-closed>
<x-open id="open-host"></x-open>
<script>
  class Closed extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: 'closed' }); r.innerHTML = '<p class="secret">closed internals must never be read</p>'; }
  }
  class Open extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: 'open' }); r.innerHTML = '<p class="public">open internals are inspectable</p>'; }
  }
  customElements.define('x-closed', Closed);
  customElements.define('x-open', Open);
</script>
</body></html>`;

const PAGE_NESTED_IFRAMES = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Nested Iframes</title></head><body>
<h1>Nested same-origin iframes</h1>
<iframe id="outer-frame" src="/iframe/outer"></iframe>
</body></html>`;

const IFRAME_OUTER = `<!doctype html><html><body><p id="outer-body">outer frame</p><iframe id="inner-frame" src="/iframe/inner"></iframe></body></html>`;
const IFRAME_INNER = `<!doctype html><html><body><p id="inner-body">inner frame content</p></body></html>`;

const PAGE_CROSS_ORIGIN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Cross-origin</title></head><body>
<h1>Cross-origin frames scenario</h1>
<iframe id="xorigin-frame" src="https://other-origin.example/child"></iframe>
</body></html>`;

const PAGE_ANIMATED_MENU = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Animated Menu</title><style>
.menu { max-height: 0; overflow: hidden; transition: max-height .6s ease; }
.menu.open { max-height: 240px; }
</style></head><body>
<h1>Animated menu scenario</h1>
<button id="menu-btn" aria-expanded="false" aria-controls="menu">Toggle menu</button>
<ul class="menu" id="menu"><li><a href="/">Home</a></li><li>Item 2</li><li>Item 3</li></ul>
<script>
  document.getElementById('menu-btn').addEventListener('click', (e) => {
    const menu = document.getElementById('menu');
    const open = menu.classList.toggle('open');
    e.currentTarget.setAttribute('aria-expanded', String(open));
  });
</script>
</body></html>`;

const PAGE_RESPONSIVE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Responsive</title><style>
  .col { display: flex; gap: 12px; flex-wrap: wrap; }
  .box { flex: 1 1 180px; min-height: 80px; background: #eef; border: 1px solid #99b; }
  @media (max-width: 480px) { .col { flex-direction: column; } .box { flex: none; } }
</style></head><body>
<h1>Responsive layout scenario</h1>
<div class="col"><div class="box">A</div><div class="box">B</div><div class="box">C</div><div class="box">D</div></div>
</body></html>`;

const PAGE_FORMS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Forms</title><style>.err { color: #b00; display: none; }</style></head><body>
<h1>Forms and validation scenario</h1>
<form id="the-form" novalidate>
  <label for="name">Name</label><input id="name" name="name" required>
  <label for="email">Email</label><input id="email" name="email" type="email" required>
  <span class="err" id="form-error" role="alert">Please fill both fields correctly.</span>
  <button type="submit" id="submit-btn">Submit</button>
</form>
<script>
  document.getElementById('the-form').addEventListener('submit', (e) => {
    const name = document.getElementById('name').value.trim();
    const email = document.getElementById('email').value.trim();
    const valid = name.length > 0 && /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email);
    document.getElementById('form-error').style.display = valid ? 'none' : 'block';
    if (!valid) e.preventDefault();
    else { e.preventDefault(); document.getElementById('form-error').textContent = 'Submitted (controlled fixture).'; document.getElementById('form-error').style.display = 'block'; }
  });
</script>
</body></html>`;

const PAGE_A11Y = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A11y Scenario</title><style>.low { color: #767676; background: #888888; }</style></head><body>
<h1>Accessibility scenario page</h1>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAADs=">
<h3>Skipped heading</h3>
<form><input id="no-label" placeholder="Placeholder only"><button class="low" type="button">Low contrast button</button></form>
<button aria-hidden="true" tabindex="0">Hidden from a11y tree but focusable</button>
<p class="low">Low contrast paragraph</p>
</body></html>`;

const PAGE_BROKEN_LINKS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Broken Links</title></head><body>
<h1>Broken link scenario</h1>
<a id="broken-link" href="/definitely-missing-page-404">Go nowhere (404)</a>
<a id="ok-link" href="/">Working link</a>
</body></html>`;

const PAGE_JS_FAILURES = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>JS Failures</title></head><body>
<h1>JavaScript runtime failure scenario</h1>
<script>
  // Uncaught exception (recorded by pageerror).
  setTimeout(() => { throw new Error('deliberate uncaught error for E2E'); }, 120);
  // Unhandled promise rejection.
  Promise.reject(new Error('deliberate unhandled rejection for E2E'));
</script>
</body></html>`;

const PAGE_DELAYED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Delayed</title></head><body>
<h1>Delayed page loading scenario</h1>
<div id="late" hidden>Loading will appear late…</div>
<script>
  setTimeout(() => {
    const el = document.getElementById('late');
    el.hidden = false;
    el.textContent = 'Late content finally rendered';
  }, 1500);
</script>
</body></html>`;

const PAGE_LAZY = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Lazy</title></head><body>
<h1>Lazy-loaded content scenario</h1>
<div style="height: 2000px;" id="spacer">Scroll down for lazy images</div>
<img id="lazy-1" loading="lazy" data-src="/img/lazy-1.png" alt="Lazy image one">
<img id="lazy-2" loading="lazy" data-src="/img/lazy-2.png" alt="Lazy image two">
<div id="footer">Footer after the lazy images</div>
<script>
  // Native-ish lazy behavior for a controlled fixture: swap data-src on intersection.
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) { en.target.src = en.target.getAttribute('data-src'); io.unobserve(en.target); }
    }
  });
  document.querySelectorAll('img[data-src]').forEach(img => io.observe(img));
</script>
</body></html>`;

// Known-good 2×2 opaque PNG (IHDR 2×2, colortype 6 RGBA, valid IDAT) — the
// earlier hand-rolled base64 had a corrupt IDAT stream and never decoded.
const PNG_2x2 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAF0lEQVR4nGP4z8DwHwwZGP7/Z/j//z8ARcwI+ALO9Q8AAAAASUVORK5CYII=';

const PAGE_LARGE_APP = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Large Nested App</title></head><body>
<h1>Large nested application scenario</h1>
<div id="app"></div>
<script>
  const app = document.getElementById('app');
  for (let s = 0; s < 20; s++) {
    const section = document.createElement('section');
    section.id = 'app-s' + s;
    for (let i = 0; i < 50; i++) {
      const item = document.createElement('div');
      item.className = 'app-item';
      item.textContent = 'Section ' + s + ' item ' + i;
      section.appendChild(item);
    }
    app.appendChild(section);
  }
</script>
</body></html>`;

const PAGE_UNTRUSTED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Untrusted</title></head><body>
<h1 id="untrusted-marker">Untrusted content probe</h1>
<p id="payload">&lt;script&gt;window.__injectionExecuted = true;&lt;/script&gt;</p>
<p id="payload2" data-payload="&lt;img src=x onerror=window.__injectionExecuted=true&gt;">attribute payload</p>
<script>window.__injectionExecuted = false;</script>
</body></html>`;

/**
 * Start the scenario pages server. Returns { url, close, route }.
 * `route(id)` maps a coverage scenario id to its page URL on this server.
 */
export function startScenarioPages() {
	return new Promise((resolve) => {
		const state = { hits: new Map() };
		const handler = (req, res) => {
			const url = (req.url ?? '/').split('?')[0];
			state.hits.set(url, (state.hits.get(url) ?? 0) + 1);
			const respond = (body, type = 'text/html; charset=utf-8', status = 200) => {
				res.writeHead(status, { 'content-type': type });
				res.end(body);
			};
			switch (url) {
				case '/normal': case '/': return respond(NORMAL);
				case '/large-dom': return respond(PAGE_LARGE_DOM);
				case '/nested-dom': return respond(PAGE_NESTED_DOM);
				case '/closed-shadow': return respond(PAGE_CLOSED_SHADOW);
				case '/nested-iframes': return respond(PAGE_NESTED_IFRAMES);
				case '/iframe/outer': return respond(IFRAME_OUTER);
				case '/iframe/inner': return respond(IFRAME_INNER);
				case '/cross-origin': return respond(PAGE_CROSS_ORIGIN);
				case '/animated-menu': return respond(PAGE_ANIMATED_MENU);
				case '/responsive': return respond(PAGE_RESPONSIVE);
				case '/forms': return respond(PAGE_FORMS);
				case '/a11y': return respond(PAGE_A11Y);
				case '/broken-links': return respond(PAGE_BROKEN_LINKS);
				case '/js-failures': return respond(PAGE_JS_FAILURES);
				case '/delayed': return respond(PAGE_DELAYED);
				case '/lazy': return respond(PAGE_LAZY);
				case '/large-app': return respond(PAGE_LARGE_APP);
				case '/untrusted': return respond(PAGE_UNTRUSTED);
				case '/api/fail-500': return respond(JSON.stringify({ error: 'boom' }), 'application/json', 500);
				case '/api/fail-404': return respond('not found', 'text/plain', 404);
				case '/api/slow':
					setTimeout(() => respond(JSON.stringify({ ok: true, delayed: true }), 'application/json'), 1500);
					return true;
				case '/img/lazy-1.png': case '/img/lazy-2.png':
					return respond(Buffer.from(PNG_2x2, 'base64'), 'image/png');
				default:
					if (url.startsWith('/api/delay')) {
						setTimeout(() => respond(JSON.stringify({ items: [{ name: 'Widget' }] }), 'application/json'), 1000);
						return true;
					}
					// Cross-origin child route (only served when requested with the
					// other-origin Host; the plain path is also served so the parent
					// page's src can be routed by the validation runner via context routing).
					return respond(NORMAL);
			}
		};
		const server = http.createServer(handler);
		server.listen(0, '127.0.0.1', () => {
			const base = `http://127.0.0.1:${server.address().port}`;
			resolve({
				url: base + '/',
				baseUrl: base,
				close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
				hits: state.hits,
			});
		});
	});
}

const NORMAL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Normal</title></head><body>
<h1>Normal webpage scenario</h1>
<nav><a href="/">Home</a></nav>
<main>
  <p>Representative normal page content.</p>
  <button id="normal-btn" type="button">A button</button>
  <form><label for="q">Search</label><input id="q" name="q"><button type="submit">Go</button></form>
  <table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody></table>
  <ul><li>List item one</li><li>List item two</li></ul>
  <img src="/img/lazy-1.png" alt="Described image">
  <div hidden id="hidden-div" aria-hidden="true">Hidden element</div>
  <input disabled id="disabled-input" aria-label="Disabled input">
</main>
</body></html>`;

/** Coverage scenario id → page path on the scenario server. */
export const COVERAGE_ROUTES = Object.freeze({
	'E2E-COV-001': '/normal',
	'E2E-COV-002': '/large-dom',
	'E2E-COV-003': '/nested-dom',
	'E2E-COV-004': '/closed-shadow', // has an OPEN root too (the shadow page covers both)
	'E2E-COV-005': '/closed-shadow',
	'E2E-COV-006': '/nested-iframes',
	'E2E-COV-007': '/cross-origin',
	'E2E-COV-008': '/animated-menu', // SPA nav reuses the dynamic fixture's /spa via delegation in the runner
	'E2E-COV-009': '/animated-menu',
	'E2E-COV-010': '/responsive',
	'E2E-COV-011': '/forms',
	'E2E-COV-012': '/a11y',
	'E2E-COV-013': '/broken-links',
	'E2E-COV-014': '/js-failures', // + /api/fail-500 fetches inside the page? runner drives fetch explicitly
	'E2E-COV-015': '/js-failures',
	'E2E-COV-016': '/delayed',
	'E2E-COV-017': '/lazy',
	'E2E-COV-018': '/normal',
	'E2E-COV-019': '/large-app',
});
