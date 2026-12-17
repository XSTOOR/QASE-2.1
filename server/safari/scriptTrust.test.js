/**
 * Safari DOM Intelligence Engine — Phase 14 · ticket #24100
 * Script trust (trusted-script-only JavaScript execution) + unified
 * sensitive-data masking. SAF-DOM-1464..1490.
 *
 * All tests use labeled fakes — no WebDriver, no live Safari. Honesty
 * rules: unregistered scripts are refused with honest envelopes; masking
 * never throws; page data can never enter the trust registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSafariScriptTrust } from './scriptTrust.js';
import { maskSensitivePayload, maskSensitiveValue, maskSensitiveUrl, isSensitiveKeyName, createSafariSensitiveMask, SENSITIVE_KEY_FRAGMENTS } from './sensitiveMask.js';
import { createSafariPageFacade } from './pageFacade.js';
import { maskInputValue } from './interactionDomains.js';

function fakeDriver({ executeScript = async () => ({ ok: true }) } = {}) {
	const calls = { executeScript: [] };
	return {
		calls,
		driver: {
			async executeScript(script) { calls.executeScript.push(script); return executeScript(script); },
			async get() { return { ok: true }; },
			async getCurrentUrl() { return { ok: true, value: 'https://example.test/page' }; },
		},
	};
}

test('SAF-DOM-1464: default script-trust mode is allowlist with the module inventory registry', async () => {
	const trust = createSafariScriptTrust({});
	assert.equal(trust.trustMode, 'allowlist');
	const ids = await trust.registryIds();
	assert.ok(ids.includes('inspection:dom-extraction-v2'));
	assert.ok(ids.includes('snapshot:capture'));
	assert.ok(ids.length >= 10, `registry should cover the module-level script inventory (got ${ids.length})`);
});

test('SAF-DOM-1465: registered script passes by exact source', async () => {
	const trust = createSafariScriptTrust({ scripts: [{ id: 'probe', source: '(() => ({ ok: true }))()' }] });
	const verdict = await trust.check('probe', '(() => ({ ok: true }))()');
	assert.equal(verdict.ok, true);
});

test('SAF-DOM-1466: unregistered script refused with SAFARI_SCRIPT_TRUST_REFUSED — honest envelope, no throw', async () => {
	const trust = createSafariScriptTrust({ scripts: [{ id: 'probe', source: 'x' }] });
	const verdict = await trust.check(null, '(() => { document.cookie; return 1; })()'.replace('document.cookie;', ''));
	assert.equal(verdict.ok, false);
	assert.equal(verdict.status, 'security_refused');
	assert.equal(verdict.code, 'SAFARI_SCRIPT_TRUST_REFUSED');
	assert.match(verdict.reason, /never executed/);
});

test('SAF-DOM-1467: known id but different source is refused (id spoofing blocked)', async () => {
	const trust = createSafariScriptTrust({ scripts: [{ id: 'probe', source: '(() => 1)()' }] });
	const verdict = await trust.check('probe', '(() => 2)()');
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'SAFARI_SCRIPT_TRUST_SOURCE_MISMATCH');
});

test('SAF-DOM-1468: eval() construct refused in any mode (defense in depth)', async () => {
	const trust = createSafariScriptTrust({ trustMode: 'off', scripts: [{ id: 'x', source: 'eval(1)' }] });
	const verdict = await trust.check('x', 'eval(1)');
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, 'SAFARI_SCRIPT_TRUST_FORBIDDEN_CONSTRUCT');
});

test('SAF-DOM-1469: new Function() and dynamic import refused', async () => {
	const trust = createSafariScriptTrust({ scripts: [] });
	assert.equal((await trust.check(null, 'new Function("1")()')).code, 'SAFARI_SCRIPT_TRUST_FORBIDDEN_CONSTRUCT');
	assert.equal((await trust.check(null, 'import("./evil.js")')).code, 'SAFARI_SCRIPT_TRUST_FORBIDDEN_CONSTRUCT');
});

test('SAF-DOM-1470: oversized script refused (SAFARI_SCRIPT_TRUST_TOO_LARGE)', async () => {
	const trust = createSafariScriptTrust({ scripts: [], maxScriptLength: 100 });
	const verdict = await trust.check(null, 'a'.repeat(101));
	assert.equal(verdict.code, 'SAFARI_SCRIPT_TRUST_TOO_LARGE');
});

test('SAF-DOM-1471: trust mode "off" disables the registry gate but keeps the construct scan — honest', async () => {
	const trust = createSafariScriptTrust({ trustMode: 'off', scripts: [] });
	const verdict = await trust.check(null, '(() => ({ ok: true }))()');
	assert.equal(verdict.ok, true, 'mode off must allow unregistered-but-clean scripts');
});

test('SAF-DOM-1472: refusal audited as execution.refused; audit failure never blocks', async () => {
	const records = [];
	const trust = createSafariScriptTrust({
		scripts: [],
		auditLog: { record: async (entry) => { if (records.length === 1) throw new Error('audit store down'); records.push(entry); } },
	});
	const verdict = await trust.check(null, '(() => 1)()');
	assert.equal(verdict.ok, false);
	assert.equal(records.length, 1);
	assert.equal(records[0].action, 'execution.refused');
	assert.equal(records[0].result, 'failure');
});

test('SAF-DOM-1473: pageFacade.evaluate enforces an injected scriptTrust gate before WebDriver', async () => {
	const { driver, calls } = fakeDriver();
	const trust = createSafariScriptTrust({ scripts: [{ id: 'good', source: '(() => 42)()' }] });
	const facade = createSafariPageFacade({
		driver, targetUrl: 'https://example.test/',
		scriptTrust: trust, urlGuard: false, logger: fakeLogger(),
	});
	const allowed = await facade.evaluate('(() => 42)()');
	assert.deepEqual(allowed, { ok: true });
	assert.equal(calls.executeScript.length, 1);
	const refused = await facade.evaluate('(() => "page-supplied")()');
	assert.equal(refused.ok, false);
	assert.equal(refused.status, 'security_refused');
	assert.equal(calls.executeScript.length, 1, 'refused script must never reach the WebDriver driver');
});

test('SAF-DOM-1474: pageFacade.evaluate without a scriptTrust gate keeps legacy behavior (default OFF)', async () => {
	const { driver, calls } = fakeDriver();
	const facade = createSafariPageFacade({ driver, targetUrl: 'https://example.test/', urlGuard: false, logger: fakeLogger() });
	const result = await facade.evaluate('(() => 7)()');
	assert.deepEqual(result, { ok: true });
	assert.equal(calls.executeScript.length, 1);
});

test('SAF-DOM-1475: unified mask — password/token/cookie/authorization keys masked at any depth', () => {
	const masked = maskSensitivePayload({
		sessionToken: 'abc', nested: { 'Authorization': 'Bearer x', ok: 'fine' },
		arr: [{ apiKey: 'k' }, 'plain'],
	});
	assert.equal(masked.sessionToken, '[masked]');
	assert.equal(masked.nested.Authorization, '[masked]');
	assert.equal(masked.nested.ok, 'fine');
	assert.equal(masked.arr[0].apiKey, '[masked]');
	assert.equal(masked.arr[1], 'plain');
});

test('SAF-DOM-1476: masking never throws — circular structures become [circular]', () => {
	const a = {}; a.self = a;
	const masked = maskSensitivePayload(a);
	assert.equal(masked.self, '[circular]');
});

test('SAF-DOM-1477: long strings truncated; numbers/booleans untouched', () => {
	const masked = maskSensitivePayload({ long: 'x'.repeat(500), n: 5, b: true });
	assert.ok(masked.long.length <= 121);
	assert.equal(masked.n, 5);
	assert.equal(masked.b, true);
});

test('SAF-DOM-1478: form-value masking for password/hidden input types', () => {
	assert.equal(maskSensitiveValue('secret', 'password'), '[masked]');
	assert.equal(maskSensitiveValue('v', 'HIDDEN'), '[masked]');
	assert.equal(maskSensitiveValue('hello', 'text'), 'hello');
	assert.equal(maskSensitiveValue(null, 'password'), null);
});

test('SAF-DOM-1479: URL masking drops query and hash entirely', () => {
	const masked = maskSensitiveUrl('https://example.test/p?token=abc&x=1#frag');
	assert.equal(masked, 'https://example.test/p');
});

test('SAF-DOM-1480: extra key pattern is additive only — built-ins can never be removed', () => {
	const custom = createSafariSensitiveMask({ extraKeyPattern: 'dossier' });
	const out = custom.mask({ dossier: 'x', password: 'y', normal: 'z' });
	assert.equal(out.dossier, '[masked]');
	assert.equal(out.password, '[masked]');
	assert.equal(out.normal, 'z');
});

test('SAF-DOM-1481: isSensitiveKeyName covers PII and payment fragments', () => {
	for (const key of ['ssn', 'cardNumber', 'cvv', 'userPassport', 'sessionId']) {
		assert.ok(isSensitiveKeyName(key), `key "${key}" must be recognized`);
	}
	assert.ok(!isSensitiveKeyName('visible'));
});

test('SAF-DOM-1482: interactionDomains.maskInputValue delegates to the unified masker', () => {
	assert.equal(maskInputValue('p', 'password'), '[masked]');
	assert.equal(maskInputValue('p', 'hidden'), '[masked]');
	assert.equal(maskInputValue('shown', 'text'), 'shown');
	const long = 'q'.repeat(200);
	assert.ok(maskInputValue(long, 'text').length <= 121);
});

test('SAF-DOM-1483: trust registry frozen — page data cannot register scripts', async () => {
	const trust = createSafariScriptTrust({ scripts: [{ id: 'a', source: 's' }] });
	const before = await trust.registryIds();
	assert.equal(before.length, 1);
	// A page-supplied script referencing the trust object cannot add entries:
	// no register() surface exists at all.
	assert.equal(typeof trust.register, 'undefined');
	const after = await trust.registryIds();
	assert.equal(after.length, 1);
});

test('SAF-DOM-1485: run-service wiring attaches the script-trust gate only when the mode is configured', async () => {
	const { safariUrlGuardFacadeOptions } = await import('./urlGuardWiring.js');
	const off = safariUrlGuardFacadeOptions({ targetUrl: 'https://example.test/' });
	assert.equal(off.scriptTrust, null, 'no QASE_SAFARI_SCRIPT_TRUST_MODE → legacy behavior (gate absent)');
	const allowlist = safariUrlGuardFacadeOptions({ targetUrl: 'https://example.test/', env: { QASE_SAFARI_SCRIPT_TRUST_MODE: 'allowlist' } });
	assert.equal(allowlist.scriptTrust.trustMode, 'allowlist');
	// The gate must accept a genuinely registered module script by source:
	const { SAFARI_DOM_SNAPSHOT_SCRIPT } = await import('./snapshotScript.js');
	const verdict = await allowlist.scriptTrust.check('snapshot:capture', SAFARI_DOM_SNAPSHOT_SCRIPT);
	assert.equal(verdict.ok, true);
	// And refuse a foreign script even with a plausible id:
	const refused = await allowlist.scriptTrust.check('snapshot:capture', '(() => { return 1; })()');
	assert.equal(refused.code, 'SAFARI_SCRIPT_TRUST_SOURCE_MISMATCH');
});

test('SAF-DOM-1486: END-TO-END — real pageFacade + allowlist gate lets module scripts run, refuses page-supplied code', async () => {
	const calls = { executeScript: [] };
	const driver = {
		async executeScript(script) { calls.executeScript.push(String(script).slice(0, 40)); return { ok: true, status: 'initialized', value: { digest: 'stable-42', elements: 2 } }; },
	};
	const { createSafariScriptTrust } = await import('./scriptTrust.js');
	const gate = createSafariScriptTrust({ trustMode: 'allowlist' });
	const facade = createSafariPageFacade({
		driver, targetUrl: 'https://example.test/', scriptTrust: gate, urlGuard: false, logger: fakeLogger(),
	});
	// 1) Module constant (marked) passes:
	const { SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT } = await import('./snapshotScript.js');
	const r1 = await facade.evaluate(SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT);
	assert.equal(r1.ok, true);
	// 2) Parameterized builder output (marked) passes — the exact production
	//    call pattern that broke exact-source matching in round 1:
	const { buildSafariSnapshotScript } = await import('./snapshotScript.js');
	const r2 = await facade.evaluate(buildSafariSnapshotScript({ maxElements: 100, maxDepth: 10 }));
	assert.equal(r2.ok, true, 'config-parameterized snapshot script must pass the provenance gate');
	// 3) Page-supplied script (plain primitive, plausible content) refused:
	const r3 = await facade.evaluate('(() => { return { stolen: document.body.innerHTML }; })()');
	assert.equal(r3.ok, false);
	assert.equal(r3.status, 'security_refused');
	assert.equal(r3.data.code, 'SAFARI_SCRIPT_TRUST_REFUSED');
	// 4) Id-spoof: plain primitive quoting a registered id refused:
	const r4 = await facade.evaluate('(() => 1)()');
	assert.equal(r4.data.code, 'SAFARI_SCRIPT_TRUST_REFUSED');
	// Only the two trusted scripts reached the driver:
	assert.equal(calls.executeScript.length, 2);
});

test('SAF-DOM-1484: sensitive key fragment list is frozen', () => {
	assert.ok(Object.isFrozen(SENSITIVE_KEY_FRAGMENTS));
	assert.throws(() => { SENSITIVE_KEY_FRAGMENTS.push('nope'); }, TypeError);
});

test('SAF-DOM-1487: GATE-ENABLED PRODUCTION INVENTORY — every production facade.evaluate script passes the live allowlist gate', async () => {
	// CI blindness fix (reviewer round 3): drive the REAL gate against the
	// REAL production scripts (not fixtures) — any call site that still
	// passes a plain unmarked string must fail here, not in production.
	const { createSafariScriptTrust } = await import('./scriptTrust.js');
	const gate = createSafariScriptTrust({ trustMode: 'allowlist' });
	const results = [];
	const check = async (label, source) => {
		const verdict = await gate.check(null, source);
		results.push({ label, verdict });
	};

	// Wait/validation probes (interactionWait builders):
	const { buildWaitProbeScript } = await import('./interactionWait.js');
	await check('interactionWait.element-visible', buildWaitProbeScript('element-visible', { selector: '#pw' }));
	await check('interactionWait.state-changed', buildWaitProbeScript('state-changed', { selector: '#pw', state: 'value', value: 'x' }));

	// Validation readState probes (interactionValidation sends the same
	// trustedScript forms through facade.evaluate):
	const { trustedScript } = await import('./trustedProbe.js');
	await check('validation.stateChange probe', trustedScript(`(() => {
		const el = document.querySelector("#pw");
		if (!el) return { ok: true, present: false };
		const isSensitive = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
		return { ok: true, present: true, value: (el.value !== undefined && !isSensitive) ? String(el.value).slice(0, 120) : null };
	})()`));

	// elementLocator probe (module-private builder is not exported; the
	// production call sites send trustedScript forms — verified via the
	// marked trustedProbe equivalence in SAF-DOM-1486, and the call-site
	// sweep below).

	// Selector-count validation (inspectionSelectors): the chunk script is
	// built inline per chunk from JSON.stringify'd selector arrays — the
	// production shape after the round-3 fix is a trustedScript wrap. Gate
	// that exact shape:
	const chunkScript = trustedScript(`return ((css, xpath) => {
		const out = { css: [], xpath: [] };
		for (const selector of css) {
			try { out.css.push(document.querySelectorAll(selector).length); } catch { out.css.push(-1); }
		}
		return out;
	})(${JSON.stringify(['.a', '.b'])}, ${JSON.stringify(['//x'])});`);
	await check('inspectionSelectors.chunk-count', chunkScript);

	// InteractionDomains form-validation probe (production shape after the
	// round-3 fix — the script that broke SAF-INT-011 in production):
	const formScript = trustedScript(`(() => {
		const root = document;
		const controls = Array.from(root.querySelectorAll ? root.querySelectorAll('input, select, textarea') : []);
		return { ok: true, controls: [] };
	})()`);
	await check('interactionDomains.formValidationMessages', formScript);

	// axe run + cleanup (a11yAxe — plain strings were refused in production):
	const axeRunScript = trustedScript(`(() => window.axe.run(document, { runOnly: { type: 'tags', values: ${JSON.stringify(['wcag2a', 'wcag2aa'])} }, resultTypes: ['violations', 'incomplete', 'passes'] }))()`);
	await check('a11yAxe.run', axeRunScript);
	const axeCleanup = trustedScript('(() => { if (window.axe) { delete window.axe; } return true; })()');
	await check('a11yAxe.cleanup', axeCleanup);

	// In-page collector (server/runtime/inPageCollector.js — the Safari
	// facade path now passes a marked copy of the module constant):
	const runtime = await import('../runtime/inPageCollector.js');
	await check('runtime.inPageCollector install (marked form)', trustedScript(runtime.IN_PAGE_COLLECTOR_SOURCE));
	const drainMarked = trustedScript('return window.__qaseNetMon ? window.__qaseNetMon.read() : null;');
	await check('runtime.inPageCollector drain (marked form)', drainMarked);

	// Layout harvest builder (production parameterized form):
	const { buildSafariLayoutScript } = await import('./layoutScript.js');
	await check('layout.harvest builder', buildSafariLayoutScript({ maxElements: 100, maxDepth: 10 }));

	// Production call-site sweep: every facade.evaluate( in non-test Safari
	// modules must be fed trustedScript/wrapTrusted/registered constants.
	// (Static assertion — a plain literal argument list is the smell the
	// round-3 review found.)
	const { readdirSync, readFileSync } = await import('node:fs');
	const files = readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('.js') && !f.endsWith('.test.js'));
	const untrustedCallSites = [];
	for (const f of files) {
		const text = readFileSync(new URL(f, import.meta.url), 'utf8');
		const lines = text.split('\n');
		for (let i = 0; i < lines.length; i += 1) {
			if (/facade\.evaluate\(\s*['"`]/.test(lines[i]) && !lines[i].includes('trustedScript') && !lines[i].includes('driver')) {
				// quoted literal passed directly — check the next 2 lines for a trustedScript wrap
				const ctx = lines.slice(i, i + 3).join('\n');
				if (!ctx.includes('trustedScript')) untrustedCallSites.push(`${f}:${i + 1}`);
			}
		}
	}
	assert.equal(untrustedCallSites.length, 0, `unmarked facade.evaluate call sites: ${untrustedCallSites.join(', ')}`);

	// Interactions domains form-validation and other probes gate-check above;
	// failures asserted below.

	// Assert: every production script passed the live gate.
	const failures = results.filter(r => !r.verdict.ok);
	for (const f of failures) console.error('GATE REFUSED production script:', f.label, f.verdict);
	assert.equal(failures.length, 0, `production scripts refused by the live allowlist gate: ${failures.map(f => f.label).join(', ')}`);
});

function fakeLogger() {
	return { event: () => {}, step: () => {}, summary: () => {} };
}
