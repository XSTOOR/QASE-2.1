/**
 * Clears what stands between the engine and the page: cookie banners, tours,
 * promo pop-ups (dismissOverlays), and pop-ups that cannot be closed but ask for
 * a value first, such as "Enter your location" or "Select your city". Those get
 * a neutral sample value, the way a tester would type a location instead of
 * sharing their real one.
 *
 * Without this, every click lands on the pop-up and working features are
 * reported as broken. If a pop-up still blocks the page afterwards, the engine
 * says so instead of reporting the features under it as bugs.
 */
import { dismissOverlays, openOverlays } from '../overlays.js';

const NEVER = /\b(accept|agree|allow all|subscribe|sign ?up|buy|upgrade|start (free )?trial|delete|remove|log ?out|sign ?out|pay|share (my )?location|use (my )?(current )?location|detect)\b/i;
const CONFIRM = /^(continue|apply|set|confirm|submit|go|search|ok(ay)?|done|save|next|update|select|choose|proceed|enter|find)\b/i;

/** A neutral value for a field, from its label, name, placeholder and type. */
export function sampleValue({ label = '', type = 'text' }) {
	const text = String(label).toLowerCase();
	if (type === 'email' || /e-?mail/.test(text)) return 'qa.tester@example.com';
	if (type === 'tel' || /phone|mobile/.test(text)) return '5555550123';
	if (/zip|postal|post ?code|pin ?code/.test(text)) return '10001';
	if (/city|location|address|area|town|where|region|place|locality/.test(text)) return 'New York';
	if (/country/.test(text)) return 'United States';
	if (/age|year/.test(text) || type === 'number') return '30';
	if (/name/.test(text)) return 'QA Tester';
	return 'test';
}

/** Runs in the page: marks a blocking pop-up's first empty text field and its confirm button. */
function markValueModal({ never, confirm }) {
	const neverRe = new RegExp(never, 'i');
	const confirmRe = new RegExp(confirm, 'i');
	const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none'; };
	document.querySelectorAll('[data-qase-fill], [data-qase-confirm]').forEach(el => { el.removeAttribute('data-qase-fill'); el.removeAttribute('data-qase-confirm'); });
	const layers = [...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open], [class*=modal i], [class*=popup i], [class*=overlay i]')].filter(visible);
	const centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
	for (let el = centre; el && el !== document.body; el = el.parentElement) {
		const s = getComputedStyle(el);
		if ((s.position === 'fixed' || s.position === 'absolute') && Number(s.zIndex) >= 10 && visible(el)) { layers.push(el); break; }
	}
	for (const layer of layers) {
		const field = [...layer.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea, select')].find(el => visible(el) && !el.value && !el.disabled);
		const parent = layer.closest('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open], form') || layer;
		if (!field || [parent, layer, field.form].some(root => root?.querySelector('input[type=password], input[autocomplete*=one-time-code i], input[autocomplete^="cc-" i], input[type=file], input[name*=otp i]'))) continue;
		const label = [field.labels?.[0]?.innerText, field.getAttribute('aria-label'), field.placeholder, field.name, field.id, layer.innerText.slice(0, 200)].filter(Boolean).join(' ');
		if (!/\b(city|location|zip|postal|postcode|country|region|locality|town|area code|pin code)\b/i.test(label) ||
			/\b(sign ?in|sign ?up|verify|newsletter|billing|payment|email|phone|subscription|age)\b/i.test(label)) continue;
		if (!['text', 'search', 'number', 'select-one', 'tel'].includes(field.type)) continue;
		field.setAttribute('data-qase-fill', '1');
		const button = [...layer.querySelectorAll('button, [role=button], input[type=submit], input[type=button]')]
			.filter(visible).find(el => { const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim(); return confirmRe.test(text) && !neverRe.test(text); });
		if (!button) { field.removeAttribute('data-qase-fill'); continue; }
		button.setAttribute('data-qase-confirm', '1');
		const options = field.tagName === 'SELECT' ? [...field.options].map(option => option.value).filter(Boolean) : [];
		return { label: label.replace(/\s+/g, ' ').slice(0, 200), type: field.type || field.tagName.toLowerCase(), select: field.tagName === 'SELECT', options: options.slice(0, 3), hasButton: Boolean(button) };
	}
	return undefined;
}

/**
 * Returns { dismissed: string[], filled: string[], blocked: string|undefined }.
 * `blocked` names a pop-up that still covers the page after everything was tried.
 */
export async function clearBlockers(page) {
	const dismissed = await dismissOverlays(page, { rounds: 3 }).catch(() => []);
	const filled = [];
	for (let round = 0; round < 2; round++) {
		const target = await page.evaluate(markValueModal, { never: NEVER.source, confirm: CONFIRM.source }).catch(() => undefined);
		if (!target) break;
		const field = page.locator('[data-qase-fill="1"]').first();
		const value = target.select ? target.options[0] : sampleValue(target);
		const applied = await (async () => {
			if (!value) return false;
			if (target.select) await field.selectOption(value, { timeout: 2000 });
			else await field.fill(value, { timeout: 2000 });
			await page.waitForTimeout(500);
			await page.locator('[data-qase-confirm="1"]').click({ timeout: 2500 });
			return true;
		})().catch(() => false);
		await page.evaluate(() => document.querySelectorAll('[data-qase-fill], [data-qase-confirm]').forEach(el => { el.removeAttribute('data-qase-fill'); el.removeAttribute('data-qase-confirm'); })).catch(() => {});
		if (!applied) break;
		await page.waitForTimeout(800);
		filled.push(`${target.label.slice(0, 60) || 'pop-up field'} → "${value}"`);
		dismissed.push(...await dismissOverlays(page, { rounds: 1 }).catch(() => []));
	}
	// Blocking means covering the page: a dialog or a large layer on top at the centre of the screen.
	// An in-page notice ("Warning! This is a demo website") is content, not a pop-up.
	const still = (await openOverlays(page)).filter(item => item.modal);
	const covering = still.length ? await page.evaluate(() => {
		const hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
		for (let node = hit; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
			const style = getComputedStyle(node);
			const box = node.getBoundingClientRect();
			const layer = ['fixed', 'absolute'].includes(style.position) && box.width * box.height > innerWidth * innerHeight * 0.25;
			if (node.matches('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]') || layer) return (node.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'a pop-up';
		}
		return '';
	}).catch(() => '') : '';
	return { dismissed, filled, blocked: covering || undefined };
}
