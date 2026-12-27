// Keep the snapshot in the browser. It is never sent to a model or stored in a run.
function inspectDocument({ saved, capture }) {
	const body = document.body;
	if (!body || document.readyState === 'loading') return null;
	const markup = document.documentElement.outerHTML;
	if (markup.length > 2_000_000) return null;
	const fields = Array.from(document.querySelectorAll('input, select, textarea'), field =>
		[field.value, field.checked, field.selectedIndex]);
	const focus = document.activeElement;
	const current = { url: location.href, time: performance.timeOrigin, markup, fields, focus };
	if (capture) return { ...current, left: scrollX, top: scrollY };
	if (!saved) return false;
	if (current.url !== saved.url || current.time !== saved.time || markup !== saved.markup
		|| JSON.stringify(fields) !== JSON.stringify(saved.fields) || focus !== saved.focus) return false;
	window.scrollTo({ left: saved.left, top: saved.top, behavior: 'instant' });
	return scrollX === saved.left && scrollY === saved.top && document.documentElement.outerHTML === saved.markup;
}

export async function rememberInteractionStart(page) {
	return page.evaluateHandle(inspectDocument, { capture: true }).catch(() => undefined);
}

export async function reuseInteractionStart(page, snapshot, url) {
	if (!snapshot || page.url() !== url) return false;
	try {
		// A null snapshot cannot establish equivalence.
		return await page.evaluate(inspectDocument, { saved: snapshot }) === true && page.url() === url;
	} catch {
		return false;
	}
}
