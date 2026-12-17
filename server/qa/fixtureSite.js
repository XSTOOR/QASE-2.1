/**
 * QA Lab: a small site with seeded, realistic defects, used by the engine
 * tests and available at /demo/qa-lab outside production. Every defect is
 * listed in SEEDED_DEFECTS with the detector expected to find it, so detection
 * can be measured instead of assumed. /clean is a defect-free control page for
 * false-positive checks.
 */
import http from 'node:http';
import { workspaceHandler } from './fixtureWorkspace.js';

export const SEEDED_DEFECTS = [
	{ id: 'overlap', detector: 'page.text_overlap', where: '/' },
	{ id: 'clipped', detector: 'page.text_clipped', where: '/' },
	{ id: 'obscured', detector: 'page.control_obscured', where: '/' },
	{ id: 'mobile_overflow', detector: 'page.horizontal_overflow', where: '/ (mobile)' },
	{ id: 'broken_image', detector: 'page.broken_image', where: '/' },
	{ id: 'alt', detector: 'page.image_alt_missing', where: '/' },
	{ id: 'contrast', detector: 'page.low_contrast', where: '/' },
	{ id: 'undefined', detector: 'page.broken_text', where: '/' },
	{ id: 'js_error', detector: 'page.page_error', where: '/' },
	{ id: 'api_500', detector: 'page.failed_request', where: '/' },
	{ id: 'cls', detector: 'page.layout_shift', where: '/' },
	{ id: 'reveal', detector: 'page.hidden_content', where: '/' },
	{ id: 'menu_behind', detector: 'motion.opens_behind', where: '/' },
	{ id: 'menu_offscreen', detector: 'motion.opens_offscreen', where: '/' },
	{ id: 'dead_button', detector: 'motion.dead_control', where: '/' },
	{ id: 'slow_accordion', detector: 'motion.slow_animation', where: '/' },
	{ id: 'dialog_escape', detector: 'motion.escape_does_not_close', where: '/' },
	{ id: 'reduced_motion', detector: 'motion.reduced_motion_ignored', where: '/' },
	{ id: 'stuck_spinner', detector: 'motion.stuck_loader', where: '/' },
	{ id: 'broken_link', detector: 'links.broken', where: '/' },
	{ id: 'form_validation', detector: 'forms.no_validation', where: '/contact' },
	{ id: 'email', detector: 'forms.invalid_email_accepted', where: '/contact' },
	{ id: 'xss', detector: 'security.reflected_xss', where: '/search' },
	{ id: 'redirect', detector: 'security.open_redirect', where: '/login' },
	{ id: 'sql', detector: 'security.sql_error', where: '/product' },
	{ id: 'env', detector: 'security.exposed_file', where: '/.env' },
	{ id: 'git', detector: 'security.exposed_file', where: '/.git/HEAD' },
	{ id: 'csp', detector: 'security.csp_missing', where: 'headers' },
	{ id: 'clickjacking', detector: 'security.clickjacking', where: 'headers' },
	{ id: 'cookie', detector: 'security.cookie_flags', where: 'headers' },
	{ id: 'cors', detector: 'security.cors_reflection', where: 'headers' },
	{ id: 'secret', detector: 'security.client_secret', where: '/ (in /static/app.js)' },
	{ id: 'version', detector: 'security.version_disclosure', where: 'headers' },
	{ id: 'jquery', detector: 'security.vulnerable_library', where: '/' },
	// Phase 11 E (#21824) fixtures — three new pages, each seeded with one
	// specific defect the 32-scenario suite needs on real pages.
	{ id: 'dup_ids', detector: 'page.duplicate_ids', where: '/broken-ids' },
	{ id: 'missing_element', detector: 'snapshot.missing_expected', where: '/missing-cart' },
	{ id: 'disabled_control', detector: 'page.unexplained_disabled', where: '/stuck-checkout' },
	// Navigation Testing Engine (#24507): /navlab carries a Contact link whose
	// href points at /about — a real wrong-destination navigation, executed
	// (clicked) rather than asserted. /navlab-clean is the control: the same
	// Contact link correctly wired to /navlab-contact.
	{ id: 'nav_mismatch', detector: 'navigation.destination_mismatch', where: '/navlab' },
	// Phase 1 (#24530): the full navigation issue set, each seeded as a REAL
	// defect on /nav-full — dead nav button, dropdown misnavigation, missing
	// destination, redirect loop — plus a footer/sidebar so every nav region
	// is discoverable.
	{ id: 'nav_dead_button', detector: 'navigation.non_functional', where: '/nav-full' },
	{ id: 'nav_dropdown_wrong', detector: 'navigation.dropdown_incorrect', where: '/nav-full' },
	{ id: 'nav_missing_page', detector: 'navigation.missing_destination', where: '/nav-full' },
	{ id: 'nav_loop', detector: 'navigation.loop', where: '/nav-full' },
	// Phase 2 (#24532): /scroll-lab carries real scrolling defects — a scroll
	// trap that prevents reaching page-bottom content, a sticky header that
	// covers content (no scroll-margin), a broken back-to-top control (stops
	// at 100 instead of 0), and an infinite-scroll region that stops appending
	// after the first batch. /scroll-lab-clean is the control with all correct.
	{ id: 'scroll_unreachable', detector: 'scrolling.unreachable_content', where: '/scroll-lab' },
	{ id: 'scroll_sticky_cover', detector: 'scrolling.hidden_behind_sticky', where: '/scroll-lab' },
	{ id: 'scroll_back_to_top', detector: 'scrolling.broken_back_to_top', where: '/scroll-lab' },
	{ id: 'scroll_infinite', detector: 'scrolling.broken_infinite_scroll', where: '/scroll-lab' }
];

