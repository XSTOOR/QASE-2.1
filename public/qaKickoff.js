/**
 * QA launcher scope builder. Pure — no DOM — so both the dashboard and the
 * unit tests can import it. The catalogue now lives in qaScopeCatalog.js so
 * the server can whitelist scope values with the same single definition.
 */

export { QA_SCOPE_OPTIONS, buildQaKickoffMessage, describeQaLaunchChecks } from './qaScopeCatalog.js';

// Interpret a whole category instruction. A journey description can mention
// the same controls without asking to restrict the run to those categories.
export function instructionChecks(goal, supported) {
	const match = goal.trim().match(/^(?:only\s+)?test\s+(.+?)(?:\s+only)?(?:\s+on\s+windows)?[.!]?$/i);
	if (!match) return null;
	const names = match[1].toLowerCase().replace(/\bresponsive (?:coverage|layout)\b/g, 'responsive').split(/\s*(?:,\s*(?:and\s+)?|\band\b|&)\s*/);
	return names.every(name => supported.includes(name)) ? [...new Set(names)] : null;
}
