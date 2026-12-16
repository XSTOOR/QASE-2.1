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
 * wherever text renders solidly, so the statistic is platform-invariant
 * while preserving detection accuracy: a genuine contrast failure changes
 * whole clusters, not just edges, so the ratio stays far below threshold.
 */

/**
 * Dominant-mode luminance of each half of the sorted pixel luminances.
 * Exported for unit testing: `values` must be sorted ascending.
 */
export function pixelModes(values) {
	const min = values[0], mid = (min + values[values.length - 1]) / 2;
	const counts = new Map();
	for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
	let dark = { value: undefined, count: 0 }, light = { value: undefined, count: 0 };
	for (const [v, count] of counts) {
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
 * (background) halves of the pixel histogram. Antialiased edge pixels form
 * a spread-out tail and never dominate either mode, so the ratio matches
 * the computed-style value on every platform.
 */
export async function measureRenderedContrast(page, target) {
	try {
		const bytes = await target.screenshot({ type: 'png', timeout: 2000 });
		return await page.evaluate(async base64 => {
			const image = new Image();
			image.src = `data:image/png;base64,${base64}`;
			await image.decode();
			const canvas = document.createElement('canvas');
			canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
			const context = canvas.getContext('2d', { willReadFrequently: true });
			context.drawImage(image, 0, 0);
			const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
			const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
			const values = [];
			for (let i = 0; i < data.length; i += 4) values.push(0.2126 * channel(data[i]) + 0.7152 * channel(data[i + 1]) + 0.0722 * channel(data[i + 2]));
			if (values.length < 16) return undefined;
			values.sort((a, b) => a - b);
			const mid = (values[0] + values[values.length - 1]) / 2;
			const counts = new Map();
			for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
			let dark = { value: undefined, count: 0 }, light = { value: undefined, count: 0 };
			for (const [v, count] of counts) {
				if (v < mid) { if (count > dark.count) dark = { value: v, count }; }
				else if (count > light.count) light = { value: v, count };
			}
			if (dark.count < 4 || light.count < 4) return undefined;
			return (light.value + 0.05) / (dark.value + 0.05);
		}, bytes.toString('base64'));
	} catch { return undefined; }
}
