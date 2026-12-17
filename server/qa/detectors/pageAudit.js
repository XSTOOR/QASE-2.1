/**
 * In-page audit. `pageAudit` is serialized into the browser with
 * page.evaluate, so it must be self-contained (no imports, no closures).
 *
 * It measures what a user actually sees: text line boxes (Range client rects)
 * rather than element boxes, and elementFromPoint to decide which element is
 * on top. That is what keeps overlap and occlusion checks precise.
 *
 * Returns { issues: [...], metrics: {...} } where each issue is
 * { kind, severity, confidence, title, actual, expected, selector, rect, examples, key }.
 */
export function pageAudit(options = {}) {
	const issues = [];
	// On emulated mobile, innerWidth grows to fit overflowing content; the real
	// device width comes from the caller.
	const vw = options.viewportWidth || window.innerWidth;
	const vh = options.viewportHeight || window.innerHeight;
	const doc = document.documentElement;
	const MAX_ITEMS = 700;

	const cssPath = element => {
		if (!element || element.nodeType !== 1) return '';
		if (element.id && document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1) return `#${CSS.escape(element.id)}`;
		const parts = [];
		let node = element;
		while (node && node.nodeType === 1 && parts.length < 5 && node !== document.body) {
			let part = node.tagName.toLowerCase();
			if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
			const classes = [...node.classList].filter(name => /^[A-Za-z_-][\w-]{0,40}$/.test(name) && !/^(is|has)-/.test(name)).slice(0, 2);
			if (classes.length) part += `.${classes.map(CSS.escape).join('.')}`;
			const parent = node.parentElement;
			if (parent) {
				const same = [...parent.children].filter(child => child.tagName === node.tagName);
				if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
			}
			parts.unshift(part);
			node = parent;
		}
		return parts.join(' > ');
	};
	const label = element => String(element?.getAttribute?.('aria-label') || element?.innerText || element?.value || element?.alt || element?.title || element?.getAttribute?.('placeholder') || '')
		.replace(/\s+/g, ' ').trim().slice(0, 80);
	const style = element => getComputedStyle(element);
	const visible = element => {
		if (!element || element.nodeType !== 1) return false;
		if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
		const s = style(element);
		if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
		const r = element.getBoundingClientRect();
		return r.width > 1 && r.height > 1;
	};
	const hiddenFromUsers = element => Boolean(element.closest('[aria-hidden="true"],[hidden],[inert]'));
	const toPage = r => ({ x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) });
	const intersect = (a, b) => {
		const x = Math.max(a.left, b.left), y = Math.max(a.top, b.top);
		const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
		return right > x && bottom > y ? { left: x, top: y, right, bottom, width: right - x, height: bottom - y } : null;
	};
	// The part of an element its scrolling or clipping ancestors actually show. Something scrolled out
	// of a sideways-scrolling breadcrumb or tab bar is not "covered" by whatever sits beyond the bar.
	const visibleRect = element => {
		let rect = element.getBoundingClientRect();
		for (let node = element.parentElement; node && node !== document.documentElement && rect; node = node.parentElement) {
			const s = style(node);
			if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
			const box = node.getBoundingClientRect();
			rect = intersect(rect, {
				left: s.overflowX === 'visible' ? -Infinity : box.left, right: s.overflowX === 'visible' ? Infinity : box.right,
				top: s.overflowY === 'visible' ? -Infinity : box.top, bottom: s.overflowY === 'visible' ? Infinity : box.bottom
			});
		}
		return rect;
	};
	const fixedAncestor = element => {
		for (let node = element; node && node !== document.body; node = node.parentElement) {
			const position = style(node).position;
			if (position === 'fixed' || position === 'sticky') return node;
		}
		return null;
	};
	const transparent = color => !color || color === 'transparent' || /rgba\([^)]*,\s*0(\.0+)?\)$/.test(color);
	const add = issue => { if (issues.length < 200) issues.push(issue); };

	// ---------- Collect visible text runs and controls ----------
	const items = [];
	const walker = document.createTreeWalker(document.body ?? doc, NodeFilter.SHOW_TEXT, {
		acceptNode: node => node.nodeValue && node.nodeValue.trim().length >= 2 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
	});
	const textByParent = new Map();
	const textInControls = new Set();
	for (let node = walker.nextNode(), count = 0; node && count < 4000; node = walker.nextNode(), count++) {
		const parent = node.parentElement;
		if (!parent || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION'].includes(parent.tagName) || hiddenFromUsers(parent) || !visible(parent)) continue;
		if (parent.closest('button,[role=button],a[href],summary,label')) { textInControls.add(parent); continue; }
		const range = document.createRange();
		range.selectNodeContents(node);
		const rects = [...range.getClientRects()].filter(r => r.width > 2 && r.height > 4);
		if (!rects.length) continue;
		if (!textByParent.has(parent)) textByParent.set(parent, []);
		textByParent.get(parent).push(...rects);
	}
	for (const [element, rects] of textByParent) items.push({ element, rects, kind: 'text' });
	// Clipping, contrast and content checks also cover text inside controls.
	const allText = [...textByParent.keys(), ...textInControls];
	const controls = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[tabindex]:not([tabindex="-1"]),summary')]
		.filter(element => visible(element) && !hiddenFromUsers(element));
	for (const element of controls.slice(0, 400)) items.push({ element, rects: [element.getBoundingClientRect()], kind: 'control' });
	const limited = items.slice(0, MAX_ITEMS);

	// An icon button placed inside a field (show-password, clear, search) is an
	// intentional adornment, not an element covering the field.
	const isAdornment = (field, cover) => {
		if (!field || !cover || !field.matches?.('input, textarea, select')) return false;
		const f = field.getBoundingClientRect(), c = cover.getBoundingClientRect();
		const inside = c.left >= f.left - 4 && c.right <= f.right + 4 && c.top >= f.top - 4 && c.bottom <= f.bottom + 4;
		return inside && c.width <= 56 && c.height <= 56 && c.width * c.height <= f.width * f.height * 0.3;
	};

	// ---------- Overlapping text / obscured content ----------
	const reported = new Set();
	const grid = new Map();
	const cell = 120;
	limited.forEach((item, index) => {
		for (const r of item.rects) {
			for (let gx = Math.floor((r.left + scrollX) / cell); gx <= Math.floor((r.right + scrollX) / cell); gx++) {
				for (let gy = Math.floor((r.top + scrollY) / cell); gy <= Math.floor((r.bottom + scrollY) / cell); gy++) {
					const key = `${gx}:${gy}`;
					if (!grid.has(key)) grid.set(key, new Set());
					grid.get(key).add(index);
				}
			}
		}
	});
	const checked = new Set();
	for (const bucket of grid.values()) {
		const list = [...bucket];
		for (let i = 0; i < list.length; i++) {
			for (let j = i + 1; j < list.length; j++) {
				const a = limited[list[i]], b = limited[list[j]];
				const pair = list[i] < list[j] ? `${list[i]}:${list[j]}` : `${list[j]}:${list[i]}`;
				if (checked.has(pair)) continue;
				checked.add(pair);
				if (a.element === b.element || a.element.contains(b.element) || b.element.contains(a.element)) continue;
				if (a.kind === 'control' && b.kind === 'control' && (a.element.closest('label') === b.element.closest('label') && a.element.closest('label'))) continue;
				let overlap = null;
				for (const ra of a.rects) {
					for (const rb of b.rects) {
						const o = intersect(ra, rb);
						if (o && o.width >= 6 && o.height >= 5 && o.width * o.height >= 0.15 * Math.min(ra.width * ra.height, rb.width * rb.height)) { overlap = o; break; }
					}
					if (overlap) break;
				}
				if (!overlap) continue;
				const cx = overlap.left + overlap.width / 2, cy = overlap.top + overlap.height / 2;
				if (cx < 0 || cy < 0 || cx > vw || cy > vh) {
					// Off-screen overlaps are re-measured after scrolling by the engine; skip here.
					continue;
				}
				const top = document.elementFromPoint(cx, cy);
				if (!top) continue;
				const aTop = a.element.contains(top) || top.contains(a.element) && top !== document.body;
				const bTop = b.element.contains(top) || top.contains(b.element) && top !== document.body;
				const upper = aTop ? a : bTop ? b : null;
				const lower = upper === a ? b : upper === b ? a : null;
				const key = `${cssPath(a.element)}|${cssPath(b.element)}`;
				if (reported.has(key)) continue;
				if (!upper) {
					// A third element covers both; obscuring by an overlay is checked separately.
					continue;
				}
				const upperFixed = fixedAncestor(upper.element);
				if (upperFixed && upperFixed !== fixedAncestor(lower.element)) continue; // banners/headers over scrolling content
				const shown = visibleRect(lower.element);
				if (!shown || !intersect(shown, overlap)) continue; // scrolled or clipped out of its own container, not covered
				let opaque = false;
				for (let node = upper.element; node && node !== document.body && !node.contains(lower.element); node = node.parentElement) {
					const s = style(node);
					if (!transparent(s.backgroundColor) || s.backgroundImage !== 'none') { opaque = true; break; }
				}
				reported.add(key);
				if (upper.kind === 'text' && lower.kind === 'text' && !opaque) {
					add({ kind: 'text_overlap', severity: 'high', confidence: 0.9,
						title: 'Text overlaps other text',
						actual: `"${label(a.element).slice(0, 50)}" and "${label(b.element).slice(0, 50)}" are drawn on top of each other, so both are hard to read.`,
						expected: 'Each block of text has its own space and does not collide with neighbouring text.',
						selector: cssPath(a.element), otherSelector: cssPath(b.element), rect: toPage(overlap), key: `${cssPath(a.element)}|${cssPath(b.element)}` });
				} else if (lower.kind === 'control' && !isAdornment(lower.element, upper.element)) {
					add({ kind: 'control_obscured', severity: 'high', confidence: 0.85,
						title: `Control "${label(lower.element) || lower.element.tagName.toLowerCase()}" is covered by another element`,
						actual: `The ${lower.element.tagName.toLowerCase()} "${label(lower.element)}" is partly covered by "${label(upper.element) || cssPath(upper.element)}"; clicks on the covered area land on the wrong element.`,
						expected: 'Interactive controls are fully visible and receive their own clicks.',
						selector: cssPath(lower.element), otherSelector: cssPath(upper.element), rect: toPage(overlap), key: cssPath(lower.element) });
				} else if (opaque && lower.kind === 'text') {
					add({ kind: 'text_obscured', severity: 'medium', confidence: 0.7,
						title: 'Text is hidden behind another element',
						actual: `"${label(lower.element).slice(0, 60)}" is partly covered by "${label(upper.element).slice(0, 40) || cssPath(upper.element)}".`,
						expected: 'Readable content is not covered by other page elements.',
						selector: cssPath(lower.element), otherSelector: cssPath(upper.element), rect: toPage(overlap), key: cssPath(lower.element) });
				} else if (upper.kind === 'text' && lower.kind === 'text') {
					add({ kind: 'text_overlap', severity: 'medium', confidence: 0.6,
						title: 'Text overlaps other text',
						actual: `"${label(a.element).slice(0, 50)}" overlaps "${label(b.element).slice(0, 50)}".`,
						expected: 'Text blocks do not collide.',
						selector: cssPath(a.element), otherSelector: cssPath(b.element), rect: toPage(overlap), key: `${cssPath(a.element)}|${cssPath(b.element)}` });
				}
			}
		}
	}

	// ---------- Controls whose centre is covered (e.g. by an invisible layer) ----------
	let obscuredCount = 0;
	for (const element of controls.slice(0, 250)) {
		const r = element.getBoundingClientRect();
		if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
		const shown = visibleRect(element);
		if (!shown || shown.width < 8 || shown.height < 8) continue; // scrolled out of its container: reachable by scrolling it
		const cx = Math.min(vw - 1, Math.max(0, shown.left + shown.width / 2)), cy = Math.min(vh - 1, Math.max(0, shown.top + shown.height / 2));
		const top = document.elementFromPoint(cx, cy);
		if (!top || element.contains(top) || top.contains(element) || element.closest('label')?.contains(top) || isAdornment(element, top.closest('button, a, [role=button], svg') ?? top)) continue;
		const topFixed = fixedAncestor(top);
		if (topFixed && !fixedAncestor(element)) continue; // a sticky header covering scrolled content is expected
		const key = cssPath(element);
		if ([...reported].some(item => item.includes(key))) continue;
		if (obscuredCount++ >= 8) break;
		add({ kind: 'control_obscured', severity: 'high', confidence: 0.75,
			title: `Control "${label(element) || element.tagName.toLowerCase()}" cannot be clicked`,
			actual: `Clicking the centre of "${label(element)}" hits "${cssPath(top)}" instead, so the control does not receive the click.`,
			expected: 'The visible control is the element that receives a click on it.',
			selector: key, otherSelector: cssPath(top), rect: toPage(r), key });
	}

	// ---------- Clipped text and text spilling out of its box ----------
	let clipped = 0;
	for (const element of allText) {
		const rects = textByParent.get(element) ?? [...element.getClientRects()];
		if (clipped >= 12) break;
		const s = style(element);
		const box = element.getBoundingClientRect();
		const clipsX = ['hidden', 'clip'].includes(s.overflowX), clipsY = ['hidden', 'clip'].includes(s.overflowY);
		// A box cut at a whole number of lines (a teaser shown to two lines) is deliberate truncation;
		// text sliced through a line, or a box too short for its label, is the defect.
		const lineHeight = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2;
		const shownLines = (element.clientHeight - parseFloat(s.paddingTop || 0) - parseFloat(s.paddingBottom || 0)) / lineHeight;
		const wholeLines = shownLines >= 1.9 && Math.abs(shownLines - Math.round(shownLines)) < 0.12 && !element.matches('button, a, label, [role=button], th, h1, h2, h3, h4');
		if (clipsX && element.scrollWidth > element.clientWidth + 2 && s.textOverflow !== 'ellipsis' && s.whiteSpace !== 'normal' || clipsY && !wholeLines && element.scrollHeight > element.clientHeight + 3 && s.webkitLineClamp === 'none' && !s.getPropertyValue('-webkit-line-clamp').match(/\d/)) {
			if (element.clientWidth < 10 || element.clientHeight < 6) continue;
			clipped++;
			add({ kind: 'text_clipped', severity: element.matches('button,a,label,[role=button],h1,h2,h3,th') ? 'medium' : 'low', confidence: 0.75,
				title: `Text is cut off: "${label(element).slice(0, 50)}"`,
				actual: `The text needs ${element.scrollWidth}×${element.scrollHeight}px but its container shows only ${element.clientWidth}×${element.clientHeight}px with overflow hidden, so part of it is cut off.`,
				expected: 'Text wraps, grows its container, or is truncated deliberately with an ellipsis.',
				selector: cssPath(element), rect: toPage(box), key: cssPath(element) });
			continue;
		}
		// Text drawn outside a bordered/filled box (classic fixed-height button bug).
		const s2 = s;
		const boxed = !transparent(s2.backgroundColor) || parseFloat(s2.borderTopWidth) > 0 && s2.borderTopStyle !== 'none';
		if (boxed && box.width > 10 && box.height > 10) {
			const spill = rects.some(r => r.right > box.right + 4 || r.left < box.left - 4 || r.bottom > box.bottom + 4);
			if (spill) {
				clipped++;
				add({ kind: 'text_overflow_box', severity: 'medium', confidence: 0.7,
					title: `Text spills outside its box: "${label(element).slice(0, 50)}"`,
					actual: 'The text is wider or taller than the filled or bordered box drawn behind it, so it runs past the edge.',
					expected: 'Text stays inside its button, badge or card.',
					selector: cssPath(element), rect: toPage(box), key: cssPath(element) });
			}
		}
	}

	// ---------- Horizontal overflow ----------
	const scrollWidth = Math.max(doc.scrollWidth, document.body?.scrollWidth ?? 0);
	// Without a responsive viewport tag a phone lays the page out at desktop width and zooms out, so it
	// does not scroll sideways: the missing tag is the finding, and the page is not measured at 390px.
	const responsive = Boolean(document.querySelector('meta[name="viewport" i][content*="width" i]'));
	if ((responsive || !options.mobileCheck) && scrollWidth > vw + 2 && style(doc).overflowX !== 'hidden' && style(document.body).overflowX !== 'hidden') {
		const offenders = [];
		for (const element of document.body.querySelectorAll('*')) {
			if (offenders.length >= 5) break;
			const r = element.getBoundingClientRect();
			if (r.right <= vw + 2 || r.width < 4 || !visible(element)) continue;
			let scroller = false;
			for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
				if (['auto', 'scroll', 'hidden', 'clip'].includes(style(node).overflowX)) { scroller = true; break; }
			}
			if (scroller || offenders.some(item => item.element.contains(element))) continue;
			offenders.push({ element, right: Math.round(r.right) });
		}
		add({ kind: 'horizontal_overflow', severity: vw < 700 ? 'high' : 'medium', confidence: 0.9,
			title: `Page scrolls sideways at ${vw}px width`,
			actual: `The page is ${scrollWidth}px wide in a ${vw}px viewport, so users can scroll it sideways.${offenders.length ? ` Widest elements: ${offenders.map(item => `${cssPath(item.element)} (ends at ${item.right}px)`).join(', ')}.` : ''}`,
			expected: 'Content fits the viewport width; only intentional carousels or tables scroll horizontally.',
			selector: offenders[0] ? cssPath(offenders[0].element) : 'html', rect: offenders[0] ? toPage(offenders[0].element.getBoundingClientRect()) : undefined,
			examples: offenders.map(item => cssPath(item.element)), key: 'horizontal_overflow', ignoreSelector: true });
	}

	// ---------- Large fixed overlays at load ----------
	for (const element of document.body.querySelectorAll('*')) {
		const s = style(element);
		if (s.position !== 'fixed' || !visible(element)) continue;
		const r = element.getBoundingClientRect();
		const area = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
		if (area / (vw * vh) > 0.45 && element.getAttribute('role') !== 'dialog' && !element.matches('dialog,[aria-modal="true"]') && label(element).length > 0 && r.height < vh * 0.98) {
			add({ kind: 'blocking_overlay', severity: 'medium', confidence: 0.55,
				title: 'A fixed overlay covers most of the screen on load',
				actual: `"${label(element).slice(0, 60)}" is fixed in place and covers ${Math.round(area / (vw * vh) * 100)}% of the ${vw}×${vh} viewport.`,
				expected: 'Banners and prompts leave the page usable or are clearly dismissible dialogs.',
				selector: cssPath(element), rect: toPage(r), key: cssPath(element) });
			break;
		}
	}

	// ---------- Content hidden under a fixed header at the top of the page ----------
	// A fixed header over content that has scrolled beneath it is design; at the very top of the
	// page nothing can be scrolled out from under it, so text it covers there is never seen.
	if (window.scrollY < 2) {
		const bars = [...document.body.querySelectorAll('*')].filter(element => {
			const position = style(element).position;
			if (position !== 'fixed' && position !== 'sticky') return false;
			const r = element.getBoundingClientRect();
			return visible(element) && r.top < 60 && r.width > vw * 0.5 && r.height > 20 && r.height < vh * 0.3;
		}).filter((element, _, list) => !list.some(other => other !== element && other.contains(element)));
		for (const bar of bars) {
			const box = bar.getBoundingClientRect();
			const hidden = [];
			for (const element of allText) {
				if (hidden.length >= 4 || bar.contains(element) || fixedAncestor(element)) continue;
				const r = element.getBoundingClientRect();
				const overlap = intersect(r, box);
				if (!overlap || overlap.height < 4 || overlap.width < 8) continue;
				const hit = document.elementFromPoint(overlap.left + overlap.width / 2, overlap.top + overlap.height / 2);
				if (!hit || !bar.contains(hit)) continue;
				// A see-through bar over hero text is a design choice unless its own text lands on the text below.
				let painted = false;
				for (let node = hit; node && node !== bar.parentElement; node = node.parentElement) if (!transparent(style(node).backgroundColor) || style(node).backdropFilter !== 'none') { painted = true; break; }
				const textOnText = [...bar.querySelectorAll('*')].some(child => child.childElementCount === 0 && (child.textContent ?? '').trim() && intersect(child.getBoundingClientRect(), r));
				if (painted || textOnText) hidden.push({ element, r, overlap });
			}
			if (!hidden.length) continue;
			const first = hidden[0];
			add({ kind: 'text_obscured', severity: 'medium', confidence: 0.8,
				title: 'Text is hidden under the fixed header at the top of the page',
				actual: `At the top of the page, ${hidden.map(item => `"${label(item.element).slice(0, 50)}"`).join(', ')} ${hidden.length > 1 ? 'sit' : 'sits'} under the fixed header "${cssPath(bar)}" (up to ${Math.round(Math.max(...hidden.map(item => item.overlap.height)))}px covered), and the page cannot scroll ${hidden.length > 1 ? 'them' : 'it'} out from under the header.`,
				expected: 'Content starts below a fixed header (padding or margin equal to the header height).',
				selector: cssPath(first.element), otherSelector: cssPath(bar), rect: toPage(first.r), key: `under-header|${cssPath(bar)}` });
		}
	}

	// ---------- Touch targets ----------
	if (options.touch) {
		// WCAG 2.5.8 spacing exception: an undersized target passes when a 24px-diameter
		// circle on its centre (radius 12) does not intersect another target, nor the
		// circle of another undersized target (centres closer than 24px).
		// Inline links in sentences are exempt.
		const centres = controls.map(element => { const r = element.getBoundingClientRect(); return { element, x: r.left + r.width / 2, y: r.top + r.height / 2, r, under: (r.width < 24 || r.height < 24) && r.width > 0 && r.height > 0 }; });
		const small = centres.filter(({ element, x, y, under }) => {
			if (element.tagName === 'A' && element.closest('p')) return false;
			if (!under) return false;
			return centres.some(other => {
				if (other.element === element || other.element.contains(element) || element.contains(other.element) || !other.r.width || !other.r.height) return false;
				const toRect = Math.max(other.r.left - x, 0, x - other.r.right) ** 2 + Math.max(other.r.top - y, 0, y - other.r.bottom) ** 2;
				return toRect < 12 * 12 || (other.under && (other.x - x) ** 2 + (other.y - y) ** 2 < 24 * 24);
			});
		}).map(item => item.element);
		if (small.length) add({ kind: 'small_touch_targets', severity: 'low', confidence: 0.8,
			title: `${small.length} touch target${small.length === 1 ? ' is' : 's are'} smaller than 24×24px`,
			actual: `Examples: ${small.slice(0, 5).map(element => `${cssPath(element)} (${Math.round(element.getBoundingClientRect().width)}×${Math.round(element.getBoundingClientRect().height)})`).join('; ')}.`,
			expected: 'Touch targets are at least 24×24 CSS pixels (WCAG 2.5.8), ideally 44×44.',
			selector: cssPath(small[0]), examples: small.slice(0, 8).map(cssPath), key: 'small_touch_targets', siteWide: true });
	}

	// ---------- Images ----------
	const images = [...document.images];
	const broken = images.filter(image => image.complete && image.naturalWidth === 0 && visible(image) && image.currentSrc);
	for (const image of broken.slice(0, 6)) add({ kind: 'broken_image', severity: 'medium', confidence: 0.9,
		title: `Image does not load: ${image.alt || image.currentSrc.split('/').pop().slice(0, 60)}`,
		actual: `The image ${image.currentSrc.slice(0, 200)} failed to load and shows as broken.`,
		expected: 'Every visible image loads.', selector: cssPath(image), rect: toPage(image.getBoundingClientRect()), key: image.currentSrc });
	for (const image of images.filter(image => image.naturalWidth > 0 && visible(image)).slice(0, 200)) {
		const r = image.getBoundingClientRect();
		const fit = style(image).objectFit;
		if (r.width < 40 || r.height < 40 || !['fill', ''].includes(fit)) continue;
		const natural = image.naturalWidth / image.naturalHeight, rendered = r.width / r.height;
		if (Math.abs(natural - rendered) / natural > 0.18) add({ kind: 'distorted_image', severity: 'low', confidence: 0.75,
			title: `Image is stretched or squashed: ${image.alt || image.currentSrc.split('/').pop().slice(0, 60)}`,
			actual: `Natural aspect ratio ${natural.toFixed(2)} is rendered at ${rendered.toFixed(2)} (${Math.round(r.width)}×${Math.round(r.height)}).`,
			expected: 'Images keep their aspect ratio (use object-fit or set one dimension to auto).', selector: cssPath(image), rect: toPage(r), key: image.currentSrc });
	}
	const noAlt = images.filter(image => !image.hasAttribute('alt') && visible(image) && image.getBoundingClientRect().width > 20);
	if (noAlt.length) add({ kind: 'image_alt_missing', severity: 'medium', confidence: 0.9,
		title: `${noAlt.length} image${noAlt.length === 1 ? ' has' : 's have'} no alt text`,
		actual: `Screen readers announce these images without a description: ${noAlt.slice(0, 4).map(image => image.currentSrc.split('/').pop().slice(0, 50)).join(', ')}.`,
		expected: 'Informative images have alt text; decorative images use alt="".',
		selector: cssPath(noAlt[0]), examples: noAlt.slice(0, 8).map(cssPath), key: 'image_alt_missing' });

	// ---------- Accessible names and labels ----------
	const accessibleName = element => {
		const labelled = element.getAttribute('aria-labelledby');
		if (labelled && labelled.split(/\s+/).some(id => document.getElementById(id)?.textContent?.trim())) return true;
		if ((element.getAttribute('aria-label') || element.getAttribute('title') || '').trim()) return true;
		if ((element.innerText || '').trim()) return true;
		if ([...element.querySelectorAll('img[alt],svg title,svg[aria-label]')].some(item => (item.getAttribute('alt') || item.textContent || item.getAttribute('aria-label') || '').trim())) return true;
		// The name is computed from the content, and an inner element's aria-label or title is part of it
		// (Hacker News: <a><div class="votearrow" title="upvote"></div></a> is announced as "upvote").
		if ([...element.querySelectorAll('[aria-label],[title]')].some(item => !item.closest('[aria-hidden="true"]') && (item.getAttribute('aria-label') || item.getAttribute('title') || '').trim())) return true;
		if (element.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(element.type) && element.value) return true;
		return false;
	};
	const unnamed = controls.filter(element => element.matches('button,a[href],[role=button],[role=link],input[type=submit],input[type=button]') && !accessibleName(element));
	if (unnamed.length) add({ kind: 'control_no_name', severity: 'medium', confidence: 0.85,
		title: `${unnamed.length} button${unnamed.length === 1 ? ' or link has' : 's or links have'} no accessible name`,
		actual: `Screen readers announce these as just "button" or "link": ${unnamed.slice(0, 5).map(cssPath).join('; ')}.`,
		expected: 'Every control has visible text, aria-label or a labelled icon.', selector: cssPath(unnamed[0]), examples: unnamed.slice(0, 8).map(cssPath), key: 'control_no_name' });
	const fields = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),select,textarea')].filter(visible);
	const unlabeled = fields.filter(field => {
		if (field.labels?.length && [...field.labels].some(item => item.textContent.trim())) return false;
		if ((field.getAttribute('aria-label') || field.getAttribute('title') || '').trim()) return false;
		const labelled = field.getAttribute('aria-labelledby');
		return !(labelled && document.getElementById(labelled)?.textContent?.trim());
	});
	if (unlabeled.length) add({ kind: 'field_no_label', severity: 'medium', confidence: 0.85,
		title: `${unlabeled.length} form field${unlabeled.length === 1 ? ' has' : 's have'} no label`,
		actual: `Fields without a programmatic label${unlabeled.some(field => field.placeholder) ? ' (placeholder text is not a label)' : ''}: ${unlabeled.slice(0, 5).map(field => `${cssPath(field)}${field.placeholder ? ` "${field.placeholder.slice(0, 30)}"` : ''}`).join('; ')}.`,
		expected: 'Every field has a <label>, aria-label or aria-labelledby.', selector: cssPath(unlabeled[0]), examples: unlabeled.slice(0, 8).map(cssPath), key: 'field_no_label' });
	if (!doc.getAttribute('lang')) add({ kind: 'missing_lang', severity: 'low', confidence: 0.95, title: 'Page language is not declared',
		actual: 'The <html> element has no lang attribute.', expected: 'Set <html lang="…"> so assistive technology uses the right pronunciation.', selector: 'html', key: 'missing_lang', siteWide: true });
	const viewportMeta = document.querySelector('meta[name=viewport]')?.content ?? '';
	if (/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?\b/i.test(viewportMeta)) add({ kind: 'zoom_disabled', severity: 'medium', confidence: 0.95,
		title: 'Pinch-zoom is disabled', actual: `The viewport meta tag is "${viewportMeta}".`, expected: 'Users can zoom to at least 200% (WCAG 1.4.4).', selector: 'meta[name=viewport]', key: 'zoom_disabled', siteWide: true });
	if (options.mobileCheck && !viewportMeta) add({ kind: 'viewport_meta_missing', severity: 'high', confidence: 0.9,
		title: 'No responsive viewport meta tag', actual: 'Mobile browsers render this page as a zoomed-out desktop page.', expected: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.', selector: 'head', key: 'viewport_meta_missing', siteWide: true });
	const ids = new Map();
	for (const element of document.querySelectorAll('[id]')) ids.set(element.id, (ids.get(element.id) ?? 0) + 1);
	const duplicateIds = [...ids].filter(([, count]) => count > 1).map(([id]) => id);
	if (duplicateIds.length) add({ kind: 'duplicate_ids', severity: 'low', confidence: 0.9, title: `${duplicateIds.length} duplicate element id${duplicateIds.length === 1 ? '' : 's'}`,
		actual: `Repeated ids: ${duplicateIds.slice(0, 8).join(', ')}. Labels, aria references and scripts may target the wrong element.`, expected: 'Element ids are unique.', selector: `#${CSS.escape(duplicateIds[0])}`, key: 'duplicate_ids' });

	// ---------- DOM structure ----------
	// What the browser built from the markup: invalid nesting, references that
	// point nowhere, focusable content hidden from assistive technology, roles
	// that do not exist, and a DOM too large or deep to stay responsive.
	const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=switch],[role=tab],[role=menuitem]';
	const nested = [];
	for (const outer of document.querySelectorAll('a[href],button,[role=button],[role=link]')) {
		if (nested.length >= 8 || !visible(outer)) continue;
		const inner = [...outer.querySelectorAll(INTERACTIVE)].find(visible);
		if (inner) nested.push({ outer, inner });
	}
	if (nested.length) add({ kind: 'invalid_nesting', severity: 'medium', confidence: 0.85,
		title: `${nested.length} interactive element${nested.length === 1 ? ' is' : 's are'} nested inside another`,
		actual: `A control contains another control, so one click or tap can trigger both and screen readers announce them wrongly: ${nested.slice(0, 4).map(item => `${item.inner.tagName.toLowerCase()} "${label(item.inner).slice(0, 24)}" inside ${item.outer.tagName.toLowerCase()} "${label(item.outer).slice(0, 24)}"`).join('; ')}.`,
		expected: 'Links and buttons never contain other links, buttons or fields (HTML content model).', selector: cssPath(nested[0].inner), rect: toPage(nested[0].inner.getBoundingClientRect()),
		examples: nested.map(item => cssPath(item.inner)), key: 'invalid_nesting' });
	const formInForm = [...document.querySelectorAll('form form')];
	if (formInForm.length) add({ kind: 'form_in_form', severity: 'medium', confidence: 0.9, title: 'A form is nested inside another form',
		actual: `${formInForm.length} nested form${formInForm.length === 1 ? '' : 's'} (${cssPath(formInForm[0])}); browsers submit the outer form, so the inner one's submit button sends the wrong data.`,
		expected: 'Forms are never nested.', selector: cssPath(formInForm[0]), key: 'form_in_form' });
	const orphanItems = [...document.querySelectorAll('li')].filter(item => !item.parentElement?.matches('ul,ol,menu') && !item.parentElement?.closest('[role=list],[role=listbox],[role=menu],[role=tree]'));
	if (orphanItems.length) add({ kind: 'orphan_list_item', severity: 'low', confidence: 0.8, title: `${orphanItems.length} list item${orphanItems.length === 1 ? ' is' : 's are'} outside a list`,
		actual: `<li> elements whose parent is not <ul>, <ol> or <menu>: ${orphanItems.slice(0, 4).map(cssPath).join('; ')}. Screen readers do not announce them as a list.`,
		expected: 'List items sit directly inside a list element.', selector: cssPath(orphanItems[0]), key: 'orphan_list_item' });
	const brokenRefs = [];
	for (const attribute of ['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-activedescendant', 'aria-errormessage', 'aria-details']) {
		for (const element of document.querySelectorAll(`[${attribute}]`)) {
			if (brokenRefs.length >= 12) break;
			// aria-controls on a closed toggle may point at a panel that is created when it opens.
			if (attribute === 'aria-controls' && element.getAttribute('aria-expanded') === 'false') continue;
			const missing = element.getAttribute(attribute).split(/\s+/).filter(id => id && !document.getElementById(id));
			if (missing.length && visible(element)) brokenRefs.push({ element, attribute, missing });
		}
	}
	for (const labelElement of document.querySelectorAll('label[for]')) {
		if (brokenRefs.length >= 12) break;
		const id = labelElement.getAttribute('for');
		if (id && !document.getElementById(id) && visible(labelElement)) brokenRefs.push({ element: labelElement, attribute: 'for', missing: [id] });
	}
	if (brokenRefs.length) add({ kind: 'broken_aria_reference', severity: brokenRefs.some(item => ['aria-labelledby', 'for'].includes(item.attribute)) ? 'medium' : 'low', confidence: 0.85,
		title: `${brokenRefs.length} element reference${brokenRefs.length === 1 ? ' points' : 's point'} to an id that does not exist`,
		actual: `Broken references: ${brokenRefs.slice(0, 5).map(item => `${item.attribute}="${item.missing.join(' ')}" on ${cssPath(item.element)}`).join('; ')}. Names, descriptions and relationships built from them are lost.`,
		expected: 'Every aria-labelledby, aria-describedby, aria-controls and label for= refers to an element on the page.', selector: cssPath(brokenRefs[0].element),
		examples: brokenRefs.map(item => cssPath(item.element)), key: 'broken_aria_reference' });
	const hiddenFocusable = [];
	for (const container of document.querySelectorAll('[aria-hidden="true"]')) {
		if (hiddenFocusable.length >= 6 || container.closest('[inert]')) continue;
		for (const element of container.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[tabindex]')) {
			if (element.matches('[tabindex="-1"],[disabled]') || element.closest('[inert]') || !visible(element)) continue;
			hiddenFocusable.push(element);
			break;
		}
	}
	if (hiddenFocusable.length) add({ kind: 'aria_hidden_focusable', severity: 'medium', confidence: 0.85,
		title: `${hiddenFocusable.length} focusable control${hiddenFocusable.length === 1 ? ' is' : 's are'} inside aria-hidden content`,
		actual: `Keyboard users can Tab to these, but screen readers are told they do not exist: ${hiddenFocusable.slice(0, 4).map(element => `${cssPath(element)} "${label(element).slice(0, 24)}"`).join('; ')}.`,
		expected: 'Content hidden with aria-hidden="true" is not focusable (use inert, or tabindex="-1").', selector: cssPath(hiddenFocusable[0]), examples: hiddenFocusable.map(cssPath), key: 'aria_hidden_focusable' });
	const ROLES = new Set('alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img image insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem doc-abstract doc-acknowledgments doc-afterword doc-appendix doc-backlink doc-biblioentry doc-bibliography doc-biblioref doc-chapter doc-colophon doc-conclusion doc-cover doc-credit doc-credits doc-dedication doc-endnote doc-endnotes doc-epigraph doc-epilogue doc-errata doc-example doc-footnote doc-foreword doc-glossary doc-glossref doc-index doc-introduction doc-noteref doc-notice doc-pagebreak doc-pagelist doc-part doc-preface doc-prologue doc-pullquote doc-qna doc-subtitle doc-tip doc-toc graphics-document graphics-object graphics-symbol'.split(' '));
	const badRoles = [...document.querySelectorAll('[role]')].filter(element => {
		const value = element.getAttribute('role').trim().toLowerCase();
		return value && !value.split(/\s+/).some(role => ROLES.has(role));
	});
	if (badRoles.length) add({ kind: 'invalid_role', severity: 'low', confidence: 0.9,
		title: `${badRoles.length} element${badRoles.length === 1 ? ' has' : 's have'} an ARIA role that does not exist`,
		actual: `Unknown roles: ${[...new Set(badRoles.map(element => element.getAttribute('role')))].slice(0, 6).join(', ')} (e.g. ${cssPath(badRoles[0])}). Assistive technology ignores them.`,
		expected: 'role values are valid WAI-ARIA roles.', selector: cssPath(badRoles[0]), key: 'invalid_role' });
	let nodeCount = 0, maxDepth = 0, widest = { count: 0, element: null };
	const domWalker = document.createTreeWalker(document.body ?? doc, NodeFilter.SHOW_ELEMENT);
	for (let node = domWalker.currentNode; node && nodeCount < 60000; node = domWalker.nextNode()) {
		nodeCount++;
		if (node.children.length > widest.count) widest = { count: node.children.length, element: node };
		if (nodeCount % 7 === 0 || !node.firstElementChild) {
			let depth = 0;
			for (let parent = node; parent && depth < 400; parent = parent.parentElement) depth++;
			if (depth > maxDepth) maxDepth = depth;
		}
	}
	// A long flat document (a legal text of 300 paragraphs) is not a problem on its own:
	// a wide parent counts only when the page is also large overall.
	if (nodeCount > 3000 || maxDepth > 40 || (widest.count > 200 && nodeCount > 1500)) add({ kind: 'excessive_dom', severity: nodeCount > 8000 || maxDepth > 60 ? 'medium' : 'low', confidence: 0.85,
		title: nodeCount > 3000 ? `Very large DOM: ${nodeCount} elements` : maxDepth > 40 ? `Very deep DOM: ${maxDepth} levels of nesting` : `One element has ${widest.count} children`,
		actual: `The page builds ${nodeCount} elements (nesting depth ${maxDepth}; the widest parent ${cssPath(widest.element)} has ${widest.count} children). Large DOMs slow every style recalculation, layout and interaction, most on phones.`,
		expected: 'Fewer than about 1,500–3,000 elements, depth under 32, and no parent with more than 60 children (virtualize long lists).',
		selector: cssPath(widest.element), key: 'excessive_dom', siteWide: false });

	// ---------- Contrast ----------
	const parseColor = value => {
		const match = String(value).match(/rgba?\(([^)]+)\)/);
		if (!match) return null;
		const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
		return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
	};
	const luminance = c => [c.r, c.g, c.b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
	const background = element => {
		for (let node = element; node; node = node.parentElement) {
			const s = style(node);
			if (s.backgroundImage !== 'none' || s.filter !== 'none' && s.filter || s.mixBlendMode !== 'normal' && s.mixBlendMode) return null;
			// A ::before/::after layer often paints a button's real background.
			for (const pseudo of ['::before', '::after']) {
				const p = getComputedStyle(node, pseudo);
				if (p.content && p.content !== 'none' && (p.backgroundImage !== 'none' || !transparent(p.backgroundColor))) return null;
			}
			const color = parseColor(s.backgroundColor);
			if (color && color.a >= 0.95) return color;
			if (color && color.a > 0.05) return null;
		}
		return { r: 255, g: 255, b: 255, a: 1 };
	};
	const lowContrast = [];
	for (const element of allText.slice(0, 400)) {
		const s = style(element);
		const fg = parseColor(s.color);
		const bg = background(element);
		if (!fg || !bg || fg.a < 0.5) continue;
		// Faded or fading in (a scroll reveal, a hover card): colours measured mid-transition are not what users read.
		let faded = 1;
		for (let node = element; node && node.nodeType === 1; node = node.parentElement) faded *= Number(style(node).opacity);
		if (faded < 0.9) continue;
		if (s.webkitTextFillColor && s.webkitTextFillColor !== s.color || /text/.test(s.backgroundClip ?? s.webkitBackgroundClip ?? '')) continue; // gradient or filled text
		const ratio = (Math.max(luminance(fg), luminance(bg)) + 0.05) / (Math.min(luminance(fg), luminance(bg)) + 0.05);
		const size = parseFloat(s.fontSize), bold = Number(s.fontWeight) >= 700;
		const required = size >= 24 || size >= 18.66 && bold ? 3 : 4.5;
		if (ratio < required - 0.05) lowContrast.push({ element, ratio, required });
	}
	if (lowContrast.length) add({ kind: 'low_contrast', severity: lowContrast.some(item => item.ratio < 3) ? 'medium' : 'low', confidence: 0.8,
		title: `${lowContrast.length} text element${lowContrast.length === 1 ? ' has' : 's have'} insufficient colour contrast`,
		actual: `Examples: ${lowContrast.slice(0, 4).map(item => `"${label(item.element).slice(0, 30)}" ${item.ratio.toFixed(2)}:1 (needs ${item.required}:1)`).join('; ')}.`,
		expected: 'Body text has at least 4.5:1 contrast and large text 3:1 (WCAG 1.4.3).', selector: cssPath(lowContrast[0].element),
		examples: lowContrast.slice(0, 8).map(item => cssPath(item.element)), rect: toPage(lowContrast[0].element.getBoundingClientRect()), key: 'low_contrast',
		measurements: lowContrast.slice(0, 6).map(item => ({ selector: cssPath(item.element), label: label(item.element).slice(0, 30), ratio: Math.round(item.ratio * 100) / 100, required: item.required })) });

	// ---------- Content defects ----------
	const bodyText = document.body?.innerText ?? '';
	const placeholders = [];
	for (const element of allText) {
		// Only the element's own text, so a parent does not repeat its child's match.
		const value = [...element.childNodes].filter(node => node.nodeType === 3).map(node => node.nodeValue).join(' ');
		const match = value.match(/(^|[^\w])(undefined|NaN|\[object Object\]|\{\{\s*[\w.]+\s*\}\}|Invalid Date)(?=$|[^\w])/);
		if (match && !element.closest('code,pre,textarea,kbd,samp')) placeholders.push({ element, token: match[2] });
	}
	for (const item of placeholders.slice(0, 5)) add({ kind: 'broken_text', severity: 'medium', confidence: 0.85,
		title: `Page shows "${item.token}" instead of real content`,
		actual: `"${label(item.element).slice(0, 80)}" contains the programming placeholder "${item.token}".`,
		expected: 'Data is rendered, or a sensible empty state is shown.', selector: cssPath(item.element), rect: toPage(item.element.getBoundingClientRect()), key: `${item.token}:${cssPath(item.element)}` });
	if (/lorem ipsum/i.test(bodyText)) add({ kind: 'placeholder_copy', severity: 'low', confidence: 0.9, title: 'Placeholder "Lorem ipsum" copy is visible',
		actual: 'The page still contains Lorem ipsum filler text.', expected: 'Real copy replaces placeholder text before release.', selector: 'body', key: 'lorem' });
	const imagesVisible = images.some(visible);
	if (bodyText.trim().length < 20 && !imagesVisible && !document.querySelector('canvas,video,svg')) add({ kind: 'blank_page', severity: 'high', confidence: 0.8,
		title: 'Page renders blank', actual: `The page shows almost no content (${bodyText.trim().length} characters of text).`, expected: 'The page renders its content.', selector: 'body', key: 'blank_page' });
	if (!document.title.trim()) add({ kind: 'missing_title', severity: 'low', confidence: 0.95, title: 'Page has no title', actual: 'The <title> element is empty or missing.',
		expected: 'Each page has a descriptive title (shown in tabs, bookmarks and search results).', selector: 'title', key: 'missing_title' });
	const deepAll = (root, selector, out = []) => { for (const el of root.querySelectorAll('*')) { if (el.matches(selector)) out.push(el); if (el.shadowRoot) deepAll(el.shadowRoot, selector, out); } return out; };
	const headings = deepAll(document, 'h1, [role=heading][aria-level="1"]').filter(visible);
	if (!headings.length && bodyText.length > 200) add({ kind: 'missing_h1', severity: 'info', confidence: 0.7, title: 'Page has no visible top-level heading',
		actual: 'No visible <h1> element.', expected: 'Each page has one <h1> describing its content.', selector: 'body', key: 'missing_h1' });
	for (const anchor of [...document.querySelectorAll('a[href^="#"]')].slice(0, 200)) {
		const id = decodeURIComponent(anchor.getAttribute('href').slice(1));
		// "#essay/slug", "#/settings", "#!/page", "#tab=2": hash routes handled by the app's script, not section ids.
		if (/[/!?=&]/.test(id)) continue;
		if (id && id !== 'top' && !document.getElementById(id) && !document.getElementsByName(id).length && visible(anchor) && !anchor.getAttribute('role') && !anchor.hasAttribute('data-toggle') && !anchor.hasAttribute('data-bs-toggle')) {
			add({ kind: 'broken_anchor', severity: 'low', confidence: 0.7, title: `In-page link "${label(anchor).slice(0, 40)}" points to a missing section`,
				actual: `The link targets #${id}, but no element has that id.`, expected: 'In-page links scroll to an existing section.', selector: cssPath(anchor), key: `anchor:${id}` });
			break;
		}
	}

	// ---------- Metrics from the init-script observers ----------
	const observed = window.__qase ?? {};
	const navigation = performance.getEntriesByType('navigation')[0];
	const resources = performance.getEntriesByType('resource');
	const metrics = {
		viewport: { width: vw, height: vh },
		scrollHeight: doc.scrollHeight,
		textElements: textByParent.size,
		controls: controls.length,
		domNodes: nodeCount,
		domDepth: maxDepth,
		forms: document.forms.length,
		images: images.length,
		loadMs: navigation ? Math.round(navigation.loadEventEnd || navigation.domContentLoadedEventEnd) : undefined,
		domContentLoadedMs: navigation ? Math.round(navigation.domContentLoadedEventEnd) : undefined,
		transferBytes: resources.reduce((sum, item) => sum + (item.transferSize || 0), navigation?.transferSize || 0),
		largeResources: resources.filter(item => (item.transferSize || item.encodedBodySize || 0) > 1_000_000).slice(0, 5).map(item => ({ url: item.name, bytes: item.transferSize || item.encodedBodySize })),
		lcpMs: observed.lcp ? Math.round(observed.lcp) : undefined,
		// Layout shift while the page LOADS: up to 3 s after the load event (at most 10 s). Later shifts
		// follow the tester's own scripted scrolling and clicking, which the browser does not count as
		// user input, so they are not the page's loading behaviour.
		...(() => {
			const cutoff = Math.min(10_000, (navigation ? navigation.loadEventEnd || navigation.domContentLoadedEventEnd || 0 : 0) + 3000, observed.actedAt ?? Infinity);
			const shifts = (observed.shifts ?? []).filter(item => item.at <= cutoff);
			const cls = observed.shifts ? shifts.reduce((sum, item) => sum + item.value, 0) : observed.cls;
			return { cls: cls !== undefined ? Math.round(cls * 1000) / 1000 : undefined, shiftSources: (observed.shiftSources ?? []).filter(item => item.at <= cutoff).slice(0, 5) };
		})(),
		longTasks: (observed.longTasks ?? []).length,
		longestTaskMs: Math.round(Math.max(0, ...(observed.longTasks ?? []))),
		// Timing APIs this engine lacks (Safari: layout shift, LCP, long tasks; Firefox: layout shift, long tasks).
		unmeasured: (() => { const supported = (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes) || []; return [['layout-shift', 'layout shift (CLS)'], ['largest-contentful-paint', 'largest contentful paint (LCP)'], ['longtask', 'long tasks']].filter(([type]) => !supported.includes(type)).map(([, name]) => name); })(),
		mixedContent: resources.filter(item => location.protocol === 'https:' && item.name.startsWith('http:')).slice(0, 5).map(item => item.name),
		title: document.title,
		metaDescription: Boolean(document.querySelector('meta[name=description]')?.content?.trim()),
		links: [...document.querySelectorAll('a[href]')].map(anchor => ({ href: anchor.href, text: label(anchor), rel: anchor.rel, target: anchor.target })).slice(0, 400),
		blankTargets: [...document.querySelectorAll('a[target=_blank]')].filter(anchor => !/noopener|noreferrer/i.test(anchor.rel) && anchor.href.startsWith('http') && new URL(anchor.href).origin !== location.origin).length
	};
	return { issues, metrics };
}

