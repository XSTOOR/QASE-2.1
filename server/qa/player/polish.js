/**
 * Last pass over verified findings before they are published, so the report
 * reads like a tester wrote it:
 *
 * - One issue seen in several places is one finding. "Text spills outside its
 *   box" for "engineer", "humans" and "finish" is one styling problem with three
 *   examples, not three bugs.
 * - A failing request to someone else's service (analytics, chat widget, ads)
 *   says whose service it is, and ranks below the site's own failures.
 */
const RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const quoted = /"[^"]{1,120}"/g;

/** The finding's wording with its specifics taken out: addresses, quoted examples, counts and plurals. */
export function wordingShape(title) {
	return String(title ?? '').toLowerCase()
		.replace(/https?:\/\/\S+/g, 'url').replace(/: \S+\.[a-z0-9]{2,5}$/, ': file').replace(/"[^"]{0,200}"|'[^']{0,200}'/g, 'q')
		.replace(/\d+(\.\d+)?/g, '#').replace(/\b(has|have|is|are|was|were|does|do)\b/g, '').replace(/\b([a-z]{2,})s\b/g, '$1').replace(/\s+/g, ' ').trim();
}

/** The finding's shape: findings with the same shape are the same issue seen in different places. */
export function shapeOf(finding) {
	return `${finding.detector ?? ''}|${finding.category ?? ''}|${wordingShape(finding.title)}`;
}

const trailingFile = /: (\S+\.[a-z0-9]{2,5})$/i;
const measured = /\s*\(([^()]*\d[^()]*)\)\s*$/; // "(CLS 0.337)", "(4.2 s)"
const examplesOf = finding => { const title = String(finding.title ?? ''); const quotes = [...title.matchAll(quoted)].map(match => match[0]); const file = title.match(trailingFile)?.[1]; const value = title.match(measured)?.[1]; return quotes.length ? quotes : file ? [file] : value ? [value] : []; };

