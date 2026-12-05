/**
 * On a phone, a page wider than the screen widens the layout viewport (941px on a
 * 412px phone), and Playwright's own scroll-into-view then pans only the visual
 * viewport: the press lands on whatever sits at those coordinates in the layout
 * ("<div> intercepts pointer events"), so every control below the first screen
 * failed to click. Scrolling the page itself first keeps both viewports aligned.
 * Does nothing when the page fits the screen.
 */
export async function revealInLayout(locator) {
	try {
		return await locator.first().evaluate(element => {
			const visual = window.visualViewport;
			if (!visual || window.innerWidth - visual.width < 2) return false;
			const r = element.getBoundingClientRect();
			if (r.top >= 0 && r.bottom <= visual.height && r.left >= 0 && r.right <= visual.width) return false;
			window.scrollTo(r.left >= 0 && r.right <= visual.width ? window.scrollX : Math.max(0, r.left + window.scrollX - 16), Math.max(0, r.top + window.scrollY - visual.height / 3));
			return true;
		}, undefined, { timeout: 1500 });
	} catch { return false; }
}
