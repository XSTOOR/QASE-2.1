/**
 * DOM Inspection Engine orchestration (Phase 3.5).
 *
 * Ties Phases 3.1–3.4 into one reusable, read-only inspection service:
 * settle → extract → classify → properties → filter → selectors +
 * validation → diagnostics → frames/shadow recursion → status computation →
 * storage. Persists structured inspection records associated with the
 * session's project + run via the records adapter, and emits run activities
 * (category 'dom'). Does NOT modify QA/SQA/Founder workflows — it is
 * additive, invoked only by its own entry point.
 *
 * Security boundary: a final redactAndValidate pass re-checks every stored
 * value (extraction already redacts; storage re-checks — belt and braces).
 * The engine never reads cookies/localStorage/auth headers at all.
 */
import { createOperationalLogger } from '../operationalLogger.js';
import { extractDomHierarchy, probeDocument } from './extract.js';
import { fingerprintInspectionRecords } from './inspectionFingerprint.js';
import { filterInventory } from './filter.js';
import { buildCssSelector, buildXPath, validateSelectors, selectorReliability } from './selectors.js';
import { recordSelectorStatuses, summarizeSelectorStatuses } from './selectorStatus.js';
import { identificationDiagnostics } from './diagnostics.js';
import { enumerateFrames, inspectFrame } from './frames.js';
import { inspectShadowDom, closedRootsNote } from './shadow.js';
import { inspectAfterSettle } from './settle.js';
import { computeStatus, skippedStatus } from './status.js';
import { createInspectionRecord, createInspectionSummary, newInspectionId, INSPECTION_VERSION } from './inspection.js';
import { redactAttributes, REDACTED, valueMustBeRedacted } from './properties.js';
import { persistInspection } from './records.js';
import { classifyElement } from './classify.js';
import { createDomContextService, MAIN_FRAME_ID, CONTEXT_STATUS } from './contextService.js';

const logger = createOperationalLogger({ component: 'dom-engine' });

const DEFAULT_LIMITS = Object.freeze({ maxNodes: 20000, maxDepth: 32, quietMs: 300, sample: null });

/**
 * @param {object} input
 *   { session, runStore, bridge, page, url, env, limits, signal }
 *   `bridge` is the QA engine browser layer; `page` is a bridge-opened page
 *   already navigated to `url`.
 */
