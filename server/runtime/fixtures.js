/**
 * Fixture server for runtime diagnostics browser tests (Phase 9, #22033).
 * Minimal http server serving pages that emit console errors, failing and
 * aborted requests, and slow responses — the honest inputs the collector
 * must harvest from the QA browser layer's per-page log.
 */
import http from 'node:http';

const PORT = Number(process.env.QASE_RUNTIME_FIXTURE_PORT ?? 3317);

export async function startFixtureServer() {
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
			case '/api/fail':
				res.writeHead(500, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'internal error' }));
				return;
			case '/api/slow':
			case '/api/slow-ok':
				setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }, 800);
				return;
			default:
				res.writeHead(404, { 'Content-Type': 'text/plain' });
				res.end('not found');
		}
	});
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	server.close = server.close.bind(server);
	return server;
}
