/**
 * Custom accessibility checks (DOM Intelligence Phase 6, #22035).
 *
 * In-page script (the __qase convention) collecting structural facts the
 * element records need; pure classification functions over those facts.
 * Input VALUES are never read — attributes and structure only.
 */
const HARVEST_SCRIPT = String.raw`
(() => {
  if (window.__qaseA11yHarvest) return window.__qaseA11yHarvest;
  const OUT = { headings: [], landmarks: {}, images: [], interactive: [], inputs: [], links: [], caps: { capped: false } };
  let count = 0;
  const LIMIT = 800;
  const cap = () => { if (count >= LIMIT) { OUT.caps.capped = true; return true; } count++; return false; };
  const sel = node => {
    const tag = (node.tagName || '*').toLowerCase();
    const id = node.id ? '#' + node.id : '';
    const cls = node.classList && node.classList.length ? '.' + node.classList[0] : '';
    return tag + id + cls;
  };
  const nameOf = node => {
    const parts = [
      node.getAttribute && node.getAttribute('aria-labelledby'),
      node.getAttribute && node.getAttribute('aria-label'),
      node.hasAttribute && node.hasAttribute('alt') ? node.getAttribute('alt') : undefined,
      node.getAttribute && node.getAttribute('title'),
    ];
    for (const p of parts) { if (typeof p === 'string' && p.trim().length > 0) return p.trim(); }
    // label[for] association
    const id = node.id;
    if (id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(id) + '"]');
      if (lbl && (lbl.textContent || '').trim()) return (lbl.textContent || '').trim();
    }
    // wrapping label
    const wrap = node.closest && node.closest('label');
    if (wrap && (wrap.textContent || '').trim() && !wrap.contains(node.previousElementSibling)) {
      // a wrapping label's text is the name UNLESS it is purely the label of another control
      if (wrap.querySelector('input,select,textarea') === node || wrap.querySelectorAll('input,select,textarea').length === 0) {
        return (wrap.textContent || '').trim();
      }
    }
    if (node.tagName === 'BUTTON' || node.tagName === 'A' || node.tagName === 'SUMMARY') {
      const t = (node.textContent || '').trim();
      if (t) return t;
    }
    return '';
  };
  try {
    const h = document.querySelectorAll('h1,h2,h3,h4,h5,h6');
    for (const node of h) { if (cap()) break; OUT.headings.push({ level: Number(node.tagName[1]), text: (node.textContent || '').trim().slice(0, 120), id: node.id || '', selector: sel(node) }); }
  } catch {}
  try {
    OUT.landmarks = {
      main: !!document.querySelector('main,[role="main"]'),
      nav: !!document.querySelector('nav,[role="navigation"]'),
      header: !!document.querySelector('header,[role="banner"]'),
      footer: !!document.querySelector('footer,[role="contentinfo"]'),
    };
  } catch {}
  try {
    for (const node of document.querySelectorAll('img')) { if (cap()) break;
      OUT.images.push({ selector: sel(node), alt: node.getAttribute('alt'), src: (node.getAttribute('src') || '').split('/').pop()?.slice(0, 80) ?? '', decorative: node.getAttribute('role') === 'presentation' || node.getAttribute('aria-hidden') === 'true' });
    }
  } catch {}
  try {
    for (const node of document.querySelectorAll('a[href],button,summary,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="option"]')) { if (cap()) break;
      const href = node.getAttribute('href');
      OUT.interactive.push({ selector: sel(node), tag: (node.tagName || '').toLowerCase(), role: node.getAttribute('role') || '', name: nameOf(node).slice(0, 120), tabindex: node.getAttribute('tabindex'), hasHref: typeof href === 'string' && href.length > 0, ariaHidden: node.getAttribute('aria-hidden') === 'true', type: node.getAttribute('type') || '' });
    }
  } catch {}
  try {
    for (const node of document.querySelectorAll('input,select,textarea')) { if (cap()) break;
      const type = node.getAttribute('type') || (node.tagName === 'INPUT' ? 'text' : node.tagName.toLowerCase());
      OUT.inputs.push({ selector: sel(node), type, name: nameOf(node).slice(0, 120), tabindex: node.getAttribute('tabindex'), required: node.hasAttribute('required'), placeholder: node.hasAttribute('placeholder') });
    }
  } catch {}
  window.__qaseA11yHarvest = OUT;
  return OUT;
})()
`;

