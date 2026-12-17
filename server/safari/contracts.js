/**
 * Safari DOM Intelligence Engine — shared, browser-independent data contracts
 * (Safari 00 ticket #23194; Prompt 00 Phases 02, 04, 09).
 *
 * These contracts define the standardized interfaces and data shapes the
 * Safari adapter implements and the Chrome adapter already satisfies:
 *   - SafariAdapter interface (initialize/connect/createSession/executeScript/
 *     captureScreenshot/capabilities/terminate/status)
 *   - Capability report shape (capability, supported, level, limitation,
 *     alternative, status) — mirrors the honest unsupportedCapabilities[]
 *     discipline of server/qa/connectionResult.js:45
 *   - Safari session record (aligned with artifactStore sidecar fields:
 *     browser, browserVersion, observedUserAgent — server/artifactStore.js)
 *
 * Runtime validators reject malformed records with field-specific TypeErrors
 * so a bad record is never persisted or silently accepted. All fields are
 * plain JSON-serializable values; no class instances cross the boundary.
 */

import { assertSafariExecutionStatus } from './statuses.js';

/**
 * @typedef {'full'|'partial'|'none'} CapabilityLevel
 */

/** Frozen vocabulary for capability support levels. */
export const CAPABILITY_LEVELS = Object.freeze(['full', 'partial', 'none']);

/**
 * Phase 02 §6 classification vocabulary for capability rows:
 * Supported / Unsupported / Partially Supported / Not Verified /
 * Environment Dependent. (Distinct from the capability-report levels —
 * these classify what the ACTUAL environment/driver proved.)
 */
export const CAPABILITY_CLASSIFICATION_VALUES = Object.freeze([
	'supported', 'unsupported', 'partially_supported', 'not_verified', 'environment_dependent'
]);
const CAPABILITY_CLASSIFICATIONS = new Set(CAPABILITY_CLASSIFICATION_VALUES);

/** The 11 capability rows from Phase 02 §6 (frozen). */
export const SAFARI_CONNECTION_CAPABILITY_ROWS = Object.freeze([
	'browser_launch', 'session_creation', 'page_navigation', 'javascript_execution',
	'dom_access', 'element_identification', 'element_interaction', 'screenshot_capture',
	'window_management', 'viewport_configuration', 'session_deletion'
]);

const CAPABILITY_LEVEL_SET = new Set(CAPABILITY_LEVELS);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCapabilityLevel(value) {
	return typeof value === 'string' && CAPABILITY_LEVEL_SET.has(value);
}

/**
 * @typedef {object} SafariCapabilityReport
 * @property {string} capability      Stable capability id (see capabilities.js).
 * @property {CapabilityLevel} level  full | partial | none.
 * @property {boolean} supported      Convenience boolean (level !== 'none').
 * @property {string} limitation      Required when level !== 'full': the
 *                                    Safari/safaridriver restriction observed.
 * @property {string} [alternative]   The supported alternative, when one exists.
 * @property {string} affectedOperation The operation affected by the limitation
 *                                    (required when level !== 'full').
 * @property {string} status          Execution status from the vocabulary
 *                                    (required for every entry; never silent).
 */

/**
 * Validate a Safari capability report record.
 * Honesty rules: level 'none'/'partial' entries MUST carry a limitation, an
 * affected operation and a status; 'none' entries without an alternative are
 * accepted (some capabilities have none) but the status must then be
 * capability_unsupported.
 *
 * @param {unknown} report
 * @returns {SafariCapabilityReport}
 * @throws {TypeError} with a field-specific message
 */
export function validateCapabilityReport(report) {
	if (report === null || typeof report !== 'object' || Array.isArray(report)) {
		throw new TypeError('Capability report must be a plain object.');
	}
	const r = report;
	if (typeof r.capability !== 'string' || r.capability.length === 0) {
		throw new TypeError('Capability report field "capability" must be a non-empty string.');
	}
	if (!isCapabilityLevel(r.level)) {
		throw new TypeError(`Capability report field "level" must be one of: ${CAPABILITY_LEVELS.join(', ')} (got ${JSON.stringify(r.level)}).`);
	}
	if (typeof r.supported !== 'boolean' || r.supported !== (r.level !== 'none')) {
		throw new TypeError('Capability report field "supported" must be a boolean consistent with level (supported === level !== "none").');
	}
	if (r.level !== 'full') {
		if (typeof r.limitation !== 'string' || r.limitation.length === 0) {
			throw new TypeError(`Capability report "${r.capability}": field "limitation" is required when level is "${r.level}".`);
		}
		if (typeof r.affectedOperation !== 'string' || r.affectedOperation.length === 0) {
			throw new TypeError(`Capability report "${r.capability}": field "affectedOperation" is required when level is "${r.level}".`);
		}
	}
	if (r.alternative !== undefined && typeof r.alternative !== 'string') {
		throw new TypeError(`Capability report "${r.capability}": field "alternative" must be a string when present.`);
	}
	assertSafariExecutionStatus(r.status); // throws field-specific TypeError on invalid status
	const ENVIRONMENT_LEVEL_STATUSES = new Set(['capability_unsupported', 'environment_not_available', 'webdriver_not_available', 'connection_failed']);
	if (r.level === 'none' && !ENVIRONMENT_LEVEL_STATUSES.has(r.status)) {
		throw new TypeError(`Capability report "${r.capability}": level "none" entries must carry status "capability_unsupported" (or an environment/connection-level status when the browser environment itself is unavailable).`);
	}
	if (r.level === 'partial' && r.status !== 'partially_supported') {
		throw new TypeError(`Capability report "${r.capability}": level "partial" entries must carry status "partially_supported".`);
	}
	return r;
}

