import { createHash } from 'node:crypto';

export function routeUrl(href, base) {
	try {
		const url = new URL(href, base);
		if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
		if (!/^#!?\//.test(url.hash)) url.hash = '';
		return url.href;
	} catch { return; }
}

export function mergeObservations(observations) {
	const [first] = observations;
	const features = { ...first.features };
	for (const obs of observations.slice(1)) {
		for (const [key, value] of Object.entries(obs.features)) {
			if (typeof value === 'boolean') features[key] ||= value;
			else if (Number.isFinite(value)) features[key] = Math.max(features[key] || 0, value);
		}
	}
	const mergeLinks = key => {
		const links = new Map();
		for (const obs of observations) for (const link of obs[key]) {
			if (!links.has(link.url) || (!links.get(link.url).visible && link.visible)) links.set(link.url, link);
		}
		return [...links.values()];
	};
	const internal = mergeLinks('internal');
	const external = mergeLinks('external');
	features.links = internal.length;
	features.externalLinks = external.length;
	features.navigation = internal.filter(link => link.region !== 'body').length;
	const digest = field => createHash('sha256').update(JSON.stringify(observations.map(obs => obs[field]))).digest('hex');
	return { ...first, features, internal, external, fingerprint: digest('fingerprint'), layout: digest('layout') };
}

const exclude = /\b(log ?in|sign ?in|log ?out|sign ?out|password|register|delete|remove|cancel|buy|pay|checkout|subscribe|download|reset|unsubscribe)\b/i;
export function journeyChoices(obs) {
	const choices = [];
	if (obs.features.search) choices.push({ goal: 'Search for "test" and check that results or an explicit empty state appear.', start: obs.url });
	// Prefer content destinations to repeated home links in global navigation.
	const home = link => /^https?:\/\/[^/]+\/?$/.test(link.url);
	for (const link of [...obs.internal].sort((a, b) => Number(home(a)) - Number(home(b)))) {
		if (choices.length >= 6) break;
		if (!link.visible || !link.label || link.url === obs.url || exclude.test(link.label + ' ' + link.url)) continue;
		choices.push({ goal: `Open "${link.label}" and check that the destination displays the promised content.`, start: obs.url });
	}
	return choices;
}

export function prioritizeLinks(links, focus) {
	const words = new Set(String(focus).toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? []);
	const score = link => {
		const tokens = link.label.toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
		return (tokens.some(word => words.has(word)) ? 4 : 0) + (link.visible ? 2 : 0) + (link.region !== 'body' ? 1 : 0);
	};
	return [...links].sort((a, b) => score(b) - score(a));
}

// Count logged observations, separately from the tools they qualified for.
// A partial page cannot supply full coverage for an individual browser.
export function coverageByView(views, pages, authenticated = []) {
	return views.map(({ key, label }) => {
		const counts = { key, label, audited: 0, sampled: 0, replayed: 0, incomplete: 0, authenticated: authenticated.includes(key) };
		for (const page of pages) {
			const view = page.views?.find(item => item.key === key);
			if (!view?.observed || view.blocked || view.status >= 400 || page.partial || page.login || !page.tools?.includes('page_audit')) counts.incomplete++;
			else if (page.replayed) counts.replayed++;
			else if (page.sampled) counts.sampled++;
			else counts.audited++;
		}
		return counts;
	});
}