export async function runDomInspection({ session, runStore, bridge, page, url, limits = {}, env = process.env, signal } = {}) {
	// Phase 03 (#22429): cooperative cancellation. The signal is checked
	// BETWEEN phases and inside the frame loop — each phase decides whether
	// its partial data survives (honest 'cancelled' status, never a silent
	// truncation). Aborting after the extraction phase keeps the records
	// collected so far.
	const aborted = () => Boolean(signal?.aborted);
	const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
	const startedAt = new Date();
	const projectId = session?.projectId;
	const runId = session?.id;
	if (!projectId || !runId) {
		throw Object.assign(new Error('DOM inspection needs a session with projectId and id.'), { code: 'DOM_INSPECTION_NO_SESSION' });
	}
	const events = [];
	const note = (kind, detail) => { events.push({ kind, detail, ts: new Date().toISOString() }); };

	// Phase 04 (#22498): the context registry — one service per execution,
	// seeded from the engine flow as page/frames/shadow roots are discovered.
	const contextService = createDomContextService({ pageUrl: url });
	const pageContextId = contextService.registerPage({ pageUrl: url });

	// Phase 03 (#22426): inspection lifecycle status — starts honest, ends honest.
	let lifecycle = 'initializing';
	note('initializing', `inspection for ${String(url).slice(0, 120)}`);
	// Phase 03 (#22426): document facts + browser context. Each is optional and
	// independently guarded: a probe failure is recorded, never fatal.
	const documentFacts = await probeDocument(page).then(facts => (note('document-probe', `readyState=${facts.readyState} doctype=${facts.doctype?.name ?? 'none'}`), facts)).catch(error => { note('document-probe-failed', String(error?.message ?? error).slice(0, 200)); return null; });
	const connectionInfo = bridge?.connectionInfo?.() ?? null;
	let viewport = null;
	try { viewport = page?.viewportSize?.() ? { width: page.viewportSize().width, height: page.viewportSize().height } : null; } catch { viewport = null; }

	let criticalFailure;
	let cancelled = false;
	let extraction;
	lifecycle = 'in-progress';
	try {
		// 1. Dynamic settle + extraction (bounded, honest about churn).
		const { records, dynamic, counts, stopped } = await inspectAfterSettle(page, { quietMs: effectiveLimits.quietMs, extractor: (p, options) => extractDomHierarchy(p, { ...options, maxDepth: effectiveLimits.maxDepth, limit: effectiveLimits.maxNodes }) });
		extraction = { records, dynamic, counts, stopped };
		note('settled', `settled=${dynamic.settled} mutations=${dynamic.mutations} reinspected=${dynamic.reinspected}`);
	} catch (error) {
		criticalFailure = `The page could not be inspected: ${error.message}`;
		note('extraction-failed', criticalFailure);
	}
	// #22429: cancellation checkpoint — after extraction, before frames/shadow.
	if (aborted()) { cancelled = true; note('cancelled', 'inspection cancelled after the extraction phase; partial records are preserved'); }

	// 2. Frames + shadow recursion (each failure is honest, never fatal unless main extraction died).
	const frameResults = { iframes: [], skipped: [], records: [] };
	const shadowResults = { shadowTrees: [], failed: false, closedRoots: [] };
	// Phase 04 (#22500): dynamic frame lifecycle — listeners scoped to THIS
	// inspection execution (removed in the finally below; never attached twice
	// because they live in the execution's own scope). frameattached during the
	// frame pass registers a context honestly (the frame's own content appears
	// only if enumerated before the pass ended — a mid-pass arrival is recorded
	// as a note, not fabricated content); framedetached marks the context
	// detached with a reason, no throw, inspection continues.
	const frameLifecycleEvents = [];
	const dynamicFrameHandlers = page ? attachFrameLifecycleTracking(page, contextService, pageContextId, frameLifecycleEvents, note) : null;
	// Phase 04 (#22500, review WARN #1): the handlers are attached BEFORE the
	// criticalFailure/cancellation guard, so detach() must run on EVERY exit
	// path — the finally below covers early failure and cancellation too, not
	// only the frame-loop success path.
	try {
		if (!criticalFailure && !cancelled && page) {
			try {
				const frames = await enumerateFrames(page);
			frameResults.skipped = frames.skipped;
			frameResults.iframes = frames.iframes;
			// Phase 04 (#22498/#22500): register a context per enumerated frame,
			// nested frames under their parent FRAME context (the real frame tree,
			// not the light-DOM parent of the <iframe> element); restricted frames
			// get their honest status here. Sandbox + origin + structured
			// attributes travel on the context (#22500).
			for (const entry of frames.iframes) {
				const parentContextId = entry.parentFrameId
					? (frames.iframes.find(candidate => candidate.frameId === entry.parentFrameId)?.frameContextId ?? pageContextId)
					: pageContextId;
				entry.parentContextId = parentContextId;
				entry.frameContextId = contextService.registerFrame({
					frameId: entry.frameId,
					parentContextId,
					frameUrl: entry.frameUrl,
					frameName: entry.frameAttributes?.name ?? entry.frameElementRecord?.attributes?.name ?? null,
					attributes: {
						...(entry.frameAttributes ?? {}),
						originClassification: entry.originClassification,
						sandboxed: entry.sandboxed ? true : undefined,
						depth: entry.depth,
					},
				});
				if (entry.sandboxed) {
					contextService.markRestricted(entry.frameContextId, `Sandboxed iframe (sandbox="${String(entry.frameAttributes?.sandbox).slice(0, 80)}") — content restrictions honored, never bypassed.`);
				}
			}
			for (const skipped of frames.skipped) {
				// Unreachable frames (cross-origin/not loaded) still get a context
				// entry so the tree shows the coverage gap honestly — nested under
				// their parent frame's context when known (#22500).
				const frameElementId = skipped.frameElementId ?? skipped.url ?? 'frame';
				const parentContextId = skipped.parentFrameId
					? (frames.iframes.find(candidate => candidate.frameId === skipped.parentFrameId)?.frameContextId ?? pageContextId)
					: pageContextId;
				const restrictedId = contextService.registerFrame({
					frameId: `unreachable:${frameElementId}`,
					parentContextId,
					frameUrl: skipped.url ?? null,
					attributes: {
						...(skipped.frameAttributes ?? {}),
						originClassification: skipped.originClassification,
						sandboxed: skipped.sandboxed ? true : undefined,
					},
				});
				contextService.markRestricted(restrictedId, skipped.reason, { status: CONTEXT_STATUS.RESTRICTED });
			}
			for (const entry of frames.iframes) {
				// #22429: cancellation checkpoint inside the frame loop — stop
				// scheduling NEW frame inspections; already-collected frames stay.
				// Every remaining frame gets its own honest skip entry.
				if (aborted()) {
					cancelled = true;
					for (const remaining of frames.iframes.slice(frames.iframes.indexOf(entry))) {
						frameResults.skipped.push({ kind: 'frame-inspection-cancelled', reason: `Inspection was cancelled before frame ${remaining.frameUrl} was inspected.`, frameElementId: remaining.frameElementRecord?.elementId, url: remaining.frameUrl });
						if (remaining.frameContextId) contextService.setStatus(remaining.frameContextId, CONTEXT_STATUS.CANCELLED);
					}
					break;
				}
				// Phase 04 (#22498): enumerateFrames maps element→frame directly;
				// the previous URL `.find()` re-resolution broke the same-URL
				// iframe dedup (two same-URL frames → first frame inspected twice).
				const frame = entry.frame;
				if (frame) {
					if (entry.frameContextId) contextService.setStatus(entry.frameContextId, CONTEXT_STATUS.IN_PROGRESS);
					const records = await inspectFrame(frame, { frameId: entry.frameId }).catch(error => {
						frameResults.skipped.push({ kind: 'frame-inspection-failed', reason: `Frame ${entry.frameUrl} could not be inspected: ${String(error?.message).slice(0, 120)}`, frameElementId: entry.frameElementRecord?.elementId, url: entry.frameUrl });
						if (entry.frameContextId) contextService.setStatus(entry.frameContextId, CONTEXT_STATUS.FAILED, { error: String(error?.message ?? error).slice(0, 200) });
						return [];
					});
					if (entry.frameContextId) {
						contextService.setElementCount(entry.frameContextId, records.length);
						contextService.completeContext(entry.frameContextId, { elementCount: records.length, partial: false });
					}
					// Phase 04 (#22498): stamp the frame context on every record so
					// assembly can resolve contextId without re-lookup.
					for (const record of records) record.frameContextId = entry.frameContextId ?? null;
					frameResults.records.push(...records);
				}
			}
			note('frames', `${frameResults.iframes.length} inspected, ${frameResults.skipped.length} skipped${frameLifecycleEvents.length ? `, ${frameLifecycleEvents.length} lifecycle event(s)` : ''}`);
		} catch (error) {
			frameResults.skipped.push({ kind: 'frame-enumeration-failed', reason: String(error?.message).slice(0, 200) });
		}
		try {
			const shadow = await inspectShadowDom(page);
			shadowResults.shadowTrees = shadow.shadowTrees;
			shadowResults.closedRoots = shadow.closedRoots ?? [];
			shadowResults.failed = Boolean(shadow.failed);
			// Phase 04 (#22498): register a context per open shadow tree under the
			// page context (host-scoped; nested roots are ticket C's scope).
			for (const tree of shadow.shadowTrees) {
				tree.shadowContextId = contextService.registerShadow({
					hostId: tree.hostId,
					hostSelector: tree.hostSelector,
					parentContextId: pageContextId,
				});
			}
			// Closed roots become restricted/unsupported context entries — the gap
			// is visible in the tree, and the boundary is never bypassed.
			for (const closed of shadowResults.closedRoots) {
				const closedId = contextService.registerShadow({ hostId: closed.hostId, hostSelector: closed.hostSelector, parentContextId: pageContextId });
				contextService.markUnsupported(closedId, closed.reason ?? 'Closed shadow root.');
			}
			note('shadow', `${shadow.shadowTrees.length} open shadow trees, ${shadowResults.closedRoots.length} closed roots reported`);
		} catch (error) {
			shadowResults.failed = true;
		}
		} // end if (!criticalFailure && !cancelled && page)
	} finally {
		// Phase 04 (#22500, review WARN #1): dynamic frame tracking ends with
		// the frame phase — the listeners are removed on EVERY exit path
		// (success, frame-loop error, critical failure, cancellation). No
		// duplicate listeners, no leaks on the early-failure path either.
		if (dynamicFrameHandlers) dynamicFrameHandlers.detach();
	}
	frameResults.dynamic = frameLifecycleEvents;

	// 3. Inventory filter + selectors + validation + diagnostics.
	const inventory = criticalFailure ? null : filterInventory(extraction.records);
	// 3a. Selector generation happens BEFORE validation so the counts reflect
	// the selectors actually stored on the records. Without this step the
	// validation pass had nothing to count (records carry no cssSelector from
	// extraction) and every element was left "unvalidated" — a real gap that
	// hid ambiguous/duplicate-selector diagnostics.
	// Phase 03 (#22427): engine-level selector context, hoisted so the
	// fingerprint pass and element assembly share the same duplicate-id and
	// sibling knowledge (assembly previously rebuilt from empty sets).
	const engineDuplicateIds = new Set();
	const engineSiblingCounts = new Map();
	if (!criticalFailure && inventory) {
		const duplicateIds = engineDuplicateIds;
		const idOwners = new Map();
		for (const record of inventory.inventory) {
			const id = record.attributes?.id;
			if (!id) continue;
			const owners = idOwners.get(id) ?? [];
			owners.push(record.elementId);
			idOwners.set(id, owners);
		}
		for (const [id, owners] of idOwners) if (owners.length > 1) duplicateIds.add(id);
		// Phase 03 (#22427): POPULATE sibling counts from the extracted tree —
		// this map was previously declared empty, so the :nth-of-type branch in
		// selectors.js buildPath could never fire and similar siblings got
		// identical structural paths.
		const byId = new Map(extraction.records.map(r => [r.elementId, r]));
		const siblingCounts = engineSiblingCounts;
		for (const record of extraction.records) {
			if (!record.parentElementId) continue;
			const parent = byId.get(record.parentElementId);
			if (!parent) continue;
			const sameTag = (parent.childElementIds ?? []).map(id => byId.get(id)).filter(r => r && r.tagName === record.tagName);
			const index = sameTag.findIndex(r => r.elementId === record.elementId);
			if (index >= 0) siblingCounts.set(record.elementId, { index, sameTag: sameTag.length, total: (parent.childElementIds ?? []).length });
		}
		for (const record of inventory.inventory) {
			const css = buildCssSelector(record, { duplicateIds, siblingCounts });
			record.cssSelector = css.selector;
			record.cssStrategy = css.strategy; // #22428: strategy follows the selector into assembly
			record.xpathSelector = buildXPath(record, { duplicateIds, siblingCounts })?.selector ?? '';
		}
	}
	const validation = criticalFailure ? new Map() : await validateSelectors(page, inventory?.inventory ?? [], { sample: effectiveLimits.sample }).catch(() => new Map());
	const diagnostics = criticalFailure ? [] : identificationDiagnostics(extraction.records, validation);

	// 4b. Inventory counts belong to the summary, not to traversal honesty.
	if (!criticalFailure && inventory) {
		note('inventory', `fullTree=${inventory.fullTreeCount} inventory=${inventory.inventoryCount} excluded=${inventory.excluded} (${JSON.stringify(inventory.reasons)})`);
	}
	const failures = [];
	if (shadowResults?.failed) failures.push({ reason: 'Shadow DOM inspection could not run (the page context was unavailable).' });
	if (extraction && !extraction.dynamic?.settled) frameResults.skipped.push({ kind: 'dynamic-churn', reason: extraction.dynamic?.settleReason ?? 'The DOM kept changing during inspection.' });
	// 4c. Status computation: honest aggregation of everything above.
	// #22429: cancellation overrides — a cancelled run with partial data is
	// 'cancelled', never 'completed'.
	const status = cancelled
		? { inspectionStatus: 'cancelled', reasons: ['Inspection was cancelled; the reported records are the partial set collected before cancellation.'] }
		: criticalFailure
			? computeStatus({ counts: { discovered: 0, inspected: 0, uninspected: 0 }, criticalFailure })
			: computeStatus({ counts: extraction.counts ?? { discovered: extraction.records.length, inspected: extraction.records.length, uninspected: 0 }, skipped: frameResults.skipped, failures });

	// 5. Assemble + persist the structured record set.
	const inspectionId = newInspectionId(runId, seqOf(session));
	const inventoryRecords = criticalFailure ? [] : inventory.inventory;
	// Shadow-DOM records join the element set (they are real visible elements,
	// linked to their host) — with a host lookup by selector so linkage survives.
	const shadowRecords = criticalFailure ? [] : flattenShadowRecords(shadowResults.shadowTrees, extraction.records, pageContextId);
	// Phase 04 (#22498): every shadow record's elementCount lands on its shadow
	// context so the tree's counts match the record set; shadow contexts resolve
	// (completed; failed trees resolve failed — inspectShadowDom reports failures
	// at the whole-call level, which sets shadowResults.failed instead).
	for (const tree of shadowResults.shadowTrees) {
		if (tree.shadowContextId) {
			contextService.setElementCount(tree.shadowContextId, tree.records.length);
			contextService.completeContext(tree.shadowContextId, { elementCount: tree.records.length, partial: false });
		}
	}
	if (shadowResults.failed) contextService.setStatus(pageContextId, CONTEXT_STATUS.PARTIALLY_COMPLETED, { note: 'shadow inspection reported a failure' });
	contextService.setElementCount(pageContextId, inventoryRecords.length);
	contextService.completeContext(pageContextId, {
		elementCount: inventoryRecords.length,
		partial: Boolean(frameResults.skipped.length || shadowResults.failed || cancelled),
	});
	// Phase 03 (#22427): fingerprints over the whole record set (main + shadow),
	// with collision detection — computed ONCE here and reused by assembly.
	const fingerprintResult = criticalFailure ? null : fingerprintInspectionRecords([...inventoryRecords, ...shadowRecords]);
	if (fingerprintResult?.collisions.length) note('fingerprint-collisions', `${fingerprintResult.collisions.length} fingerprint(s) not unique: ${fingerprintResult.collisions.map(c => `${c.count}×`).join(', ')}`);
	const elementRecords = [...inventoryRecords, ...shadowRecords].map((record, index) => assembleElementRecord({
		record, projectId, runId, pageUrl: url, frameId: record.frameId ?? MAIN_FRAME_ID, inspectionId, seq: index + 1, validation,
		// Phase 03 (#22427): engine-level context — duplicate ids AND sibling
		// counts — so assembly no longer rebuilds selectors from empty sets
		// (previously the engine's duplicate-id-aware computation was discarded).
		duplicateIds: engineDuplicateIds, siblingCounts: engineSiblingCounts,
		fingerprint: fingerprintResult?.fingerprints?.get(record.elementId) ?? null,
		// Phase 04 (#22498): context tree membership — frame records point at
		// their frame context; main-doc records at the page context; shadow
		// records at their shadow context.
		contextId: record.frameContextId ?? record.shadowContextId ?? pageContextId,
	}));
	const summary = criticalFailure ? null : createInspectionSummary({
		projectId, runId, pageUrl: url, frameId: MAIN_FRAME_ID, inspectionId,
		inspectionStatus: status.inspectionStatus,
		timestamp: startedAt.toISOString(),
		elementCount: elementRecords.length,
		counts: countByStatus(elementRecords),
	});

	// Security boundary: the final re-check before storage.
	// Phase 03 (#22429): frame records are enriched BEFORE redaction — each
	// frame element record carries a cssSelector (frame-local context, no
	// duplicate-id knowledge across documents) so consumers can address
	// elements inside frames, and the frames section carries per-frame counts.
	const enrichedFrameRecords = frameResults.records.map(record => ({
		...record,
		// Phase 04 (#22498): frame records carry their context id and the page
		// context as parent (the frame element itself lives in the main doc).
		contextId: record.frameContextId ?? pageContextId,
		parentContextId: pageContextId,
		cssSelector: record.cssSelector ?? buildCssSelector(record, { duplicateIds: new Set(), siblingCounts: new Map() }).selector,
	}));
	const redaction = redactAndValidate({ elementRecords, frameRecords: enrichedFrameRecords });
	const payload = {
		inspectionVersion: INSPECTION_VERSION,
		inspectionId,
		pageUrl: url,
		// Phase 03 (#22426): document facts re-read from the live page. `url` is
		// the caller's request URL; document.url is where the page actually
		// ended up (post-redirect).
		document: documentFacts,
		// Phase 03 (#22426): inspection metadata contract — browser context via
		// the Phase 02 connection result, viewport, identifiers, lifecycle.
		metadata: {
			inspectionId,
			projectId,
			runId,
			executionId: connectionInfo?.executionId ?? null,
			testRunId: connectionInfo?.testRunId ?? session?.id ?? null,
			browserName: connectionInfo?.browserName ?? null,
			browserVersion: connectionInfo?.browserVersion ?? null,
			browserEngine: connectionInfo?.browserEngine ?? null,
			viewport,
			lifecycle,
			startedAt: startedAt.toISOString(),
			completedAt: new Date().toISOString()
		},
		startedAt: startedAt.toISOString(),
		finishedAt: new Date().toISOString(),
		status,
		summary,
		elements: redaction.elementRecords,
		frames: {
			inspected: frameResults.iframes.map(entry => ({ frameId: entry.frameId, frameUrl: entry.frameUrl, elementCount: frameResults.records.filter(r => r.frameId === entry.frameId).length, contextId: entry.frameContextId ?? null, parentContextId: entry.parentContextId ?? pageContextId, originClassification: entry.originClassification ?? 'unknown', sandboxed: entry.sandboxed === true, depth: entry.depth ?? 0, frameAttributes: entry.frameAttributes ?? {} })),
			// Phase 04 (#22500): frame lifecycle events observed during the
			// execution (attach/detach with timestamps and context ids).
			dynamic: frameResults.dynamic ?? [],
			skipped: frameResults.skipped,
			elements: redaction.frameRecords,
		},
		shadow: {
			trees: shadowResults.shadowTrees.map(tree => ({ hostSelector: tree.hostSelector, hostId: tree.hostId, elementCount: tree.records.length, contextId: tree.shadowContextId ?? null })),
			// Phase 03 (#22429): closed shadow roots are REPORTED as
			// inaccessible (heuristic detection in shadow.js) — never hidden,
			// never bypassed.
			closedRoots: shadowResults.closedRoots,
			closedRootsNote: closedRootsNote(),
		},
		// Phase 03 (#22427): fingerprint collisions are reported, never hidden —
		// a collision means the identity properties were too weak to tell two
		// elements apart, which consumers must know before correlating.
		fingerprintCollisions: fingerprintResult ? { stats: fingerprintResult.stats, collisions: fingerprintResult.collisions } : null,
		// Phase 03 (#22428): selector validation statuses per the six-status
		// vocabulary, aggregated over the record set (honest counts — records
		// without validation carry not-verified).
		selectorStatusSummary: summarizeSelectorStatuses(elementRecords),
		// Phase 04 (#22498): the full context tree + generation, the durable
		// record of which contexts were inspected, restricted, or failed.
		contexts: { tree: contextService.tree(), counts: contextService.counts(), generation: contextService.generation },
		diagnostics,
		dynamic: extraction?.dynamic ?? null,
		events,
	};

	let persisted = null;
	if (runStore) {
		try {
			persisted = await persistInspection({ session, runStore, payload });
			runStore.addActivity?.(session, { category: 'dom', action: 'inspect', title: `DOM inspection ${status.inspectionStatus}`, detail: `${elementRecords.length} elements inspected on ${String(url).slice(0, 80)}; ${status.reasons.length} reason(s).`, data: { inspectionId, status: status.inspectionStatus } });
		} catch (error) {
			criticalFailure = `The inspection result could not be persisted: ${String(error?.message).slice(0, 200)}`;
			status.inspectionStatus = 'failed';
			status.reasons = [criticalFailure];
			payload.metadata.lifecycle = 'failed';
			note('persist-failed', criticalFailure);
		}
		// Phase 11 Stage 4 (#23993): a NEW persisted inspection flags prior
		// AI-generated DOM mappings for THIS page as stale when their element
		// fingerprints differ from the fresh inspection's. Advisory only —
		// never deletes or blocks anything (the Phase 11 never-auto-delete
		// rule). Best-effort + bounded: a repository failure is noted and
		// swallowed, the inspection result is unaffected.
		if (!criticalFailure && fingerprintResult?.fingerprints?.size) {
			try {
				const aiRepo = typeof runStore.aiTestGeneration === 'function' ? runStore.aiTestGeneration() : null;
				if (aiRepo?.markDomMappingsStale) {
					// One entry per distinct element fingerprint — the repository
					// flips mappings whose page matches and whose own fingerprint
					// differs; bounded to 100 entries like the repo contract.
					const seen = new Set();
					const changes = [];
					for (const { fingerprint } of fingerprintResult.fingerprints.values()) {
						if (!fingerprint || seen.has(fingerprint)) continue;
						seen.add(fingerprint);
						changes.push({ pageUrl: url, fingerprint });
						if (changes.length >= 100) break;
					}
					if (changes.length) {
						const flagged = await aiRepo.markDomMappingsStale({ changes });
						if (Number(flagged) > 0) {
							note('stale-dom-mappings', `${flagged} prior AI-generated DOM mapping(s) flagged stale (source changed)`);
						}
					}
				}
			} catch (error) {
				note('stale-dom-mappings-failed', String(error?.message ?? error).slice(0, 200));
			}
		}
	}
	// Phase 03 (#22426): the lifecycle ends wherever the work actually ended.
	if (payload.metadata.lifecycle === 'in-progress') payload.metadata.lifecycle = criticalFailure ? 'failed' : status.inspectionStatus;

	return { ...payload, persisted, criticalFailure };
}

