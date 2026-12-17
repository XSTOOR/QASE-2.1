/**
 * Safari CSS & Layout Analysis — Phase 06 · Element Geometry Service
 * (ticket #23872).
 *
 * ElementGeometryService: consumes decoded layout records and provides
 * viewport/document dimension bookkeeping, out-of-bounds and
 * zero/tiny-dimension detection (with hidden-vs-intentional-empty
 * evaluation), document-relative vs viewport-relative coordinate
 * conversion with scroll accounting, and threshold-based geometry
 * comparison across captures keyed on element ids (snapshot linkage).
 *
 * Pure Node over decoded records — no WebDriver dependency.
 */
import { decodeSafariLayoutPayload } from './cssInspection.js';

const DEFAULT_TOLERANCE_PX = 2;

/** Document-relative coordinates: viewport rect + document scroll offsets. */
export function toDocumentCoordinates(rect, scroll) {
	if (!rect) return null;
	const sx = Number(scroll?.scrollX ?? 0);
	const sy = Number(scroll?.scrollY ?? 0);
	return {
		x: rect.x + sx,
		y: rect.y + sy,
		width: rect.width,
		height: rect.height,
		top: rect.top + sy,
		right: rect.right + sx,
		bottom: rect.bottom + sy,
		left: rect.left + sx,
	};
}

