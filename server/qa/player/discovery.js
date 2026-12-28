// Preserve client-side routes, never treat a plain anchor as a separate page.
export const isClientRoute = url => /^#!?\//.test(url.hash);
export function routePath(value) {
	const url = new URL(value);
	return url.pathname + (isClientRoute(url) ? url.hash.split('?')[0] : '');
}

export function routeUrl(href, base) {
	try {
		const url = new URL(href, base);
		if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
		if (!isClientRoute(url)) url.hash = '';
		return url.href;
	} catch { return; }
}

export function pinnedAuditUrls(value, target, maxPages) {
	if (!value) return [];
	let urls;
	try { urls = JSON.parse(value); }
	catch { throw new Error('The fixed audit URL list must be a JSON array of page URLs.'); }
	const entry = routeUrl(target);
	if (!entry || !Array.isArray(urls) || !urls.length || urls.length > maxPages) {
		throw new Error('The fixed audit URL list must fit the saved site-audit page limit.');
	}
	const origin = new URL(entry).origin;
	const normalized = urls.map(url => typeof url === 'string' ? routeUrl(url) : undefined);
	if (normalized.some(url => !url || new URL(url).origin !== origin)
		|| new Set(normalized).size !== normalized.length || !normalized.includes(entry)) {
		throw new Error('Fixed audit URLs must be distinct, share the target origin, and include the starting URL.');
	}
	return [entry, ...normalized.filter(url => url !== entry)];
}

export function prioritizeLinks(links, focus) {
	const words = new Set(String(focus).toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? []);
	const score = link => {
		const tokens = (link.label ?? '').toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
		return (tokens.some(word => words.has(word)) ? 4 : 0) + (link.visible ? 2 : 0) + (link.region !== 'body' ? 1 : 0);
	};
	return [...links].sort((a, b) => score(b) - score(a));
}
