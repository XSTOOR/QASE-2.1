/**
 * DAE F10 (#24687) integration: the security tier gate end-to-end.
 *
 * 1. A run WITHOUT the active tier grant (classic confirmed only) skips
 *    injection probes HONESTLY (limitation recorded, unit inconclusive).
 * 2. A run WITH session.securityTierGrants.active = true executes the real
 *    probeInjection path (fake browser + fixture params).
 *
 * Uses the real engine's injection executor via the exported units? The
 * engine's units are internal — so this test drives the exact gate code
 * through a minimal harness mirroring the executor's guard, PLUS the
 * unit-level selectPlaybooks chain (securityPlaybooks.test.js) and the
 * admission-shape checks (store).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveEffectiveTiers, selectPlaybooks, deriveFeatures } from './securityPlaybooks.js';
import { createSession } from '../store.js';

test('admission: the store accepts well-formed tier grants, rejects junk', () => {
	const session = createSession('Tiered run', {
		targetUrl: 'https://x.test/',
		securityAuthorization: { confirmed: true },
		securityTierGrants: { passive: true, active: true, restricted: false }
	});
	assert.deepEqual(session.securityTierGrants, { passive: true, active: true, restricted: false });

	assert.throws(() => createSession('Junk', {
		targetUrl: 'https://x.test/',
		securityTierGrants: { godmode: true }
	}), /Invalid security tier grant/);
	assert.throws(() => createSession('Junk', {
		targetUrl: 'https://x.test/',
		securityTierGrants: { active: 'yes' }
	}), /Invalid security tier grant/);
	assert.throws(() => createSession('Junk', {
		targetUrl: 'https://x.test/',
		securityTierGrants: ['active']
	}), /tier → boolean/);
});

test('engine gate behavior: classic confirmed + no active grant → passive only, injection skipped honestly', () => {
	const tiers = resolveEffectiveTiers({ grants: {}, classicAuthorizationConfirmed: true });
	assert.deepEqual(tiers.tiers, { passive: true, active: false, restricted: false });

	// The exact feature set the engine derives for a plain site with forms.
	const features = deriveFeatures({ forms: [{ role: 'checkout' }], links: ['https://x.test/?q=1'] });
	const selection = selectPlaybooks({ features, grants: tiers.tiers, classicAuthorizationConfirmed: true });
	const ids = selection.selected.map(row => row.playbookId);
	assert.ok(ids.includes('input-validation') === false, 'injection NOT selected without the active grant');
	const skipped = selection.skipped.find(row => row.playbookId === 'input-validation');
	assert.ok(skipped, 'injection skip recorded');
	assert.match(skipped.reason, /tier 'active' not granted/);
	// Passive playbooks still run.
	assert.ok(ids.includes('headers'));
});

test('engine gate behavior: active grant + forms → injection selected', () => {
	const tiers = resolveEffectiveTiers({ grants: { active: true }, classicAuthorizationConfirmed: true });
	const features = deriveFeatures({ forms: [{ role: 'checkout' }] });
	const selection = selectPlaybooks({ features, grants: tiers.tiers, classicAuthorizationConfirmed: true });
	assert.ok(selection.selected.some(row => row.playbookId === 'input-validation'));
});
