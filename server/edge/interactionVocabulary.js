/**
 * Edge DOM Phase 08 · interaction vocabulary (ticket #24491).
 *
 * Shared constants for the Edge interaction testing engine: validation
 * statuses, failure categories, severities and category ids. Mirrors the
 * Phase 08 request vocabulary exactly.
 */

/**
 * The six validation statuses (Phase 08 request): expected vs actual
 * comparison result.
 */
export const EDGE_INTERACTION_STATUSES = Object.freeze([
	'Passed',
	'Failed',
	'Blocked',
	'Skipped',
	'Inconclusive',
	'Not Supported',
]);

const STATUS_SET = new Set(EDGE_INTERACTION_STATUSES);
export function isEdgeInteractionStatus(status) {
	return STATUS_SET.has(status);
}

/** Failure categories (18) — one per detectable defect family. */
export const EDGE_FAILURE_CATEGORIES = Object.freeze([
	'non-functional-button',
	'broken-link',
	'navigation-failure',
	'unresponsive-control',
	'incorrect-form-behavior',
	'form-validation-missing',
	'keyboard-inaccessible',
	'focus-behavior-defect',
	'scroll-visibility-defect',
	'dialog-handling-defect',
	'dynamic-dom-anomaly',
	'drag-drop-defect',
	'file-upload-defect',
	'interaction-delay',
	'unexpected-dom-change',
	'element-obscured',
	'element-invisible',
	'automation-failure',
]);

const CATEGORY_SET = new Set(EDGE_FAILURE_CATEGORIES);
export function isEdgeFailureCategory(category) {
	return CATEGORY_SET.has(category);
}

/** Severities (5) — reflect user impact. */
export const EDGE_SEVERITIES = Object.freeze([
	'Critical',
	'High',
	'Medium',
	'Low',
	'Informational',
]);

const SEVERITY_SET = new Set(EDGE_SEVERITIES);
export function isEdgeSeverity(severity) {
	return SEVERITY_SET.has(severity);
}

/** The 5 execution modes (Phase 08 request §3). */
export const EDGE_INTERACTION_MODES = Object.freeze([
	'full-scan',
	'category',
	'element',
	'steps',
	'regression',
]);

const MODE_SET = new Set(EDGE_INTERACTION_MODES);
export function isEdgeInteractionMode(mode) {
	return MODE_SET.has(mode);
}

/**
 * The 17 interaction categories (Phase 08 request §2.1–2.17) with their
 * selectable ids for the QASE run catalog.
 */
export const EDGE_INTERACTION_CATEGORIES = Object.freeze([
	{ id: 'buttons', label: 'Buttons', section: '2.1' },
	{ id: 'links', label: 'Hyperlinks & Navigation', section: '2.2' },
	{ id: 'text-inputs', label: 'Text Inputs, Textareas & Contenteditable', section: '2.3' },
	{ id: 'dropdowns', label: 'Dropdowns & Comboboxes', section: '2.4' },
	{ id: 'checkboxes-radios', label: 'Checkboxes & Radios', section: '2.5' },
	{ id: 'forms', label: 'Form Submission', section: '2.6' },
	{ id: 'keyboard', label: 'Keyboard Interaction', section: '2.7' },
	{ id: 'hover-focus', label: 'Hover & Focus', section: '2.8' },
	{ id: 'scrolling', label: 'Scrolling & Visibility', section: '2.9' },
	{ id: 'form-errors', label: 'Form Error Messages', section: '2.10' },
	{ id: 'disabled-controls', label: 'Disabled & Read-only Controls', section: '2.11' },
	{ id: 'modals', label: 'Modals, Popups & Dialogs', section: '2.12' },
	{ id: 'dynamic-dom', label: 'Dynamic DOM Change Validation', section: '2.13' },
	{ id: 'drag-drop', label: 'Drag & Drop', section: '2.14' },
	{ id: 'file-upload', label: 'File Upload', section: '2.15' },
	{ id: 'performance', label: 'Interaction Performance', section: '2.16' },
	{ id: 'visual-regression', label: 'Interaction Visual Evidence', section: '2.17' },
]);

/** Actions that may duplicate an irreversible outcome — never retried. */
export const EDGE_NO_RETRY = new Set([
	'click-submit',
	'form-submit',
	'submit',
	'click-on-submit-button',
]);

/**
 * Idempotency model: which action kinds are safe to retry.
 * Submit-class and value-setting verbs can double-apply and are refused a
 * retry (transient-retry policy applies to idempotent actions only).
 */
export function isIdempotentAction(action) {
	const kind = String(action?.kind ?? action?.action ?? '').toLowerCase();
	if (EDGE_NO_RETRY.has(kind)) return false;
	if (kind.includes('submit')) return false;
	if (kind.includes('fill') || kind.includes('type') || kind.includes('clear')) return false;
	return true;
}

/**
 * Destructive-label refusal (mirrors server/functional/actions.js
 * DESTRUCTIVE — the shared Chrome-track convention). Sensitive actions
 * (payments, registrations, deletions) are refused before dispatch
 * unless the run carries explicit authorization (dry-run / confirmation
 * safety per Phase 08 request §2.6).
 */
export const EDGE_DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|payment|purchase|buy now|checkout|place order|transfer|close account|publish|post|submit|sign ?up|register|create account|update (profile|account|settings|payment|password|billing)|upgrade|downgrade|follow|add to cart|buy|withdraw|reset (password|settings|data)|purge|drop (table|database|index|collection))\b/i;

/**
 * Automation failure vocabulary — separate from app defects by
 * construction: browser-automation/infrastructure failures must never be
 * reported as application defects.
 */
export const EDGE_AUTOMATION_ERRORS = Object.freeze([
	'element-not-found',
	'stale-element',
	'not-interactable',
	'element-obscured',
	'timeout',
	'disconnected',
	'capability-unsupported',
	'unknown',
]);

/**
 * Classify a Playwright/Edge error message into an automation error kind.
 * Never fabricates a kind — unknown messages map to 'unknown' with the
 * sanitized message retained.
 */
export function classifyAutomationError(error) {
	const message = String(error?.message ?? error ?? 'unknown error');
	const lower = message.toLowerCase();
	if (lower.includes('stale element reference') || lower.includes('element is not attached')) return { kind: 'stale-element', message };
	if (lower.includes('no such element') || lower.includes('element not found') || lower.includes('locator resolved to')) return { kind: 'element-not-found', message };
	if (lower.includes('not interactable') || lower.includes('element is outside of the viewport') || lower.includes('element is not visible') || lower.includes('waiting for element to be visible')) return { kind: 'not-interactable', message };
	if (lower.includes('intercepts pointer events') || lower.includes('other element would receive') || lower.includes('obscures')) return { kind: 'element-obscured', message };
	if (lower.includes('timed out') || lower.includes('timeout')) return { kind: 'timeout', message };
	if (lower.includes('browser has been closed') || lower.includes('target closed') || lower.includes('page closed') || lower.includes('connection') || lower.includes('socket hang up') || lower.includes('fetch failed') || lower.includes('econnrefused')) return { kind: 'disconnected', message };
	if (lower.includes('unsupported command') || lower.includes('unknown command') || lower.includes('not supported')) return { kind: 'capability-unsupported', message };
	return { kind: 'unknown', message };
}
