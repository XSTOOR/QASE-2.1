/**
 * A small PNG decoder for the engine's own screenshots (8-bit, non-interlaced
 * greyscale, RGB, RGBA or grey+alpha: what Playwright produces). Decoding in
 * Node, not in the page under test, keeps the check invisible to the site: a
 * page with a strict Content-Security-Policy blocks data: images, which would
 * both break the check and log errors the site never caused.
 */
import { inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Returns { width, height, data } with data as RGBA bytes, or undefined for a PNG it does not handle. */
export function decodePng(buffer) {
	const bytes = Buffer.from(buffer);
	if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) return undefined;
	let offset = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0;
	const idat = [];
	while (offset + 8 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const kind = bytes.toString('latin1', offset + 4, offset + 8);
		const body = bytes.subarray(offset + 8, offset + 8 + length);
		if (kind === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; type = body[9]; interlace = body[12]; }
		else if (kind === 'IDAT') idat.push(body);
		else if (kind === 'IEND') break;
		offset += 12 + length;
	}
	const channels = CHANNELS[type];
	if (!width || !height || depth !== 8 || !channels || interlace !== 0 || width * height > 40_000_000) return undefined;
	let raw;
	try { raw = inflateSync(Buffer.concat(idat)); } catch { return undefined; }
	const stride = width * channels;
	if (raw.length < height * (stride + 1)) return undefined;
	const pixels = Buffer.alloc(height * stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const out = y * stride, previous = out - stride;
		for (let x = 0; x < stride; x++) {
			const left = x >= channels ? pixels[out + x - channels] : 0;
			const up = y > 0 ? pixels[previous + x] : 0;
			const corner = y > 0 && x >= channels ? pixels[previous + x - channels] : 0;
			let value = line[x];
			if (filter === 1) value += left;
			else if (filter === 2) value += up;
			else if (filter === 3) value += (left + up) >> 1;
			else if (filter === 4) {
				const estimate = left + up - corner;
				const a = Math.abs(estimate - left), b = Math.abs(estimate - up), c = Math.abs(estimate - corner);
				value += a <= b && a <= c ? left : b <= c ? up : corner;
			} else if (filter !== 0) return undefined;
			pixels[out + x] = value & 255;
		}
	}
	const data = Buffer.alloc(width * height * 4);
	for (let i = 0, j = 0; i < width * height; i++, j += channels) {
		const grey = channels <= 2;
		data[i * 4] = pixels[j];
		data[i * 4 + 1] = grey ? pixels[j] : pixels[j + 1];
		data[i * 4 + 2] = grey ? pixels[j] : pixels[j + 2];
		data[i * 4 + 3] = channels === 4 ? pixels[j + 3] : channels === 2 ? pixels[j + 1] : 255;
	}
	return { width, height, data };
}

/** Contrast between the darkest and lightest 3% of a screenshot's pixels, or undefined. */
export function renderedContrast(png) {
	const image = decodePng(png);
	if (!image || image.width * image.height < 16) return undefined;
	const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
	const values = new Float64Array(image.width * image.height);
	for (let i = 0; i < values.length; i++) values[i] = 0.2126 * channel(image.data[i * 4]) + 0.7152 * channel(image.data[i * 4 + 1]) + 0.0722 * channel(image.data[i * 4 + 2]);
	values.sort();
	const low = values[Math.floor(values.length * 0.03)], high = values[Math.floor(values.length * 0.97)];
	return Math.round(((high + 0.05) / (low + 0.05)) * 100) / 100;
}