function inventoryCountsOf(inventory) {
	return { discovered: inventory?.fullTreeCount ?? 0, inspected: inventory?.inventoryCount ?? 0, uninspected: (inventory?.fullTreeCount ?? 0) - (inventory?.inventoryCount ?? 0) };
}

function countByStatus(records) {
	const counts = {};
	for (const record of records) counts[record.inspectionStatus] = (counts[record.inspectionStatus] || 0) + 1;
	return counts;
}

/**
 * Shadow-DOM records join the inventory element set, with host linkage by
 * selector: the shadow script reports the host's css selector, which we
 * resolve back to the in-inspection element id via the extracted records.
 * Closed roots are never present (their content is invisible by design).
 */
function flattenShadowRecords(shadowTrees, extractedRecords, pageContextId = null) {
	const bySelector = new Map();
	for (const record of extractedRecords) {
		const selector = record.attributes?.id ? `#${record.attributes.id}` : null;
		if (selector && !bySelector.has(selector)) bySelector.set(selector, record);
	}
	const out = [];
	for (const tree of shadowTrees) {
		const host = bySelector.get(tree.hostSelector) ?? null;
		for (const record of tree.records) {
			out.push({
				...record,
				elementType: classifyElement({ tagName: record.tagName, role: record.attributes?.role, attributes: record.attributes }),
				elementId: `${tree.hostId}:${record.elementId}`,
				shadowHostElementId: host ? host.elementId : null,
				shadowHostSelector: tree.hostSelector,
				// Phase 04 (#22498): the shadow context id + the page context as
				// parent so the record joins the context tree (the tree itself
				// parents shadow contexts under the page context).
				shadowContextId: tree.shadowContextId ?? null,
				// Phase 04 (#22498): shadow records' parent context is the page
				// context (the tree parents shadow contexts under the page).
				parentContextId: pageContextId,
				frameId: MAIN_FRAME_ID,
				// Shadow content is never validated by the light-DOM selector pass;
				// the in-tree selector is what we saw at collection time.
				cssSelector: `${tree.hostSelector} >>> ${record.elementId}`,
				visibilityState: 'visible',
				interactionState: {},
			});
		}
	}
	return out;
}