/**
 * @typedef {object} SafariSessionRecord
 * @property {string} sessionId     Unique session id (QASE-generated).
 * @property {string} engineId      Always 'safari' — the real-Safari engine id,
 *                                  distinct from the Playwright 'webkit'
 *                                  ENGINE_EQUIVALENT (browserSupportResolution.js).
 * @property {string} browserName   Detected or claimed browser name ('Safari').
 * @property {string} browserVersion Detected browser version ('' when unknown/not verified).
 * @property {string} os            Host OS reported by the endpoint ('' when unknown).
 * @property {string} startedAt     ISO-8601 timestamp.
 * @property {string} status        Execution status from the vocabulary.
 * @property {SafariCapabilityReport[]} [capabilities] Capability snapshot taken at session creation.
 * @property {string} [endedAt]     ISO-8601 timestamp when the session terminated.
 * @property {string} [endedReason] Why the session ended ('session aborted', 'failure sweep', …).
 * @property {string} [webdriverSessionId] W3C WebDriver session id from the remote endpoint.
 * @property {string} [webdriverUrl]  WebDriver endpoint URL (redacted to origin at API surfaces).
 * @property {string} [platformName] W3C platformName capability ('macOS', …; '' when not reported).
 * @property {object} [w3cCapabilities] Raw W3C capabilities object from the new-session response.
 * @property {string} [runId]       QASE run id association (Phase 02 §7.1).
 * @property {string} [projectId]   QASE project association.
 * @property {string} [ownerUserId] Owning QASE user id (isolation: §7.4).
 * @property {number} [initDurationMs] Session initialization duration in ms (Phase 02 §5).
 * @property {object[]} [capabilityClassifications] Per-row classification of the 11 Phase 02 §6 rows.
 * @property {object} [health]      Last known health snapshot (Phase 02 §8, ticket #23527).
 */

const SESSION_REQUIRED_FIELDS = [
	'sessionId', 'engineId', 'browserName', 'browserVersion', 'os', 'startedAt', 'status'
];

/**
 * Validate a Safari session record (field-aligned with the artifactStore
 * sidecar fields browser/browserVersion/observedUserAgent so evidence needs
 * no renames).
 *
 * @param {unknown} record
 * @returns {SafariSessionRecord}
 * @throws {TypeError} naming the missing/invalid field
 */
