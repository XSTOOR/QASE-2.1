/**
 * Evidence collection (Phase 7.4, Requirement 13).
 *
 * Screenshot + DOM evidence on FAILURES and unexpected results ONLY —
 * successful steps collect nothing. Sensitive values are scrubbed from DOM
 * evidence; input evidence is element-scoped, never full-page captures of
 * password fields.
 */
import { redactAttributes, valueMustBeRedacted } from '../dom/properties.js';

/**
 * collectEvidence({ scenario, execution, verdict, page, bridge, session,
 * artifactStore, snapshotMonitor }) → { evidenceIds, record } or null when
 * the step passed. Never throws into the run loop: an evidence failure is
 * recorded, never fatal.
 */
export async function collectEvidence({ scenario, execution, verdict, page, bridge, session, artifactStore = null, snapshotMonitor = null } = {}) {
	const failed = verdict?.status === 'failed' || verdict?.status === 'inconclusive' && execution?.observableChanged === false && scenario?.expected != null;
	if (verdict?.status !== 'failed' && !failed) return null;
	const record = {
		collectedAt: new Date().toISOString(),
		testCaseId: scenario?.testCaseId ?? null,
		testStepId: scenario?.scenarioId ?? null,
		elementId: scenario?.elementId ?? null,
		elementType: scenario?.elementType ?? null,
		interactionType: scenario?.interactionType ?? execution?.verb ?? null,
		expected: scenario?.expected ?? null,
		actual: verdict?.actual ?? null,
		status: verdict?.status ?? null,
		dom: null,
		consoleErrors: [],
		networkFailures: [],
		pageUrl: null,
		viewport: null,
		screenshotArtifactId: null,
		snapshotReferences: [],
	};
		// Errors during the interaction window (page-independent).
		const logEvents = execution?.logEvents ?? [];
		record.consoleErrors = logEvents.filter(e => e?.type === 'pageerror' || (e?.type === 'console' && /error/i.test(String(e?.level ?? '')))).map(e => String(e?.message ?? e?.text ?? '').slice(0, 200)).slice(0, 10);
		record.networkFailures = logEvents.filter(e => e?.type === 'requestfailed' || (e?.type === 'response' && e?.status >= 500)).map(e => `${e?.method ?? ''} ${e?.url ?? ''}`.trim().slice(0, 200)).slice(0, 10);
		try {
			if (page && !page.isClosed?.()) {
			record.pageUrl = page.url?.() ?? scenario?.pageUrl ?? null;
			record.viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => null);
			// Element-scoped DOM evidence, redacted.
			if (scenario?.cssSelector) {
				record.dom = await page.evaluate(selector => {
					const el = document.querySelector(selector);
					if (!el) return { found: false, selector };
					const rect = el.getBoundingClientRect();
					return {
						found: true,
						selector,
						tagName: el.tagName.toLowerCase(),
						role: el.getAttribute('role') || null,
						accessibleName: (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
						rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
						visible: rect.width > 0 && rect.height > 0,
						disabled: el.disabled === true,
						state: el.getAttribute('aria-expanded') !== null ? { expanded: el.getAttribute('aria-expanded') === 'true' } : null,
					};
				}, scenario.cssSelector).catch(error => ({ found: false, selector: scenario.cssSelector, error: String(error?.message ?? error).slice(0, 120) }));
			}
				// Element screenshot only — never a full-page capture of a
				// sensitive input region.
				const sensitiveInput = scenario?.inputType === 'password' || scenario?.elementType === 'password-input';
				if (!sensitiveInput && artifactStore && typeof artifactStore.save === 'function') {
					try {
						const locator = page.locator(scenario.cssSelector).first();
						const buffer = await locator.screenshot({ timeout: 2000 });
						if (buffer) {
							// REAL contract: save(session, { type, fileName, bytes, label }).
							// The returned meta carries `artifactId` (NOT `.id`).
							const saved = await artifactStore.save(session, { type: 'screenshot', fileName: `functional-failure-${scenario?.elementId ?? 'element'}.png`, bytes: buffer, label: `failure-${scenario?.elementId ?? 'element'}` });
							record.screenshotArtifactId = saved?.artifactId ?? null;
						}
					} catch { /* screenshot is best-effort; its absence is honest */ }
				}
		}
		// Phase 4 snapshot references when the monitor is attached.
		if (snapshotMonitor?.lastPair) {
			record.snapshotReferences = [snapshotMonitor.lastPair].flat().filter(Boolean).map(s => s?.snapshotId ?? null).filter(Boolean);
		}
	} catch (error) {
		record.collectionError = String(error?.message ?? error).slice(0, 200);
	}
	return { record };
}

/** Redacts DOM attribute maps in an evidence record (storage boundary). */
export function redactEvidenceRecord(record) {
	if (!record?.dom?.attributes) return record;
	const redacted = redactAttributes(record.dom.attributes, { inputType: record.dom.inputType ?? record.inputType });
	// Password-shaped names must never keep a plain value even when the
	// inputType context is missing (defense in depth).
	const output = { ...record, dom: { ...record.dom, attributes: redacted } };
	for (const [name, value] of Object.entries(output.dom.attributes)) {
		if (name === 'value') {
			if (valueMustBeRedacted({ attributeName: 'value', name: record.dom.name ?? output.dom.attributes.name })) output.dom.attributes[name] = '••••••••';
		} else if (valueMustBeRedacted({ attributeName: name })) {
			output.dom.attributes[name] = '••••••••';
		}
	}
	return output;
}

export function isSensitiveEvidence({ inputType, elementType } = {}) {
	return valueMustBeRedacted({ inputType }) || elementType === 'password-input';
}
