#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createAdminAuthService } from '../server/admin/adminAuth.js';

/**
 * Explicit Super Admin provisioning CLI (#21521).
 *
 * The admin identity store is anchored to the repository root — NOT the
 * invocation cwd — so running the CLI from any directory always touches
 * the same .qase/admin/admins.json the live server reads. The store path
 * can be overridden with QASE_ADMIN_STORE (tests use a throwaway directory).
 *
 * Usage:
 *   QASE_ADMIN_EMAIL=you@example.com QASE_ADMIN_PASSWORD='...' npm run admin:bootstrap
 *   npm run admin:bootstrap            # interactive prompts
 *
 * Never auto-creates admins at boot — the only path to an admin account is
 * this script (or a super-admin API call in a later phase). Idempotent:
 * re-running with an existing email reports the existing admin instead of
 * duplicating. MFA enrollment is forced on first login.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_STORE = process.env.QASE_ADMIN_STORE
	? path.resolve(process.env.QASE_ADMIN_STORE)
	: path.join(REPO_ROOT, '.qase', 'admin', 'admins.json');

async function ask(question) {
	const rl = createInterface({ input: stdin, output: stdout });
	try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

async function main() {
	let email = process.env.QASE_ADMIN_EMAIL;
	let password = process.env.QASE_ADMIN_PASSWORD;

	const adminAuth = createAdminAuthService({ file: ADMIN_STORE });

	if (!email) email = await ask('New administrator email: ');
	if (!email) {
		console.error('An email address is required.');
		process.exitCode = 1;
		return;
	}

	const existing = (await adminAuth.listAdmins()).find(admin => admin.email === email.toLowerCase());
	if (existing) {
		console.log(`An administrator already exists for ${email}: id=${existing.id} role=${existing.role} status=${existing.status} mfaEnrolled=${existing.mfaEnrolled}`);
		console.log('Provisioning skipped. Use the API (super admin) to reset MFA or change the password.');
		return;
	}

	if (!password) {
		password = await ask('Initial password (min 8 chars; blank to generate): ');
		if (!password) {
			const bytes = new Uint8Array(18);
			(await import('node:crypto')).getRandomValues(bytes);
			password = Buffer.from(bytes).toString('base64url');
			console.log(`\nGenerated initial password (shown once): ${password}\n`);
		}
	}

	const role = process.env.QASE_ADMIN_ROLE || 'super_admin';
	try {
		const admin = await adminAuth.provision({ email, password, role });
		console.log(`Provisioned ${admin.role} ${admin.email} (${admin.id}).`);
		console.log('MFA enrollment is required on first login: /api/admin/auth/login → /api/admin/auth/mfa/verify.');
	} catch (error) {
		console.error(`Provisioning failed: ${error.message}`);
		process.exitCode = 1;
	}
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
