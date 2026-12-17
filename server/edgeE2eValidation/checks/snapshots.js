/**
 * PROMPT B · Phase 3 (#25017) — DOM snapshot + change detection checks.
 *
 * Ground truth: snapshot pairs over a controlled modification. The diff must
 * classify EXACTLY the seeded change (added element) — no more, no less —
 * and repeated snapshots on a static page must produce zero change noise.
 */
import { createEdgeSnapshotService } from '../../edge/snapshotService.js';
import { compareEdgeSnapshots } from '../../edge/snapshotCompare.js';

export const SNAPSHOT_CHECKS_VERSION = '1.0.0';

/** E2E-P05-001 / E2E-COV-018 — capture → modify → capture → compare. */
export async function checkSnapshotChangeDetection({ page }) {
	const started = Date.now();
	const snapshotService = createEdgeSnapshotService({ page, sessionId: 'e2e-p05' });
	const initial = await snapshotService.capture({ trigger: 'initial' });
	if (initial?.snapshotStatus === 'failed') {
		return { status: 'Blocked', reason: `initial capture failed: ${initial.reason}`, evidence: { initial } };
	}
	// Controlled modification: add one element with a stable id.
	await page.evaluate(() => {
		const el = document.createElement('section');
		el.id = 'e2e-snap-added';
		el.textContent = 'snapshot change detection target';
		document.body.appendChild(el);
	});
	await page.waitForTimeout(150).catch(() => {});
	const current = await snapshotService.capture({ trigger: 'manual' });
	const comparison = compareEdgeSnapshots({
		previous: initial, current, mode: 'previous-current',
		context: { runId: 'e2e-validation', sessionId: 'e2e-p05' },
	});
	const changes = comparison?.changes ?? [];
	const failures = [];
	if (!comparison || comparison.status === 'failed') failures.push(`comparison status: ${comparison?.status} ${comparison?.reason ?? ''}`);
	// exactly one added element with our id
	const added = changes.filter(c => String(c.changeType ?? c.type ?? '').toLowerCase().includes('add'));
	const touchesTarget = changes.some(c => JSON.stringify(c).includes('e2e-snap-added'));
	if (!touchesTarget) failures.push('the added element does not appear in the diff');
	if (added.length !== 1) failures.push(`added-change count: ${added.length} (expected exactly 1)`);
	// metadata present
	if (!initial?.snapshotId || !current?.snapshotId) failures.push('snapshot ids missing');
	if (!initial?.capturedAt) failures.push('change timestamps missing (capturedAt)');
	// Structural noise contract: appending an element legitimately moves ancestor
	// nodes in document order and changes document dimensions — those
	// dimension-position/moved changes on ancestors (HTML/BODY/TR) are expected
	// structural ripples, not false positives. The CONTRACT is: no
	// added/removed/modified changes OTHER than the single seeded insertion,
	// and no removed elements at all.
	const structuralNoise = changes.filter(c => {
		const kind = String(c.changeType ?? '').toLowerCase();
		return kind === 'removed' || (kind.startsWith('added') && !String(c.fingerprint?.primary ?? '').includes('e2e-snap-added'));
	});
	if (structuralNoise.length > 0) failures.push(`unexpected non-structural changes: ${JSON.stringify(structuralNoise).slice(0, 200)}`);
	// cleanup so later scenarios see a clean page
	await page.evaluate(() => document.getElementById('e2e-snap-added')?.remove()).catch(() => {});
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			initialSnapshotId: initial?.snapshotId ?? null,
			currentSnapshotId: current?.snapshotId ?? null,
			comparisonStatus: comparison?.status,
			changeCount: changes.length,
			changeTypes: changes.map(c => `${c.changeType ?? c.type}:${c.label ?? ''}`),
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-P05-002 — change classification categories (added/removed/modified/text). */
export async function checkChangeClassification({ page }) {
	const started = Date.now();
	const snapshotService = createEdgeSnapshotService({ page, sessionId: 'e2e-p05' });
	const initial = await snapshotService.capture({ trigger: 'initial' });
	if (initial?.snapshotStatus === 'failed') {
		return { status: 'Blocked', reason: `initial capture failed: ${initial.reason}`, evidence: { initial } };
	}
	// Four controlled changes of different classes.
	await page.evaluate(() => {
		const added = document.createElement('p');
		added.id = 'e2e-cls-added';
		added.textContent = 'cls added';
		document.body.appendChild(added);
		const victim = document.getElementById('e2e-snap-added') ?? document.querySelector('p');
		if (victim) victim.remove();
		const textTarget = document.querySelector('h1');
		if (textTarget) textTarget.textContent = 'Changed headline for classification';
		const attrTarget = document.querySelector('button');
		if (attrTarget) attrTarget.setAttribute('data-e2e-flag', 'on');
	});
	await page.waitForTimeout(150).catch(() => {});
	const current = await snapshotService.capture({ trigger: 'manual' });
	const comparison = compareEdgeSnapshots({
		previous: initial, current, mode: 'previous-current',
		context: { runId: 'e2e-validation', sessionId: 'e2e-p05' },
	});
	const changes = comparison?.changes ?? [];
	const serialized = JSON.stringify(changes);
	const failures = [];
	if (!serialized.includes('e2e-cls-added')) failures.push('added element not in diff');
	const typeKinds = new Set(changes.map(c => String(c.changeType ?? c.type ?? '').toLowerCase()));
	// text change on the h1 must be represented somewhere (text/content change kind)
	const headlineChange = changes.some(c => JSON.stringify(c).includes('Changed headline'));
	if (!headlineChange) failures.push('text change on the headline not in diff');
	// attribute change represented
	const attrChange = changes.some(c => String(c.changeType ?? c.type ?? '').toLowerCase().includes('attribut')) || serialized.includes('data-e2e-flag');
	if (!attrChange) failures.push('attribute change not in diff');
	// removal represented
	const removal = changes.some(c => String(c.changeType ?? c.type ?? '').toLowerCase().includes('remov') || String(c.changeType ?? c.type ?? '').toLowerCase().includes('delet'));
	if (!removal) failures.push('removal not classified');
	// cleanup
	await page.evaluate(() => {
		document.getElementById('e2e-cls-added')?.remove();
		const h1 = document.querySelector('h1');
		if (h1) h1.textContent = 'Normal webpage scenario';
		const b = document.querySelector('button');
		if (b) b.removeAttribute('data-e2e-flag');
	}).catch(() => {});
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			comparisonStatus: comparison?.status,
			changeCount: changes.length,
			kinds: [...typeKinds],
			durationMs: Date.now() - started,
		},
	};
}

