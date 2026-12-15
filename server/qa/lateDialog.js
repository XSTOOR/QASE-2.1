// Runs inside the page both during discovery and immediately before a deferred click.
export function dialogOpener({ url, expected }) {
	if (location.href !== url) return false;
	for (const button of document.querySelectorAll('button[type="button"][aria-expanded="false"][aria-controls]')) {
		if (button.disabled || button.form || button.closest('form,a,[contenteditable],[data-qase-ignore]')
			|| button.matches('[form],[formaction],[data-action],[command],[aria-disabled=true]')) continue;
		const panel = document.getElementById(button.getAttribute('aria-controls'));
		if (!panel?.matches('[role="dialog"][hidden]') || !button.id
			|| document.querySelectorAll('#' + CSS.escape(button.id)).length !== 1
			|| document.querySelectorAll('#' + CSS.escape(panel.id)).length !== 1) continue;
		const rect = button.getBoundingClientRect();
		const style = getComputedStyle(button);
		if (rect.width > 6 && rect.height > 6 && style.visibility === 'visible' && Number(style.opacity) > 0.1) {
			const label = (button.getAttribute('aria-label') || button.innerText || button.title || '').replace(/\s+/g, ' ').trim();
			if (!label || (expected && (button.id !== expected.id || panel.id !== expected.controls
				|| label !== expected.label || button.getAttribute('data-qase-nav') !== String(expected.index)))) continue;
			return { id: button.id, controls: panel.id, label };
		}
	}
	return false;
}

// A public page can settle before an availability request mounts its dialog.
// Only wake the existing inventory. Selection and dispatch still belong to
// the caller, with its normal limits, scope and identity checks.
export async function waitForLateDialog(page, url, deadline, started) {
	const timeout = Math.min(started + 1500, deadline - 3000) - Date.now();
	if (timeout <= 0 || page.url() !== url || page.isClosed()) return false;
	const ready = await page.waitForFunction(dialogOpener, { url }, { polling: 100, timeout }).catch(() => undefined);
	if (!ready) return false;
	const identity = await ready.jsonValue().catch(() => undefined);
	await ready.dispose().catch(() => {});
	return page.url() === url && Date.now() < deadline && identity;
}