function seqOf(session) {
	// One inspection id per run, sequenced by the run's existing inspection count.
	const prior = Array.isArray(session.domInspections) ? session.domInspections.length : 0;
	return prior + 1;
}

function assembleElementRecord({ record, projectId, runId, pageUrl, frameId, inspectionId, seq, validation, duplicateIds = new Set(), siblingCounts = new Map(), fingerprint = null, contextId = null }) {
	// Phase 03 (#22427): reuse the ENGINE-level selector when present (it was
	// computed with full duplicate-id + sibling context); fall back to a
	// context-aware rebuild only when the engine pass did not run (e.g. shadow
	// records assembled out-of-band) — never from empty sets silently.
	const css = record.cssSelector
		? { selector: record.cssSelector, strategy: record.cssStrategy ?? 'engine' }
		: buildCssSelector(record, { duplicateIds, siblingCounts });
	const xpath = buildXPath(record, { duplicateIds, siblingCounts });
	const reliability = selectorReliability(record, validation.get(record.elementId), css.strategy);
	// Phase 03 (#22428): six-status vocabulary from the validation counts,
	// consuming BOTH the CSS and the previously-discarded XPath counts.
	const selectorStatuses = recordSelectorStatuses({ ...record, cssSelector: record.cssSelector ?? css.selector, xpathSelector: xpath?.selector ?? record.xpathSelector ?? '' }, validation, css.strategy);
	return createInspectionRecord({
		projectId, runId, pageUrl, frameId,
		// Phase 04 (#22498): context tree membership (additive; the engine always
		// passes the page context for main-doc records and the frame/shadow
		// context for those contexts' records).
		contextId: contextId ?? MAIN_FRAME_ID,
		parentContextId: record.parentContextId ?? null,
		inspectionId,
		elementId: record.elementId,
		fingerprint: fingerprint?.fingerprint ?? null,
		fingerprintConfidence: fingerprint?.confidence ?? null,
		parentElementId: record.parentElementId ?? null,
		tagName: record.tagName,
		elementType: record.elementType,
		attributes: record.attributes ?? {},
		text: String(record.text ?? ''),
		cssSelector: reliability.score === 'low' && reliability.reason === 'invalid' ? '' : (record.cssSelector ?? css.selector),
		xpathSelector: xpath?.selector ?? '',
		rect: record.rect ?? {},
		visibilityState: record.visibilityState ?? 'visible',
		interactionState: record.interactionState ?? {},
		selectorReliability: { ...reliability, strategy: css.strategy },
		selectorStatuses,
		inspectionStatus: 'completed',
		timestamp: new Date().toISOString(),
		_depth: record.depth,
		_accessibleName: record.accessibleName,
		value: record.value, // sensitive values are re-scrubbed by redactAndValidate below
		...(record.shadowHostElementId !== undefined ? { shadowHostElementId: record.shadowHostElementId } : {}),
		...(record.shadowHostSelector ? { shadowHostSelector: record.shadowHostSelector } : {}),
		...(record.frameId && record.frameId !== MAIN_FRAME_ID ? { frameId: record.frameId } : {}),
		...(record.frameContextId ? { frameContextId: record.frameContextId } : {}),
		...(record.shadowContextId ? { shadowContextId: record.shadowContextId } : {}),
		// Req 3/5 extras: child references and the visibility distinctions.
		...(record.childElementIds ? { childElementIds: record.childElementIds } : {}),
		// Phase 08 A (#22634): carry the real <option> inventory through to
		// the functional layer so selects are filled with a REAL option value.
		...(record.childOptions ? { childOptions: record.childOptions } : {}),
		...(record.inViewport ? { inViewport: record.inViewport } : {}),
		...(record.covered ? { covered: true } : {}),
	});
}

