/**
 * Fixture server for runtime diagnostics browser tests (Phase 9, #22033;
 * Phase 10 extends the matrices A–G).
 * Minimal http server serving pages that emit console errors, failing and
 * aborted requests, slow responses, expected 401/403/422, repeated
 * failures, unhandled/handled rejections, blocked trackers, missing
 * resources and multi-tab scenarios — the honest inputs the collector
 * must harvest from the QA browser layer's per-page log.
 *
 * Stage 4 (#23970): also serves the CSP-enforced pages and, via
 * startCORSFixtureServer(), a second origin WITHOUT CORS headers for
 * genuine cross-origin failure evidence.
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317);
// #24929: the https fixture must NOT reuse 3318 — startCORSFixtureServer's
// second server already binds 3318, and two listeners on one port would
// EADDRINUSE the composed fixture (the silent-catch bug this comment fixed).
const HTTPS_PORT = Number(process.env.QASE_RUNTIME_FIXTURE_HTTPS_PORT ?? 3321);

export async function startFixtureServer() {
	const { server, second, port, wss } = await startCORSFixtureServer();
	// #24929: the https mixed-content fixture server joins the composition
	// so ALL servers stop together (closing only the main server would leak
	// the second + https listeners and EADDRINUSE the next test). A bind
	// failure (port taken) is HONESTLY tolerated: the https fixture is
	// optional enrichment for the mixed-content tests — the http fixtures
	// keep working without it.
	let httpsServer = null;
	try {
		const httpsFixture = await startHttpsMixedContentFixture();
		httpsServer = httpsFixture.server;
		server.httpsUrl = httpsFixture.url;
		server.mixedContentPage = httpsFixture.mixedContentPage;
	} catch { /* honest absence — https fixture unavailable */ }
	const composed = Object.create(server);
	composed.close = async (callback) => {
		const errors = [];
		await Promise.all([
			new Promise(resolve => server.close(e => { if (e) errors.push(e); resolve(); })),
			new Promise(resolve => second.close(e => { if (e) errors.push(e); resolve(); })),
			new Promise(resolve => wss.close(() => resolve())),
			new Promise(resolve => { if (!httpsServer) return resolve(); httpsServer.close(e => { if (e) errors.push(e); resolve(); }); }),
		]);
		if (typeof callback === 'function') callback(errors[0]);
	};
	return composed;
}

/**
 * #24929: REAL https mixed-content fixture — a node:https server with a
 * committed self-signed test certificate (test-certs/, IP SAN 127.0.0.1).
 * Serves an https page that embeds http:// subresources from the MAIN
 * fixture origin: an image (passive mixed content — loads, observable as
 * 'loaded' state) and a script (active mixed content — the browser BLOCKS
 * it; observable via the CDP Log domain's Log.entryAdded, which the
 * in-page Resource-Timing channel cannot see because blocked subresources
 * create no timing entry). The composed object exposes httpsUrl for tests.
 *
 * The certificate is TEST-ONLY (self-signed, committed for reproducibility,
 * no new dependency); production QA contexts never trust it
 * (ignoreHTTPSErrors stays false in qa/browser.js) — browser tests launch
 * their own Edge with ignoreHTTPSErrors to consume this fixture.
 */
export function startHttpsMixedContentFixture() {
	const certDir = new URL('./test-certs/', import.meta.url);
	const key = readFileSync(fileURLToPath(new URL('fixture-key.pem', certDir)));
	const cert = readFileSync(fileURLToPath(new URL('fixture-cert.pem', certDir)));
	const mainOrigin = `http://127.0.0.1:${PORT}`;
	const server = https.createServer({ key, cert }, (req, res) => {
		if (req.url === '/phase10n-mixed-content') {
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end(`<!DOCTYPE html>
<html><head><title>https mixed content</title>
<script src="${mainOrigin}/js/active-blocked.js"></script>
</head><body>
<h1>HTTPS mixed content fixture</h1>
<img src="${mainOrigin}/img/ok.png" alt="passive mixed content">
</body></html>`);
			return;
		}
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('not found');
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(HTTPS_PORT, '127.0.0.1', () => {
			resolve({
				server,
				url: `https://127.0.0.1:${server.address().port}`,
				mixedContentPage: `https://127.0.0.1:${server.address().port}/phase10n-mixed-content`,
			});
		});
	});
}

