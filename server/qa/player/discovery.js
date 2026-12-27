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

export function prioritizeLinks(links, focus) {
	const words = new Set(String(focus).toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? []);
	const score = link => {
		const tokens = (link.label ?? '').toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
		return (tokens.some(word => words.has(word)) ? 4 : 0) + (link.visible ? 2 : 0) + (link.region !== 'body' ? 1 : 0);
	};
	return [...links].sort((a, b) => score(b) - score(a));
}
