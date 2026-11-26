/**
 * DOM inspection matrix fixtures (Phase 3.6).
 *
 * Self-contained HTML generators for the 15 required scenarios. Every fixture
 * embeds a `__qaseInteractionCounter` that increments on ANY dispatched event —
 * the passive-proof assertion reads it and expects 0.
 */
const COMMON = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title>
<style>body{font-family:sans-serif;margin:0}.hidden{display:none}.invisible{visibility:hidden}.off[disabled]{color:#999}</style>
<script>
window.__qaseInteractionCounter = 0;
['click','mousedown','mouseup','keydown','keyup','input','change','submit','focus','blur'].forEach(function (type) {
	document.addEventListener(type, function () { window.__qaseInteractionCounter++; }, true);
});
</script></head>`;

const FOOT = '</body></html>';

function page(body, extra = '') {
	return `${COMMON}${extra}<body>${body}${FOOT}`;
}

export const scenarios = {
	'01-basic-page': page(`
		<h1 id="title">Basic page</h1>
		<p>A paragraph of ordinary text.</p>
		<nav><a href="/about" id="about-link">About</a></nav>
	`),
	'02-interactive-controls': page(`
		<button id="btn-primary" class="btn primary" data-testid="primary-action">Save</button>
		<a id="link-external" href="https://example.test/" target="_blank" rel="noopener">External link</a>
		<input id="text-name" type="text" name="fullname" placeholder="Full name" aria-label="Full name">
		<input id="check-news" type="checkbox" name="newsletter" checked>
		<input id="radio-opt" type="radio" name="choice" value="b">
		<div id="anon-button" role="button" tabindex="0">Custom div button</div>
	`),
	'03-forms': page(`
		<form id="signup" action="/signup" method="post">
			<label for="em">Email</label>
			<input id="em" type="email" name="email" required>
			<input id="pw" type="password" name="password" value="hunter2-secret">
			<select id="country" name="country"><option value="de">Germany</option><option value="fr" selected>France</option></select>
			<textarea id="notes" name="notes">Line one</textarea>
			<button id="submit" type="submit">Create account</button>
		</form>
	`),
	'04-tables': page(`
		<table id="grid">
			<thead><tr><th>Col A</th><th>Col B</th></tr></thead>
			<tbody>
				<tr><td id="r1a">row 1 a</td><td>row 1 b</td></tr>
				<tr><td>row 2 a</td><td>row 2 b</td></tr>
			</tbody>
		</table>
		<img id="pic" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Tiny picture">
	`),
	'05-deep-hierarchy': page(Array.from({ length: 12 }, (_, i) =>
		`<div class="lvl lvl-${i + 1}" ${i === 0 ? 'id="root"' : ''}>${i === 11 ? '<button id="deep-btn">Deep</button>' : ''}`
	).join('') + '</div>'.repeat(12)),
	'06-id-defects': page(`
		<div id="dupe">first</div>
		<div id="dupe">second</div>
		<div id="dupe">third</div>
		<div id="">empty id</div>
		<div id="orphan" aria-describedby="missing-ref">aria refs</div>
	`),
	'07-iframes-same-origin': page(`
		<h1>Host page</h1>
		<iframe id="child-a" src="/iframe-content.html" title="child a" width="200" height="80"></iframe>
		<iframe id="child-b" src="/iframe-content.html" title="child b" width="200" height="80"></iframe>
	`),
	'08-iframe-cross-origin': page(`
		<h1>Host page</h1>
		<iframe id="cross" src="http://127.0.0.1:9/unreachable-cross-origin.html" title="cross" width="200" height="80"></iframe>
	`),
	'09-shadow-dom': page(`
		<div id="host-open"></div>
		<div id="host-closed"></div>
		<script>
			(function () {
				var openHost = document.getElementById('host-open');
				var root = openHost.attachShadow({ mode: 'open' });
				root.innerHTML = '<button id="shadow-btn">Shadow button</button><a href="/shadow-out">Shadow link</a>';
				var closedHost = document.getElementById('host-closed');
				closedHost.attachShadow({ mode: 'closed' }).innerHTML = '<button id="hidden-in-closed">Never visible</button>';
			})();
		</script>
	`),
	'10-js-spa': page(`
		<div id="app"></div>
		<script>
			(function () {
				setTimeout(function () {
					document.getElementById('app').innerHTML =
						'<nav><a id="spa-link" href="/spa-page">SPA link</a></nav>' +
						'<button id="spa-btn" data-testid="spa-action">SPA button</button>' +
						'<input id="spa-input" type="text" name="spa-query">';
				}, 150);
			})();
		</script>
	`),
	'11-hidden-disabled': page(`
		<button id="hidden-btn" class="hidden">Hidden button</button>
		<button id="invisible-btn" class="invisible">Invisible button</button>
		<input id="disabled-input" type="text" value="blocked" disabled>
		<select id="disabled-select" disabled><option>one</option></select>
		<input id="readonly-input" type="text" value="locked" readonly>
	`),
	'12-large-dom': page(`<div id="big">` +
		Array.from({ length: 5200 }, (_, i) =>
			`<p class="cell" data-idx="${i}">Node ${i}</p>`).join('') +
		`<button id="big-end-btn">End of big page</button></div>`),
	'13-noise-text': page(`
		<div id="noise">${Array.from({ length: 300 }, (_, i) => `<p>${'Lorem ipsum dolor sit amet '.repeat(30)}${i}</p>`).join('')}</div>
		<button id="noisy-btn">Find me in the noise</button>
	`),
	'14-navigation-during': page(`
		<h1>Will navigate</h1>
		<button id="nav-btn" onclick="location.assign('/nav-target.html')">Navigate</button>
		<script>setTimeout(function () { location.assign('/nav-target.html'); }, 120);</script>
	`),
	'15-cdp-unavailable': page(`<button id="plain-btn">Plain</button>`),
};

export const scenarioRoutes = {
	'/iframe-content.html': page(`<button id="inside-iframe">Inside iframe</button><input id="frame-input" type="text">`),
	'/nav-target.html': page(`<h1 id="nav-target-h">Navigated</h1>`),
	'/nonexistent-cross-origin.html': null, // serves 404 to model an unreachable frame
};

export const SCENARIO_LIST = Object.keys(scenarios);