/**
 * Stage 4 (#23970): CORS pair — the fixture server PLUS a second server on
 * a different port (different origin) WITHOUT CORS response headers.
 * A page from origin A fetching origin B is a genuine cross-origin request
 * the browser blocks — the honest, observable CORS evidence path.
 */
export async function startCORSFixtureServer() {
	const second = http.createServer((req, res) => {
		// NO Access-Control-Allow-Origin: this origin refuses the browser.
		if (req.url === '/api/no-cors') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('not found');
	});
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
		switch (url.pathname) {
			case '/runtime-errors':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>runtime errors</title></head><body>
<h1>Runtime error page</h1>
<script>
	// console.error + failing fetch + aborted fetch + slow fetch
	console.error('Auth failed for token=supersecrettoken123');
	fetch('/api/fail', { method: 'POST' }).catch(e => console.error('save failed: ' + e.message));
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 50);
	fetch('/api/slow', { signal: ac.signal }).catch(() => {});
	fetch('/api/slow-ok').catch(() => {});
</script>
</body></html>`);
				return;

			case '/phase10-matrix':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>phase10 matrix</title>
<link rel="stylesheet" href="/css/missing.css">
<script src="/js/missing.js"></script>
</head><body>
<h1>Phase 10 matrix page</h1>
<img src="/img/missing.png" alt="missing">
<button id="save">Save</button>
<button id="submit">Submit</button>
<button id="broken">Broken</button>
<button id="negative">Negative test</button>
<button id="forbidden">Forbidden</button>
<button id="validation">Validation</button>
<button id="async-after">Async after interaction</button>
<button id="bg-noise">Background noise</button>
<button id="wrongtype">Wrong content type</button>
<script>
	// Console matrix: error + warning + info.
	console.error('real failure: cannot persist order');
	console.warn('deprecated API used');
	console.log('info noise');
	// C-matrix: unhandled + handled rejections.
	Promise.reject(new Error('unhandled rejection body'));
	Promise.reject(new Error('handled rejection body')).catch(() => console.log('handled'));
	// A/B matrix: 2xx, 3xx, 4xx, 5xx, expected 401/403/422, content-type mismatch.
	document.getElementById('save').addEventListener('click', () => {
		fetch('/api/ok').then(r => r.json()).then(() => console.log('saved')).catch(e => console.error('save: ' + e.message));
	});
	document.getElementById('submit').addEventListener('click', () => {
		fetch('/api/fail', { method: 'POST' }).then(r => r.json()).catch(e => console.error('submit: ' + e.message));
	});
	document.getElementById('broken').addEventListener('click', () => {
		throw new TypeError('handler blew up');
	});
	document.getElementById('negative').addEventListener('click', () => {
		// Expected negative test: 401 IS the expected outcome.
		fetch('/api/protected').then(r => console.log('negative status ' + r.status)).catch(() => {});
	});
	document.getElementById('forbidden').addEventListener('click', () => {
		fetch('/api/forbidden').then(r => console.log('forbidden status ' + r.status)).catch(() => {});
	});
	document.getElementById('validation').addEventListener('click', () => {
		fetch('/api/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
	});
	document.getElementById('async-after').addEventListener('click', () => {
		// Completes well after the click — correlation must survive the lag.
		setTimeout(() => fetch('/api/delayed').catch(e => console.error('async: ' + e.message)), 1200);
	});
	document.getElementById('bg-noise').addEventListener('click', () => {
		fetch('/api/noise-a').catch(() => {});
		fetch('/api/noise-b').catch(() => {});
	});
	document.getElementById('wrongtype').addEventListener('click', () => {
		fetch('/api/wrongtype').then(r => r.json()).catch(e => console.error('wrongtype: ' + e.message));
	});
</script>
</body></html>`);
				return;

			case '/phase10-repeat':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>repeats</title></head><body>
<h1>Repeated failure page</h1>
<script>
	// A-matrix: three identical failures + two slow responses.
	for (let i = 0; i < 3; i++) {
		fetch('/api/repeat-fail').catch(e => console.error('repeat ' + i + ': ' + e.message));
	}
	fetch('/api/slow-ok').catch(() => {});
	fetch('/api/slow-ok').catch(() => {});
