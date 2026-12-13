/**
 * Blocking overlays: product tours, welcome modals, cookie banners, promo
 * pop-ups. They sit on top of the app and swallow every click, so an agent
 * that does not clear them tests nothing. Nothing here is site specific: an
 * overlay is anything modal-looking (dialog roles, aria-modal, or a fixed
 * layer covering the middle of the viewport), and it is dismissed only with
 * its own non-committal controls (Skip, Close, Not now, Reject…) or Escape.
 *
 * Privacy: for consent banners the most privacy-preserving choice is taken
 * (reject / only necessary); "accept" is never clicked.
 */
import { revealInLayout } from './viewportAlign.js';

// Read-only page tools may clear a dialog, but must never choose a transaction,
// submit a form or grant consent. Inspect the top layer again after each click.
function blockingLayer() {
	const visible = el => {
		const r = el.getBoundingClientRect(), style = getComputedStyle(el);
		return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
			&& style.visibility === 'visible' && style.opacity !== '0' && style.pointerEvents !== 'none';
	};
	const modal = 'dialog[open], [aria-modal=true], [role=dialog], [role=alertdialog]';
	const layers = [...document.querySelectorAll(modal + ', [class*=cookie i], [id*=cookie i], [class*=consent i], [class*=modal i]')]
		.filter(el => visible(el) && (el.matches(modal) || getComputedStyle(el).position === 'fixed'));
	const front = el => {
		const r = el.getBoundingClientRect();
		return el.contains(document.elementFromPoint((Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2,
			(Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2));
	};
	const layer = layers.reverse().find(front);
	if (!layer) return null;
	const controls = [...layer.querySelectorAll('button, input[type=button], [role=button]')];
	const allowed = /^(?:close(?: (?:window|dialog|popup|modal))?|dismiss|skip(?: tour)?|not now|no,? thanks|×|✕|✖|x|reject all|only necessary|necessary only|use necessary cookies only)$/i;
	const choice = controls.find(el => {
		if (!visible(el) || !front(el) || el.matches(':disabled,[aria-disabled=true]') || el.closest('a[href]') ||
			(el.form && el.type !== 'button') || el.hasAttribute('formaction')) return false;
		const labels = [el.getAttribute('aria-label'), el.innerText, el.tagName === 'INPUT' && el.value, el.title]
			.filter(Boolean).map(text => text.trim().replace(/\s+/g, ' ')).filter(Boolean);
		return labels.length && labels.every(text => allowed.test(text));
	});
	return { layer, choice };
}

export async function clearBlockingDialogs(page, { touch = false } = {}) {
	const blocked = 'A dialog covers the page. Close it or choose an option yourself, then retry this check.';
	for (let round = 0; round <= 3; round++) {
		const handle = await page.evaluateHandle(blockingLayer);
		try {
			if (await handle.evaluate(value => !value)) return;
			if (round === 3) return blocked;
			const button = (await handle.getProperty('choice')).asElement();
			if (!button) return blocked;
			const layer = (await handle.getProperty('layer')).asElement();
			const url = page.url();
			if (touch) await button.tap({ timeout: 1800 });
			else await button.click({ timeout: 1800 });
			await page.waitForFunction(el => !el.isConnected || !el.getClientRects().length ||
				getComputedStyle(el).visibility === 'hidden', layer, { timeout: 1500 });
			if (page.url() !== url) return 'Closing a dialog changed the page. Check the destination before retrying.';
		} catch { return blocked; }
		finally { await handle.dispose(); }
	}
}

const DISMISS = /^(skip( tour| for now)?|close|dismiss|no,? thanks|not now|maybe later|later|got it|ok(ay)?|continue|×|✕|✖|x|cancel|done|reject( all)?|decline|only (necessary|essential)|necessary only|use necessary cookies only|don'?t allow|block)$/i;
const NEVER = /\b(accept|agree|allow all|subscribe|sign ?up|buy|upgrade|start (free )?trial|delete|remove|log ?out|sign ?out|pay)\b/i;

/** Finds blocking overlays and the safe control that closes each. Runs in the page. */
function scanOverlays({ dismiss, never, includeToasts = false }) {
	const dismissRe = new RegExp(dismiss, 'i');
	const neverRe = new RegExp(never, 'i');
	const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 40 && r.height > 30 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
	const label = el => (el.getAttribute('aria-label') || el.innerText || el.value || el.title || '').replace(/\s+/g, ' ').trim();
	const candidates = new Set([...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open], [class*=modal i], [class*=tour i], [class*=popover i], [class*=cookie i], [id*=cookie i], [class*=consent i], [class*=toast i], [class*=banner i], [role=alert], [role=status], [aria-live]')].filter(visible));
	if (includeToasts) {
		// Floating notices (fixed position, with their own Dismiss/Close) cover controls too.
		let scanned = 0;
		for (const el of document.body?.querySelectorAll('*') ?? []) {
			if (++scanned > 4000) break;
			const st = getComputedStyle(el);
			if (st.position !== 'fixed' || !visible(el) || el.closest('[data-qase-ignore]')) continue;
			const r = el.getBoundingClientRect();
			if (r.width * r.height > innerWidth * innerHeight * 0.4) continue;
			if ([...el.querySelectorAll('button, [role=button]')].some(b => dismissRe.test(label(b)) && !neverRe.test(label(b)))) candidates.add(el);
		}
	}
	// A fixed layer covering the centre of the viewport is modal even without semantics.
	const centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
	for (let el = centre; el && el !== document.body; el = el.parentElement) {
		const s = getComputedStyle(el);
		if ((s.position === 'fixed' || s.position === 'sticky') && Number(s.zIndex) >= 10 && visible(el)) { candidates.add(el); break; }
	}
	const out = [];
	let index = 0;
	for (const overlay of candidates) {
		if ([...candidates].some(other => other !== overlay && other.contains(overlay) && candidates.has(other))) continue;
		const controls = [...overlay.querySelectorAll('button, [role=button], a, input[type=button], input[type=submit]')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4; });
		const named = controls.map(el => ({ el, text: label(el) }));
		const close = named.find(item => dismissRe.test(item.text) && !neverRe.test(item.text))
			?? named.find(item => /close|dismiss/i.test(item.el.getAttribute('aria-label') ?? '') || /close|dismiss/i.test(item.el.className?.toString?.() ?? ''));
		const r = overlay.getBoundingClientRect();
		const modal = overlay.matches('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]') || (r.width * r.height > innerWidth * innerHeight * 0.08 && r.left < innerWidth / 2 && r.right > innerWidth / 2);
		if (!modal && !close) continue;
		const consent = overlay.matches('[class*=cookie i], [id*=cookie i], [class*=consent i]') || /cookie|consent/i.test(label(overlay).slice(0, 300));
		if (!modal && !consent && !includeToasts) continue; // notices are left alone during audits (they can be findings)
		const id = `qov${index++}`;
		if (close) close.el.setAttribute('data-qase-dismiss', id);
		out.push({ id, text: label(overlay).slice(0, 120), close: close?.text?.slice(0, 40), modal });
	}
	return out;
}

/**
 * Dismisses overlays on the page (up to `rounds` layers: tours often stack).
 * Returns what was dismissed, for the run log.
 */
export async function dismissOverlays(page, { rounds = 3, cursor, includeToasts = false } = {}) {
	const dismissed = [];
	for (let round = 0; round < rounds; round++) {
		const overlays = await page.evaluate(scanOverlays, { dismiss: DISMISS.source, never: NEVER.source, includeToasts }).catch(() => []);
		const target = overlays.find(item => item.close) ?? overlays.find(item => item.modal);
		if (!target) break;
		if (target.close) {
			const control = page.locator(`[data-qase-dismiss="${target.id}"]`).first();
			if (cursor) await cursor(control, `Close "${target.close}"`).catch(() => {});
			await revealInLayout(control);
			const ok = await control.click({ timeout: 2500 }).then(() => true).catch(() => false);
			if (!ok) await page.keyboard.press('Escape').catch(() => {});
			dismissed.push(`${target.text.slice(0, 50) || 'overlay'} → ${ok ? `"${target.close}"` : 'Escape'}`);
		} else {
			await page.keyboard.press('Escape').catch(() => {});
			const still = await page.evaluate(scanOverlays, { dismiss: DISMISS.source, never: NEVER.source }).catch(() => []);
			if (still.some(item => item.text === target.text)) break; // cannot be closed safely: leave it
			dismissed.push(`${target.text.slice(0, 50) || 'overlay'} → Escape`);
		}
		await page.waitForTimeout(450);
	}
	return dismissed;
}

/** Overlays still covering the page (for the explorer's observation). */
export async function openOverlays(page) {
	return page.evaluate(scanOverlays, { dismiss: DISMISS.source, never: NEVER.source }).catch(() => []);
}
