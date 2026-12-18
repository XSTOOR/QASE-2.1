// Playwright routing disables Chromium's HTTP cache. Keep routing in place
// and ask the origin to validate each repeat GET. Never replay documents,
// application data, personalized requests or an unverified representation.
const TYPES = new Set(['image', 'media', 'font', 'stylesheet', 'script']);
const MAX_FILE = 2 * 1024 * 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const privateResponse = headers => /(?:private|no-store)/i.test(headers['cache-control'] ?? '')
	|| headers['set-cookie'] || headers['clear-site-data']
	|| (headers.vary && headers.vary.toLowerCase().trim() !== 'accept-encoding');

function eligible(request, origin) {
	if (request.method() !== 'GET' || !TYPES.has(request.resourceType()) || request.redirectedFrom()) return false;
	const url = new URL(request.url());
	return url.origin === origin && !url.username && !url.password && !url.search
		&& request.frame() === request.frame().page().mainFrame()
		&& new URL(request.frame().url()).origin === origin;
}

function keyFor(request, headers) {
	if (Object.keys(headers).some(k => /^(cookie|authorization|proxy-authorization|if-.*|x-.*)$/i.test(k))
		|| (headers.range && headers.range !== 'bytes=0-') || /no-store/i.test(headers['cache-control'] ?? '')) return;
	return JSON.stringify([request.url(), request.resourceType(), headers.range, headers.accept, headers['accept-encoding'],
		headers['user-agent'], headers['accept-language']]);
}

export function createAssetValidation(origin) {
	// Bounded to one public run. Each context still validates its own GET.
	const entries = new Map();
	let bytes = 0;
	let validated = 0, reusedBytes = 0;
	function forget(key) {
		const entry = entries.get(key);
		if (!entry) return;
		bytes -= entry.body.length;
		entries.delete(key);
	}
	async function remember(response) {
		const request = response.request();
		if (!eligible(request, origin) || ![200, 206].includes(response.status())) return;
		const hint = response.headers();
		// Reject obvious misses locally. Still require full headers to store anything.
		if (!hint.etag || hint['content-encoding'] || privateResponse(hint)
			|| Number(hint['content-length']) < 4096 || Number(hint['content-length']) > MAX_FILE) return;
		const headers = await response.allHeaders();
		const size = Number(headers['content-length']);
		if (!/^"[^"]+"$/.test(headers.etag) || privateResponse(headers) || headers['content-encoding']
			|| !Number.isInteger(size) || size < 4096 || size > MAX_FILE
			|| !/^(?:image\/|video\/|audio\/|font\/|text\/(?:css|javascript)|application\/(?:javascript|font-))/i.test(headers['content-type'])) return;
		const req = await request.allHeaders();
		if (response.status() === 206 && (req.range !== 'bytes=0-' || headers['content-range'] !== `bytes 0-${size - 1}/${size}`)) return;
		const key = keyFor(request, req);
		if (!key || entries.get(key)?.headers.etag === headers.etag) return;
		const body = await response.body();
		if (body.length !== size) return;
		forget(key);
		while (entries.size >= 96 || bytes + size > MAX_BYTES) forget(entries.keys().next().value);
		entries.set(key, { url: request.url(), headers, body, status: response.status() });
		bytes += size;
	}
	async function validate(route) {
		const request = route.request();
		if (!entries.size || !eligible(request, origin)) return false;
		// A bounded local scan avoids browser round trips for uncached URLs.
		// This is only a negative filter. The complete key is checked below.
		const url = request.url();
		let known = false;
		for (const entry of entries.values()) {
			if (entry.url === url) { known = true; break; }
		}
		if (!known) return false;
		// A route may not yet have the browser's final Cookie header.
		if ((await request.frame().page().context().cookies(url)).length) return false;
		const headers = await request.allHeaders();
		const key = keyFor(request, headers);
		const saved = entries.get(key);
		if (!saved) return false;
		const response = await route.fetch({ headers: { ...headers, 'if-none-match': saved.headers.etag },
			maxRedirects: 0, maxRetries: 0, timeout: 10000 });
		try {
			const current = response.headers();
			if (response.status() !== 304) {
				forget(key);
				// A changed file or a server error must reach the page as-is.
				if (response.status() >= 300 && response.status() < 400) return false;
				await route.fulfill({ response });
				return true;
			}
			if (current.etag !== saved.headers.etag || privateResponse(current)) {
				forget(key);
				return false;
			}
			const merged = { ...saved.headers, ...current, 'content-length': String(saved.body.length) };
			delete merged['transfer-encoding'];
			await route.fulfill({ status: saved.status, headers: merged, body: saved.body });
			validated++;
			reusedBytes += saved.body.length;
			return true;
		} finally {
			await response.dispose().catch(() => {});
		}
	}
	return { remember, validate, stats: () => ({ validated, reusedBytes }) };
}
