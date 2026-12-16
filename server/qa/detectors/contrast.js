/**
 * Rendered (on-screen) contrast measurement.
 *
 * Computed-style contrast cannot see pseudo-element backgrounds, gradients
 * or images, so every low-contrast claim is re-measured on real pixels: the
 * element is screenshotted and the rendered dark and light statistics give
 * the on-screen contrast. Claims the pixels disprove are dropped.
 *
 * Statistic choice matters. The 3%/97% percentiles previously used are
 * font-rasterization sensitive: the 3% percentile lands on antialiased
 * glyph-edge pixels, and every platform's font substitution and hinting
 * produces a different edge-pixel population — the same fixture measured
 * 4.38:1 on one host and 4.27:1 on CI. The dominant-mode statistic below
 * uses the most frequent luminance in each half of the histogram (the pure
 * glyph core and the pure background). Core pixels are exact and dominant
 * where the glyph core and background dominate their respective clusters.
 */

/**
 * Dominant luminance in each half of the rendered pixel histogram.
 */
export function pixelModes(histogram) {
	const entries = [...histogram].sort(([a], [b]) => a - b);
	const mid = (entries[0]?.[0] + entries.at(-1)?.[0]) / 2;
	let dark = { value: undefined, count: 0 }, light = { value: undefined, count: 0 };
	for (const [v, count] of entries) {
		if (v < mid) { if (count > dark.count) dark = { value: v, count }; }
		else if (count > light.count) light = { value: v, count };
	}
	return { dark, light };
}

/** Contrast ratio from two luminances, ordered so it is ≥ 1. */
export function ratio(dark, light) {
	return (Math.max(dark, light) + 0.05) / (Math.min(dark, light) + 0.05);
}

/**
 * Screenshot `target` and measure rendered contrast with the dominant-mode
 * statistic: the most frequent luminance in the dark (text) and light
 * (background) halves of the pixel histogram. This reduces sensitivity to
 * how many antialiased edge pixels the browser paints.
 */
export async function measureRenderedContrast(page, target) {
	try {
		const bytes = await target.screenshot({ type: 'png', timeout: 2000 });
		const histogram = await page.evaluate(async base64 => {
			const image = new Image();
			image.src = `data:image/png;base64,${base64}`;
			await image.decode();
			const canvas = document.createElement('canvas');
			canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
			const context = canvas.getContext('2d', { willReadFrequently: true });
			context.drawImage(image, 0, 0);
			const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
			const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
			if (data.length < 16 * 4) return undefined;
			const counts = new Map();
			for (let i = 0; i < data.length; i += 4) {
				const luminance = 0.2126 * channel(data[i]) + 0.7152 * channel(data[i + 1]) + 0.0722 * channel(data[i + 2]);
				counts.set(luminance, (counts.get(luminance) ?? 0) + 1);
			}
			return [...counts];
		}, bytes.toString('base64'));
		if (!histogram) return undefined;
		const { dark, light } = pixelModes(histogram);
		if (dark.count < 4 || light.count < 4) return undefined;
		return ratio(dark.value, light.value);
	} catch { return undefined; }
}
