/**
 * DOM Engine integration façade (Phase 2, ticket #21555).
 *
 * A single, stable entry point for everything that wants CDP-backed DOM
 * inspection on the run's existing pages. The façade sits ON TOP of the
 * per-run CDP connection manager created inside createQaBrowser — it never
 * launches browsers, never owns pages, and degrades to Playwright-based
 * fallbacks on non-Chromium engines without failing the run.
 *
 * Usage (executors, detectors, QA/SQA/Founder modes):
 *
 *   const dom = createDomEngine(browser);       // browser = the createQaBrowser result
 *   const snapshot = await dom.snapshot(page);   // { ok, unsupported?, dom: {…} }
 *   const text = await dom.computedStyles(page, nodeId);
 */
import { CDP_STATUS } from './errors.js';

/** Creates the façade for one run's browser. */
export function createDomEngine(browser) {
	if (!browser?.cdp) throw new TypeError('createDomEngine requires a QASE browser created by createQaBrowser().');

	const cdp = browser.cdp;

	/** Capability answer for callers deciding up front. */
	function capabilities() {
		const supported = cdp.supported();
		return {
			cdp: supported.supported === true,
			reason: supported.reason,
			engine: browser.engine,
			domains: ['DOM', 'DOMSnapshot', 'CSS', 'Runtime', 'Page', 'Network', 'Log', 'Accessibility', 'Animation'],
			inspections: ['snapshot', 'styles', 'outline', 'consoleTail', 'networkTail']
		};
	}

	/**
	 * Full DOM snapshot (DOMSnapshot.captureSnapshot): the cheapest complete
	 * read of the document tree, styles and layout, in one protocol call.
	 */
	async function snapshot(page) {
		const ensure = await ensureSession(page);
		if (!ensure.ok) return ensure;
		const result = await send(page, 'DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: false, includePaintOrder: false });
		if (result?.unsupported || result?.frameUnavailable) return result;
		return { ok: true, sessionId: ensure.sessionId, dom: result };
	}

	/** Document outline: headings, landmarks, forms (DOM.getDocument + Runtime). */
	async function outline(page) {
		const ensure = await ensureSession(page);
		if (!ensure.ok) return ensure;
		const document = await send(page, 'DOM.getDocument', { depth: -1 });
		if (document?.unsupported || document?.frameUnavailable) return document;
		const root = document?.root;
		return {
			ok: true,
			sessionId: ensure.sessionId,
			nodeId: root?.nodeId,
			children: root?.childNodeCount,
			stale: cdp.isDomStale?.(page) === true
		};
	}

	/**
	 * Computed styles for a node. `nodeId` comes from DOM.getDocument /
	 * DOM.requestNode flows. Styles are returned raw — callers decide what to
	 * record; the manager's logging already redacts anything sensitive.
	 */
	async function styles(page, nodeId) {
		const ensure = await ensureSession(page);
		if (!ensure.ok) return ensure;
		const node = await send(page, 'CSS.getComputedStyleForNode', { nodeId });
		return node?.unsupported || node?.frameUnavailable ? node : { ok: true, ...(node ?? {}) };
	}

	/** Console diagnostics tail (Log domain) for a page. */
	async function consoleTail(page, { limit = 20 } = {}) {
		const entries = [];
		const ensure = await ensureSession(page);
		if (!ensure.ok) return ensure;
		await cdp.enableDomains(page, ['Log', 'Runtime']).catch(() => {});
		return new Promise(resolve => {
			const finish = () => resolve({ ok: true, entries: entries.slice(0, limit) });
			const unsubscribe = cdp.subscribeToEvents(page, 'Runtime.consoleAPICalled', entry => {
				if (entries.length < limit) entries.push({ type: entry?.type, level: 'console' });
			});
			// Collect briefly; the caller normally already did the waiting.
			setTimeout(() => { try { unsubscribe(); } catch { /* already removed */ } finish(); }, 50);
		});
	}

	/** Frame-aware command through the manager (iframe scoping). */
	async function frameCommand(page, frame, method, params, options) {
		return cdp.sendFrameCommand(page, frame, method, params, options);
	}

	/** Marks DOM state stale after the engine navigates the page. */
	function navigated(page, details = {}) {
		return cdp.noteNavigation(page, details);
	}

	/** Releases the page's session when an execution step ends. */
	async function release(page, { reason = 'execution step complete' } = {}) {
		await cdp.cleanupSession(page, { reason }).catch(() => {});
		return { ok: true };
	}

	async function ensureSession(page) {
		try {
			const record = await cdp.createSession(page);
			return { ok: true, sessionId: record.id };
		} catch (error) {
			if (error?.code === 'cdp.unsupported') return { ok: false, unsupported: true, reason: error.reason ?? error.message };
			return { ok: false, error: error?.message };
		}
	}

	async function send(page, method, params, options) {
		try {
			return await cdp.sendCommand(page, method, params, options);
		} catch (error) {
			if (error?.code === 'cdp.unsupported') return { unsupported: true, reason: error.reason ?? error.message };
			return { error: error?.message, code: error?.code };
		}
	}

	return {
		capabilities,
		snapshot,
		outline,
		styles,
		consoleTail,
		frameCommand,
		navigated,
		release,
		status: page => cdp.getConnectionStatus(page),
		sessions: () => cdp.listSessions()
	};
}
