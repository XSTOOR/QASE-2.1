/**
 * Configurable viewport profiles (Phase 06 §9, ticket #22436).
 *
 * Layout validation must cover the screen sizes the product actually ships
 * to — not just three hardcoded defaults. This module resolves the viewport
 * set for a responsive cycle from three sources, in priority order:
 *
 *   1. explicit `viewports` passed by the caller (already validated shape),
 *   2. QASE_LAYOUT_VIEWPORTS env (JSON array, or comma-separated profile
 *      names from NAMED_PROFILES),
 *   3. the default three-profile cycle (unchanged from Phase 5 behavior).
 *
 * Validation is honest: entries that fail validation are skipped with a note
 * in the returned `notes` — never a run failure, never fabricated viewports.
 * Bounds: width/height positive integers 200–4000; deviceScaleFactor 1–4.
 */
import { LAYOUT_VIEWPORTS } from './status.js';

export const NAMED_PROFILES = Object.freeze({
	desktop: { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1 },
	laptop: { name: 'laptop', width: 1440, height: 900, deviceScaleFactor: 1 },
	tablet: { name: 'tablet', width: 768, height: 1024, deviceScaleFactor: 2 },
	mobile: { name: 'mobile', width: 375, height: 667, deviceScaleFactor: 2 },
});

const DEFAULT_VIEWPORTS = Object.freeze(LAYOUT_VIEWPORTS.map(v => Object.freeze({ ...v })));

const MIN_DIMENSION = 200;
const MAX_DIMENSION = 4000;
const MIN_DSF = 1;
const MAX_DSF = 4;

/** Validates one viewport entry; returns { viewport } or { error }. */
export function validateViewport(entry, index = 0) {
	if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
		return { error: `entry ${index}: not an object` };
	}
	const width = Number(entry.width);
	const height = Number(entry.height);
	if (!Number.isInteger(width) || width < MIN_DIMENSION || width > MAX_DIMENSION) {
		return { error: `entry ${index}: width must be an integer ${MIN_DIMENSION}–${MAX_DIMENSION}, got ${JSON.stringify(entry.width)}` };
	}
	if (!Number.isInteger(height) || height < MIN_DIMENSION || height > MAX_DIMENSION) {
		return { error: `entry ${index}: height must be an integer ${MIN_DIMENSION}–${MAX_DIMENSION}, got ${JSON.stringify(entry.height)}` };
	}
	const viewport = {
		name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 60) : `${width}x${height}`,
		width,
		height,
	};
	const dsf = Number(entry.deviceScaleFactor);
	if (Number.isFinite(dsf)) {
		if (dsf < MIN_DSF || dsf > MAX_DSF) {
			return { error: `entry ${index}: deviceScaleFactor must be ${MIN_DSF}–${MAX_DSF}, got ${dsf}` };
		}
		viewport.deviceScaleFactor = dsf;
	}
	if (entry.isMobile === true) viewport.isMobile = true;
	if (entry.hasTouch === true) viewport.hasTouch = true;
	return { viewport };
}

/**
 * Parses a QASE_LAYOUT_VIEWPORTS-style string. Two accepted forms:
 *   - JSON array of viewport objects: '[{"name":"xs","width":320,"height":568}]'
 *   - comma-separated named profiles: 'desktop,laptop,mobile'
 * Returns { viewports, notes } — invalid entries skipped with honest notes.
 */
export function parseViewportsConfig(raw) {
	const notes = [];
	if (typeof raw !== 'string' || !raw.trim()) return { viewports: [], notes: ['empty viewport configuration'] };
	const trimmed = raw.trim();

	// Named-profile form (no JSON syntax present).
	if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) {
		const names = trimmed.split(',').map(name => name.trim().toLowerCase()).filter(Boolean);
		const viewports = [];
		for (const name of names) {
			const profile = NAMED_PROFILES[name];
			if (!profile) { notes.push(`unknown profile '${name}' skipped (known: ${Object.keys(NAMED_PROFILES).join(', ')})`); continue; }
			viewports.push({ ...profile });
		}
		return { viewports, notes };
	}

	// JSON form.
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		return { viewports: [], notes: [`viewport configuration is not valid JSON (${String(error?.message ?? error).slice(0, 120)}); using defaults`] };
	}
	const entries = Array.isArray(parsed) ? parsed : [parsed];
	const viewports = [];
	entries.forEach((entry, index) => {
		// Named profile referenced as a plain string inside JSON form.
		if (typeof entry === 'string') {
			const profile = NAMED_PROFILES[entry.trim().toLowerCase()];
			if (!profile) { notes.push(`entry ${index}: unknown profile '${entry}' skipped`); return; }
			viewports.push({ ...profile });
			return;
		}
		const outcome = validateViewport(entry, index);
		if (outcome.error) { notes.push(outcome.error); return; }
		viewports.push(outcome.viewport);
	});
	return { viewports, notes };
}

/**
 * Resolves the effective viewport set for a responsive cycle.
 * Caller-provided viewports win; QASE_LAYOUT_VIEWPORTS env second; the
 * default 3-profile cycle last (byte-identical to Phase 5 behavior when no
 * override exists).
 */
export function resolveViewports({ viewports = null, env = process.env } = {}) {
	if (Array.isArray(viewports) && viewports.length) {
		const out = { viewports: [], notes: [] };
		viewports.forEach((entry, index) => {
			const outcome = validateViewport(entry, index);
			if (outcome.error) { out.notes.push(outcome.error); return; }
			out.viewports.push(outcome.viewport);
		});
		return out;
	}
	const raw = env?.QASE_LAYOUT_VIEWPORTS;
	if (typeof raw === 'string' && raw.trim()) {
		const parsed = parseViewportsConfig(raw);
		if (parsed.viewports.length) return parsed;
		// Every entry invalid: honest notes and fall back to defaults so the
		// cycle still runs — the config problem is surfaced, never fatal.
		return { viewports: [...DEFAULT_VIEWPORTS], notes: [...parsed.notes, 'all configured viewports invalid; default profiles used'] };
	}
	return { viewports: [...DEFAULT_VIEWPORTS], notes: [] };
}

export const DEFAULT_LAYOUT_VIEWPORTS = DEFAULT_VIEWPORTS;