export function validateSafariSessionRecord(record) {
	if (record === null || typeof record !== 'object' || Array.isArray(record)) {
		throw new TypeError('Safari session record must be a plain object.');
	}
	const r = record;
	for (const field of SESSION_REQUIRED_FIELDS) {
		if (typeof r[field] !== 'string') {
			throw new TypeError(`Safari session record field "${field}" is required and must be a string.`);
		}
	}
	if (r.engineId !== 'safari') {
		throw new TypeError(`Safari session record field "engineId" must be 'safari' (got ${JSON.stringify(r.engineId)}).`);
	}
	if (r.startedAt !== '' && Number.isNaN(Date.parse(r.startedAt))) {
		throw new TypeError('Safari session record field "startedAt" must be an ISO-8601 timestamp.');
	}
	if (r.endedAt !== undefined && (typeof r.endedAt !== 'string' || Number.isNaN(Date.parse(r.endedAt)))) {
		throw new TypeError('Safari session record field "endedAt" must be an ISO-8601 timestamp when present.');
	}
	assertSafariExecutionStatus(r.status);
	if (Array.isArray(r.capabilities)) {
		r.capabilities.forEach((entry, index) => {
			try {
				validateCapabilityReport(entry);
			} catch (error) {
				throw new TypeError(`Safari session record capabilities[${index}]: ${error.message}`);
			}
		});
	} else if (r.capabilities !== undefined) {
		throw new TypeError('Safari session record field "capabilities" must be an array when present.');
	}
	// Phase 02 (#23526) optional association/identity fields.
	for (const stringField of ['webdriverSessionId', 'webdriverUrl', 'platformName', 'runId', 'projectId', 'ownerUserId', 'endedReason']) {
		if (r[stringField] !== undefined && typeof r[stringField] !== 'string') {
			throw new TypeError(`Safari session record field "${stringField}" must be a string when present.`);
		}
	}
	if (r.w3cCapabilities !== undefined && (typeof r.w3cCapabilities !== 'object' || r.w3cCapabilities === null || Array.isArray(r.w3cCapabilities))) {
		throw new TypeError('Safari session record field "w3cCapabilities" must be an object when present.');
	}
	if (r.initDurationMs !== undefined && (typeof r.initDurationMs !== 'number' || !Number.isFinite(r.initDurationMs) || r.initDurationMs < 0)) {
		throw new TypeError('Safari session record field "initDurationMs" must be a non-negative number when present.');
	}
	if (r.capabilityClassifications !== undefined) {
		if (!Array.isArray(r.capabilityClassifications)) {
			throw new TypeError('Safari session record field "capabilityClassifications" must be an array when present.');
		}
		r.capabilityClassifications.forEach((entry, index) => {
			if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
				throw new TypeError(`Safari session record capabilityClassifications[${index}] must be a plain object.`);
			}
			if (typeof entry.capability !== 'string' || entry.capability === '') {
				throw new TypeError(`Safari session record capabilityClassifications[${index}].capability is required.`);
			}
			if (!SAFARI_CONNECTION_CAPABILITY_ROWS.includes(entry.capability)) {
				throw new TypeError(`Safari session record capabilityClassifications[${index}].capability "${entry.capability}" is not one of the 11 Phase 02 §6 rows.`);
			}
			if (!CAPABILITY_CLASSIFICATIONS.has(entry.classification)) {
				throw new TypeError(`Safari session record capabilityClassifications[${index}].classification must be one of ${[...CAPABILITY_CLASSIFICATIONS].join(', ')}.`);
			}
		});
	}
	if (r.health !== undefined && (typeof r.health !== 'object' || r.health === null || Array.isArray(r.health))) {
		throw new TypeError('Safari session record field "health" must be an object when present.');
	}
	return r;
}

/**
 * @typedef {object} SafariAdapterResult
 * @property {string} status    Execution status from the vocabulary.
 * @property {string} [reason]  Human-readable explanation (required for
 *                              failure/unsupported statuses).
 * @property {object} [data]    Payload on success (session record, capability
 *                              report list, screenshot metadata, …).
 */

/**
 * Validate the envelope every Safari adapter method returns: { status, reason?, data? }.
 * Failure-class statuses (connection_failed, webdriver_not_available,
 * environment_not_available, browser_not_installed, capability_unsupported,
 * initialization_failed) MUST carry a reason — errors are never hidden.
 *
 * @param {unknown} result
 * @returns {SafariAdapterResult}
 * @throws {TypeError}
 */
export function validateAdapterResult(result) {
	if (result === null || typeof result !== 'object' || Array.isArray(result)) {
		throw new TypeError('Safari adapter result must be a plain object.');
	}
	const r = result;
	assertSafariExecutionStatus(r.status);
	const failureStatuses = new Set([
		'environment_not_available', 'browser_not_installed', 'webdriver_not_available',
		'connection_failed', 'capability_unsupported', 'initialization_failed'
	]);
	if (failureStatuses.has(r.status) && (typeof r.reason !== 'string' || r.reason.length === 0)) {
		throw new TypeError(`Safari adapter result with status "${r.status}" must carry a non-empty "reason" — errors are never hidden.`);
	}
	if (r.reason !== undefined && typeof r.reason !== 'string') {
		throw new TypeError('Safari adapter result field "reason" must be a string when present.');
	}
	if (r.data !== undefined && (r.data === null || typeof r.data !== 'object' || Array.isArray(r.data))) {
		throw new TypeError('Safari adapter result field "data" must be a plain object when present.');
	}
	return r;
}

/**
 * @typedef {object} SafariAdapterInterface
 * @property {() => Promise<SafariAdapterResult>} initialize
 * @property {() => Promise<SafariAdapterResult>} connect
 * @property {(options: object) => Promise<SafariAdapterResult>} createSession
 * @property {(sessionId: string, script: string) => Promise<SafariAdapterResult>} executeScript
 * @property {(sessionId: string, options?: object) => Promise<SafariAdapterResult>} captureScreenshot
 * @property {() => SafariCapabilityReport[]} capabilities
 * @property {() => Promise<SafariAdapterResult>} terminate
 * @property {() => string} status
 */

/**
 * Structural check for an object claiming to implement the Safari adapter
 * interface (all methods present and callable).
 *
 * @param {unknown} candidate
 * @returns {boolean}
 */
export function implementsSafariAdapter(candidate) {
	if (candidate === null || typeof candidate !== 'object') return false;
	const methods = ['initialize', 'connect', 'createSession', 'executeScript', 'captureScreenshot', 'capabilities', 'terminate', 'status'];
	return methods.every(m => typeof candidate[m] === 'function');
}
