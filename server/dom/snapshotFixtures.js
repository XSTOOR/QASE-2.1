'use strict';

/**
 * Fixture pages for the Phase 4.6 21-scenario validation matrix.
 * Each generator returns self-contained HTML served over the local
 * lab. Pages embed __qaseInteractionCounter that increments on ANY
 * dispatched event — the passive proof: after any snapshot-only
 * scenario the counter must still read 0.
 */

const COUNTER = `<script>window.__qaseInteractionCounter=0;addEventListener('click',()=>window.__qaseInteractionCounter++,true);addEventListener('input',()=>window.__qaseInteractionCounter++,true);</script>`;

/** Serves a fixture on a tiny http server. Use `startFixturePage(html)`. */
import http from 'node:http';

export function startFixturePage(html, extraRoutes = {}) {
	return new Promise(resolve => {
		const server = http.createServer((request, response) => {
			const route = extraRoutes[request.url];
			if (route !== undefined) {
				response.writeHead(route.status ?? 200, { 'content-type': 'text/html; charset=utf-8' });
				return response.end(route.body ?? '');
			}
			response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			response.end(html);
		});
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({ url: `http://127.0.0.1:${port}/`, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) });
		});
	});
}

/** 01 — static page, nothing changes. */
export function staticPage() {
	return `<!DOCTYPE html><html><head><title>static</title></head><body>${COUNTER}
	<main><h1 id="title">Static page</h1><p id="body">Nothing changes here.</p>
	<button id="btn-1" class="btn primary">Action</button></main></body></html>`;
}

/** 02 — two-page site (initial + navigable second page). */
export function twoPageRoutes() {
	return {
		'/': `<!DOCTYPE html><html><body>${COUNTER}<main><h1 id="home">Home</h1><nav><a href="/second">Second</a></nav></main></body></html>`,
		'/second': `<!DOCTYPE html><html><body>${COUNTER}<main><h1 id="second">Second page</h1><p id="info">A different page.</p></main></body></html>`,
	};
}

/** 03 — click adds an element. */
export function clickAddsElement() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="container"><button id="add">Add</button></div></main>
	<script>document.getElementById('add').addEventListener('click', () => {
		const el = document.createElement('p'); el.id = 'added-item'; el.textContent = 'Added'; document.getElementById('container').appendChild(el);
	});</script></body></html>`;
}

/** 04 — click removes an element. */
export function clickRemovesElement() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="container"><p id="doomed">Remove me</p><button id="remove">Remove</button></div></main>
	<script>document.getElementById('remove').addEventListener('click', () => {
		document.getElementById('doomed').remove();
	});</script></body></html>`;
}

/** 05 — attribute and text mutation without structure change. */
export function textAttributeMutation() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><p id="caption" data-state="initial">Initial caption</p><button id="mutate">Mutate</button></main>
	<script>document.getElementById('mutate').addEventListener('click', () => {
		const p = document.getElementById('caption'); p.dataset.state = 'mutated'; p.textContent = 'Mutated caption';
	});</script></body></html>`;
}

/** 06 — class + computed style change. */
export function classAndStyleChange() {
	return `<!DOCTYPE html><html><head><style>
	.box { width: 100px; height: 40px; background-color: rgb(200, 200, 200); }
	.box.alert { background-color: rgb(255, 0, 0); font-weight: 700; }
	</style></head><body>${COUNTER}
	<main><div id="box" class="box">A box</div><button id="toggle">Toggle alert</button></main>
	<script>document.getElementById('toggle').addEventListener('click', () => {
		document.getElementById('box').classList.toggle('alert');
	});</script></body></html>`;
}

/** 07 — visibility + layout (bounds) change. */
export function visibilityLayoutChange() {
	return `<!DOCTYPE html><html><head><style>
	#target { display: block; margin-top: 0; }
	#target.hidden-mode { display: none; }
	#spacer { height: 10px; }
	#spacer.grown { height: 200px; }
	</style></head><body>${COUNTER}
	<main><div id="spacer"></div><p id="target">Visible target</p><button id="toggle">Hide + shift</button></main>
	<script>document.getElementById('toggle').addEventListener('click', () => {
		document.getElementById('target').classList.toggle('hidden-mode');
		document.getElementById('spacer').classList.toggle('grown');
	});</script></body></html>`;
}

/** 08 — parent-child restructure (re-parent without relocation semantics). */
export function reParentStructure() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="old-parent"><p id="mover">I will be re-parented</p></div><div id="new-parent"></div><button id="adopt">Adopt</button></main>
	<script>document.getElementById('adopt').addEventListener('click', () => {
		document.getElementById('new-parent').appendChild(document.getElementById('mover'));
	});</script></body></html>`;
}

/** 09 — element relocation (move, not remove+add). */
export function relocateElement() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><ul id="list-a"><li id="item-1">First</li><li id="item-2">Second</li><li id="item-3">Third</li></ul>
	<ul id="list-b"></ul><button id="promote">Promote item-2 to list B</button></main>
	<script>document.getElementById('promote').addEventListener('click', () => {
		document.getElementById('list-b').appendChild(document.getElementById('item-2'));
	});</script></body></html>`;
}

/** 10 — duplicate IDs + similar elements (must never mis-merge). */
export function duplicateAndSimilarElements() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="dup">First duplicate</div><div id="dup">Second duplicate</div>
	<button id="btn" class="a">Similar A</button><button id="btn" class="b">Similar B</button>
	<button id="change-me">Change this one</button></main>
	<script>document.getElementById('change-me').addEventListener('click', () => {
		document.getElementById('change-me').textContent = 'Changed';
	});</script></body></html>`;
}

