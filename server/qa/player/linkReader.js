import { readLink } from '../linkRequests.js';

const tagText = (html, tag) => ((html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i')) ?? [])[1] ?? '')
	.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

/** One set of public destination observations per run. No results survive a new run. */
export function createPlayerLinkReader(fetchImpl, { signal, parallel = 6, timeoutMs = 10_000 } = {}) {
	const destinations = new Map();
	const attempted = new Map();
	const running = new Map();
	const queue = [];
	let active = 0;

	const drain = () => {
		while (active < parallel && queue.length) {
			const next = queue.shift();
			active++;
			void next().finally(() => { active--; drain(); });
		}
	};
	const inSlot = run => new Promise((resolve, reject) => {
		queue.push(() => Promise.resolve().then(run).then(resolve, reject));
		drain();
	});

	return {
		async read(url, deadline) {
			const previous = destinations.get(url);
			if (previous) return { ...previous, reused: true };
			const pending = running.get(url);
			if (pending) {
				const observed = await readLink({ deadline, signal, timeoutMs: timeoutMs * 2, run: () => pending });
				return { ...observed, reused: true };
			}
			const alreadyAttempted = attempted.get(url) ?? 0;
			const result = inSlot(() => readLink({ deadline, signal, timeoutMs, retry: alreadyAttempted === 0, run: async requestSignal => {
				const response = await fetchImpl(url, { redirect: 'follow', signal: requestSignal, headers: { Accept: 'text/html' } });
				const finalUrl = response.url || url;
				const html = /html/i.test(response.headers.get('content-type') ?? '') ? (await response.text()).slice(0, 300_000) : '';
				if (!html && !response.bodyUsed) await response.body?.cancel?.();
				return { status: response.status, finalUrl, title: tagText(html, 'title'), h1: tagText(html, 'h1') };
			} })).then(observed => {
				const count = alreadyAttempted + observed.attempts;
				attempted.set(url, count);
				if (typeof observed.status === 'number' || count >= 2) destinations.set(url, observed);
				return observed;
			}).finally(() => running.delete(url));
			running.set(url, result);
			return result;
		},
		successful(url) {
			const value = destinations.get(url);
			if (value?.status >= 200 && value.status < 400) return { status: value.status, finalUrl: value.finalUrl, attempts: 0, reused: true };
			return undefined;
		}
	};
}