</script>
</body></html>`);
				return;

			case '/phase10-nav-fail':
				// D-matrix: navigation to an endpoint that kills the socket.
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><body><h1>nav fail</h1>
<script>setTimeout(() => { location.href = '/nav-drop'; }, 50);</script>
</body></html>`);
				return;

			case '/phase10-cors':
				// Stage 4 (#23970): the page drives a REAL cross-origin fetch
				// (different port = different origin) to a server that sends
				// no CORS headers. The browser blocks it: TypeError + no
				// response — the honest observable CORS evidence.
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>cors</title></head><body>
<h1>Cross-origin page</h1>
<script>
	window.__runCors = async (corsOrigin) => {
		try { await fetch(corsOrigin + '/api/no-cors'); } catch (e) { return 'blocked: ' + e.name; }
		return 'allowed';
	};
</script>
</body></html>`);
				return;

			case '/phase10-csp':
				// Stage 4 (#23970): CSP-enforced page. script-src 'none' blocks
				// the inline script → the browser fires
				// SecurityPolicyViolationEvent (where exposed) and the console
				// carries the violation.
				res.writeHead(200, {
					'Content-Type': 'text/html',
					'Content-Security-Policy': "default-src 'self'; script-src 'self'; img-src 'self'",
					'X-Content-Type-Options': 'nosniff'
				});
				res.end(`<!DOCTYPE html>
<html><head><title>csp</title></head><body>
<h1>CSP-enforced page</h1>
<img src="/img/missing.png" alt="missing">
<script>
	// Blocked by script-src 'self'? No — inline script IS allowed only when
	// 'unsafe-inline' is present; with script-src 'self' this inline block is
	// blocked and the page stays silent. The violation event is the evidence.
	console.error('this line never runs when CSP blocks the inline script');
</script>
</body></html>`);
				return;

			case '/phase10-csp-external':
				// CSP that blocks an EXTERNAL script (script-src 'self', script
				// from another path is allowed; use 'none' variant to block).
				res.writeHead(200, {
					'Content-Type': 'text/html',
					'Content-Security-Policy': "script-src 'none'",
					'X-Content-Type-Options': 'nosniff'
				});
				res.end(`<!DOCTYPE html>
<html><head><title>csp external</title></head><body>
<h1>CSP external-block page</h1>
<script src="/js/allowed.js"></script>
</body></html>`);
				return;

			case '/phase10-secret':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>secrets</title></head><body>
<h1>Secret page</h1>
<script>
	// F-matrix: secrets in every channel.
	console.error('password=hunter2topsecret failed');
	console.error('Authorization: Bearer REDACTED-PROVIDER-KEY rejected');
	fetch('/api/secret?api_key=REDACTED-PROVIDER-KEY&signature=deadbeefdeadbeefdeadbeef').catch(() => {});
	fetch('/api/throw-stack');
</script>
</body></html>`);
				return;

			case '/phase10n-vitals':
				// #24355: web-vitals fixture — paints, layout shifts, a slow
				// large resource, a duplicate download and a cached re-fetch.
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>web vitals</title>
<style>
	.shifter { position: relative; transition: top .2s; }
</style>
</head><body>
<h1>Web vitals page</h1>
<div class="shifter" id="shifter"><img src="/api/ok.png" alt="resource" width="10" height="10"></div>
<script>
	// Layout shift: move the block after first paint.
	setTimeout(function () {
		var el = document.getElementById('shifter');
		if (el) el.style.top = '80px';
	}, 60);
	// Slow + large resource (fixture: /api/slow sleeps 600ms; /api/large
	// returns a 100KB body → exceeds a low test threshold).
	setTimeout(function () { fetch('/api/slow'); }, 30);
	setTimeout(function () { fetch('/api/large'); }, 30);
	// Duplicate download of the same path.
	setTimeout(function () { fetch('/api/large'); }, 90);
	// #24357: JSON endpoint for API response validation.
	fetch('/api/ok').then(function (r) { return r.json(); }).catch(function () {});