/** 11 — SPA route change via history.pushState (no navigation). */
export function spaRouteChange() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main id="app"><h1 id="view-title">Home view</h1><button id="go">Go to /items</button></main>
	<script>document.getElementById('go').addEventListener('click', () => {
		history.pushState({}, '', '/items');
		const app = document.getElementById('app');
		app.innerHTML = '<h1 id="view-title">Items view</h1><ul id="items"><li id="i1">One</li><li id="i2">Two</li></ul>';
	});</script></body></html>`;
}

/** 12 — lazy content appearing on a timer (dynamic, no user action).
 * The timer is ARMED by the test via __qaseArmLazy() so the baseline always
 * predates the element deterministically. */
export function lazyContentTimer() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="lazy-slot"></div></main>
	<script>window.__qaseArmLazy = () => new Promise(resolve => {
		setTimeout(() => {
			const el = document.createElement('p'); el.id = 'lazy-loaded'; el.textContent = 'Lazy loaded'; document.getElementById('lazy-slot').appendChild(el);
			resolve(true);
		}, 300);
	});</script></body></html>`;
}

/** 13 — iframe content change (main document swaps the iframe). */
export function iframeContentChange() {
	const innerA = `<!DOCTYPE html><html><body><p id="inner">Inner A</p></body></html>`;
	const innerB = `<!DOCTYPE html><html><body><p id="inner">Inner B</p></body></html>`;
	return {
		'/' : `<!DOCTYPE html><html><body>${COUNTER}<main><iframe id="frame" src="/inner-a"></iframe><button id="swap">Swap frame</button></main>
			<script>document.getElementById('swap').addEventListener('click', () => {
				document.getElementById('frame').src = '/inner-b';
			});</script></body></html>`,
		'/inner-a': innerA,
		'/inner-b': innerB,
	};
}

/** 14 — open shadow root content change. */
export function shadowRootChange() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><div id="host"></div><button id="grow-shadow">Grow shadow</button></main>
	<script>const host = document.getElementById('host');
	const root = host.attachShadow({ mode: 'open' });
	root.innerHTML = '<p id="shadow-p">Shadow v1</p>';
	document.getElementById('grow-shadow').addEventListener('click', () => {
		root.innerHTML = '<p id="shadow-p">Shadow v2</p><p id="shadow-p2">Shadow added</p>';
	});</script></body></html>`;
}

/** 15 — timestamp/counter noise page: value churns, DOM structure stable. */
export function timestampNoise() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><span id="clock" data-tick="0">--:--:--</span><span id="hit-count" data-imp="IMP-12345">hits: 0</span></main>
	<script>let hits = 0;
	const tick = () => {
		document.getElementById('clock').textContent = new Date().toISOString();
		document.getElementById('clock').dataset.tick = String(Number(document.getElementById('clock').dataset.tick) + 1);
	};
	tick(); setInterval(tick, 100);
	document.addEventListener('click', () => {
		hits++;
		document.getElementById('hit-count').textContent = 'hits: ' + hits;
	});</script></body></html>`;
}

/** 16 — a repeating margin animation sampled at repeatable offsets. */
export function animationPage() {
	return `<!DOCTYPE html><html><head><style>
	@keyframes slide { from { margin-left: 0; } to { margin-left: 40px; } }
	#animated { animation: slide 1s infinite alternate; }
	</style></head><body>${COUNTER}
	<main><div id="animated">Animated box</div><div id="stable">Stable box</div>
	<button id="real-change">Real change</button></main>
	<script>
	const slide = document.getElementById('animated').getAnimations()[0];
	slide.playbackRate = 0.001;
	slide.currentTime = 0;
	document.getElementById('real-change').addEventListener('click', () => {
		slide.currentTime = 750;
		document.getElementById('stable').classList.add('changed');
	});</script></body></html>`;
}

/** 17 — large DOM (5000+ nodes). */
export function largeDom(nodes = 5200) {
	const rows = Array.from({ length: nodes }, (_, i) => `<li id="row-${i}" class="row">Row ${i}</li>`).join('');
	return `<!DOCTYPE html><html><body>${COUNTER}<main><ul id="big-list">${rows}</ul></main></body></html>`;
}

/** 18 — password field fixture for the sensitive-value boundary. */
export function passwordField() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main><form id="login"><input id="user" name="username" type="text" value="typed-user">
	<input id="pw" name="password" type="password" value="hunter2-secret"></form></main></body></html>`;
}

/** 19 — CDP failure simulation: page navigates/destroys mid-capture. */
export function pageThatNavigates() {
	return {
		'/': `<!DOCTYPE html><html><body>${COUNTER}<main><p id="start">Start</p></main></body></html>`,
		'/next': `<!DOCTYPE html><html><body>${COUNTER}<main><p id="next">Next</p></main></body></html>`,
	};
}

/** 20 — frame-membership change (element moves between documents). */
export function frameMembershipChange() {
	return `<!DOCTYPE html><html><body>${COUNTER}
	<main id="root"><p id="migrating">Migrating element</p></main>
	<script>document.addEventListener('click', () => {
		// Simulated in-page relocation for the frame-membership guard test.
		const root = document.getElementById('root');
		root.appendChild(document.getElementById('migrating'));
	});</script></body></html>`;
}