const layout = (title, body, { head = '', lang = 'en' } = {}) => `<!doctype html><html${lang ? ` lang="${lang}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;color:#111;background:#fff}
header{display:flex;gap:16px;align-items:center;padding:12px 20px;background:#f4f4f6;position:relative;z-index:1}
header a{color:#123}
main{padding:20px;max-width:1100px}
.btn{display:inline-block;padding:8px 14px;background:#2850d0;color:#fff;border:0;border-radius:6px;font-size:15px}
</style>${head}</head><body>${body}</body></html>`;

const HOME_HEAD = `<style>
.hero{position:relative;height:120px}
.hero h1{position:absolute;top:10px;left:0;margin:0;font-size:34px}
.hero .sub{position:absolute;top:22px;left:40px;margin:0;font-size:22px}
.cta-row{margin-top:20px}
.cta{width:90px;white-space:nowrap;overflow:hidden;display:inline-block;padding:8px;background:#2850d0;color:#fff;border-radius:6px}
.promo{position:relative;height:60px;margin-top:20px}
.promo button{position:absolute;left:0;top:0}
.promo .sticker{position:absolute;left:0;top:0;width:220px;height:50px;background:#ffe14d;display:flex;align-items:center;padding-left:120px;box-sizing:border-box}
.faded{color:#bbb}
.wide{width:900px;background:#eef;padding:10px}
#products-menu{display:none;position:absolute;top:100%;left:120px;background:#fff;border:1px solid #ccc;padding:10px;z-index:1;width:200px}
#products-menu.open{display:block}
.content-panel{position:relative;z-index:5;background:#fafafa;height:220px;padding:10px}
#side-menu{position:fixed;top:0;right:-140px;width:300px;height:200px;background:#fff;border:1px solid #333;display:none;z-index:50}
#side-menu.open{display:block}
.acc-body{height:0;overflow:hidden;transition:height 2.4s ease}
.acc-body.open{height:80px}
.reveal{opacity:0;transform:translateY(30px)}
.spinner{width:120px;height:120px;border:10px solid #2850d0;border-radius:50%;border-top-color:transparent;animation:spin 1.2s linear infinite;margin:20px 0}
@keyframes spin{to{transform:rotate(360deg)}}
.dialog{display:none;position:fixed;inset:20% 20%;background:#fff;border:2px solid #000;padding:20px;z-index:100}
.dialog.open{display:block}
</style>`;

const HOME = `<header><a href="/">Lab</a><button id="products-toggle" aria-expanded="false" aria-controls="products-menu">Products</button>
<div id="products-menu"><a href="/clean">Widgets</a><br><a href="/clean">Gadgets</a><br><a href="/clean">Gizmos</a></div>
<button id="menu-toggle" aria-expanded="false" aria-label="Open menu">☰ Menu</button><a href="/contact">Contact</a><a href="/search?q=widgets">Search</a><a href="/missing-page">Pricing</a><a href="/product?id=1">Top product</a><a href="/login">Sign in</a></header>
<div id="side-menu"><a href="/clean">Account</a><a href="/clean">Orders</a><a href="/clean">Settings</a></div>
<header><a href="/broken-ids">Broken ids demo</a><a href="/missing-cart">Checkout demo</a><a href="/stuck-checkout">Stuck checkout demo</a></header>
<main>
<div class="content-panel"><p>Featured content panel that sits above the products dropdown.</p></div>
<section class="hero"><h1>Welcome to the QA Lab</h1><p class="sub">The fastest way to ship quality</p></section>
<div class="cta-row"><span class="cta">Start your free trial today</span></div>
<div class="promo"><button class="btn" id="claim">Claim offer</button><div class="sticker">Limited!</div></div>
<p class="faded">This light grey paragraph is hard to read for many users.</p>
<p>Price: <span id="price">$undefined</span> per month</p>
<img src="/static/missing.png" alt="Team photo" width="120" height="80"><img src="/static/pixel.png" width="60" height="60">
<div class="wide">This promotional strip has a fixed width of 900px and breaks small screens.</div>
<button type="button" class="btn" id="subscribe">Subscribe</button>
<h2>FAQ</h2><button id="acc" aria-expanded="false" class="btn">How does billing work?</button><div class="acc-body" id="acc-body"><p>Monthly, in advance.</p></div>
<button id="open-dialog" class="btn" aria-haspopup="dialog">Open details</button>
<div class="dialog" id="dialog" role="dialog" aria-modal="true"><p>Details dialog. There is no close button and Escape does nothing.</p><a href="/clean">Read more</a></div>
<div class="spinner" aria-hidden="false"></div>
<div style="height:1400px"></div>
<section class="reveal" id="testimonials"><h2>What customers say</h2><p>"QA Lab found every bug we planted."</p></section>
<div style="height:400px"></div>
</main>
<script src="/static/jquery-1.12.4.js"></script>
<script src="/static/app.js"></script>
<script>
document.getElementById('products-toggle').addEventListener('click', e => { const m = document.getElementById('products-menu'); m.classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', m.classList.contains('open')); });
document.getElementById('menu-toggle').addEventListener('click', e => { document.getElementById('side-menu').classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', 'true'); });
document.getElementById('acc').addEventListener('click', e => { document.getElementById('acc-body').classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', String(document.getElementById('acc-body').classList.contains('open'))); });
document.getElementById('open-dialog').addEventListener('click', () => document.getElementById('dialog').classList.add('open'));
setTimeout(() => { const b = document.createElement('div'); b.style.cssText = 'height:380px;background:#ffd;'; b.textContent = 'Late cookie banner pushing content down'; document.querySelector('.hero').before(b); }, 700);
fetch('/api/fail').then(r => r.json()).then(d => { document.getElementById('price').textContent = '$' + d.price.amount; }).catch(() => {});
window.lab.init();
</script>`;

const CLEAN = `<header><a href="/">Lab</a><a href="/clean">Clean page</a></header><main><h1>Clean page</h1>
<p>This page is intentionally well built: readable contrast, labelled controls, responsive layout.</p>
<details><summary>More information</summary><p>Hidden details that open instantly.</p></details>
<form action="/clean" method="get"><label for="name">Your name</label> <input id="name" name="name" required> <button class="btn" type="submit">Go</button></form>
<img src="/static/pixel.png" alt="Decorative dot" width="40" height="40">
<style>.pseudo-cta{position:relative;z-index:0;color:#fff;background:transparent;border:0;padding:12px 20px;font:600 16px system-ui}.pseudo-cta::before{content:"";position:absolute;inset:0;z-index:-1;background:#111;border-radius:8px}
.pw-wrap{position:relative;display:inline-block}.pw-wrap input{padding-right:40px;height:36px}.pw-eye{position:absolute;right:6px;top:6px;width:24px;height:24px;border:0;background:#fff;padding:0;cursor:pointer}
.handoff.busy::after{content:"";display:inline-block;width:12px;height:12px;margin-left:6px;border:2px solid #555;border-top-color:transparent;border-radius:50%;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style>
<p><button type="button" class="pseudo-cta" onclick="this.blur()">Get started</button></p>
<p><label for="pw">Password</label> <span class="pw-wrap"><input id="pw" type="password" autocomplete="current-password"><button type="button" class="pw-eye" aria-label="Show password" onclick="var f=document.getElementById('pw');f.type=f.type==='password'?'text':'password'">◉</button></span></p>
<p><button type="button" class="handoff" onclick="this.classList.add('busy');location.href='https://accounts.example.invalid/oauth'">Continue with Google</button> <button type="button" class="handoff" onclick="this.classList.add('busy');location.href='https://docs.example.invalid/'">Docs</button></p></main>`;

// ── Phase 11 E (#21824) fixture pages ──────────────────────────────
// Each seeds exactly one defect the 32-scenario suite needs on a real page.

// (1) Duplicate HTML ids: two sections render the same component with the
// same hardcoded id, plus a label pointing at it (targeting whichever the
// browser picks — the classic wrong-element bug).
const BROKEN_IDS = `<header><a href="/">Lab</a></header><main><h1>Broken ids page</h1>
<section><h2>Search</h2><label for="query">Query</label><input id="query" name="query"><button class="btn">Search</button></section>
<section><h2>Filters</h2><label for="query">Filter term</label><input id="query" name="filter"><button class="btn">Apply</button></section>
<p>Two sections reuse id="query": label, aria and scripts target whichever element the browser resolves first.</p></main>`;

// (2) Missing expected DOM element: the checkout page documents (data-qase
// attributes are NOT used — this is the plain page) a cart summary that the
// template promises but the render omits. The UI still shows the "Continue
// to payment" button, so the flow silently skips the summary step.
const MISSING_CART = `<header><a href="/">Lab</a></header><main><h1>Checkout</h1>
<p>Your order:</p>
<button class="btn" id="continue-payment">Continue to payment</button>
<p>Expected: an order summary table with items, prices and the total appears here before the continue button.</p>
<script>
// The summary is fetched but never rendered — a silent render failure.
fetch('/api/order-summary').then(function (response) { if (response.ok) { /* never inserts the #order-summary table */ } }).catch(function () {});
</script></main>`;

// (3) Unexplained disabled control: the primary checkout action is disabled
// with no explanation — no aria-describedby, no hint text, no error state.
const STUCK_CHECKOUT = `<header><a href="/">Lab</a></header><main><h1>Stuck checkout</h1>
<form action="/contact" method="get">
<label for="email">Email</label><input id="email" name="email" type="email" required>
<label for="card">Card number</label><input id="card" name="card" required>
<button class="btn" id="pay" type="submit" disabled>Pay now</button>
</form>
<p>The Pay button is permanently disabled with no explanation: nothing tells the user what is missing or wrong.</p></main>`;

const CONTACT = `<header><a href="/">Lab</a></header><main><h1>Contact us</h1>
<form action="/contact" method="post" novalidate>
<label>Name <input name="name"></label><br>
<label>Email <input name="email" type="text"></label><br>
<label>Message <textarea name="message"></textarea></label><br>
<button class="btn" type="submit">Send</button></form></main>`;

/**
 * Navigation Testing Engine fixtures (#24507). /navlab seeds a REAL
 * wrong-destination navigation: the Contact link's href points at /about, so
 * clicking "Contact" in a real browser lands on the About us page. The link
 * LABEL promises a contact page; the href betrays it — exactly the defect
 * the navigation engine must catch after a real click. /navlab-clean is the
 * control: the identical Contact link wired correctly.
 */
const NAVLAB = `<header><a href="/">Lab</a><a href="/navlab">Home</a><a href="/about">Contact</a><a href="/edu">Education</a></header>
<main><h1>NavLab</h1><p>Seeded navigation defect: the header Contact link is wired to /about instead of a contact page.</p></main>`;

const NAVLAB_CLEAN = `<header><a href="/">Lab</a><a href="/navlab-clean">Home</a><a href="/navlab-contact">Contact</a></header>
<main><h1>NavLab (clean)</h1><p>Control: the Contact link correctly points to /navlab-contact.</p></main>`;

const NAVLAB_CONTACT = `<header><a href="/">Lab</a><a href="/navlab">Home</a><a href="/navlab-contact">Contact</a></header>
<main><h1>Contact us</h1><p>The contact page the Contact link promises.</p></main>`;

const ABOUT = `<header><a href="/">Lab</a><a href="/navlab">Home</a><a href="/about">About</a></header>
<main><h1>About us</h1><p>Wrong destination: a Contact click should never land here.</p></main>`;

/**
 * Dec-17 (#24839): location-popup fixtures. /popup-lab seeds the location
 * popup defect class: a fixed, centered location-permission-style dialog
 * covers the page's primary CTA. The backdrop is inset:0 (full viewport),
 * so while the popup is up NO page control is reachable — that is the
 * defect class under test. The no-false-finding control experiment is the
 * /popup-lab-clean twin (identical controls minus the popup). Expected
 * honest outcomes: the covered CTA is reported as blocked
 * (blocked_page_control vocabulary — the control cannot be exercised while
 * the popup is up), the clean twin's control produces no false finding.
 */
const POPUP_LAB = `<header><a href="/">Lab</a></header>
<main><h1>PopupLab</h1><p>Seeded location popup: the "Share my location" dialog covers the primary control below it.</p>
<div style="height:120px"></div>
<button id="primary-cta" class="btn" onclick="document.title='CTA clicked'">Search nearby stores</button>
<div style="height:40px"></div>
<button id="secondary-cta" class="btn" onclick="document.title='Secondary clicked'">View store hours</button>
</main>
<div id="location-popup" role="dialog" aria-label="Share your location" style="position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.45)">
<div style="background:#fff;color:#222;max-width:340px;margin:auto;padding:24px;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,0.3)">
<h2>Share my location?</h2>
<p>We use your location to find stores near you.</p>
<button id="loc-allow" class="btn">Allow</button> <button id="loc-deny" class="btn">Block</button>
</div></div>`;

const POPUP_LAB_CLEAN = `<header><a href="/">Lab</a></header>
<main><h1>PopupLab (clean)</h1><p>Control: the same controls with no popup covering them.</p>
<div style="height:120px"></div>
<button id="primary-cta" class="btn" onclick="document.title='CTA clicked'">Search nearby stores</button>
<div style="height:40px"></div>
<button id="secondary-cta" class="btn" onclick="document.title='Secondary clicked'">View store hours</button>
</main>`;

/**
 * Phase 1 (#24530): the full navigation issue-set fixture. Every nav region
 * is present — header, footer, sidebar, dropdown, nested list, nav-button
 * and mobile menu — and four REAL defects are seeded:
 *   - #shop-btn: a nav BUTTON whose click does nothing (non-functional);
 *   - the Products dropdown's "Support" item promises /support but is wired
 *     to /about (dropdown misnavigation);
 *   - the header "Pricing" link points at /gone (missing destination, 404);
 *   - /loop-a redirects to /loop-b which redirects back to /nav-full
 *     (navigation loop) — wired from the footer "Partners" link.
 * The clean control (all regions wired correctly) is /nav-full-clean.
 */
const NAV_FULL = `<header>
<a href="/">Lab</a>
<a href="/nav-full">Home</a>
<a href="/about">About</a>
<a href="/gone">Pricing</a>
<button id="shop-btn" type="button">Shop</button>
<nav aria-label="Products">
<ul>
<li aria-haspopup="true"><button aria-expanded="false" aria-controls="products-menu" type="button">Products</button>
<ul id="products-menu" hidden>
<li><a href="/about">Support</a></li>
<li><a href="/product">Catalog</a></li>
</ul></li>
</ul>
</nav>
<button class="hamburger" id="mobile-toggle" aria-expanded="false" aria-controls="mobile-menu" type="button">Menu</button>
<nav id="mobile-menu" hidden aria-label="Mobile"><ul><li><a href="/navlab">Mobile home</a></li></ul></nav>
</header>
<main><h1>NavFull</h1><p>Every navigation region with seeded defects: dead Shop button, Support dropdown item wired to /about, Pricing link to a 404, Partners footer link that loops.</p></main>
<aside class="sidebar"><nav aria-label="Sections"><ul><li><a href="/nav-full">Overview</a></li><li><a href="/about">Company</a></li></ul></nav></aside>
<footer><a href="/">Lab</a> <a href="/navlab">NavLab</a> <a href="/loop-a">Partners</a></footer>
<script>
document.getElementById('shop-btn').addEventListener('click', function () { /* intentionally dead: no navigation, no state change */ });
document.getElementById('mobile-toggle').addEventListener('click', function () {
var menu = document.getElementById('mobile-menu');
var open = menu.hasAttribute('hidden');
if (open) menu.removeAttribute('hidden'); else menu.setAttribute('hidden', '');
this.setAttribute('aria-expanded', String(open));
});
document.querySelector('nav[aria-label="Products"] button').addEventListener('click', function () {
var menu = document.getElementById('products-menu');
var open = menu.hasAttribute('hidden');
if (open) menu.removeAttribute('hidden'); else menu.setAttribute('hidden', '');
this.setAttribute('aria-expanded', String(open));
});
</script>`;

const NAV_FULL_CLEAN = `<header>
<a href="/">Lab</a>
<a href="/nav-full-clean">Home</a>
<a href="/about">About</a>
<button id="shop-btn" type="button">Shop</button>
<nav aria-label="Products">
<ul>
<li aria-haspopup="true"><button aria-expanded="false" aria-controls="products-menu" type="button">Products</button>
<ul id="products-menu" hidden>
<li><a href="/product">Catalog</a></li>
</ul></li>
</ul>
</nav>
<button class="hamburger" id="mobile-toggle" aria-expanded="false" aria-controls="mobile-menu" type="button">Menu</button>
<nav id="mobile-menu" hidden aria-label="Mobile"><ul><li><a href="/navlab">Mobile home</a></li></ul></nav>
</header>
<main><h1>NavFull clean</h1><p>Control: every region wired correctly. The Shop button navigates.</p></main>
<aside class="sidebar"><nav aria-label="Sections"><ul><li><a href="/nav-full-clean">Overview</a></li></ul></nav></aside>
<footer><a href="/">Lab</a> <a href="/navlab">NavLab</a></footer>
<script>
document.getElementById('shop-btn').addEventListener('click', function () { window.location.href = '/product'; });
document.getElementById('mobile-toggle').addEventListener('click', function () {
var menu = document.getElementById('mobile-menu');
var open = menu.hasAttribute('hidden');
if (open) menu.removeAttribute('hidden'); else menu.setAttribute('hidden', '');
this.setAttribute('aria-expanded', String(open));
});
document.querySelector('nav[aria-label="Products"] button').addEventListener('click', function () {
var menu = document.getElementById('products-menu');
var open = menu.hasAttribute('hidden');
if (open) menu.removeAttribute('hidden'); else menu.setAttribute('hidden', '');
this.setAttribute('aria-expanded', String(open));
});
</script>`;

/**
 * Phase 2 (#24532) — /scroll-lab: real scrolling defects, each EXECUTED by
 * the scrolling engine:
 *   - a sticky header that covers content (no scroll-margin-top on sections);
 *   - a broken back-to-top control (stops at 100 instead of returning to 0);
 *   - an infinite-scroll list that stops appending after the first batch;
 *   - nested sidebar container + a deep page so vertical/nested checks have
 *     real geometry to scroll.
 * /scroll-lab-clean: the same layout with every behavior correct.
 */
/**
 * Phase 4 (#24592) — /visual-compare: a stable layout intended to render
 * identically across engines (the comparison PASS fixture). Fixed sizes,
 * system font stack, no animation, no dynamic content.
 * /visual-compare-diff seeds a REAL structural difference: the hero block is
 * 40px taller and shifted 30px down via a CSS override that only that page
 * carries — so a real engine-vs-engine geometry delta (>8px, outside the
 * ±15px tolerance) is observable, not a font-rendering accident.
 */
const VISUAL_COMPARE_HEAD = `<style>
/* Pin metrics for the control fixture across host font stacks. */
body{font:16px/24px Arial,sans-serif}
.vc-hero h1{font-size:32px;line-height:40px;margin:0}
.vc-hero{height:160px;background:#2a4d8f;color:#fff;display:flex;align-items:center;padding:0 24px;font-family:Arial,sans-serif}
.vc-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;padding:16px;max-width:900px}
.vc-card{border:1px solid #ccc;padding:16px;min-height:120px;font-family:Arial,sans-serif}
.vc-card h2{margin:0 0 8px;font-size:18px}
</style>`;

const VISUAL_COMPARE = `<div class="vc-hero" data-vc-key="hero"><h1>VisualCompare</h1></div>
<main><p data-vc-key="intro">Stable page: identical layout across engines.</p>
<div class="vc-grid">
<div class="vc-card" data-vc-key="card-1"><h2>Card one</h2><p>Fixed content.</p></div>
<div class="vc-card" data-vc-key="card-2"><h2>Card two</h2><p>Fixed content.</p></div>
<div class="vc-card" data-vc-key="card-3"><h2>Card three</h2><p>Fixed content.</p></div>
</div></main>`;

const VISUAL_COMPARE_DIFF = `<div class="vc-hero vc-hero-diff" data-vc-key="hero"><h1>VisualCompare</h1></div>
<main><p data-vc-key="intro" class="intro-diff">Stable page: identical layout across engines.</p>
<div class="vc-grid vc-grid-diff">
<div class="vc-card" data-vc-key="card-1"><h2>Card one</h2><p>Fixed content.</p></div>
<div class="vc-card" data-vc-key="card-2"><h2>Card two</h2><p>Fixed content.</p></div>
<div class="vc-card" data-vc-key="card-3"><h2>Card three</h2><p>Fixed content.</p></div>
</div></main>
<style>
/* The seeded REAL layout difference: this page's hero is 40px taller and
   the grid starts 30px lower — deltas far beyond the ±15px tolerance. */
.vc-hero-diff{height:200px}
.vc-grid-diff{margin-top:30px}
</style>`;

const SCROLL_LAB_HEAD = `<style>
.sticky-header{position:sticky;top:0;height:56px;background:#eef;display:flex;align-items:center;padding:0 16px;z-index:10}
section{min-height:220px;border-top:1px solid #ddd}
.back-to-top{position:fixed;right:20px;bottom:20px;padding:10px 14px;border:0;border-radius:8px;background:#2850d0;color:#fff}
.sidebar{width:220px;float:left;border:1px solid #ccc;overflow-y:auto;height:260px;padding:10px}
.inf-list[data-infinite]{display:flex;flex-direction:column;gap:8px}
.inf-list .item{padding:14px;background:#f7f7f9;border:1px solid #eee}
</style>`;

const SCROLL_LAB = `<div class="sticky-header" id="sticky">Sticky (covers content — no scroll-margin)</div>
<main>
<h1>ScrollLab</h1>
<p>Real scrolling defects: scroll trap below, sticky obstruction, broken back-to-top, broken infinite scroll, nested sidebar container.</p>
<div class="sidebar" id="side-list">
<p>Side 1</p><p>Side 2</p><p>Side 3</p><p>Side 4</p><p>Side 5</p><p>Side 6</p><p>Side 7</p><p>Side 8</p><p>Side 9</p><p>Side 10</p>
</div>
<section id="sec-1"><h2>Section 1</h2><p>Content under the sticky header — seeded obstruction defect: the link below is covered while scrolled.</p><a id="sec-1-link" href="#sec-4">Jump to Section 4</a></section>
<section id="sec-2"><h2>Section 2</h2><p>More content. <a id="sec-2-link" href="#sec-5">Jump to Section 5</a> <a id="sec-2-link-b" href="#sec-3" style="margin-left:40px">Jump to Section 3</a></p><p><a id="sec-2-link-c" href="#sec-4" style="margin-left:80px">Jump to Section 4</a></p><p><a id="sec-2-link-d" href="#sec-5" style="margin-left:120px">Jump to Section 5 again</a></p></section>
<section id="sec-3"><h2>Section 3</h2><p>More content. <a id="sec-3-link" href="#sec-4" style="margin-left:160px">Jump to Section 4</a></p><p><a id="sec-3-link-b" href="#sec-5" style="margin-left:200px">Jump to Section 5 too</a></p></section>
<section id="sec-4"><h2>Section 4</h2><p>More content.</p></section>
<div data-infinite data-infinite-list class="inf-list" id="inf-list">
<div class="item" data-infinite-item>Item 1</div>
<div class="item" data-infinite-item>Item 2</div>
<div class="item" data-infinite-item>Item 3</div>
</div>
<section id="sec-5"><h2>Section 5 — deep content</h2><p>Far down the page.</p></section>
<section id="sec-6"><h2>Section 6 — unreachable</h2><p>Seeded scroll trap: the page scrolls only via a custom handler that refuses to pass 600px, so this content stays out of reach.</p></section>
</main>
<button class="back-to-top" id="back-to-top" type="button" aria-label="Back to top">Back to top</button>
<script>
// Seeded defect: a scroll-jacking handler clamps the page to 600px, making
// content below unreachable by normal scrolling.
(function () {
var clamped = false;
window.addEventListener('scroll', function () {
if (clamped) return;
if (window.scrollY > 600) {
clamped = true; // clamp once, then stay pinned — a real scroll trap
window.scrollTo(0, 600);
setTimeout(function () { clamped = false; }, 50);
}
}, { passive: true });
})();
// Seeded defect: back-to-top stops at 100 instead of 0.
document.getElementById('back-to-top').addEventListener('click', function () { window.scrollTo(0, 100); });
// Seeded defect: infinite scroll loads one extra batch then breaks (never grows again).
var infRounds = 0;
window.addEventListener('scroll', function () {
if (infRounds >= 1) return; // the loader silently dies after the first batch
if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 50) {
infRounds++;
var list = document.getElementById('inf-list');
for (var i = 0; i < 3; i++) {
var el = document.createElement('div');
el.className = 'item';
el.setAttribute('data-infinite-item', '');
el.textContent = 'Item ' + (list.children.length + 1);
list.appendChild(el);
}
}
});
</script>`;

const SCROLL_LAB_CLEAN = `<div class="sticky-header" id="sticky">Sticky (correct — content clears it)</div>
<main style="padding-top:56px">
<h1>ScrollLab clean</h1>
<p>Control: every scroll behavior correct. Sections carry scroll-margin-top equal to the sticky height.</p>
<div class="sidebar" id="side-list">
<p>Side 1</p><p>Side 2</p><p>Side 3</p><p>Side 4</p><p>Side 5</p><p>Side 6</p><p>Side 7</p><p>Side 8</p><p>Side 9</p><p>Side 10</p>
</div>
<section id="sec-1" style="scroll-margin-top:56px"><h2>Section 1</h2><p>Content that clears the sticky header.</p></section>
<section id="sec-2" style="scroll-margin-top:56px"><h2>Section 2</h2><p>More content.</p></section>
<section id="sec-3" style="scroll-margin-top:56px"><h2>Section 3</h2><p>More content.</p></section>
<section id="sec-4" style="scroll-margin-top:56px"><h2>Section 4</h2><p>More content.</p></section>
<div data-infinite data-infinite-list class="inf-list" id="inf-list">
<div class="item" data-infinite-item>Item 1</div>
<div class="item" data-infinite-item>Item 2</div>
<div class="item" data-infinite-item>Item 3</div>
</div>
<section id="sec-5"><h2>Section 5 — deep content</h2><p>Far down the page, reachable by scrolling.</p></section>
<section id="sec-6"><h2>Section 6 — reachable</h2><p>Bottom of the page, reachable on the clean control.</p></section>
</main>
<button class="back-to-top" id="back-to-top" type="button" aria-label="Back to top">Back to top</button>
<script>
document.getElementById('back-to-top').addEventListener('click', function () { window.scrollTo(0, 0); });
var infRounds = 0;
window.addEventListener('scroll', function () {
if (infRounds >= 3) return; // clean loader: three batches, then a real end
if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 50) {
infRounds++;
var list = document.getElementById('inf-list');
for (var i = 0; i < 3; i++) {
var el = document.createElement('div');
el.className = 'item';
el.setAttribute('data-infinite-item', '');
el.textContent = 'Item ' + (list.children.length + 1);
list.appendChild(el);
}
}
});
</script>`;

/**
 * Phase 07 a11y fixtures. /a11y plants the gaps the Phase 07 engines must
 * DETECT (low contrast, missing names, invalid ARIA roles/references,
 * heading skips); /a11y-clean is the honest control page where the same
 * engines must produce NO findings; /a11y-keyboard plants the keyboard/
 * dialog defects (no-escape dialog, focus-not-restored, disclosure trap).
 */
const A11Y_PAGE = `<header><a href="/">Lab</a><a href="/a11y">A11y issues</a><a href="/a11y-clean">A11y clean</a></header><main><h1>Planted accessibility issues</h1>
<h3>Skip from h1 to h3</h3>
<p style="color:#b3b3b3">Low-contrast paragraph text on white: planted contrast violation.</p>
<button></button>
<button><img src="/static/pixel.png" alt="" width="12" height="12"></button>
<div role="button" onclick="void 0">Clickable div with no focusability</div>
<div aria-labelledby="does-not-exist">Labelled by a missing id</div>
<div role="menubar" aria-labelledby="">Empty aria-labelledby on menubar</div>
<input type="text" name="unlabelled">
<img src="/static/pixel.png" width="40" height="40">
<img src="/static/pixel.png" alt="The number seven zero" width="40" height="40" id="inappropriate-alt">
</main>`;

const A11Y_CLEAN_PAGE = `<header><a href="/">Lab</a><a href="/a11y">A11y issues</a><a href="/a11y-clean">A11y clean</a></header><main id="main"><h1>Well-built page</h1>
<h2>Section heading</h2>
<p style="color:#333">Readable paragraph text on white with strong contrast.</p>
<button aria-label="Close dialog">Close</button>
<div role="button" tabindex="0" aria-pressed="false" aria-labelledby="lbl">Keyboard-operable custom button</div>
<span id="lbl" hidden>Custom button label</span>
<label for="name2">Full name</label> <input id="name2" name="name2" type="text">
<img src="/static/pixel.png" alt="A single decorative dot" width="40" height="40">
<img src="/static/pixel.png" alt="" width="40" height="40">
</main>`;

const A11Y_KEYBOARD_PAGE = `<header><a href="/">Lab</a><a href="/a11y-keyboard">A11y keyboard</a></header><main><h1>Keyboard and dialog fixture</h1>
<button id="open-modal">Open modal (no Escape, no focus restore)</button>
<button id="open-good-modal">Open good modal</button>
<div id="modal-bad" role="dialog" aria-modal="true" aria-label="Bad modal" style="display:none;position:fixed;inset:40% 20%;background:#fff;border:1px solid #333;padding:12px">
  <p>Modal with planted defects: no Escape handler, focus never restored.</p>
  <button id="close-bad">Close</button>
  <input type="text" value="sensitive-value-should-not-leak">
</div>
<div id="modal-good" role="dialog" aria-modal="true" aria-label="Good modal" style="display:none;position:fixed;inset:40% 20%;background:#fff;border:1px solid #333;padding:12px">
  <p>Good modal: Escape closes, focus restored to opener.</p>
  <button id="close-good">Close</button>
</div>
<button id="open-no-restore">Open modal (closes on Escape, drops focus to body)</button>
<div id="modal-no-restore" role="dialog" aria-modal="true" aria-label="No restore modal" style="display:none;position:fixed;inset:40% 20%;background:#fff;border:1px solid #333;padding:12px">
  <p>Planted defect: Escape closes this modal but focus is never restored.</p>
  <button id="close-no-restore">Close</button>
</div>
<script>
document.getElementById('open-modal').addEventListener('click', () => {
  document.getElementById('modal-bad').style.display = 'block';
  document.getElementById('close-bad').focus();
});
document.getElementById('close-bad').addEventListener('click', () => {
  document.getElementById('modal-bad').style.display = 'none';
});
document.getElementById('open-good-modal').addEventListener('click', () => {
  document.getElementById('modal-good').style.display = 'block';
  document.getElementById('close-good').focus();
});
const closeGood = () => {
  document.getElementById('modal-good').style.display = 'none';
  document.getElementById('open-good-modal').focus();
};
document.getElementById('close-good').addEventListener('click', closeGood);
document.getElementById('open-no-restore').addEventListener('click', () => {
  document.getElementById('modal-no-restore').style.display = 'block';
  document.getElementById('close-no-restore').focus();
});
const closeNoRestore = () => {
  document.getElementById('modal-no-restore').style.display = 'none';
  // Planted defect: no focus restoration — activeElement falls back to body.
  document.activeElement.blur();
};
document.getElementById('close-no-restore').addEventListener('click', closeNoRestore);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (document.getElementById('modal-good').style.display === 'block') closeGood();
    if (document.getElementById('modal-no-restore').style.display === 'block') closeNoRestore();
  }
});
</script></main>`;

// A fake, key-shaped value for the client-secret detector, assembled at runtime
// so the repository's own credential scan does not flag this file.
const FAKE_AWS_KEY = ['AKIA', 'QASELAB1', '23456789'].join('');

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');


/**
 * BrightPath Academy: a small education product for children with planted
 * compliance gaps, used to test compliance SQA end to end. Planted: an
 * analytics cookie set before consent, a cookie notice without a reject
 * option, a sign-up form collecting a child's data with no privacy notice,
 * a privacy policy that never mentions children or parental consent, no
 * accessibility statement, an image without alt text and low-contrast text.
 */
export const EDU_GAPS = ['privacy.tracking_before_consent', 'privacy.cookie_reject', 'privacy.form_notice', 'privacy.children_notice', 'privacy.accessibility_statement', 'a11y.images_alt', 'a11y.contrast'];
const EDU_NAV = '<header><a href="/edu/">BrightPath Academy</a><a href="/edu/courses">Courses</a><a href="/edu/parents">For parents</a><a href="/edu/about">About</a></header>';
const EDU_FOOTER = '<footer style="padding:20px"><a href="/edu/privacy">Privacy policy</a> · <a href="/edu/terms">Terms of use</a> · Contact: hello@brightpath.example</footer>';
const EDU_BANNER = '<div id="cookie-note" style="position:fixed;bottom:0;left:0;right:0;background:#222;color:#fff;padding:12px">We use cookies to improve your learning experience. <button class="btn">Accept</button></div>';
const EDU_PAGES = {
	'/edu/': `${EDU_NAV}<main><h1>Fun online courses for kids aged 8–14</h1><p>Live maths, coding and science classes with real teachers. Prices in ₹ and $. Students from India and the US learn with us.</p><img src="/static/pixel.png" width="120" height="80"><p style="color:#bbb">Classes for Grade 3 to Grade 9 students.</p>
<h2>Create your child's account</h2><form method="post" action="/edu/signup"><label>Child's name <input name="child_name"></label> <label>Child's age <input name="age" type="number"></label> <label>Parent email <input name="email" type="email"></label> <button class="btn">Start free trial</button></form></main>${EDU_FOOTER}${EDU_BANNER}`,
	'/edu/courses': `${EDU_NAV}<main><h1>Courses</h1><ul><li>Coding for kids (ages 8–11)</li><li>Maths Olympiad (ages 10–14)</li></ul></main>${EDU_FOOTER}`,
	'/edu/parents': `${EDU_NAV}<main><h1>For parents</h1><p>Track your child's progress in the parent dashboard.</p></main>${EDU_FOOTER}`,
	'/edu/about': `${EDU_NAV}<main><h1>About BrightPath</h1><p>BrightPath Academy is an online school for children, based in Bengaluru, India, teaching students in India and the United States.</p></main>${EDU_FOOTER}`,
	'/edu/privacy': `${EDU_NAV}<main><h1>Privacy policy</h1><p>We collect your name, email address and usage data to provide our services and improve them. We use analytics cookies. We may share data with service providers. You can contact us at hello@brightpath.example to access or delete your data. This policy was last updated in 2025.</p><p>${'We take security seriously and use industry-standard measures to protect information. '.repeat(6)}</p></main>${EDU_FOOTER}`,
	'/edu/terms': `${EDU_NAV}<main><h1>Terms of use</h1><p>By using BrightPath you agree to these terms.</p></main>${EDU_FOOTER}`
};

/**
 * Taskly: a small B2B task-management startup with planted business gaps,
 * used to test the Founder review end to end. Planted: a vague headline with
 * no call to action on the first screen (desktop and phone), no social proof,
 * a "Pricing" link that is broken (404) and no prices, a nine-field sign-up
 * form with a phone number and no one-click sign-in, no meta description or
 * share preview, no contact channel, and a wide banner that makes the phone
 * layout scroll sideways. What works: a clear features page and a free trial.
 */
export const SAAS_GAPS = ['value.headline', 'value.cta_above_fold', 'trust.social_proof', 'conversion.pricing', 'onboarding.signup_friction', 'performance.broken_links', 'discoverability.meta', 'mobile.layout'];
const SAAS_NAV = '<header style="display:flex;gap:16px;padding:12px"><a href="/saas/">Taskly</a><a href="/saas/features">Features</a><a href="/saas/pricing">Pricing</a><a href="/saas/about">About</a></header>';
const SAAS_FOOTER = '<footer style="padding:20px"><a href="/saas/about">About</a> · <a href="/saas/privacy">Privacy</a> · <a href="/saas/terms">Terms</a> · © Taskly</footer>';
const SAAS_PAGES = {
	'/saas/': `${SAAS_NAV}<main><section style="min-height:2600px;padding:40px"><h1>The future of work, reimagined for the next generation of ambitious modern teams everywhere</h1><p>Synergy. Velocity. Clarity.</p><div style="width:900px;background:#eef;padding:10px">Now with AI ✨</div></section>
<section><h2>Start your 14-day free trial</h2><a class="btn" href="/saas/signup" style="background:#2563eb;color:#fff;padding:10px 16px;border-radius:6px">Start free trial</a></section></main>${SAAS_FOOTER}`,
	'/saas/features': `${SAAS_NAV}<main><h1>Features</h1><ul><li>Kanban boards and lists</li><li>Recurring tasks and reminders</li><li>Slack and Google Calendar integrations</li><li>Time tracking per task</li></ul><p>Taskly helps small agencies plan client work and hit deadlines.</p><a class="btn" href="/saas/signup" style="background:#2563eb;color:#fff;padding:10px 16px">Start free trial</a></main>${SAAS_FOOTER}`,
	'/saas/about': `${SAAS_NAV}<main><h1>About Taskly</h1><p>We are a team of four building calmer project management for agencies.</p></main>${SAAS_FOOTER}`,
	'/saas/privacy': `${SAAS_NAV}<main><h1>Privacy</h1><p>We store your account data to provide the service.</p></main>${SAAS_FOOTER}`,
	'/saas/terms': `${SAAS_NAV}<main><h1>Terms</h1><p>Standard terms of service.</p></main>${SAAS_FOOTER}`,
	'/saas/signup': `${SAAS_NAV}<main><h1>Create your account</h1><form method="post" action="/saas/signup"><label>First name <input name="first_name" required></label> <label>Last name <input name="last_name" required></label> <label>Work email <input name="email" type="email" required></label> <label>Phone <input name="phone" type="tel" required></label> <label>Company <input name="company" required></label> <label>Company size <select name="size" required><option>1-10</option><option>11-50</option></select></label> <label>Role <input name="role" required></label> <label>Password <input name="password" type="password" required></label> <label>Confirm password <input name="password2" type="password" required></label> <button class="btn">Create account</button></form></main>${SAAS_FOOTER}`
};

export function labHandler(request, response, { prefix = '' } = {}) {
	const url = new URL(request.url, 'http://lab');
	// Mounted under Express, the prefix is already stripped from request.url.
	const path = (prefix && url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname) || '/';
	const origin = request.headers.origin;
	response.setHeader('X-Powered-By', 'Express 4.17.1');
	if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Access-Control-Allow-Credentials', 'true'); }
	const html = (body, status = 200) => { response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(body); };
	const link = href => `${prefix}${href}`;
	const rewrite = text => prefix ? text
		.replace(/(href|src|action)="\//g, `$1="${prefix}/`)
		.replace(/fetch\('\//g, `fetch('${prefix}/`)
		.replace(/(window\.location\.href\s*=\s*)'\//g, `$1'${prefix}/`)
		.replace(/(window\.location\.href\s*=\s*)"\//g, `$1"${prefix}/`)
		: text;
	// The multi-page "Projectly" app (sign-in, roles, protected routes) lives under /workspace.
	if (!prefix && path.startsWith('/workspace')) {
		return workspaceHandler(request, response, path, url).then(handled => { if (!handled) html(layout('Not found', '<main><h1>404</h1></main>'), 404); })
			.catch(() => { if (!response.headersSent) html('error', 500); });
	}
	switch (path) {
		case '/':
			response.setHeader('Set-Cookie', 'sessionid=lab-session-1234; Path=/');
			return html(rewrite(layout('QA Lab', HOME, { head: HOME_HEAD, lang: '' })));
		case '/clean': return html(rewrite(layout('Clean page', CLEAN)));
		case '/a11y': return html(rewrite(layout('A11y issues', A11Y_PAGE)));
		case '/a11y-keyboard': return html(rewrite(layout('A11y keyboard', A11Y_KEYBOARD_PAGE)));
		case '/a11y-clean': return html(rewrite(layout('A11y clean', A11Y_CLEAN_PAGE)));
		case '/broken-ids': return html(rewrite(layout('Broken ids', BROKEN_IDS)));
		case '/missing-cart': return html(rewrite(layout('Checkout', MISSING_CART)));
		case '/stuck-checkout': return html(rewrite(layout('Stuck checkout', STUCK_CHECKOUT)));
		// Navigation Testing Engine fixtures (#24507): the seeded wrong
		// destination, the control, the promised contact page and the About
		// page the Contact link actually lands on.
		case '/navlab': return html(rewrite(layout('NavLab', NAVLAB)));
		case '/navlab-clean': return html(rewrite(layout('NavLab clean', NAVLAB_CLEAN)));
		case '/navlab-contact': return html(rewrite(layout('NavLab contact', NAVLAB_CONTACT)));
		case '/about': return html(rewrite(layout('About', ABOUT)));
		// Dec-17 (#24839): location-popup fixture + clean control twin.
		case '/popup-lab': return html(rewrite(layout('PopupLab', POPUP_LAB)));
		case '/popup-lab-clean': return html(rewrite(layout('PopupLab clean', POPUP_LAB_CLEAN)));
		// Phase 1 (#24530): full navigation issue-set fixture + control.
		case '/nav-full': return html(rewrite(layout('NavFull', NAV_FULL)));
		case '/nav-full-clean': return html(rewrite(layout('NavFull clean', NAV_FULL_CLEAN)));
		case '/scroll-lab': return html(rewrite(layout('ScrollLab', SCROLL_LAB, { head: SCROLL_LAB_HEAD })));
		case '/scroll-lab-clean': return html(rewrite(layout('ScrollLab clean', SCROLL_LAB_CLEAN, { head: SCROLL_LAB_HEAD })));
		// Phase 4 (#24592): visual comparison fixtures.
		case '/visual-compare': return html(rewrite(layout('VisualCompare', VISUAL_COMPARE, { head: VISUAL_COMPARE_HEAD })));
		case '/visual-compare-diff': return html(rewrite(layout('VisualCompare diff', VISUAL_COMPARE_DIFF, { head: VISUAL_COMPARE_HEAD })));
		case '/gone': response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(rewrite(layout('Not found', '<main><h1>404</h1><p>No such page.</p></main>')));
		case '/loop-a': response.writeHead(302, { Location: link('/loop-b') }); return response.end();
		case '/loop-b': response.writeHead(302, { Location: link('/nav-full') }); return response.end();
		case '/edu': response.writeHead(301, { Location: link('/edu/') }); return response.end();
		case '/edu/': case '/edu/courses': case '/edu/parents': case '/edu/about': case '/edu/privacy': case '/edu/terms':
			// The analytics cookie is set on first load, before the visitor answers the cookie notice.
			response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': '_ga=GA1.1.123456.789; Path=/; Max-Age=63072000' });
			return response.end(rewrite(layout(path === '/edu/' ? 'BrightPath Academy — online classes for kids' : `${path.split('/').pop()} — BrightPath Academy`, EDU_PAGES[path])));
		case '/saas': response.writeHead(301, { Location: link('/saas/') }); return response.end();
		case '/saas/': case '/saas/features': case '/saas/about': case '/saas/privacy': case '/saas/terms': case '/saas/signup':
			if (request.method === 'POST') return html(rewrite(layout('Welcome', '<main><h1>Welcome to Taskly</h1></main>')));
			return html(rewrite(layout(path === '/saas/' ? 'Taskly' : `${path.split('/').pop()} — Taskly`, SAAS_PAGES[path])));
		case '/contact':
			if (request.method === 'POST') return html(rewrite(layout('Thanks', '<main><h1>Thanks!</h1></main>')));
			return html(rewrite(layout('Contact', CONTACT)));
		case '/search': {
			const q = url.searchParams.get('q') ?? '';
			return html(rewrite(layout('Search', `<header><a href="/">Lab</a></header><main><h1>Search</h1><form><label for="q">Search</label> <input id="q" name="q" value="${q.replace(/"/g, '&quot;')}"> <button class="btn">Search</button></form><p>Results for ${q}</p></main>`)));
		}
		case '/login': {
			if (request.method === 'POST') {
				let body = '';
				request.on('data', chunk => { body += chunk; });
				request.on('end', () => {
					const form = new URLSearchParams(body);
					if (form.get('email') === 'qa@lab.test' && form.get('password') === 'lab-pass') {
						response.writeHead(302, { Location: link('/account'), 'Set-Cookie': 'labauth=ok; Path=/; HttpOnly' });
						return response.end();
					}
					html(rewrite(layout('Sign in', '<main><h1>Sign in</h1><p role="alert">Wrong email or password.</p><form method="post" action="/login"><label>Email <input name="email" type="email" required></label> <label>Password <input name="password" type="password" required></label> <button class="btn">Sign in</button></form></main>')), 401);
				});
				return;
			}
			const next = url.searchParams.get('next');
			if (next) { response.writeHead(302, { Location: next }); return response.end(); }
			return html(rewrite(layout('Sign in', '<header><a href="/">Lab</a></header><main><h1>Sign in</h1><form method="post" action="/login"><label>Email <input name="email" type="email" required></label> <label>Password <input name="password" type="password" required></label> <button class="btn">Sign in</button></form></main>')));
		}
		case '/product': {
			const id = url.searchParams.get('id') ?? '1';
			if (id.includes("'")) return html(`<pre>SQLSTATE[42000]: Syntax error or access violation: 1064 You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near ''' at line 1</pre>`, 500);
			return html(rewrite(layout('Product', `<header><a href="/">Lab</a></header><main><h1>Product ${Number(id) || 1}</h1><p>A fine widget.</p></main>`)));
		}
		case '/app-login':
			// A single-page-app sign-in like many real products: JavaScript posts JSON to an
			// auth API (slowly), shows the API's error inline, and redirects on success.
			return html(rewrite(layout('Sign in', `<main><h1>Welcome back.</h1><p id="err" role="alert" hidden></p><form id="f"><input id="email" type="email" placeholder="Email Address" required>
<span style="position:relative;display:inline-block"><input id="password" type="password" placeholder="Password" required><button type="button" tabindex="-1" aria-label="Show password" style="position:absolute;right:4px;top:2px">◉</button></span>
<button type="submit">Sign In</button></form>
<script>document.getElementById('f').addEventListener('submit', async event => { event.preventDefault(); const err = document.getElementById('err'); err.hidden = true;
try { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: document.getElementById('email').value, password: document.getElementById('password').value }) });
if (r.ok) { setTimeout(() => { location.href = '${link('/account')}'; }, 300); } else { err.textContent = 'Invalid email or password.'; err.hidden = false; } } catch (e) { err.textContent = e.message; err.hidden = false; } });</script></main>`)));
		case '/api/auth/login': {
			if (request.method !== 'POST') { response.writeHead(405); return response.end(); }
			let body = '';
			const answer = () => setTimeout(() => {
				let data = request.body && typeof request.body === 'object' ? request.body : {};
				if (body) { try { data = JSON.parse(body); } catch { /* invalid body is a failed sign-in */ } }
				const ok = data.email === 'qa@lab.test' && data.password === 'lab-pass';
				response.writeHead(ok ? 200 : 401, { 'content-type': 'application/json', ...(ok ? { 'Set-Cookie': 'labauth=ok; Path=/; HttpOnly' } : {}) });
				response.end(JSON.stringify(ok ? { ok: true } : { error: 'invalid_credentials' }));
			}, 2500);
			// Mounted inside the dashboard, express.json() has already read the body.
			if (request.readableEnded || request.body) return answer();
			request.on('data', chunk => { body += chunk; });
			request.on('end', answer);
			return;
		}
		case '/account':
			if (!/labauth=ok/.test(request.headers.cookie ?? '')) { response.writeHead(302, { Location: link('/login') }); return response.end(); }
			return html(rewrite(layout('Account', '<header><a href="/">Lab</a><a href="/account">Account</a></header><main><h1>Account dashboard</h1><p>Open orders: <b>NaN</b></p><p>Signed in as qa@lab.test</p></main>')));
		case '/api/fail': response.writeHead(500, { 'Content-Type': 'application/json' }); return response.end('{"error":"boom"}');
		case '/api/order-summary': response.writeHead(200, { 'Content-Type': 'application/json' }); return response.end('{"items":[{"name":"Widget","price":9.99}],"total":9.99}');
		case '/.env': response.writeHead(200, { 'Content-Type': 'text/plain' }); return response.end('DATABASE_URL=postgres://lab:secret@db/lab\nSTRIPE_KEY=sk_test_lab\n');
		case '/.git/HEAD': response.writeHead(200, { 'Content-Type': 'text/plain' }); return response.end('ref: refs/heads/main\n');
		case '/static/pixel.png': response.writeHead(200, { 'Content-Type': 'image/png' }); return response.end(PIXEL);
		case '/static/jquery-1.12.4.js': response.writeHead(200, { 'Content-Type': 'application/javascript' }); return response.end('window.jQuery = window.$ = { fn: { jquery: "1.12.4" } };');
		case '/static/app.js': response.writeHead(200, { 'Content-Type': 'application/javascript' }); return response.end(`var config = { awsKey: "${FAKE_AWS_KEY}" };\n// window.lab is never defined, so this throws\n`);
		case '/robots.txt': response.writeHead(200, { 'Content-Type': 'text/plain' }); return response.end('User-agent: *\n');
		default:
			void link;
			return html(rewrite(layout('Not found', '<main><h1>404</h1><p>No such page.</p></main>')), 404);
	}
}

/** Starts the lab on an ephemeral loopback port. Returns { url, close }. */
export async function startQaLab() {
	const server = http.createServer((request, response) => labHandler(request, response));
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	return { url: `http://127.0.0.1:${port}/`, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}