/**
 * Init script: records layout shifts (with sources), LCP and long tasks from
 * page start. Runs before any page script in every frame of the context.
 */
export const OBSERVER_SCRIPT = `(() => {
  if (window.__qase) return;
  const state = window.__qase = { cls: 0, lcp: 0, longTasks: [], shiftSources: [], shifts: [], frames: [], animations: [], raf: 0 };
  // Counts animation-frame requests so an idle page that keeps a JS animation loop running is visible.
  try { const raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = callback => { state.raf++; return raf(callback); }; } catch {}
  const describe = node => {
    if (!node || node.nodeType !== 1) return '';
    let text = node.tagName.toLowerCase();
    if (node.id) text += '#' + node.id;
    else if (node.classList && node.classList.length) text += '.' + [...node.classList].slice(0, 2).join('.');
    return text;
  };
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        state.cls += entry.value;
        if (state.shifts.length < 500) state.shifts.push({ value: entry.value, at: Math.round(entry.startTime) });
        if (entry.value > 0.02 && state.shiftSources.length < 20) {
          state.shiftSources.push({ value: Math.round(entry.value * 1000) / 1000, at: Math.round(entry.startTime), nodes: (entry.sources || []).slice(0, 3).map(source => describe(source.node)).filter(Boolean) });
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  try { new PerformanceObserver(list => { for (const entry of list.getEntries()) state.lcp = entry.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver(list => { for (const entry of list.getEntries()) if (state.longTasks.length < 200) state.longTasks.push(entry.duration); }).observe({ type: 'longtask', buffered: true }); } catch {}
})();`;