</script>
</body></html>`);
				return;

			case '/api/large':
				// #24355: ~120KB body — trips a deliberately low test threshold.
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ padding: 'x'.repeat(120 * 1024) }));
				return;

			case '/phase10n-matrix':
				// #24441: the full §16 scenario matrix page — one page that
				// exercises every network/resource/runtime/security/performance
				// class the Phase 10N engine must classify honestly.
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>phase10n matrix</title>
<link rel="stylesheet" href="/css/missing.css">
<script src="/js/missing.js"></script>
</head><body>
<h1>Phase 10N matrix page</h1>
<img src="/img/missing.png" alt="missing">
<span style="font-family: 'Missing Font Qase10N', serif">font probe</span>
<button id="cancel">Cancel me</button>
<button id="dns">DNS fail</button>
<button id="timeout">Timeout</button>
<button id="too-many">429</button>
<button id="chain">Redirect chain</button>
<button id="dup">Duplicate</button>
<button id="rej">Fire rejection</button>
<script>
	// Console matrix: error + warning + info.
	console.error('matrix console error: order failed');
	console.warn('matrix console warning');
	// Runtime: unhandled + handled rejections.
	Promise.reject(new Error('matrix unhandled rejection'));
	Promise.reject(new Error('matrix handled rejection')).catch(function () {});
	// Failed dynamic import (module that 404s).
	import('/js/missing-module.mjs').catch(function (e) { console.error('dynamic import rejected: ' + e.message); });
	// Status matrix: 200, 500, 429, expected 401.
	fetch('/api/ok').catch(function () {});
	fetch('/api/fail').catch(function () {});
	fetch('/api/protected').catch(function () {});
	// Redirect chain (301 → 302 → 200) via fetch (follows redirects).
	fetch('/api/redirect-a').catch(function () {});
	// Duplicate identical request (dedupe target).
	fetch('/api/ok-dup').catch(function () {});
	fetch('/api/ok-dup').catch(function () {});
	document.getElementById('cancel').addEventListener('click', function () {
		var ac = new AbortController();
		fetch('/api/slow', { signal: ac.signal }).catch(function () {});
		ac.abort(); // intentional cancellation — never a defect
	});
	document.getElementById('dns').addEventListener('click', function () {
		fetch('http://definitely-not-resolvable-qase10n.invalid/api').catch(function () {});
	});
	document.getElementById('timeout').addEventListener('click', function () {
		fetch('/api/hang').catch(function () {});
	});
	document.getElementById('too-many').addEventListener('click', function () {
		fetch('/api/too-many').catch(function () {});
	});
	document.getElementById('chain').addEventListener('click', function () {
		fetch('/api/redirect-a').catch(function () {});
	});
	document.getElementById('dup').addEventListener('click', function () {
		fetch('/api/ok-dup').catch(function () {});
	});
	// In-window unhandled rejection: fires only on click so the in-page
	// collector (installed after load) genuinely observes the event.
	document.getElementById('rej').addEventListener('click', function () {
		Promise.reject(new Error('matrix in-window unhandled rejection'));
	});
</script>
</body></html>`);
				return;

			case '/api/redirect-a':
				res.writeHead(301, { Location: '/api/redirect-b' });
				res.end();
				return;
			case '/api/redirect-b':
				res.writeHead(302, { Location: '/api/ok' });
				res.end();
				return;
			case '/api/too-many':
				res.writeHead(429, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'rate limited' }));
				return;
			case '/api/ok-dup':
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, dup: true }));
				return;

			case '/api/ok':
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true }));
				return;

			case '/api/fail':
				res.writeHead(500, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'internal error' }));
				return;

			case '/api/slow':
			case '/api/slow-ok':
				setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }, 800);
				return;

			case '/api/repeat-fail':
				res.writeHead(503, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'overloaded' }));
				return;

			case '/api/protected':
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'authentication required' }));
				return;

			case '/api/forbidden':
				res.writeHead(403, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'forbidden' }));
				return;

			case '/api/validate':
				res.writeHead(422, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'validation failed', fields: ['email'] }));
				return;

			case '/api/wrongtype':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end('<html><body>not json</body></html>');
				return;

			case '/api/delayed':
				setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }, 1500);
				return;

			case '/api/noise-a':
			case '/api/noise-b':
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;

			case '/api/throw-stack':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end('<script>function boom(){ throw new Error("stack with token=zt98765secret"); } boom();</script>');
				return;

			case '/api/hang':
				// Never responds — timed-out / pending matrix.
				return;

			case '/css/missing.css':
			case '/js/missing.js':
			case '/img/missing.png':
				res.writeHead(404, { 'Content-Type': 'text/plain' });
				res.end('not found');
				return;

			case '/img/ok.png':
				// #24929: a real 1x1 PNG — the https fixture's passive mixed
				// content image (loads over http from the https page).
				res.writeHead(200, { 'Content-Type': 'image/png' });
				res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
				return;

			case '/js/active-blocked.js':
				// #24929: the https fixture's ACTIVE mixed content script —
				// browsers block this outright (the CDP Log domain records
				// the block; no Resource Timing entry exists).
				res.writeHead(200, { 'Content-Type': 'application/javascript' });
				res.end('window.__activeMixedContentLoaded = true;');
				return;

			case '/phase10n-media':
				// #24928: media / worker / manifest / favicon resource fixture —
				// a broken video, a missing manifest, a declared-but-missing
				// favicon, and a worker script that 404s.
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<!DOCTYPE html>
<html><head><title>phase10n media</title>
<link rel="manifest" href="/manifest/missing.json">
<link rel="icon" href="/favicon/missing.ico">
</head><body>
<h1>Phase 10N media fixture</h1>
<video src="/media/missing.mp4" controls></video>
<script>
	// Worker whose script 404s — the Worker constructor fires the error.
	try { new Worker('/js/missing-worker.js'); } catch (e) { /* constructed; load error is async */ }