/** Rectangle intersection: null when no overlap. */
export function intersectRects(a, b) {
	if (!a || !b) return null;
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	if (x2 <= x1 || y2 <= y1) return null;
	return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Zero or unexpectedly small dimensions? (spec 2.2 item 4). */
export function isUnexpectedlySmall(rect, options = {}) {
	const minWidth = options.minWidth ?? 1;
	const minHeight = options.minHeight ?? 1;
	if (!rect) return true;
	return rect.width < minWidth || rect.height < minHeight;
}

/** Creates the Safari element geometry service. */
export function createSafariElementGeometryService(options = {}) {
	const config = options.config ?? {
		maxElements: 20000,
		tolerancePx: DEFAULT_TOLERANCE_PX,
		outOfBoundsTolerancePx: DEFAULT_TOLERANCE_PX,
	};

	/**
	 * Viewport/document dimensions from a decoded harvest: viewport inner
	 * dims + document scroll extents. Honest when the payload lacks them.
	 */
	function dimensionsOf(decoded) {
		const viewport = decoded?.viewport ?? null;
		const doc = decoded?.document ?? null;
		return {
			viewport: viewport ? {
				width: Number(viewport.innerWidth ?? 0),
				height: Number(viewport.innerHeight ?? 0),
				devicePixelRatio: Number(viewport.devicePixelRatio ?? 1),
				scrollX: Number(viewport.scrollX ?? 0),
				scrollY: Number(viewport.scrollY ?? 0),
			} : null,
			document: doc ? {
				scrollWidth: Number(doc.scrollWidth ?? 0),
				scrollHeight: Number(doc.scrollHeight ?? 0),
				clientWidth: Number(doc.clientWidth ?? 0),
				clientHeight: Number(doc.clientHeight ?? 0),
			} : null,
		};
	}

	/**
	 * Out-of-bounds detection (spec 2.2 item 3): visible elements whose
	 * rects extend beyond the viewport (horizontal) or the document
	 * (vertical, relative to scroll extent). Zero-size and hidden
	 * elements are skipped — they are handled by their own detection.
	 */
	function detectOutOfBounds(records, { viewport, document: documentDims } = {}, thresholds = {}) {
		const findings = [];
		if (!viewport || !documentDims) return findings;
		const hTolerance = thresholds.outOfBoundsTolerancePx ?? config.outOfBoundsTolerancePx ?? DEFAULT_TOLERANCE_PX;
		const vTolerance = thresholds.outOfBoundsTolerancePx ?? config.outOfBoundsTolerancePx ?? DEFAULT_TOLERANCE_PX;
		for (const record of records) {
			if (record.visibilityState !== 'visible' || !record.rect) continue;
			const { rect } = record;
			if (rect.width === 0 && rect.height === 0) continue;
			const beyondViewportRight = rect.right > viewport.width + hTolerance;
			const beyondViewportLeft = rect.left < -hTolerance;
			const beyondDocumentBottom = rect.bottom + viewport.scrollY > documentDims.scrollHeight + vTolerance;
			if (beyondViewportRight || beyondViewportLeft || beyondDocumentBottom) {
				findings.push({
					kind: 'out-of-bounds',
					elementId: record.elementId,
					tagName: record.tagName,
					id: record.id,
					contextId: record.contextId,
					rect,
					expected: 'element within viewport bounds',
					actual: `element extends beyond ${beyondViewportRight ? 'viewport right ' : ''}${beyondViewportLeft ? 'viewport left ' : ''}${beyondDocumentBottom ? 'document bottom' : ''}`.trim(),
					confidence: 'medium',
					potential: true,
					reason: 'element bounding rect extends beyond the viewport or document bounds',
				});
			}
		}
		return findings;
	}

	/**
	 * Zero/tiny-dimension detection with hidden-vs-intentional evaluation
	 * (spec 2.2 item 4 + error handling table): display:none /
	 * visibility:hidden → hidden (not a geometry finding); zero-size but
	 * otherwise styled → flagged for investigation (hidden or
	 * intentionally empty).
	 */
	function detectUnexpectedDimensions(records) {
		const findings = [];
		for (const record of records) {
			const rect = record.rect;
			if (!rect) continue;
			const zero = rect.width === 0 || rect.height === 0;
			const tiny = rect.width <= 1 && rect.height <= 1;
			if (!zero && !tiny) continue;
			const display = record.styles?.display;
			const visibility = record.styles?.visibility;
			if (display === 'none' || visibility === 'hidden') continue; // hidden: not a geometry problem
			if (record.visibilityState === 'zero-size' && !zero) continue;
			findings.push({
				kind: 'unexpected-dimensions',
				elementId: record.elementId,
				tagName: record.tagName,
				id: record.id,
				contextId: record.contextId,
				rect,
				confidence: 'low',
				potential: true,
				reason: zero
					? 'element renders with zero width or height but is not hidden by display/visibility — possibly intentional (empty container) or a broken layout'
					: 'element renders with unexpectedly tiny dimensions (≤1px) — evaluate whether hidden or intentionally empty',
				expected: 'non-zero rendered size for visible elements',
				actual: `${rect.width}x${rect.height}`,
			});
		}
		return findings;
	}

	/**
	 * Geometry comparison across captures (spec 2.2 items 6–9): keyed on
	 * elementId (Phase 05 snapshot id scheme — records are snapshot-linked
	 * by construction). Thresholds: {positionThresholdPx, sizeThresholdPx}.
	 * Document-relative conversion is applied when both captures carry
	 * scroll offsets, so scrolling between captures does not produce
	 * false position changes.
	 */
	function compareGeometries(previous, current, thresholds = {}) {
		const findings = [];
		const positionThreshold = thresholds.positionThresholdPx ?? config.tolerancePx ?? DEFAULT_TOLERANCE_PX;
		const sizeThreshold = thresholds.sizeThresholdPx ?? config.tolerancePx ?? DEFAULT_TOLERANCE_PX;
		if (!previous || !current) return { findings, compared: 0 };
		const prevRecords = Array.isArray(previous.records) ? previous.records : [];
		const currRecords = Array.isArray(current.records) ? current.records : [];
		const prevById = new Map(prevRecords.map(r => [r.elementId, r]));
		let compared = 0;
		for (const record of currRecords) {
			const prior = prevById.get(record.elementId);
			if (!prior || !prior.rect || !record.rect) continue;
			compared++;
			// Document-relative comparison when scroll offsets are known.
			const prevDoc = toDocumentCoordinates(prior.rect, previous.viewport);
			const currDoc = toDocumentCoordinates(record.rect, current.viewport);
			const dx = Math.abs((currDoc?.x ?? record.rect.x) - (prevDoc?.x ?? prior.rect.x));
			const dy = Math.abs((currDoc?.y ?? record.rect.y) - (prevDoc?.y ?? prior.rect.y));
			const dw = Math.abs((currDoc?.width ?? record.rect.width) - (prevDoc?.width ?? prior.rect.width));
			const dh = Math.abs((currDoc?.height ?? record.rect.height) - (prevDoc?.height ?? prior.rect.height));
			if (dx > positionThreshold || dy > positionThreshold) {
				findings.push({
					kind: 'position-change',
					elementId: record.elementId,
					tagName: record.tagName,
					contextId: record.contextId,
					previous: { x: prevDoc?.x ?? prior.rect.x, y: prevDoc?.y ?? prior.rect.y, rect: prior.rect },
					current: { x: currDoc?.x ?? record.rect.x, y: currDoc?.y ?? record.rect.y, rect: record.rect },
					delta: { x: Math.round(dx), y: Math.round(dy) },
					confidence: 'medium',
					potential: true,
					reason: `element moved by ${Math.round(dx)}px horizontally and ${Math.round(dy)}px vertically (document-relative, scroll-accounted)`,
				});
			}
			if (dw > sizeThreshold || dh > sizeThreshold) {
				findings.push({
					kind: 'size-change',
					elementId: record.elementId,
					tagName: record.tagName,
					contextId: record.contextId,
					previous: { width: prevDoc?.width ?? prior.rect.width, height: prevDoc?.height ?? prior.rect.height, rect: prior.rect },
					current: { width: currDoc?.width ?? record.rect.width, height: currDoc?.height ?? record.rect.height, rect: record.rect },
					delta: { width: Math.round(dw), height: Math.round(dh) },
					confidence: 'medium',
					potential: true,
					reason: `element resized by ${Math.round(dw)}px width and ${Math.round(dh)}px height after dynamic content or layout change`,
				});
			}
		}
		return { findings, compared };
	}

	/** Analyze a decoded harvest payload (records + dims + geometry findings). */
	function analyze(decoded) {
		const dimensions = dimensionsOf(decoded);
		return {
			dimensions,
			outOfBounds: detectOutOfBounds(decoded.records, dimensions),
			unexpectedDimensions: detectUnexpectedDimensions(decoded.records),
		};
	}

	return {
		dimensionsOf,
		detectOutOfBounds,
		detectUnexpectedDimensions,
		compareGeometries,
		toDocumentCoordinates,
		intersectRects,
		analyze,
	};
}