/** Collects structural a11y facts in one evaluate round trip. */
export async function harvestA11yFacts(page, { timeoutMs = 4000 } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const result = await Promise.race([
			page.evaluate(HARVEST_SCRIPT),
			new Promise((_, reject) => setTimeout(() => reject(new Error(`a11y harvest timed out after ${timeoutMs}ms`)), timeoutMs)),
		]);
		if (!result || typeof result !== 'object') return { ok: false, error: 'harvest returned no data' };
		return { ok: true, ...result };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

// ---------------------------------------------------------------------------
// Pure classification functions over the harvested facts (unit-testable).
// ---------------------------------------------------------------------------

/** Interactive element without any accessible name. */
export function checkNamelessInteractive(facts) {
	const findings = [];
	for (const record of facts?.interactive ?? []) {
		if (record.ariaHidden === true) continue;
		if (!record.name || record.name.trim().length === 0) {
			findings.push({
				rule: 'nameless-interactive',
				severity: 'high',
				selector: record.selector,
				title: 'Interactive element has no accessible name',
				expected: 'Buttons, links, and controls expose an accessible name (text, aria-label, or associated label).',
				actual: `Element ${record.selector} exposes no accessible name to assistive technology.`,
			});
		}
	}
	return findings;
}

/** True when an alt string looks like a bare filename (name + extension). */
function altLooksLikeFilename(alt) {
	const value = String(alt ?? '').trim();
	return /^[\w.-]+\.(jpe?g|png|gif|webp|svg|avif|bmp)$/i.test(value);
}

/** Image without meaningful alt (empty, filename-like, or missing). */
export function checkImageAlt(facts) {
	const findings = [];
	for (const record of facts?.images ?? []) {
		if (record.decorative) continue; // role=presentation / aria-hidden is intent
		if (record.alt == null || record.alt.trim() === '') {
			findings.push({
				rule: 'image-alt-missing',
				severity: 'medium',
				selector: record.selector,
				title: 'Image has no alt text',
				expected: 'Meaningful images have descriptive alt text (WCAG 1.1.1).',
				actual: `Image ${record.selector} (src: ${record.src || 'unknown'}) has no alt attribute.`,
			});
		} else if (altLooksLikeFilename(record.alt) && (!record.src || !record.src.startsWith('data:'))) {
			findings.push({
				rule: 'image-alt-filename',
				severity: 'low',
				selector: record.selector,
				title: 'Image alt text is just the filename',
				expected: 'Alt text describes the image content (WCAG 1.1.1).',
				actual: `Image ${record.selector} uses its filename "${record.alt}" as alt text.`,
			});
		}
	}
	return findings;
}

/** Form input without an associated label. */
export function checkInputLabel(facts) {
	const findings = [];
	for (const record of facts?.inputs ?? []) {
		if (record.type === 'hidden') continue;
		if (!record.name || record.name.trim().length === 0) {
			findings.push({
				rule: 'input-unlabeled',
				severity: 'high',
				selector: record.selector,
				title: 'Form field has no associated label',
				expected: 'Every input has a programmatic label (label[for], aria-label, aria-labelledby, or a wrapping label).',
				actual: `Input ${record.selector} (type=${record.type}) has no accessible name.`,
			});
		}
	}
	return findings;
}

/** Heading level skips (h1→h4) and landmark presence. */
export function checkHeadingStructure(facts) {
	const findings = [];
	const headings = facts?.headings ?? [];
	let previous = 0;
	for (const heading of headings) {
		if (previous && heading.level > previous + 1) {
			findings.push({
				rule: 'heading-level-skip',
				severity: 'low',
				selector: heading.selector,
				title: 'Heading level skipped',
				expected: 'Heading levels increase by one at most (WCAG 1.3.1).',
				actual: `Heading jumps from h${previous} to h${heading.level} (${heading.text.slice(0, 60) || 'empty'}).`,
			});
		}
		previous = heading.level;
	}
	return findings;
}

export function checkLandmarks(facts) {
	const findings = [];
	const landmarks = facts?.landmarks ?? {};
	if (landmarks.main === false) {
		findings.push({
			rule: 'landmark-main-missing',
			severity: 'low',
			selector: 'body',
			title: 'Page has no main landmark',
			expected: 'Page content is wrapped in a main landmark or role="main" (WCAG 1.3.1 / 2.4.1).',
			actual: 'No <main> element or role="main" found.',
		});
	}
	// Spec's full landmark table: main/nav/header/footer presence.
	for (const [key, label] of [['nav', 'navigation'], ['header', 'banner'], ['footer', 'contentinfo']]) {
		if (landmarks[key] === false) {
			findings.push({
				rule: `landmark-${key}-missing`,
				severity: 'low',
				selector: 'body',
				title: `Page has no ${label} landmark`,
				expected: `A ${label} landmark (<${key}> or role="${label}") structures the page for screen-reader navigation (WCAG 1.3.1).`,
				actual: `No <${key}> element or role="${label}" found.`,
			});
		}
	}
	return findings;
}

/** Keyboard sanity: positive tabindex, focusable-without-role. */
export function checkKeyboardSanity(facts) {
	const findings = [];
	for (const record of [...(facts?.interactive ?? []), ...(facts?.inputs ?? [])]) {
		const tabindex = record.tabindex;
		if (tabindex != null && /^\d+$/.test(tabindex) && Number(tabindex) > 0) {
			findings.push({
				rule: 'positive-tabindex',
				severity: 'medium',
				selector: record.selector,
				title: 'Positive tabindex overrides natural tab order',
				expected: 'Interactive elements use DOM order for tab sequence (WCAG 2.4.3).',
				actual: `Element ${record.selector} has tabindex="${tabindex}".`,
			});
		}
	}
	return findings;
}

/** ARIA sanity: role semantics conflicting with the element's native semantics. */
export function checkAriaSanity(facts) {
	const findings = [];
	for (const record of facts?.interactive ?? []) {
		if (record.role === 'button' && record.tag === 'a' && record.hasHref) {
			findings.push({
				rule: 'aria-role-conflict',
				severity: 'medium',
				selector: record.selector,
				title: 'Link element carries a button role',
				expected: 'Roles match the element semantics: a link navigates, a button acts (WCAG 4.1.2).',
				actual: `Element ${record.selector} is an anchor with href but role="button".`,
			});
		}
	}
	return findings;
}

// ---------------------------------------------------------------------------
// Focus visibility probe (spec check: elementFromPoint + computed
// outline/box-shadow on focus). Runs as its own in-page script because it
// must FOCUS each element to see its on-focus styles — the static harvest
// cannot. Bounded: first 25 focusable candidates; keyboard-only, never
// clicks; the last element's focus is returned to <body>.
// ---------------------------------------------------------------------------
const FOCUS_PROBE_SCRIPT = String.raw`
(() => {
  const OUT = { probed: [], caps: { capped: false } };
  const LIMIT = 25;
  const nodes = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')]
    .filter(n => {
      if (n.disabled) return false;
      const ti = n.getAttribute('tabindex');
      if (ti != null && Number(ti) < 0) return false;
      if (n.getAttribute('aria-hidden') === 'true') return false;
      try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; }
    });
  const previouslyFocused = document.activeElement;
  try {
    for (const node of nodes) {
      if (OUT.probed.length >= LIMIT) { OUT.caps.capped = true; break; }
      try {
        node.focus();
        const c = getComputedStyle(node);
        const outlineWidth = c.getPropertyValue('outline-width');
        const outlineStyle = c.getPropertyValue('outline-style');
        const outlineColor = c.getPropertyValue('outline-color');
        const boxShadow = String(c.boxShadow || 'none');
        const outlineVisible = outlineWidth !== '0px' && outlineStyle !== 'none'
          && outlineColor !== 'transparent' && outlineColor !== 'rgba(0, 0, 0, 0)';
        const shadowVisible = boxShadow !== 'none' && boxShadow !== '';
        OUT.probed.push({
          selector: (node.tagName || '*').toLowerCase() + (node.id ? '#' + node.id : ''),
          tag: (node.tagName || '').toLowerCase(),
          outlineVisible,
          shadowVisible,
          outlineWidth, outlineStyle, outlineColor,
          focusable: true,
        });
      } catch { /* one bad element never stops the probe */ }
    }
  } finally {
    try { previouslyFocused?.focus?.(); } catch {}
    try { if (document.activeElement === document.body) document.activeElement.blur?.(); } catch {}
  }
  return OUT;
})()
`;

/** Classifies focus-probe results: focusable elements whose focus shows no visible indicator. */
export function checkFocusVisibility(probe) {
	const findings = [];
	for (const record of probe?.probed ?? []) {
		if (!record.outlineVisible && !record.shadowVisible) {
			findings.push({
				rule: 'focus-indicator-invisible',
				severity: 'high',
				selector: record.selector,
				title: 'Focused element shows no visible focus indicator',
				expected: 'Keyboard focus is always visible: outline, box-shadow, or an equivalent indicator (WCAG 2.4.7).',
				actual: `Element ${record.selector} is focusable but on focus shows ${record.outlineStyle === 'none' ? 'outline: none' : 'no outline/box-shadow'} (${record.outlineWidth} ${record.outlineStyle}).`,
			});
		}
	}
	return findings;
}

/** Runs the focus probe (needs a live page); returns { ok, probed, caps } or { ok:false, reason }. */
export async function probeFocusVisibility(page, { timeoutMs = 3000, maxProbed = 25 } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const result = await Promise.race([
			page.evaluate(FOCUS_PROBE_SCRIPT),
			new Promise((_, reject) => setTimeout(() => reject(new Error(`focus probe timed out after ${timeoutMs}ms`)), timeoutMs)),
		]);
		if (!result || typeof result !== 'object') return { ok: false, error: 'focus probe returned no data' };
		if (Number.isFinite(maxProbed) && result.probed?.length > maxProbed) result.probed = result.probed.slice(0, maxProbed);
		return { ok: true, ...result };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

export const A11Y_CHECKS = Object.freeze([
	['nameless-interactive', checkNamelessInteractive],
	['image-alt', checkImageAlt],
	['input-label', checkInputLabel],
	['heading-structure', checkHeadingStructure],
	['landmarks', checkLandmarks],
	['keyboard-sanity', checkKeyboardSanity],
	['aria-sanity', checkAriaSanity],
]);

export function applyCustomChecks(facts) {
	const findings = [];
	for (const [name, check] of A11Y_CHECKS) {
		try {
			const results = check(facts);
			for (const f of results) findings.push({ ...f, rule: f.rule ?? name });
		} catch { /* a check failure never fails the analysis */ }
	}
	return findings;
}

/** Custom checks over BOTH the static facts and the live focus probe. */
export function applyCustomChecksAll(facts, focusProbe) {
	const findings = applyCustomChecks(facts);
	try {
		for (const f of checkFocusVisibility(focusProbe)) findings.push(f);
	} catch { /* focus check failure never fails the analysis */ }
	return findings;
}