</script>
</body></html>`);
				return;

			case '/manifest/missing.json':
			case '/favicon/missing.ico':
			case '/media/missing.mp4':
			case '/js/missing-worker.js':
				res.writeHead(404, { 'Content-Type': 'application/octet-stream' });
				res.end('not found');
				return;

			case '/nav-drop':
				req.socket.destroy();
				return;

			case '/phase10n-sse':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<html><body><p>Phase 10N SSE fixture</p>
<script>
var es = new EventSource('/api/sse');
es.onmessage = function () {};
es.onerror = function () {};
</script>
</body></html>`);
				return;

			case '/phase10n-ws':
				res.writeHead(200, { 'Content-Type': 'text/html' });
				res.end(`<html><body><p>Phase 10N WebSocket fixture</p>
<script>
var ws = new WebSocket('ws://127.0.0.1:' + ${JSON.stringify(Number(process.env.QASE_RUNTIME_WS_PORT ?? 3320))} + '/echo');
ws.onopen = function () { ws.send('ping'); };
ws.onmessage = function () {};
ws.onclose = function () {};
var bad = new WebSocket('ws://127.0.0.1:' + ${JSON.stringify(Number(process.env.QASE_RUNTIME_WS_PORT ?? 3320))} + '/rejected');
bad.onclose = function () {};
</script>
</body></html>`);
				return;

			case '/api/sse': {
				// Tracked SSE stream: the interval is cleared when the server
				// closes so tests never hang on a pending event loop.
				res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
				res.write('data: hello\n\n');
				sseTimers.add(res);
				const interval = setInterval(() => { try { res.write('data: tick\n\n'); } catch { /* client gone */ } }, 1000);
				interval.unref?.();
				res.on('close', () => { clearInterval(interval); sseTimers.delete(res); });
				return;
			}

			case '/api/sse-fail':
				res.writeHead(500, { 'Content-Type': 'text/event-stream' });
				res.end('server error');
				return;

			default:
				res.writeHead(404, { 'Content-Type': 'text/plain' });
				res.end('not found');
		}
		});

	// Phase 10N #24356: WebSocket fixture server — an echo socket and one
	// that rejects the upgrade (browser-observable handshake failure).
	const sseTimers = new Set();
	const wsPort = Number(process.env.QASE_RUNTIME_WS_PORT ?? 3320);
	const wss = new WebSocketServer({ port: wsPort, host: '127.0.0.1' });
	wss.on('connection', (socket, req) => {
		if (req.url === '/rejected') { socket.close(1008, 'policy'); return; }
		socket.on('message', () => { try { socket.send('pong'); } catch { /* ignore */ } });
	});
	const corsPort = Number(process.env.QASE_RUNTIME_CORS_PORT ?? 3318);
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	await new Promise(resolve => second.listen(corsPort, '127.0.0.1', resolve));
	await new Promise(resolve => wss._server ? resolve() : setTimeout(resolve, 100));
	const teardown = () => {
		// SSE streams never end by design — destroy their sockets so
		// server.close() can complete and tests never hang.
		for (const res of sseTimers) { try { res.destroy(); } catch { /* already gone */ } }
		sseTimers.clear();
		try { wss._server?.close(() => {}); } catch { /* already closed */ }
	};
	server.on('close', teardown);
	return { server, second, port: PORT, corsPort, wss, wsPort };
}
