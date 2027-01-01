/**
 * Inline screenshot thumbnail + full-size preview (#23142).
 *
 * One shared module for every card that shows real capture evidence:
 * - thumbnail(): <img> with lazy load, honest load-error state, click-to-preview
 * - previewOverlay(): the full-size preview (original aspect, close, prev/next
 *   navigation across multiple screenshots, metadata line) in the QASE theme.
 *
 * The artifact URL is the real backend image resource:
 *   /api/sessions/:sessionId/artifacts/:artifactId
 * No filenames-as-images, no placeholders, no mock data: an image that cannot
 * be loaded is reported honestly inline.
 */
'use strict';

const THUMB_MAX = 4; // thumbnails shown inline per card; all are reachable via the preview

export function screenshotEvidenceLink(sessionId, ref) {
	if (!sessionId || ref?.type !== 'screenshot' || typeof ref.artifactId !== 'string' || !ref.artifactId) return null;
	const link = document.createElement('a');
	link.href = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(ref.artifactId)}`;
	link.textContent = ref.ref || 'View screenshot';
	link.target = '_blank';
	link.rel = 'noopener';
	return link;
}

/**
 * @param {object} options
 * @param {string} options.sessionId
 * @param {Array<{artifactId: string, label?: string, caption?: string}>} options.shots
 * @param {(tag: string, className?: string, text?: string) => HTMLElement} options.create
 * @returns {HTMLElement|null} figure with thumbnails, or null when no shots.
 */
export function screenshotFigure({ sessionId, shots = [], create, altBase = 'Screenshot' } = {}) {
	const real = (shots ?? []).filter(shot => shot?.artifactId);
	if (!sessionId || !real.length) return null;
	const figure = create('figure', 'qe-shot-figure');
	const strip = create('div', 'qe-shot-strip');
	const shown = real.slice(0, THUMB_MAX);
	for (let index = 0; index < shown.length; index++) {
		const shot = shown[index];
		const src = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(shot.artifactId)}`;
		const thumb = create('img', 'qe-shot-thumb');
		thumb.loading = 'lazy';
		thumb.decoding = 'async';
		thumb.alt = `${altBase}: ${shot.label ?? shot.caption ?? shot.artifactId}`;
		thumb.src = src;
		// Loading indicator: opacity 0.4 until the load event proves real bytes.
		thumb.classList.add('is-loading');
		thumb.addEventListener('load', () => thumb.classList.remove('is-loading'));
		thumb.addEventListener('error', () => {
			// Honest error state: replace the broken image with a note, never
			// a silent gap or a fake success indicator.
			const note = create('p', 'qe-shot-error', 'The screenshot could not be loaded (stored image unavailable).');
			thumb.replaceWith(note);
		});
		thumb.addEventListener('click', () => openScreenshotPreview({ sessionId, shots: real, index: real.indexOf(shot), create }));
		strip.append(thumb);
	}
	figure.append(strip);
	if (real.length > shown.length) {
		const more = create('button', 'qe-shot-more');
		more.type = 'button';
		more.textContent = `+${real.length - shown.length} more`;
		more.addEventListener('click', () => openScreenshotPreview({ sessionId, shots: real, index: shown.length, create }));
		figure.append(more);
	}
	return figure;
}

/**
 * Full-size preview overlay: original aspect ratio, metadata, prev/next when
 * multiple screenshots, ESC/backdrop/button close. Scoped per document.
 */
export function openScreenshotPreview({ sessionId, shots = [], index = 0, create = defaultCreate } = {}) {
	const real = (shots ?? []).filter(shot => shot?.artifactId);
	if (!sessionId || !real.length) return;
	let current = Math.max(0, Math.min(index, real.length - 1));
	closeScreenshotPreview();

	const overlay = create('div', 'qe-shot-preview');
	overlay.setAttribute('role', 'dialog');
	overlay.setAttribute('aria-modal', 'true');
	overlay.setAttribute('aria-label', 'Screenshot preview');

	const frame = create('div', 'qe-shot-preview-frame');
	const img = create('img', 'qe-shot-preview-img');
	img.alt = 'Full-size screenshot';
	const meta = create('p', 'qe-shot-preview-meta');
	const nav = create('div', 'qe-shot-preview-nav');
	const close = create('button', 'qe-shot-preview-close');
	close.type = 'button';
	close.textContent = '✕ Close';
	close.setAttribute('aria-label', 'Close preview');

	function render() {
		const shot = real[current];
		img.src = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(shot.artifactId)}`;
		img.classList.remove('is-loading');
		img.classList.add('is-loading');
		img.onload = () => img.classList.remove('is-loading');
		img.onerror = () => { meta.textContent = 'The screenshot could not be loaded (stored image unavailable).'; };
		meta.textContent = [
			shot.label ?? shot.caption ?? null,
			`artifact ${shot.artifactId}`,
			shot.capturedAt ? `captured ${shot.capturedAt}` : null,
			real.length > 1 ? `${current + 1} of ${real.length}` : null,
		].filter(Boolean).join(' · ');
		nav.textContent = '';
		if (real.length > 1) {
			const prev = create('button', 'qe-shot-preview-prev');
			prev.type = 'button';
			prev.textContent = '‹ Prev';
			prev.disabled = current === 0;
			prev.addEventListener('click', () => { if (current > 0) { current--; render(); } });
			const next = create('button', 'qe-shot-preview-next');
			next.type = 'button';
			next.textContent = 'Next ›';
			next.disabled = current === real.length - 1;
			next.addEventListener('click', () => { if (current < real.length - 1) { current++; render(); } });
			nav.append(prev, next);
		}
	}

	function closeNow(event) {
		if (event && event.target !== overlay && event.type !== 'click') return;
		closeScreenshotPreview();
		document.removeEventListener('keydown', keyHandler);
	}
	function keyHandler(event) {
		if (event.key === 'Escape') { closeScreenshotPreview(); document.removeEventListener('keydown', keyHandler); }
		if (real.length > 1 && event.key === 'ArrowLeft' && current > 0) { current--; render(); }
		if (real.length > 1 && event.key === 'ArrowRight' && current < real.length - 1) { current++; render(); }
	}
	close.addEventListener('click', closeNow);
	overlay.addEventListener('click', event => { if (event.target === overlay) closeNow(event); });
	document.addEventListener('keydown', keyHandler);

	frame.append(close, img, meta, nav);
	overlay.append(frame);
	document.body.append(overlay);
	render();
}

export function closeScreenshotPreview() {
	for (const node of document.querySelectorAll('.qe-shot-preview')) node.remove();
}

/** Minimal element factory so the preview works without a caller-supplied one. */
function defaultCreate(tag, className, text) {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text != null) element.textContent = text;
	return element;
}
