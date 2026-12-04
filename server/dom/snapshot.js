/**
 * CDP DOMSnapshot capture for the DOM Snapshot & Change Detection Engine
 * (Phase 4.1).
 *
 * The first production consumer of the Phase 3 CDP connection manager
 * (server/dom/cdp.js). Uses DOMSnapshot.captureSnapshot (NOT
 * Page.captureSnapshot/MHTML): computedStyles REQUIRED by the protocol,
 * includeDOMRects for layout bounds. Decodes the shared string table into
 * per-document element records (protocol shapes verified against
 * playwright-core types/protocol.d.ts — DOMSnapshot namespace:
 * DocumentSnapshot.nodes = NodeTreeSnapshot with parallel arrays,
 * attributes: ArrayOfStrings[] of flattened name/value string indices,
 * layout: LayoutTreeSnapshot with nodeIndex/styles/bounds), applies the
 * computed-style whitelist, redacts sensitive attributes before anything
 * leaves this module, and guards size with honest partial status.
 */
import { redactAttributes, valueMustBeRedacted } from './properties.js';
import { SNAPSHOT_STATUS, SNAPSHOT_CODES, SNAPSHOT_VERSION, createSnapshotRecord, newSnapshotId } from './snapshotModel.js';
import { createOperationalLogger } from '../operationalLogger.js';

const logger = createOperationalLogger({ component: 'dom-snapshot' });

export const DEFAULT_SNAPSHOT_LIMITS = Object.freeze({
	maxNodes: 20000,
	maxBytes: 2 * 1024 * 1024,
});

export const DEFAULT_CSS_PROPS = Object.freeze([
	'display', 'visibility', 'opacity', 'position',
	'width', 'height', 'animation-name', 'transform',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'font-size', 'font-weight', 'color', 'background-color',
	'border-top-color', 'border-top-width', 'border-bottom-color', 'border-bottom-width',
]);

const FATAL = /destroyed|detached|Target closed|Session closed|Cannot find/i;

/**
 * Captures a DOM snapshot through the CDP manager.
 *
 * @param {object} opts
 *   - bridge: QA browser layer (engine check + session cache via cdp.send)
 *   - page: the Playwright page the bridge already opened
 *   - cdp: the cdp manager (createCdpManager({bridge}))
 *   - cssProps: computed-style whitelist (defaults to DEFAULT_CSS_PROPS)
 *   - limits: { maxNodes, maxBytes }
 *   - context: { projectId, runId, pageUrl, sequenceNumber, testStep }
 */
export async function captureSnapshot({
	bridge,
	page,
	cdp,
	cssProps = DEFAULT_CSS_PROPS,
	limits = DEFAULT_SNAPSHOT_LIMITS,
	context = {},
} = {}) {
	const effectiveLimits = { ...DEFAULT_SNAPSHOT_LIMITS, ...limits };
	const styles = Array.isArray(cssProps) && cssProps.length ? [...cssProps] : [...DEFAULT_CSS_PROPS];
	const timestamp = new Date().toISOString();
	const base = {
		projectId: context.projectId ?? 'unknown-project',
		runId: context.runId ?? 'unknown-run',
		pageUrl: context.pageUrl ?? (() => { try { return page?.url?.() ?? 'about:blank'; } catch { return 'about:blank'; } })(),
		sequenceNumber: context.sequenceNumber ?? 0,
		testStep: context.testStep ?? null,
		timestamp,
		limits: effectiveLimits,
	};

	if (!cdp || typeof cdp.send !== 'function' || !bridge) {
		return makeResult(base, SNAPSHOT_STATUS.SKIPPED, 'DOM snapshots need the run CDP manager and browser bridge.', 'DOM_CDP_UNAVAILABLE');
	}

	const outcome = await cdp.send(page, 'DOMSnapshot.captureSnapshot', {
		computedStyles: styles,
		includeDOMRects: true,
		includePaintOrder: false,
	});

	if (outcome.status === 'skipped') {
		// Non-chromium (or manager-level skip): honest skipped, never a failure.
		return makeResult(base, SNAPSHOT_STATUS.SKIPPED, outcome.reason ?? 'CDP is unavailable for this run.', outcome.code ?? null);
	}
	if (outcome.status !== 'completed') {
		const fatal = outcome.code === 'DOM_CDP_UNAVAILABLE' || FATAL.test(String(outcome.reason ?? ''));
		return makeResult(base, SNAPSHOT_STATUS.FAILED, outcome.reason ?? 'DOMSnapshot.captureSnapshot did not complete.', outcome.code, { navigation: fatal });
	}

	const motion = await readSnapshotMotion(page, outcome.result, styles);
	const decoded = decodeSnapshot(outcome.result, { cssProps: styles, limits: effectiveLimits, motion });
	const approxBytes = estimateBytes(decoded);
	const truncated = decoded.counts.discovered > effectiveLimits.maxNodes || approxBytes > effectiveLimits.maxBytes;
	const reason = truncated
		? `Snapshot exceeded limits (nodes: ${decoded.counts.discovered}/${effectiveLimits.maxNodes}, bytes: ${approxBytes}/${effectiveLimits.maxBytes}); recorded as partially completed, not silently truncated.`
		: null;

	return makeResult(base, truncated ? SNAPSHOT_STATUS.PARTIAL : SNAPSHOT_STATUS.COMPLETED, reason, null, {
		documents: decoded.documents,
		counts: decoded.counts,
		approxBytes,
		decodeNotes: decoded.decodeNotes,
		cssProps: styles,
	});
}

