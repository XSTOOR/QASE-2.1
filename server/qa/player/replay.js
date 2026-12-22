/**
 * Replay: a re-run of the same site reuses the results of pages that did not
 * change. Each page is stored with a fingerprint of its structure (observe.js)
 * and of the run's settings (views and sign-in). When a later run sees the same
 * fingerprint, it takes the stored findings and skips the page's tools, so a
 * one-line change to a site re-tests that page, not the whole site.
 *
 * Site-wide checks (headers, links, admin routes) always run again: they are
 * cheap, and a server change does not alter any page's structure.
 *
 * Storage: one JSON file per site in .qase/replay/ (or QASE_REPLAY_DIR).
 * Entries older than QASE_REPLAY_MAX_DAYS (default 14) are ignored.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MAX_PAGES = 400;

const safeName = host => String(host).toLowerCase().replace(/[^a-z0-9.-]/g, '_').slice(0, 120) || 'site';

export function settingsKey({ views = [], signedIn = false }) {
	return createHash('sha256').update(JSON.stringify({ views: views.map(view => view.key).sort(), signedIn: Boolean(signedIn) })).digest('hex').slice(0, 12);
}

export function createReplayStore({ dir = process.env.QASE_REPLAY_DIR || path.join(process.cwd(), '.qase', 'replay'), maxAgeMs = Math.max(1, Number(process.env.QASE_REPLAY_MAX_DAYS) || 14) * 86_400_000, now = Date.now, enabled = process.env.QASE_REPLAY !== 'false' } = {}) {
	const cache = new Map();
	const file = host => path.join(dir, `${safeName(host)}.json`);
	async function load(host) {
		if (cache.has(host)) return cache.get(host);
		let data = { pages: {} };
		if (enabled) {
			try { data = JSON.parse(await fs.readFile(file(host), 'utf8')); } catch { /* first run for this site */ }
		}
		data.pages ??= {};
		cache.set(host, data);
		return data;
	}
	return {
		enabled,
		/** The stored result for this page, if its structure and the run's settings are unchanged. */
		async lookup(host, url, { fingerprint, settings }) {
			if (!enabled) return undefined;
			const entry = (await load(host)).pages[url];
			if (!entry || entry.fingerprint !== fingerprint || entry.settings !== settings || now() - entry.ts > maxAgeMs) return undefined;
			return entry;
		},
		async remember(host, url, { fingerprint, settings, candidates, tools, links, coverage, suites, pageType }) {
			if (!enabled) return;
			const data = await load(host);
			data.pages[url] = { fingerprint, settings, ts: now(), tools, coverage, pageType, ...(suites ? { suites } : {}), links: links.slice(0, 200), candidates: candidates.map(item => ({ ...item, artifactId: undefined })).slice(0, 80) };
			const urls = Object.keys(data.pages);
			if (urls.length > MAX_PAGES) for (const old of urls.sort((a, b) => data.pages[a].ts - data.pages[b].ts).slice(0, urls.length - MAX_PAGES)) delete data.pages[old];
		},
		/** The published findings of the last completed run of this site: { ts, items: [{ id, title, severity }] }. */
		async previousFindings(host) {
			if (!enabled) return undefined;
			const last = (await load(host)).lastRun;
			return last && now() - last.ts <= maxAgeMs * 4 ? last : undefined;
		},
		async rememberFindings(host, items, { ai = false, scope } = {}) {
			if (!enabled) return;
			(await load(host)).lastRun = { ts: now(), ai, scope, items: items.slice(0, 500) };
		},
		async save(host) {
			if (!enabled || !cache.has(host)) return;
			await fs.mkdir(dir, { recursive: true });
			const target = file(host);
			await fs.writeFile(`${target}.tmp`, JSON.stringify(cache.get(host)));
			await fs.rename(`${target}.tmp`, target);
		}
	};
}
