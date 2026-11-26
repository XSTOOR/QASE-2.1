import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import '../testWorkingDirectory.js';

const execFileAsync = promisify(execFile);
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/admin-bootstrap.mjs');
const EMAIL = 'cli-root@example.com';
const PASSWORD = 'bootstrap-password-123';

/**
 * #21559: Super Admin provisioning CLI — explicit, idempotent, secret-safe,
 * store atomicity and no boot-time auto-creation.
 */

async function runCli(env) {
	return execFileAsync('node', [CLI], {
		env: { ...process.env, ...env },
		cwd: process.cwd(),
		encoding: 'utf8'
	});
}

function storeEnv(dir) {
	// The CLI anchors its store to the repo root; tests redirect it to a
	// throwaway directory via the explicit override.
	return { QASE_ADMIN_STORE: path.join(dir, '.qase', 'admin', 'admins.json') };
}

test('first bootstrap provisions a super admin with forced MFA path', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'admcli-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.chdir(dir);
	const { stdout } = await runCli({ ...storeEnv(dir), QASE_ADMIN_EMAIL: EMAIL, QASE_ADMIN_PASSWORD: PASSWORD });
	assert.match(stdout, /Provisioned super_admin/);
	assert.match(stdout, /MFA enrollment is required/);
	// The printed envelope never contains the password itself.
	assert.ok(!stdout.includes(PASSWORD));

	const store = path.join(dir, '.qase', 'admin', 'admins.json');
	const mode = (await stat(store)).mode & 0o777;
	assert.equal(mode, 0o600, 'store must be mode 0600');
	const body = await readFile(store, 'utf8');
	const parsed = JSON.parse(body);
	assert.equal(parsed.admins.length, 1);
	assert.equal(parsed.admins[0].email, EMAIL);
	assert.equal(parsed.admins[0].role, 'super_admin');
	assert.match(parsed.admins[0].passwordHash, /^scrypt\$/);
	assert.ok(!body.includes(PASSWORD), 'no plaintext password at rest');
});

test('re-running bootstrap for an existing email is a no-op that refuses silently-safe', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'admcli-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.chdir(dir);
	await runCli({ ...storeEnv(dir), QASE_ADMIN_EMAIL: EMAIL, QASE_ADMIN_PASSWORD: PASSWORD });
	const { stdout } = await runCli({ ...storeEnv(dir), QASE_ADMIN_EMAIL: EMAIL, QASE_ADMIN_PASSWORD: 'other' });
	assert.match(stdout, /already exists/);
	assert.match(stdout, /Provisioning skipped/);
	const body = await readFile(path.join(dir, '.qase', 'admin', 'admins.json'), 'utf8');
	assert.equal(JSON.parse(body).admins.length, 1, 'no duplicate admin created');
});

test('generated-password mode prints the one-time password exactly once', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'admcli-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.chdir(dir);
	// No QASE_ADMIN_PASSWORD; stdin supplies a blank line so the prompt takes
	// the generate path. Piped stdin avoids inheriting the test runner's tty.
	const child = spawn('node', [CLI], {
		env: { ...process.env, ...storeEnv(dir), QASE_ADMIN_EMAIL: EMAIL, QASE_ADMIN_PASSWORD: '' },
		cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe']
	});
	child.stdin.end('\n');
	const { stdout } = await new Promise((resolve, reject) => {
		let out = '';
		let err = '';
		child.stdout.on('data', chunk => { out += chunk; });
		child.stderr.on('data', chunk => { err += chunk; });
		child.on('error', reject);
		child.on('close', code => code === 0 ? resolve({ stdout: out }) : reject(new Error(err || `exit ${code}`)));
	});
	assert.match(stdout, /Generated initial password \(shown once\): [A-Za-z0-9_-]{20,}/);
	const body = await readFile(path.join(dir, '.qase', 'admin', 'admins.json'), 'utf8');
	assert.ok(!body.includes('Generated initial password'));
	assert.match(JSON.parse(body).admins[0].passwordHash, /^scrypt\$/);
});

test('invalid email exits non-zero without creating a store', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'admcli-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.chdir(dir);
	await assert.rejects(
		runCli({ ...storeEnv(dir), QASE_ADMIN_EMAIL: 'not-an-email', QASE_ADMIN_PASSWORD: PASSWORD }),
		error => {
			assert.ok(error.stderr.includes('Provisioning failed') || /email/i.test(error.stderr),
				`unexpected stderr: ${error.stderr}`);
			return true;
		}
	);
	const body = await readFile(path.join(dir, '.qase', 'admin', 'admins.json'), 'utf8')
		.catch(() => null);
	assert.equal(body, null, 'no store written for invalid input');
});

test('unknown role is rejected', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'admcli-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.chdir(dir);
	await assert.rejects(
		runCli({ ...storeEnv(dir), QASE_ADMIN_EMAIL: EMAIL, QASE_ADMIN_PASSWORD: PASSWORD, QASE_ADMIN_ROLE: 'root' }),
		error => {
			assert.ok(/role/i.test(error.stderr), `unexpected stderr: ${error.stderr}`);
			return true;
		}
	);
});