// Associate running keyframes with captured light-DOM nodes by their element path.
// Missing evidence (including a navigation between reads) keeps the ordinary layout diff.
async function readSnapshotMotion(page, payload, styles) {
	const doc = payload?.documents?.[0];
	const nameIndex = styles.indexOf('animation-name');
	if (!page?.evaluate || nameIndex < 0 || !doc?.layout?.styles?.some(row => {
		const name = payload.strings[row[nameIndex]];
		return name && name !== 'none';
	})) return null;
	const url = payload.strings[doc.documentURL];
	const targets = await page.evaluate(snapshotUrl => {
		if (location.href !== snapshotUrl) return [];
		const entries = [];
		for (const animation of document.getAnimations().slice(0, 200)) {
			const effect = animation.effect;
			const target = effect?.target;
			if (!animation.animationName || animation.playState !== 'running' || animation.playbackRate === 0 ||
				effect.getComputedTiming().progress === null || effect.getTiming().iterations !== Infinity ||
				effect.pseudoElement || target?.getRootNode() !== document) continue;
			const frames = effect.getKeyframes();
			const props = ['marginLeft', 'marginTop', 'transform'].filter(key =>
				new Set(frames.map(frame => frame[key]).filter(value => value !== undefined)).size > 1);
			if (!props.length) continue;
			const path = [];
			for (let node = target; node; node = node.parentElement) {
				let index = 0;
				for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++;
				path.push(index);
			}
			entries.push([path.reverse().join('/'), { tag: target.tagName, name: animation.animationName, props }]);
		}
		return entries;
	}, url).catch(() => []);
	return Array.isArray(targets) && targets.length ? new Map(targets) : null;
}

/**
 * Decodes a CDP captureSnapshot payload into per-document element records.
 * Pure — no page, fully stub-testable. Shapes (protocol.d.ts):
 *   documents: DocumentSnapshot[] { frameId: StringIndex, nodes:
 *   NodeTreeSnapshot, layout: LayoutTreeSnapshot, … }
 *   NodeTreeSnapshot parallel arrays: parentIndex?, nodeType?, nodeName?
 *   (StringIndex[]), nodeValue? (StringIndex[]), backendNodeId?,
 *   attributes?: ArrayOfStrings[] (per-node flattened name/value indices),
 *   textValue?/inputValue?: RareStringData, inputChecked?: RareBooleanData
 *   LayoutTreeSnapshot: nodeIndex[] (dom node index), styles:
 *   ArrayOfStrings[] (computed-style string indices, one per computedStyles
 *   entry in request order), bounds: Rectangle[] ([x,y,w,h]).
 */
