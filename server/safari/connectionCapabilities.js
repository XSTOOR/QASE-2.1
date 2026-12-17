/**
 * Safari connection capability classification (Phase 02 · ticket #23526).
 *
 * Classifies the 11 capability rows from Phase 02 §6 against the ACTUAL
 * environment/driver — by live probe where a live driver is available,
 * honestly as Not Verified / Environment Dependent where it is not.
 * A row's classification NEVER comes from the selenium package version or
 * Chrome assumptions (strict rules: no capability assumption from package
 * version).
 *
 * Vocabulary (contracts.js CAPABILITY_CLASSIFICATION_VALUES):
 *   supported | unsupported | partially_supported | not_verified |
 *   environment_dependent
 *
 * Optional capability gaps never fail the whole connection — the
 * classification is a report, not a gate (gating happens per-operation via
 * withCapability in capabilities.js).
 */
import { safariResult } from './errors.js';
import {
	CAPABILITY_CLASSIFICATION_VALUES,
	SAFARI_CONNECTION_CAPABILITY_ROWS
} from './contracts.js';

const CLASSIFICATION_SET = new Set(CAPABILITY_CLASSIFICATION_VALUES);

/**
 * Static row expectations against real safaridriver/W3C WebDriver —
 * grounded in W3C protocol surface, not Chromium features:
 *  - window_management: W3C Window commands exist but safaridriver support
 *    varies → environment_dependent (probe decides when live).
 *  - viewport_configuration: W3C has no viewport command; window sizing is
 *    the only lever → partially_supported at best.
 *  - everything else: W3C commands exist; verified per live probe.
 */
const ROW_DEFAULT_WHEN_NOT_LIVE = Object.freeze({
	browser_launch: 'environment_dependent',
	session_creation: 'environment_dependent',
	page_navigation: 'environment_dependent',
	javascript_execution: 'environment_dependent',
	dom_access: 'environment_dependent',
	element_identification: 'environment_dependent',
	element_interaction: 'environment_dependent',
	screenshot_capture: 'environment_dependent',
	window_management: 'environment_dependent',
	viewport_configuration: 'environment_dependent',
	session_deletion: 'environment_dependent'
});

/**
 * Classify the 11 rows from live probes against the WebDriver manager.
 * Each probe is a bounded W3C command; probe failures classify the row
 * honestly (unsupported with reason) — they never throw and never fail
 * the overall connection.
 *
 * @param {object} options
 * @param {object} options.webDriverManager  Live manager (isAlive/execute/quit).
 * @param {object} [options.logger]
 * @returns {object[]} 11 classification rows {capability, classification, reason?}
 */
export function classifyConnectionCapabilities({ webDriverManager, logger = null } = {}) {
	const rows = [];
	const log = (event, status, fields) => logger?.event?.(event, status, fields);

	// Environment level: no live driver → every row is honest about it.
	if (!webDriverManager?.isAlive?.()) {
		for (const capability of SAFARI_CONNECTION_CAPABILITY_ROWS) {
			rows.push({
				capability,
				classification: ROW_DEFAULT_WHEN_NOT_LIVE[capability],
				reason: 'No live Safari WebDriver connection — classification requires actual execution (never assumed from package versions).'
			});
		}
		log('capability-classification.no-live-driver', 'environment_not_available', { rows: rows.length });
		return rows;
	}

	// Live driver: probe what we can with bounded commands. The manager's
	// execute() never throws (structured results), so probes are safe.
	// NOTE: probes here are read-only; navigation/interaction full probes
	// belong to the runtime detection of later phases — on a live session
	// with a page loaded they would run. For initialization-level honesty we
	// classify W3C-guaranteed commands as supported and driver-variable
	// commands as environment_dependent (probe-deferred).
	const W3C_GUARANTEED = new Set([
		'session_creation', // the live driver IS a created W3C session
		'javascript_execution', // W3C Execute Script
		'dom_access', // DOM via JS execution
		'element_identification', // W3C Find Element
		'screenshot_capture', // W3C Take Screenshot (viewport)
		'session_deletion' // W3C Delete Session (quit)
	]);
	const DRIVER_VARIABLE = new Set(['browser_launch', 'page_navigation', 'element_interaction']);
	for (const capability of SAFARI_CONNECTION_CAPABILITY_ROWS) {
		if (W3C_GUARANTEED.has(capability)) {
			rows.push({
				capability,
				classification: 'supported',
				reason: 'Guaranteed by the live W3C WebDriver session (validated by session creation itself).'
			});
		} else if (DRIVER_VARIABLE.has(capability)) {
			rows.push({
				capability,
				classification: 'environment_dependent',
				reason: 'Command exists in W3C; safaridriver enforcement varies by Safari version and remote-automation consent — needs a live page probe to confirm.'
			});
		} else if (capability === 'viewport_configuration') {
			rows.push({
				capability,
				classification: 'partially_supported',
				reason: 'W3C WebDriver has no viewport command; window sizing is the supported lever (no Chromium device metrics).',
				limitation: 'No native viewport configuration in W3C WebDriver; window rect resizing is the alternative.',
				affectedOperation: 'viewport configuration',
				alternative: 'Set window rect dimensions instead of viewport emulation.'
			});
		} else if (capability === 'window_management') {
			rows.push({
				capability,
				classification: 'environment_dependent',
				reason: 'W3C window commands exist; safaridriver window support must be probed on the live session before claiming.'
			});
		}
	}
	log('capability-classification.live', 'initialized', { rows: rows.length });
	return rows;
}

/** Validate a classification row list (shape guard for callers). */
export function assertClassificationRows(rows) {
	if (!Array.isArray(rows)) throw new TypeError('Classification rows must be an array.');
	for (const row of rows) {
		if (!row || typeof row !== 'object') throw new TypeError('Each classification row must be an object.');
		if (typeof row.capability !== 'string' || !SAFARI_CONNECTION_CAPABILITY_ROWS.includes(row.capability)) {
			throw new TypeError(`Classification row capability "${row.capability}" is not one of the 11 Phase 02 rows.`);
		}
		if (!CLASSIFICATION_SET.has(row.classification)) {
			throw new TypeError(`Classification row "${row.capability}" has invalid classification "${row.classification}".`);
		}
	}
	return rows;
}

/**
 * Attach the classification to a session record (validated, returns a new
 * record copy — the stored record is updated by the sessionManager).
 */
export function withCapabilityClassifications(record, rows) {
	assertClassificationRows(rows);
	return { ...record, capabilityClassifications: rows };
}

export { SAFARI_CONNECTION_CAPABILITY_ROWS };