/**
 * Storage-boundary redaction re-check: no password/token/credential-shaped
 * value may appear in any record (string, attribute, or field) that is
 * persisted. Extraction already redacts; this is the second gate.
 */
export function redactAndValidate({ elementRecords = [], frameRecords = [] } = {}) {
	const scrub = records => records.map(record => {
		const attributes = redactAttributes(record.attributes ?? {});
		const sensitive = valueMustBeRedacted({ inputType: record.inputType, name: attributes.name });
		const scrubbed = { ...record, attributes, value: sensitive ? undefined : record.value, text: sensitive ? '' : record.text };
		// The accessible name is value-derived for unlabeled inputs: scrub it too.
		if (sensitive && '_accessibleName' in scrubbed) scrubbed._accessibleName = '';
		if (sensitive && scrubbed.aria?.label) scrubbed.aria = { ...scrubbed.aria, label: '' };
		return scrubbed;
	});
	return { elementRecords: scrub(elementRecords), frameRecords: scrub(frameRecords) };
}

/**
 * Phase 04 (#22500): dynamic frame lifecycle tracking scoped to ONE inspection
 * execution. frameattached registers a fresh frame context (honest — its
 * content is only present if enumerated before the pass ends); framedetached
 * marks the context detached with a reason. No throw, no bypass, and the
 * handlers are removed by the caller when the frame phase ends.
 */