export function decodeSnapshot(payload = {}, { cssProps = DEFAULT_CSS_PROPS, limits = DEFAULT_SNAPSHOT_LIMITS, motion = null } = {}) {
	const strings = Array.isArray(payload.strings) ? payload.strings : [];
	const documents = Array.isArray(payload.documents) ? payload.documents : [];
	const decodeNotes = [];
	const outDocuments = [];
	const counts = { documents: 0, elements: 0, discovered: 0, excluded: 0, decodeNotes: 0 };
	let limitHit = false;

	for (const document of documents) {
		const nodes = document?.nodes ?? {};
		const layout = document?.layout ?? null;
		const frameId = resolve(strings, document?.frameId, decodeNotes, -1) ?? 'main';
		const nodeNameCount = (nodes.nodeName ?? []).length;
		const layoutByNode = buildLayoutIndex(layout, { cssProps, strings, decodeNotes });
	const elements = [];
	counts.documents++;
	counts.discovered += nodeNameCount; // full document size, even beyond limits

	// Pass 1: aggregate the visible text of each element from its #text
	// child nodes. DOMSnapshot only fills `textValue` in some cases; the
	// reliable channel is the child text nodes' `nodeValue` (protocol:
	// nodes are in tree order, text nodes are type 3 with nodeName '#text').
	// Whitespace-only text is dropped so layout indentation never churns.
	const textByParent = new Map();
	if (Array.isArray(nodes.nodeValue)) {
		for (let t = 0; t < nodeNameCount; t++) {
			const type = nodes.nodeType?.[t];
			if (type !== 3) continue;
			const parent = nodes.parentIndex?.[t];
			if (parent === undefined || parent === -1) continue;
			const value = resolve(strings, nodes.nodeValue?.[t], decodeNotes, t);
			if (typeof value !== 'string' || !value.trim()) continue;
			const existing = textByParent.get(parent);
			textByParent.set(parent, existing ? `${existing} ${value}` : value);
		}
	}

	const indexMotion = motion && outDocuments.length === 0;
	const ordinals = [];
	const nextChild = new Map();
	for (let i = 0; i < nodeNameCount; i++) {
			if (counts.elements >= limits.maxNodes) { limitHit = true; break; }
			const nodeName = resolve(strings, nodes.nodeName?.[i], decodeNotes, i) ?? '';
			const nodeType = nodes.nodeType?.[i] ?? (nodeName ? 1 : 0);
			const parentIndex = nodes.parentIndex?.[i];
			const rawAttributes = {};
			const attributeIndices = nodes.attributes?.[i];
			if (Array.isArray(attributeIndices)) {
				for (let p = 0; p + 1 < attributeIndices.length; p += 2) {
					const name = resolve(strings, attributeIndices[p], decodeNotes, i);
					const value = resolve(strings, attributeIndices[p + 1], decodeNotes, i);
					if (name !== null) rawAttributes[name] = value ?? '';
				}
			}
			const inputType = String(rawAttributes.type ?? '').toLowerCase();
			const sensitive = valueMustBeRedacted({ inputType, name: rawAttributes.name });
			const attributes = redactAttributes(rawAttributes, { inputType });
			const layoutEntry = layoutByNode.get(i);

			let activeMotion;
			if (indexMotion && nodeType === 1) {
				const ordinal = nextChild.get(parentIndex) ?? 0;
				nextChild.set(parentIndex, ordinal + 1);
				ordinals[i] = ordinal;
				const name = layoutEntry?.styles?.['animation-name'];
				if (name && name !== 'none') {
					const path = [];
					for (let n = i; ordinals[n] !== undefined; n = nodes.parentIndex[n]) path.push(ordinals[n]);
					const entry = motion.get(path.reverse().join('/'));
					if (entry && entry.tag === nodeName && entry.name === name) activeMotion = entry;
				}
			}
			const rawText = (nodeType === 3)
				? resolve(strings, nodes.nodeValue?.[i], decodeNotes, i) // text nodes carry their own text
				: (rareString(nodes.textValue, i, strings, decodeNotes) ?? textByParent.get(i) ?? null);
			const derivedText = (typeof rawText === 'string' && rawText.length > 0)
				? rawText.trim().split(/\s+/).join(' ')
				: rawText;
			elements.push(Object.freeze({
				nodeIndex: i,
				frameId,
				backendNodeId: nodes.backendNodeId?.[i] ?? null, // reference only, never a fingerprint key
				parentIndex: parentIndex === undefined || parentIndex === -1 ? null : parentIndex,
				nodeName,
				nodeType,
				attributes,
				nodeValue: cap(resolve(strings, nodes.nodeValue?.[i], decodeNotes, i)),
				textValue: cap(derivedText),
				inputValue: sensitive ? undefined : cap(rareString(nodes.inputValue, i, strings, decodeNotes)),
				inputChecked: rareBoolean(nodes.inputChecked, i),
				...(activeMotion ? { activeMotion } : {}),
				bounds: layoutEntry?.bounds ?? null,
				styles: layoutEntry?.styles ?? {},
			}));
			counts.elements++;
		}

		outDocuments.push(Object.freeze({
			frameId,
			documentURL: resolve(strings, document?.documentURL, decodeNotes, -1),
			title: resolve(strings, document?.title, decodeNotes, -1),
			elements: Object.freeze(elements),
		}));
	}

	counts.decodeNotes = decodeNotes.length;
	return {
		documents: Object.freeze(outDocuments),
		strings,
		nodeCount: counts.discovered,
		counts: Object.freeze(counts),
		decodeNotes: Object.freeze(decodeNotes),
		limitHit,
	};
}