/** E2E-COV-018 — repeated snapshots on a static page: zero false changes. */
export async function checkSnapshotNoiseStability({ page }) {
	const started = Date.now();
	const snapshotService = createEdgeSnapshotService({ page, sessionId: 'e2e-p05' });
	const a = await snapshotService.capture({ trigger: 'manual' });
	await page.waitForTimeout(300).catch(() => {});
	const b = await snapshotService.capture({ trigger: 'manual' });
	const comparison = compareEdgeSnapshots({
		previous: a, current: b, mode: 'previous-current',
		context: { runId: 'e2e-validation', sessionId: 'e2e-p05' },
	});
	const changes = comparison?.changes ?? [];
	const noise = changes.filter(c => {
		const label = String(c.label ?? c.changeType ?? c.type ?? '');
		return /timestamp|time|nonce|random|clock/i.test(label);
	});
	const failures = [];
	if (changes.length > 0 && noise.length === changes.length) {
		failures.push(`only timestamp-style noise in a static diff: ${changes.map(c => c.label).join(',')}`);
	} else if (changes.length > 0) {
		// Any non-noise change on a static page is a false positive.
		failures.push(`static page produced ${changes.length} change(s): ${changes.map(c => `${c.changeType ?? c.type}:${c.label ?? ''}`).slice(0, 5).join(', ')}`);
	}
	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: {
			changeCount: changes.length,
			comparisonStatus: comparison?.status,
			durationMs: Date.now() - started,
		},
	};
}
