import { candidate } from '../findings.js';

/** Inspect media on the already-open document without initiating playback. */
export async function inspectMedia(page, { url, viewport }) {
	const candidates = [];
	// Allow a short metadata wait when the resource is still loading.
	await page.waitForFunction(() => [...document.querySelectorAll('video, audio')].every(el => el.readyState >= 1 || el.error), null, { timeout: 2500 }).catch(() => {});
	const items = await page.evaluate(() => [...document.querySelectorAll('video, audio')].map(el => {
		const tag = el.tagName.toLowerCase();
		const src = el.currentSrc || el.src || el.querySelector('source')?.src || '';
		return {
			tag, src: /^(data|blob):/.test(src) ? src.split(':')[0] + ':media' : src.split(/[?#]/)[0].slice(0, 200), ready: el.readyState >= 1, error: el.error?.code,
			captions: tag !== 'video' || [...el.querySelectorAll('track')].some(t => ['captions', 'subtitles'].includes(t.kind)),
			decorative: tag === 'video' && ((el.muted && (el.autoplay || el.loop)) || el.audioTracks?.length === 0 || el.mozHasAudio === false || (!el.paused && el.currentTime > 1 && el.webkitAudioDecodedByteCount === 0)),
			autoplaySound: !el.paused && !el.muted && el.volume > 0,
			playing: !el.paused && el.currentTime > 0
		};
	}));
	const evidence = [];
	let tested = 0;
	for (const [index, item] of items.entries()) {
		const name = item.src || item.tag + ' ' + (index + 1);
		const base = { url, viewport, category: 'accessibility', data: { key: item.src || url + '|' + index }, steps: ['Open ' + url] };
		evidence.push(name + ': ' + (item.error ? 'MediaError ' + item.error : item.ready ? 'metadata loaded' : 'metadata not loaded') +
			', ' + (item.playing ? 'playback observed' : 'playback not observed') + ', ' +
			(item.autoplaySound ? 'playing with sound' : 'no sound observed on load') +
			(item.tag === 'video' ? ', ' + (item.captions ? 'captions track' : item.decorative ? 'decorative video' : 'no captions track') : ''));
		if (item.error || item.ready) tested++;
		if (item.error) candidates.push(candidate({ ...base, category: 'functional', detector: 'media.load_error', severity: 'medium', confidence: 0.8, title: 'Media fails to load', actual: name + ' failed with MediaError code ' + item.error + '.', expected: 'Media loads and plays.' }));
		if (item.autoplaySound) candidates.push(candidate({ ...base, detector: 'media.autoplay_sound', severity: 'medium', confidence: 0.75, title: 'Media autoplays with sound', actual: name + ' started playing with sound on load.', expected: 'No sound plays without a user action (WCAG 1.4.2).' }));
		if (!item.captions && !item.decorative) candidates.push(candidate({ ...base, detector: 'media.no_captions', severity: 'medium', confidence: 0.75, title: 'Video has no captions', actual: name + ' has no captions or subtitles track.', expected: 'Videos with speech have captions (WCAG 1.2.2).' }));
	}
	return { candidates, tested, evidence, observed: items.length,
		inconclusive: tested < items.length ? 'Media metadata did not load for ' + (items.length - tested) + ' element(s).' : undefined };
}