// ---------------------------------------------------------------------------
// Decode helpers
// ---------------------------------------------------------------------------

function buildLayoutIndex(layout, { cssProps, strings, decodeNotes }) {
	const map = new Map();
	if (!layout || !Array.isArray(layout.nodeIndex)) return map;
	for (let i = 0; i < layout.nodeIndex.length; i++) {
		const domIndex = layout.nodeIndex[i];
		const styleIndices = Array.isArray(layout.styles?.[i]) ? layout.styles[i] : [];
		const styles = {};
		for (let prop = 0; prop < cssProps.length; prop++) {
			const stringIndex = styleIndices[prop];
			const value = stringIndex === undefined || stringIndex === null ? null : resolve(strings, stringIndex, decodeNotes, domIndex);
			if (value === 'none' && ['animation-name', 'transform'].includes(cssProps[prop])) continue;
			if (value !== null) styles[cssProps[prop]] = value;
		}
		const rect = layout.bounds?.[i];
		const bounds = Array.isArray(rect) && rect.length >= 4
			? Object.freeze({ x: rect[0], y: rect[1], width: rect[2], height: rect[3] })
			: null;
		map.set(domIndex, Object.freeze({ bounds, styles }));
	}
	return map;
}

/** RareStringData { index: nodeIndex[], value: StringIndex[] }. */
function rareString(rare, nodeIndex, strings, decodeNotes) {
	if (!rare || !Array.isArray(rare.index)) return null;
	const position = rare.index.indexOf(nodeIndex);
	if (position === -1) return null;
	return resolve(strings, rare.value?.[position], decodeNotes, nodeIndex);
}

/** RareBooleanData { index: nodeIndex[] }. */
function rareBoolean(rare, nodeIndex) {
	if (!rare || !Array.isArray(rare.index)) return null;
	return rare.index.includes(nodeIndex) ? true : null;
}

function resolve(strings, stringIndex, decodeNotes, nodeIndex) {
	if (stringIndex === undefined || stringIndex === null || stringIndex === -1) return null;
	if (stringIndex >= strings.length) {
		const note = `String-table index ${stringIndex} out of range (node ${nodeIndex}); field skipped.`;
		if (!decodeNotes.includes(note)) decodeNotes.push(note);
		return null;
	}
	const value = strings[stringIndex];
	return value === undefined ? null : value;
}

function estimateBytes(decoded) {
	try {
		return JSON.stringify({ documents: decoded.documents }).length;
	} catch (error) {
		logger.debug('snapshot byte estimate failed', { error: String(error?.message).slice(0, 120) });
		return decoded.counts.discovered * 512; // honest fallback upper bound
	}
}

function cap(value) {
	if (value === null || value === undefined) return null;
	const text = String(value);
	return text.length > 5000 ? text.slice(0, 5000) + '…' : text;
}

function makeResult(base, status, reason, code, extra = {}) {
	const snapshotId = newSnapshotId(base.runId, base.sequenceNumber);
	const record = createSnapshotRecord({
		...base,
		snapshotId,
		snapshotStatus: status,
		reason,
		code: code ?? null,
	});
	return Object.freeze({ ...record, ...extra, snapshotVersion: SNAPSHOT_VERSION, snapshotStatus: status });
}