function attachFrameLifecycleTracking(page, contextService, pageContextId, events, note) {
	const onAttached = frame => {
		try {
			const frameId = frame?.name?.() ?? frame?.url?.() ?? `dynamic-${events.length}`;
			const contextId = contextService.registerFrame({
				frameId: `attached:${frameId}`,
				parentContextId: pageContextId,
				frameUrl: frame?.url?.() ?? null,
			});
			events.push({ kind: 'frameattached', frameId, contextId, url: frame?.url?.() ?? null, ts: Date.now() });
			note('frame-attached', `frame attached: ${String(frame?.url?.() ?? frameId).slice(0, 100)}`);
		} catch { /* lifecycle tracking must never break inspection */ }
	};
	const onDetached = frame => {
		try {
			const frameId = frame?.name?.() ?? frame?.url?.() ?? 'frame';
			const context = contextService.getByFrameId(`attached:${frameId}`) ?? contextService.getByFrameId(frameId);
			events.push({ kind: 'framedetached', frameId, contextId: context?.contextId ?? null, url: frame?.url?.() ?? null, ts: Date.now() });
			if (context) contextService.removeContext(context.contextId, { reason: 'Frame detached during inspection.' });
			note('frame-detached', `frame detached: ${String(frame?.url?.() ?? frameId).slice(0, 100)}`);
		} catch { /* lifecycle tracking must never break inspection */ }
	};
	try {
		page.on('frameattached', onAttached);
		page.on('framedetached', onDetached);
	} catch { return null; }
	return {
		detach() {
			try {
				page.off('frameattached', onAttached);
				page.off('framedetached', onDetached);
			} catch { /* page already gone */ }
		},
	};
}