/** A page's address for a list: its path, plus the query when the site routes by query (/item?id=1). */
const shortUrl = url => { try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search.length > 1 && parsed.search.length <= 40 ? parsed.search : ''}`; } catch { return url; } };

export function groupSimilar(findings, { min = 3 } = {}) {
	const groups = new Map();
	for (const finding of findings) {
		const key = shapeOf(finding);
		const list = groups.get(key) ?? [];
		list.push(finding);
		groups.set(key, list);
	}
	const out = [];
	for (const list of groups.values()) {
		// Grouped: findings that name an example ("…: "engineer"", a URL) or a count ("1 image", "3 images").
		const specific = examplesOf(list[0]).length || /https?:\/\/|'[^']+'|\d/.test(String(list[0].title));
		// Two of the same check on one page ("Image does not load: a.jpg", "…: b.jpg") are one listing.
		const onePage = new Set(list.map(item => item.url)).size === 1;
		const needed = /^\d+ /.test(String(list[0].title)) || (onePage && trailingFile.test(String(list[0].title))) ? 2 : min;
		if (list.length < needed || !specific) { out.push(...list); continue; }
		const sorted = [...list].sort((a, b) => (RANK[a.severity] ?? 5) - (RANK[b.severity] ?? 5));
		const first = sorted[0];
		// "3 pages share the title …" is already about several pages: repeats of it are one finding, as worded.
		if (/^\d+ pages? /i.test(String(first.title))) {
			// Only exact repeats collapse: "pages share the title A" and "… title B" are two findings.
			const byTitle = new Map();
			for (const item of sorted) {
				const seen = byTitle.get(item.title);
				if (!seen) byTitle.set(item.title, { ...item, urls: [...new Set([item.url, ...(item.urls ?? [])].filter(Boolean))] });
				else seen.urls = [...new Set([...seen.urls, item.url, ...(item.urls ?? [])].filter(Boolean))];
			}
			out.push(...byTitle.values());
			continue;
		}
		const examples = [...new Set(list.flatMap(examplesOf))];
		const urls = [...new Set(list.flatMap(item => [item.url, ...(item.urls ?? [])]).filter(Boolean))];
		const viewports = [...new Set(list.flatMap(item => item.viewports ?? []))];
		const counted = /^\d+ /.test(String(first.title));
		const base = (counted ? String(first.title).replace(/^\d+ /, '').replace(/^(\w+?)s\b/, '$1') : String(first.title).replace(measured, '').split(':')[0].replace(quoted, '')).replace(/\s+/g, ' ').trim() || first.title;
		const where = examples.length ? `Seen at ${examples.slice(0, 8).join(', ')}${examples.length > 8 ? ` and ${examples.length - 8} more` : ''}${urls.length > 1 ? ` on ${urls.length} pages` : ''}.` : `Seen on ${urls.length} pages: ${urls.slice(0, 6).map(shortUrl).join(', ')}${urls.length > 6 ? '…' : ''}.`;
		out.push({
			...first,
			title: counted ? `${base.charAt(0).toUpperCase()}${base.slice(1)} (${urls.length > 1 ? `${urls.length} pages` : `${list.length} places`})` : `${base} (${urls.length > 1 ? `${urls.length} pages` : `${list.length} places`})`,
			actual: `${String(first.actual ?? '').replace(quoted, '').replace(/\b(by|over|under|behind|on top of)\s*([;,.:])/g, '$1 another element$2').replace(/\s+/g, ' ').trim()} ${where}`,
			urls, viewports, grouped: list.length,
			steps: [...(first.steps ?? []), urls.length > 1 ? `Also on: ${urls.slice(1, 6).join(', ')}` : ''].filter(Boolean)
		});
	}
	return out;
}

export function labelThirdParty(findings, origin) {
	let site;
	try { site = new URL(origin).hostname.replace(/^www\./, ''); } catch { return findings; }
	const sameSite = host => host === site || host.endsWith(`.${site}`);
	return findings.map(finding => {
		if (!['page.failed_request', 'page.console_error'].includes(finding.detector)) return finding;
		const match = String(`${finding.title} ${finding.actual}`).match(/https?:\/\/([^/\s"']+)/);
		if (!match || sameSite(match[1].replace(/^www\./, ''))) return finding;
		return {
			...finding,
			title: `A third-party service fails: ${match[1]}`,
			severity: (RANK[finding.severity] ?? 5) < RANK.low ? 'low' : finding.severity,
			actual: `${finding.actual} This request goes to ${match[1]}, a service the site embeds, not the site itself.`,
			fix: `Check the ${match[1]} integration (account, configuration, script version) or remove it if it is no longer used. Make sure the page still works when it fails.`
		};
	});
}

/** A browser console line about mixed content repeats what the mixed-content security check reports. */
/**
 * Analytics, advertising and telemetry endpoints. Their requests fail for reasons a visitor never
 * notices (the site's own security policy, privacy settings, blockers, region redirects such as
 * google.co.in), so a failure there is not a defect of the site.
 */
export const TRACKER = /(^|\.)(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.[a-z.]+|analytics\.google\.com|stats\.g\.doubleclick\.net|facebook\.net|connect\.facebook\.com|px\.ads\.linkedin\.com|snap\.licdn\.com|ads\.linkedin\.com|bat\.bing\.com|clarity\.ms|hotjar\.(com|io)|segment\.(io|com)|cdn\.segment\.com|mixpanel\.com|amplitude\.com|fullstory\.com|newrelic\.com|nr-data\.net|sentry\.io|datadoghq\.(com|eu)|telemetry\.[a-z0-9.-]+|plausible\.io|matomo\.cloud|tiktok\.com|analytics\.tiktok\.com|ads-twitter\.com|t\.co|quantserve\.com|scorecardresearch\.com|criteo\.(com|net)|taboola\.com|outbrain\.com)$|^www\.google\.[a-z.]+$/i;
const TRACKER_PATH = /\/(ads\/ga-audiences|pagead|collect|g\/collect|j\/collect|tr\/?|pixel|beacon|submit\/[a-z-]+\/events)\b/i;

function urlsIn(text) { return String(text ?? '').match(/https?:\/\/[^\s'"),]+/g) ?? []; }
const isTrackerUrl = url => { try { const parsed = new URL(url); return TRACKER.test(parsed.hostname) && (!/^www\.google\./i.test(parsed.hostname) || TRACKER_PATH.test(parsed.pathname)); } catch { return false; } };

export function dropEchoes(findings) {
	const mixed = findings.some(item => item.detector === 'security.mixed_content');
	// A failed request and the console line about the same request are one event: the request is kept.
	const failedUrls = new Set(findings.filter(item => item.detector === 'page.failed_request').flatMap(item => urlsIn(`${item.title} ${item.actual}`).map(url => url.split('?')[0])));
	// "image fails: /asdf.jpg" from the network check repeats "Image does not load: asdf.jpg" on the same page.
	const fileOf = title => String(title).match(/([^/\s:]+\.(?:png|jpe?g|gif|webp|svg|avif|ico))\b/i)?.[1]?.toLowerCase();
	const broken = new Set(findings.filter(item => item.detector === 'page.broken_image').map(item => `${item.url}|${fileOf(item.title)}`));
	const noH1 = new Set(findings.filter(item => item.detector === 'keyboard.no_h1').map(item => item.url));
	return findings.filter(item => {
		// "No visible h1" repeats "no h1" on the same page.
		if (item.detector === 'page.missing_h1' && noH1.has(item.url)) return false;
		const text = `${item.title} ${item.actual ?? ''}`;
		const urls = urlsIn(text);
		if (['page.failed_request', 'page.console_error'].includes(item.detector) && urls.length && urls.every(isTrackerUrl)) return false;
		if (item.detector === 'page.console_error' && urls.some(url => failedUrls.has(url.split('?')[0]))) return false;
		if (mixed && item.detector === 'page.console_error' && /mixed content/i.test(item.title)) return false;
		// A request the browser blocked as mixed content repeats the mixed-content finding.
		if (mixed && item.detector === 'page.failed_request' && /mixed-content|mixed content/i.test(text)) return false;
		return !(item.detector === 'page.failed_request' && /^image\b/i.test(item.title) && broken.has(`${item.url}|${fileOf(item.title)}`));
	});
}

export function polishFindings(findings, { origin } = {}) {
	return mergeAiDuplicates(groupSimilar(labelThirdParty(labelAds(dropEchoes(findings)), origin)));
}

/** A finding's identity across runs: the same issue on the same page, whatever its wording or examples. */
export function identityOf(finding) {
	let path = '';
	try { path = new URL(finding.url).pathname; } catch { /* keep empty */ }
	return `${shapeOf(finding)}|${path}`;
}

/**
 * New, fixed and still-open findings compared with the previous run of the same
 * site. `previous` is the stored list of { id, title, severity } from that run.
 */
export function compareWithPrevious(findings, previous) {
	if (!previous) return undefined;
	const before = new Map(previous.items.map(item => [item.id, item]));
	const now = new Set(findings.map(identityOf));
	const isNew = findings.filter(finding => !before.has(identityOf(finding)));
	const fixed = previous.items.filter(item => !now.has(item.id));
	return { since: previous.ts, newCount: isNew.length, fixed: fixed.map(item => ({ title: item.title, severity: item.severity })), stillOpen: findings.length - isNew.length, newIds: new Set(isNew.map(identityOf)) };
}

const STOP = new Set(['the', 'and', 'with', 'for', 'from', 'that', 'this', 'into', 'onto', 'are', 'was', 'has', 'not', 'its', 'when', 'page', 'on', 'in', 'of', 'to', 'a', 'an', 'is', 'by', 'at', 'or', 'be']);
const stems = text => new Set(String(text).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(word => word.length > 2 && !STOP.has(word)).map(word => word.length >= 5 ? word.slice(0, 5) : word));
/** Written by an AI model (visual review, journeys) rather than by one of the engine's own checks. */
export const isAiFinding = finding => ['visual', 'exploration', 'agent', 'brain'].includes(finding.source) || /^(agent|visual)\.|layout_review/.test(String(finding.detector ?? ''));

/**
 * The AI can describe one problem several ways ("404 page exposes server configuration",
 * "Internal server config name leaked in 404 message"). Findings on the same page whose key
 * words mostly overlap are merged when at least one of them was written by the AI; two
 * findings from the engine's own checks are never merged here.
 */
const TOPICS = [
	['viewport', /\bviewport\b/i],
	['mixed-content', /mixed content|insecure (http|script|resource)/i],
	['contrast', /\bcontrast\b/i],
	['framing', /clickjack|can be framed|x-frame-options/i],
	['csp', /content-security-policy|\bcsp\b/i],
	['alt-text', /\balt text\b|alternative text/i],
	['touch-targets', /\b(touch|tap) targets?\b/i],
	['page-language', /language is not declared|\blang attribute\b/i],
	['horizontal-scroll', /scrolls sideways|horizontal(ly)? scroll/i],
	['broken-image', /broken images?\b|image does not load|images? (fail|failed) to load/i],
	['main-heading', /\b(no|missing) (visible )?(main|top-level) heading|\bno h1\b|main heading \(h1\)/i],
	['ads', /\b(ads?|advert(isement)?s?|banner ads?)\b/i]
];
/** A well-defined problem the title names, so the AI's wording and a check's wording can be matched. */
export const topicOf = finding => TOPICS.find(([, pattern]) => pattern.test(String(finding.title ?? '')))?.[0];

export function mergeAiDuplicates(findings, { threshold = 0.5 } = {}) {
	const pathOf = finding => { try { return new URL(finding.url).pathname; } catch { return String(finding.url ?? ''); } };
	const words = findings.map(finding => stems(`${finding.title}`));
	const parent = findings.map((_, index) => index);
	const root = index => (parent[index] === index ? index : (parent[index] = root(parent[index])));
	// Each group holds at most one finding from the engine's own checks: an AI wording may join a
	// check's finding, but never chain two different checks' findings together.
	const hasCheck = findings.map(finding => !isAiFinding(finding));
	const join = (a, b) => {
		const ra = root(a), rb = root(b);
		if (ra === rb || (hasCheck[ra] && hasCheck[rb])) return false;
		parent[rb] = ra; hasCheck[ra] = hasCheck[ra] || hasCheck[rb];
		return true;
	};
	const restated = new Set(); // AI findings already folded into one check's finding by topic
	const pairs = function* () { for (let a = 0; a < findings.length; a++) for (let b = a + 1; b < findings.length; b++) if (isAiFinding(findings[a]) || isAiFinding(findings[b])) yield [a, b]; };
	// First pass, by topic: the AI restating a check's result in its own words ("Missing viewport
	// scaling on mobile") is folded into one finding of that check; two AI wordings of a topic are one.
	for (const [a, b] of pairs()) {
		const topic = topicOf(findings[a]);
		if (!topic || topic !== topicOf(findings[b])) continue;
		if (isAiFinding(findings[a]) && isAiFinding(findings[b])) { join(a, b); continue; }
		const ai = isAiFinding(findings[a]) ? a : b;
		if (!restated.has(ai) && join(a, b)) restated.add(ai);
	}
	// Second pass, by wording, on the same page: what the topics did not cover.
	for (const [a, b] of pairs()) {
		if (pathOf(findings[a]) !== pathOf(findings[b])) continue;
		const ta = topicOf(findings[a]), tb = topicOf(findings[b]);
		if (ta && tb && ta !== tb) continue; // different named problems are not merged by shared words
		const shared = [...words[a]].filter(word => words[b].has(word)).length;
		const smaller = Math.min(words[a].size, words[b].size);
		if (smaller >= 3 && shared / smaller >= threshold) join(a, b);
	}
	const groups = new Map();
	findings.forEach((finding, index) => { const key = root(index); groups.set(key, [...(groups.get(key) ?? []), finding]); });
	return [...groups.values()].map(list => {
		if (list.length === 1) return list[0];
		// The engine's own check wins as the base (it has exact evidence); then the most severe.
		const [base, ...rest] = [...list].sort((x, y) => Number(isAiFinding(x)) - Number(isAiFinding(y)) || (RANK[x.severity] ?? 5) - (RANK[y.severity] ?? 5));
		return { ...base, severity: list.map(item => item.severity).sort((x, y) => (RANK[x] ?? 5) - (RANK[y] ?? 5))[0], actual: `${base.actual ?? ''} Also reported as: ${rest.map(item => `"${item.title}"`).join('; ')}.`, merged: list.length };
	});
}

const OFFLINE = /net::ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED)\b/;
const OFFLINE_AFFECTED = /^page\.(page_error|broken_image|failed_request|console_error|http_error_page|layout_shift|slow_load)$/;
const textOf = value => Array.isArray(value) ? value.map(textOf).join(' ') : value && typeof value === 'object' ? Object.values(value).map(textOf).join(' ') : String(value ?? '');
const pathKey = url => { try { return new URL(url).pathname || '/'; } catch { return String(url ?? ''); } };

/**
 * The tester's own connection dropping (a laptop going to sleep, Wi-Fi changing) makes pages look
 * broken: scripts missing ("$ is not defined"), broken images, failed styles. Returns the pages where
 * that happened, the candidates from them to discard, and the per-page limitations it replaces.
 */
export function offlineFallout(candidates, limitations = []) {
	const pages = new Set(candidates.filter(item => OFFLINE.test(`${item.title} ${item.actual ?? ''} ${textOf(item.evidence)}`)).map(item => pathKey(item.url)));
	const replaced = limitations.filter(item => OFFLINE.test(String(item.message)));
	for (const item of replaced) { const path = String(item.message).match(/^(\/\S*) could not be opened/)?.[1]; if (path) pages.add(path); }
	const dropped = candidates.filter(item => pages.has(pathKey(item.url)) && (OFFLINE_AFFECTED.test(String(item.detector)) || OFFLINE.test(`${item.title} ${item.actual ?? ''}`)));
	return { pages: [...pages], dropped, limitations: replaced };
}

/**
 * Elements an ad network puts on the page (Google AdSense/Ad Manager slots and their overlays). What
 * they show changes from visit to visit and the site cannot edit them, only the slot around them.
 */
export const AD_ELEMENT = /#(aswift_\d+(_host|_anchor|_expand)?|google_ads_iframe[\w/-]*|google-anno[\w-]*|div-gpt-ad[\w-]*|google_vignette)\b|\bins\.adsbygoogle\b|\badsbygoogle\b|\bgoogle-auto-placed\b|\bgoogle-anno-skip\b/i;
const SELECTORS = /#[A-Za-z][\w-]*|\b[a-z]+(?:\.[\w-]+)+/g;
const adOnly = text => { const found = String(text ?? '').match(SELECTORS) ?? []; return found.length > 0 && found.every(token => AD_ELEMENT.test(token)); };

export function labelAds(findings) {
	return findings.flatMap(item => {
		const text = `${item.title} ${item.actual ?? ''}`;
		// Script errors from a sandboxed frame come from an embedded ad or widget, never from the page itself.
		if (item.detector === 'page.page_error' && /context is sandboxed|sandboxed and lacks/i.test(`${text} ${item.evidence ?? ''}`)) return [];
		// Animation inside an ad is the ad network's, not the site's.
		if (item.detector === 'motion.reduced_motion_ignored' && adOnly(String(item.actual ?? '').split(/still animate:/)[1] ?? '')) return [];
		const culprit = `${item.selector ?? ''} ${String(item.evidence ?? '').match(/Covering\/other element: (\S+)/)?.[1] ?? ''} ${String(item.actual ?? '').match(/Widest elements: ([^.]+)/)?.[1] ?? ''}`;
		if (!['page.horizontal_overflow', 'page.control_obscured', 'page.text_obscured', 'page.blocking_overlay', 'motion.invisible_click_blocker'].includes(item.detector) || !AD_ELEMENT.test(culprit)) return [item];
		// An ad slot that breaks the layout is the site's to fix (it chose where and how big the slot is),
		// but it changes between visits, so it is reported plainly as ad-caused and at low priority.
		return [{
			...item,
			title: `An ad ${item.detector === 'page.horizontal_overflow' ? 'makes the page scroll sideways' : 'covers part of the page'}${/\(\d+ (pages|places)\)$/.test(item.title) ? ` ${item.title.match(/\(\d+ (pages|places)\)$/)[0]}` : ''}`,
			severity: 'low',
			confidence: Math.min(item.confidence ?? 0.7, 0.7),
			actual: `${item.actual ?? ''} The element is an ad slot (${culprit.trim().split(/\s+/).find(token => AD_ELEMENT.test(token))}); ads change between visits, so this may not appear every time.`,
			fix: 'Constrain the ad slot: give its container a max-width of 100% and overflow: hidden, and keep anchor or overlay ad formats away from forms and buttons (or turn those formats off in the ad settings).',
			adCaused: true
		}];
	});
}
