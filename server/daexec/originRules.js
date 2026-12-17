/**
 * Shared origin-rule parsing for the site allowlist (DAE F12 #24690) —
 * extracted from browserPolicy.js's private parseOriginRule so daexec and
 * the browser policy agree on rule shapes without importing the whole
 * policy (which drags DNS/network defaults).
 *
 * Rule shapes (identical semantics to browserPolicy):
 *   { origin: 'https://a.test' }                     exact origin
 *   { protocol: 'https:', hostSuffix: 'a.test', port: '' }  wildcard *.a.test
 * Undefined for anything unparsable / non-http(s) / credentials embedded.
 */
export function parseOriginRule(value) {
	try {
		const wildcard = String(value).match(/^(https?):\/\/\*\.([^/:?#]+)(?::(\d+))?\/?$/i);
		if (wildcard) {
			return {
				protocol: `${wildcard[1].toLowerCase()}:`,
				hostSuffix: String(wildcard[2]).toLowerCase(),
				port: wildcard[3] ?? ''
			};
		}
		const url = new URL(String(value));
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
			return undefined;
		}
		return { origin: url.origin };
	} catch {
		return undefined;
	}
}
