/**
 * Functional-interaction fixtures (Phase 7.2/7.6).
 *
 * Self-contained HTML pages with WORKING and BROKEN interactive controls
 * for the action layer's browser-gated tests: a no-response button, a
 * disabled button, a checkbox/radio/select set, inputs, tabs, a menu,
 * a modal, a destructive-labeled button, an element that re-renders
 * (stale-locator scenario) and an SPA route change.
 */
const BASE = `<!doctype html><html><head><meta charset="utf-8"><title>functional fixture</title>
<style>body{font-family:sans-serif;margin:10px}button{margin:2px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.4);display:none;align-items:center;justify-content:center}
.modal.open{display:flex}.menu{display:none}.menu.open{display:block}
.tabpanel{display:none}.tabpanel.active{display:block}</style>
<script>
window.__qaseState = { clicks: 0, typed: [], checked: false, selected: null, radio: null, tab: 'a', menu: false, modal: false, reRender: 0 };
</script></head><body>`;

function page(body, script = '') {
	return `${BASE}${body}<script>${script}</scr` + `ipt></body></html>`;
}

export const fixtures = {
	/** A real form with native + custom validation for Phase 7.3. */
	'form': page(`
		<form id="signup">
			<label for="email">Email</label>
			<input id="email" type="email" name="email" required>
				<label for="custom-pw">Password</label>
				<!-- minlength is enforced by the page's custom JS so the field-
				     associated message path is reachable (native validation would
				     block the submit event before the custom handler runs). -->
				<input id="custom-pw" type="password" name="password" required aria-describedby="pw-error">
			<span id="pw-error" role="alert" class="error" style="display:none">Password must be at least 10 characters.</span>
			<label for="custom-code">Invite code (custom validation only)</label>
			<input id="custom-code" type="text" name="code" aria-describedby="code-error">
			<span id="code-error" role="alert" class="error" style="display:none">Invite codes start with QA.</span>
			<label for="country">Country</label>
			<select id="country" name="country" required><option value="de">Germany</option><option value="fr">France</option></select>
			<button id="submit-btn" type="submit">Create account</button>
		</form>
	`, `
		window.__qaseFormSubmitted = false;
		document.getElementById('signup').addEventListener('submit', event => {
			// SPA-style form: never actually navigates; the outcome is recorded
			// in state so the functional engine can observe it.
			event.preventDefault();
			const pw = document.getElementById('custom-pw');
			const error = document.getElementById('pw-error');
			if (pw.value.length < 10) {
				error.style.display = 'inline';
				return;
			}
			error.style.display = 'none';
			const code = document.getElementById('custom-code');
			const codeError = document.getElementById('code-error');
			if (code.value && !/^QA/.test(code.value)) {
				codeError.style.display = 'inline';
				return;
			}
			codeError.style.display = 'none';
			window.__qaseFormSubmitted = true;
		});
	`),

	/** Working + broken controls for verb execution. */
	'controls': page(`
		<button id="working-btn">Save</button>
		<button id="dead-btn">Ghost</button>
		<button id="disabled-btn" disabled>Unavailable</button>
		<button id="delete-btn">Delete account</button>
		<div id="status" aria-live="polite">idle</div>
		<input id="text-input" type="text" placeholder="type here">
		<input id="email-input" type="email">
		<input id="pw-input" type="password">
		<input id="number-input" type="number" min="1" max="10">
		<input id="search-input" type="search">
		<textarea id="notes"></textarea>
		<label><input id="opt-in" type="checkbox"> Opt in</label>
		<label><input type="radio" name="plan" value="a" id="plan-a"> A</label>
		<label><input type="radio" name="plan" value="b" id="plan-b"> B</label>
		<select id="country"><option value="de">Germany</option><option value="fr">France</option></select>
	`, `
		document.getElementById('working-btn').addEventListener('click', () => {
			window.__qaseState.clicks++;
			document.getElementById('status').textContent = 'saved ' + window.__qaseState.clicks;
		});
		// dead-btn: NO listener on purpose (non-responsive control).
	`),

	/** Tabs, menu, modal — open/close verbs. */
	'components': page(`
		<div role="tablist"><button role="tab" id="tab-a" aria-selected="true">A</button><button role="tab" id="tab-b" aria-selected="false">B</button></div>
		<div role="tabpanel" id="panel-a" class="tabpanel active">Alpha</div>
		<div role="tabpanel" id="panel-b" class="tabpanel">Beta</div>
		<button id="menu-btn" aria-haspopup="true">Menu</button>
		<div id="menu" class="menu" role="menu"><button role="menuitem" id="menu-item-1">First</button></div>
		<button id="open-modal">Open dialog</button>
		<div id="modal" class="modal" role="dialog" aria-modal="true"><button id="close-modal">Close</button></div>
		<div id="hover-target" tabindex="0">Hover and focus me</div>
	`, `
		function setTab(which) {
			window.__qaseState.tab = which;
			document.getElementById('tab-a').setAttribute('aria-selected', which === 'a');
			document.getElementById('tab-b').setAttribute('aria-selected', which === 'b');
			document.getElementById('panel-a').className = 'tabpanel' + (which === 'a' ? ' active' : '');
			document.getElementById('panel-b').className = 'tabpanel' + (which === 'b' ? ' active' : '');
		}
		document.getElementById('tab-a').addEventListener('click', () => setTab('a'));
		document.getElementById('tab-b').addEventListener('click', () => setTab('b'));
		document.getElementById('menu-btn').addEventListener('click', () => {
			window.__qaseState.menu = !window.__qaseState.menu;
			document.getElementById('menu').className = 'menu' + (window.__qaseState.menu ? ' open' : '');
		});
		document.getElementById('open-modal').addEventListener('click', () => {
			window.__qaseState.modal = true;
			document.getElementById('modal').className = 'modal open';
		});
		document.getElementById('close-modal').addEventListener('click', () => {
			window.__qaseState.modal = false;
			document.getElementById('modal').className = 'modal';
		});
		document.getElementById('hover-target').addEventListener('mouseenter', () => { window.__qaseState.hovered = true; });
	`),

	/** Dynamic DOM: an element that re-renders (stale locator) + SPA nav. */
	'dynamic': page(`
		<button id="rerender-btn">Re-render</button>
		<button id="target-btn" data-version="0">Target v0</button>
		<a id="spa-link" href="#/results">SPA link</a>
		<div id="app">home</div>
	`, `
		document.getElementById('rerender-btn').addEventListener('click', () => {
			window.__qaseState.reRender++;
			const old = document.getElementById('target-btn');
			const fresh = old.cloneNode(true);
			fresh.setAttribute('data-version', String(window.__qaseState.reRender));
			fresh.textContent = 'Target v' + window.__qaseState.reRender;
			fresh.addEventListener('click', () => { window.__qaseState.targetClicked = true; });
			old.replaceWith(fresh);
		});
		document.getElementById('spa-link').addEventListener('click', event => {
			event.preventDefault();
			window.__qaseState.spaRouted = true;
			history.pushState({}, '', '#/results');
			document.getElementById('app').textContent = 'results';
		});
	`),

	/** Link battery: internal, external, nav-intent (no href), broken (empty href). */
	'links': page(`
		<a id="internal-link" href="#internal-target">Go to section</a>
		<a id="external-link" href="https://example.test/landing">Visit docs</a>
		<a id="nav-intent-link" class="js-button">Open panel</a>
		<a id="broken-link" href="">Nowhere</a>
		<div id="internal-target"></div>
	`, `
		document.getElementById('nav-intent-link').addEventListener('click', event => {
			event.preventDefault();
			window.__qaseState.panelOpened = true;
			document.getElementById('internal-target').textContent = 'panel opened';
		});
	`),

	/** Wrong-action button: clicking A fires a different control's action. */
	'wrong-action': page(`
		<button id="labeled-btn">Clear filters</button>
		<button id="submit-order-btn">Submit order</button>
		<div id="result" aria-live="polite">idle</div>
	`, `
		document.getElementById('labeled-btn').addEventListener('click', () => {
			// WRONG ACTION BUG: the handler for "Clear filters" actually
			// submits the order — the observable outcome contradicts the label.
			window.__qaseState.wrongAction = true;
			document.getElementById('result').textContent = 'order submitted';
		});
	`),

	/** Keyboard navigation page: full focus chain + Enter/Space/Escape. */
	'keyboard': page(`
		<button id="kb-first">First</button>
		<button id="kb-second">Second</button>
		<input id="kb-input" type="text">
		<div id="kb-panel" role="dialog" aria-modal="true" style="display:none">Panel<button id="kb-close">Close panel</button></div>
		<div id="kb-events" aria-live="polite"></div>
	`, `
		function note(text) { document.getElementById('kb-events').textContent += text + ';'; }
		document.getElementById('kb-first').addEventListener('keydown', e => { if (e.key === 'Enter') note('kb-first Enter'); });
		document.getElementById('kb-second').addEventListener('keydown', e => { if (e.key === ' ') note('kb-second Space'); });
		document.getElementById('kb-input').addEventListener('keydown', e => { if (e.key === 'Enter') note('kb-input Enter'); });
		document.getElementById('kb-second').addEventListener('focus', () => note('kb-second focused'));
		document.getElementById('kb-first').addEventListener('blur', () => note('kb-first blurred'));
		document.getElementById('kb-first').addEventListener('click', () => { note('kb-first clicked'); document.getElementById('kb-panel').style.display = 'block'; });
		document.getElementById('kb-close').addEventListener('click', () => { document.getElementById('kb-panel').style.display = 'none'; note('kb-panel closed'); });
	`),

	/** Dynamically rendered controls (timer-injected) — settle must catch them. */
	'dynamic-controls': page(`
		<div id="injected-slot"></div>
	`, `
		setTimeout(() => {
			const slot = document.getElementById('injected-slot');
			const btn = document.createElement('button');
			btn.id = 'late-btn';
			btn.textContent = 'Loaded later';
			btn.addEventListener('click', () => { window.__qaseState.lateClicked = true; });
			slot.appendChild(btn);
			window.__qaseState.lateInjected = true;
		}, 400);
	`),

	/** Duplicate ids / duplicate-match selectors — ambiguity diagnostics. */
	'duplicates': page(`
		<button id="dup" class="shared">First duplicate</button>
		<button id="dup" class="shared">Second duplicate</button>
		<button class="shared">Third ambiguous</button>
	`, `
		document.querySelectorAll('.shared').forEach((b, i) => b.addEventListener('click', () => { window.__qaseState.dupClicks = (window.__qaseState.dupClicks || 0) + 1; }));
	`),

	/**
	 * Deep nesting whose only distinguishing ancestor sits BEYOND the 5-level
	 * selector path cap: both buttons legitimately produce the identical
	 * truncated path "div > div > div > div > button", so the selector is
	 * valid but matches multiple elements (six-status: valid-multiple) and the
	 * ambiguous-selector diagnostic must fire. This is the real ambiguity
	 * case the Phase 03 (#22427) positional disambiguation cannot resolve —
	 * the branches diverge above the cap.
	 */
	'deep-ambiguous': page(`
		<div><div><div><div><div><button aria-label="Go"></button></div></div></div></div></div>
		<div><div><div><div><div><button aria-label="Go"></button></div></div></div></div></div>
	`),

	/** Slow page: body renders after a delay; one resource fails to load. */
	'slow': page(`
		<div id="slow-content">placeholder</div>
		<img id="broken-img" src="/missing-resource.png" alt="broken">
	`, `
		setTimeout(() => {
			document.getElementById('slow-content').textContent = 'real content';
			window.__qaseState.slowSettled = true;
		}, 500);
	`),
};

export const fixtureRoutes = Object.keys(fixtures);
