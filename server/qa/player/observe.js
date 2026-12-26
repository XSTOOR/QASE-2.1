/**
 * Page observation for the player engine. Deterministic: no model is called.
 *
 * Reads one open page and returns what the engine needs to decide which tools
 * to run: in-scope links, forms and inputs, interactive widgets, media,
 * animation, the API endpoints the page called, and a fingerprint used by
 * replay to tell whether the page changed since the last run.
 */
import { createHash } from 'node:crypto';
import { normalizeUrl } from '../crawl.js';

/** Runs in the page. Kept self-contained: Playwright serialises it. */
function readPage() {
	const visible = el => {
		const r = el.getBoundingClientRect();
		const s = getComputedStyle(el);
		return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
	};
	const text = el => (el.getAttribute('aria-label') || el.innerText || el.textContent || el.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
	const region = el => el.closest('header, [role=banner]') ? 'header'
		: el.closest('footer, [role=contentinfo]') ? 'footer'
			: el.closest('nav, [role=navigation]') ? 'nav' : 'body';
	const links = [];
	for (const a of document.querySelectorAll('a[href]')) {
		if (links.length >= 400) break;
		const href = a.getAttribute('href');
		if (!href || /^(javascript:|mailto:|tel:|#$)/i.test(href)) continue;
		links.push({ href: a.href, label: text(a), region: region(a), visible: visible(a) });
	}
	const forms = [...document.querySelectorAll('form')].filter(visible).slice(0, 20).map(form => ({
		action: form.getAttribute('action') || '',
		method: (form.getAttribute('method') || 'get').toLowerCase(),
		fields: [...form.querySelectorAll('input, select, textarea')].filter(el => el.type !== 'hidden').slice(0, 30)
			.map(el => ({ name: el.name || el.id || '', type: el.type || el.tagName.toLowerCase(), required: el.required }))
	}));
	const looseInputs = [...document.querySelectorAll('input, textarea, select')].filter(el => !el.closest('form') && el.type !== 'hidden' && visible(el)).length;
	const count = selector => [...document.querySelectorAll(selector)].filter(visible).length;
	const catalog = '[data-qa-pilot-catalog="v1"]';
	const has = selector => count(catalog + ' ' + selector) === 1;
	const caseFeatures = [];
	if (count(catalog) === 1 && has('[data-qa-pilot-results="ready"]')) {
		if (has('input[data-qa-pilot-search]') && has('button[data-qa-pilot-clear]')) caseFeatures.push('clear-search');
		if (has('select[data-qa-pilot-category]') && has('a[data-qa-pilot-item="P150"]')) caseFeatures.push('filter-back');
		if (has('input[data-qa-pilot-from]') && has('input[data-qa-pilot-to]') && has('button[data-qa-pilot-apply]')) caseFeatures.push('date-range');
	}
	const animated = (() => {
		let n = 0;
		for (const el of document.body?.querySelectorAll('*') ?? []) {
			if (n > 0) break;
			const s = getComputedStyle(el);
			if ((s.animationName && s.animationName !== 'none') || (s.transitionDuration && s.transitionDuration !== '0s')) n++;
		}
		return n > 0;
	})();
	const headings = [...document.querySelectorAll('h1, h2')].slice(0, 12).map(el => el.innerText.replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean);
	// Structure only (tags, ids, classes, link targets): text that changes on every load
	// (dates, counters) must not make an unchanged page look new to replay.
	const shape = [];
	for (const el of document.body?.querySelectorAll('*') ?? []) {
		if (shape.length >= 3000) break;
		shape.push(`${el.tagName}${el.id ? `#${el.id}` : ''}${el.getAttribute('href') ? `>${el.getAttribute('href')}` : ''}`);
	}
	// The layout, not the content: every distinct element type and class a few levels deep.
	// Two posts of one blog template share it even when their text and length differ.
	const layout = new Set();
	const walk = (el, depth) => {
		if (depth > 5 || layout.size > 600) return;
		for (const child of el.children) {
			if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg'].includes(child.tagName)) continue;
			layout.add(`${depth}:${child.tagName}.${[...child.classList].filter(name => !/\d{3,}|active|current|open|selected/i.test(name)).sort().join('.')}`);
			walk(child, depth + 1);
		}
	};
	if (document.body) walk(document.body, 0);
	return {
		layout: [...layout].sort().join('|'),
		url: location.href,
		title: document.title.slice(0, 120),
		lang: document.documentElement.lang || '',
		headings,
		links,
		forms,
		looseInputs,
		caseFeatures,
		widgets: {
			buttons: count('button, [role=button], input[type=button], input[type=submit]'),
			menus: count('nav, [role=navigation], [role=menu], [aria-haspopup]'),
			disclosures: count('details, [aria-expanded], [role=tab], [data-toggle], [data-bs-toggle]'),
			dialogs: count('[role=dialog], dialog, [aria-modal=true]'),
			carousels: count('[class*=carousel i], [class*=slider i], [class*=swiper i]'),
			search: count('input[type=search], [role=search], form[action*=search i]') + [...document.querySelectorAll('input:not([type=hidden])')].filter(el => visible(el) && el.type !== 'search' && !el.closest('[role=search], form[action*=search i]') && [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.labels?.[0]?.innerText].some(value => /search|^q$|query|keyword|^find/i.test(String(value ?? '').trim()))).length,
			passwordFields: count('input[type=password]'),
			media: count('video, audio'),
			iframes: count('iframe'),
			images: document.images.length,
			thirdPartyScripts: [...document.scripts].filter(script => { try { return script.src && new URL(script.src).origin !== location.origin; } catch { return false; } }).length,
			manifest: document.querySelector('link[rel=manifest]') ? 1 : 0
		},
		animated,
		scrollHeight: document.documentElement.scrollHeight,
		viewportHeight: innerHeight,
		shape: shape.join('|')
	};
}

const sha = value => createHash('sha256').update(value).digest('hex').slice(0, 20);

/** Same-origin XHR/fetch calls the page made: the API surface the security tools test. */
export function apiCallsFrom(log, origin) {
	const seen = new Map();
	for (const item of log?.responses ?? []) {
		if (!['xhr', 'fetch'].includes(item.resourceType)) continue;
		let url;
		try { url = new URL(item.url); } catch { continue; }
		if (url.origin !== origin) continue;
		const key = `${item.method} ${url.pathname}`;
		if (!seen.has(key)) seen.set(key, { method: item.method, url: `${url.origin}${url.pathname}${url.search}`, path: url.pathname, status: item.status });
	}
	return [...seen.values()].slice(0, 40);
}

/**
 * Observes the page. `inScope(url)` limits discovered links to the site under test.
 * Returns the observation; `fingerprint` changes only when the page's structure does.
 */
export async function observePage(page, { log, inScope, origin }) {
	const raw = await page.evaluate(readPage);
	const internal = [];
	const external = [];
	const seen = new Set();
	for (const link of raw.links) {
		const url = normalizeUrl(link.href, raw.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		(inScope(url) ? internal : external).push({ ...link, url });
	}
	const status = log?.mainResponse?.status;
	const features = {
		forms: raw.forms.length + (raw.looseInputs ? 1 : 0),
		inputs: raw.forms.reduce((sum, form) => sum + form.fields.length, 0) + raw.looseInputs,
		navigation: internal.filter(link => link.region !== 'body').length,
		links: internal.length,
		externalLinks: external.length,
		...raw.widgets,
		animated: raw.animated,
		longPage: raw.scrollHeight > raw.viewportHeight * 2.5,
		queryParams: (() => { try { return [...new URL(raw.url).searchParams.keys()].length; } catch { return 0; } })(),
		apiCalls: apiCallsFrom(log, origin).length,
		// The names the specialised suites read (executors.js).
		media: raw.widgets.media,
		third_party: raw.widgets.thirdPartyScripts,
		websocket: log?.websockets?.length ? 1 : 0
	};
	return {
		url: raw.url,
		title: raw.title,
		lang: raw.lang,
		headings: raw.headings,
		status,
		internal,
		external,
		forms: raw.forms,
		caseFeatures: raw.caseFeatures,
		features,
		api: apiCallsFrom(log, origin),
		fingerprint: sha(`${status}|${raw.shape}`),
		layout: sha(raw.layout)
	};
}

/** A one-line, human description of what a page contains, for logs and JEV state. */
export function describeFeatures(features) {
	const parts = [];
	if (features.forms) parts.push(`${features.forms} form${features.forms === 1 ? '' : 's'} (${features.inputs} fields)`);
	if (features.navigation) parts.push(`${features.navigation} navigation links`);
	if (features.links) parts.push(`${features.links} internal links`);
	if (features.disclosures) parts.push(`${features.disclosures} toggles/tabs`);
	if (features.dialogs) parts.push(`${features.dialogs} dialogs`);
	if (features.carousels) parts.push('carousel');
	if (features.search) parts.push('search box');
	if (features.passwordFields) parts.push('password field');
	if (features.media) parts.push(`${features.media} audio/video`);
	if (features.animated) parts.push('animation');
	if (features.apiCalls) parts.push(`${features.apiCalls} API calls`);
	if (features.queryParams) parts.push('URL parameters');
	return parts.join(', ') || 'static content';
}

/** Pages under one parent path (/blog/*, /docs/*) are candidates for sharing a template. */
export function templateGroup(url) {
	try {
		const parsed = new URL(url);
		// /catalogue/some-book/index.html is the page "some-book": the index file is not a level of its own.
		const segments = parsed.pathname.split('/').filter(Boolean);
		if (segments.length && /^(index|default)\.(html?|php|aspx?)$/i.test(segments.at(-1))) segments.pop();
		if (segments.length < 2) return undefined;
		return `${parsed.origin}/${segments.slice(0, -1).join('/')}/*`;
	} catch { return undefined; }
}
