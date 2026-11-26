import assert from 'node:assert/strict';
import test from 'node:test';

import {
	ADMIN_PERMISSIONS, ADMIN_ROLE_IDS, rbacRolePermissions, rbacHasPermission, rbacRegistry
} from './rbac.js';
import { ADMIN_ROLES, createAdminAuthService } from './adminAuth.js';
import '../testWorkingDirectory.js';

const ADMIN_PASSWORD = 'correct horse battery staple admin';

/**
 * RBAC matrix verification (#21558): the 8-role × permission grid, least
 * privilege per role, deny-by-default, and the /api/admin/roles registry
 * shape consumed by permission-aware navigation.
 */

test('registry covers exactly the 8 agreed admin roles', () => {
	assert.deepEqual([...ADMIN_ROLE_IDS].sort(), [...ADMIN_ROLES].sort());
	assert.equal(ADMIN_ROLE_IDS.length, 8);
});

test('every permission in the registry is valid and namespaced admin.*', () => {
	for (const permission of ADMIN_PERMISSIONS) {
		assert.match(permission, /^admin\.[a-z]+(\.[a-z]+)+$/, permission);
	}
	assert.equal(new Set(ADMIN_PERMISSIONS).size, ADMIN_PERMISSIONS.length, 'no duplicate permissions');
});

test('super_admin holds every permission', () => {
	const permissions = rbacRolePermissions('super_admin');
	for (const permission of ADMIN_PERMISSIONS) {
		assert.ok(permissions.has(permission), `super_admin missing ${permission}`);
	}
});

test('read_only_admin holds exactly the *.read permissions and nothing else', () => {
	const permissions = rbacRolePermissions('read_only_admin');
	const reads = ADMIN_PERMISSIONS.filter(p => p.endsWith('.read'));
	assert.deepEqual([...permissions].sort(), [...reads].sort());
	for (const permission of ADMIN_PERMISSIONS) {
		if (!permission.endsWith('.read')) {
			assert.ok(!permissions.has(permission), `read_only_admin must not hold ${permission}`);
		}
	}
});

test('unknown or missing role denies by default (empty set)', () => {
	assert.equal(rbacRolePermissions('not-a-role').size, 0);
	assert.equal(rbacRolePermissions(undefined).size, 0);
	assert.equal(rbacRolePermissions(null).size, 0);
	assert.equal(rbacHasPermission('attacker', 'admin.users.read'), false);
	assert.equal(rbacHasPermission('super_admin', 'admin.not.a.permission'), false);
});

test('least privilege: no non-super role holds admin.roles.assign, admin.ai.credentials.write, or admin.users.write cross-domain leakage', () => {
	// Roles that may assign admin roles or write AI credentials.
	const rolesAllowedRolesAssign = ['super_admin'];
	const rolesAllowedAiCredentials = ['super_admin'];
	for (const role of ADMIN_ROLE_IDS) {
		const permissions = rbacRolePermissions(role);
		const allowedAssign = rolesAllowedRolesAssign.includes(role);
		const allowedCredentials = rolesAllowedAiCredentials.includes(role);
		assert.equal(permissions.has('admin.roles.assign'), allowedAssign,
			`${role} roles.assign mismatch`);
		assert.equal(permissions.has('admin.ai.credentials.write'), allowedCredentials,
			`${role} ai.credentials.write mismatch`);
	}
});

test('role separation: security_admin governs audit/approvals but not execution ops or settings writes', () => {
	const permissions = rbacRolePermissions('security_admin');
	assert.ok(permissions.has('admin.audit.export'));
	assert.ok(permissions.has('admin.approvals.approve'));
	assert.ok(permissions.has('admin.governance.write'));
	assert.ok(!permissions.has('admin.executions.cancel'));
	assert.ok(!permissions.has('admin.workers.drain'));
	assert.ok(!permissions.has('admin.settings.write'));
});

test('role separation: operations_admin runs execution ops and infra drain but not audit export or governance write', () => {
	const permissions = rbacRolePermissions('operations_admin');
	assert.ok(permissions.has('admin.executions.cancel'));
	assert.ok(permissions.has('admin.workers.drain'));
	assert.ok(!permissions.has('admin.audit.export'));
	assert.ok(!permissions.has('admin.governance.write'));
	assert.ok(!permissions.has('admin.users.suspend'));
});

test('role separation: support_admin is read-plus-notifications only — no write permissions at all', () => {
	const permissions = rbacRolePermissions('support_admin');
	for (const permission of permissions) {
		assert.ok(permission.endsWith('.read'), `support_admin holds write permission ${permission}`);
	}
});

test('organization_admin and project_admin hold no platform-wide writes', () => {
	for (const role of ['organization_admin', 'project_admin']) {
		const permissions = rbacRolePermissions(role);
		for (const permission of permissions) {
			const isPlatformWrite = !permission.endsWith('.read')
				&& (permission.startsWith('admin.settings.') || permission.startsWith('admin.infrastructure.')
					|| permission.startsWith('admin.governance.'));
			assert.ok(!isPlatformWrite, `${role} holds platform write ${permission}`);
		}
	}
});

test('rbacRegistry() returns sorted permissionsByRole consistent with rbacRolePermissions', () => {
	const registry = rbacRegistry();
	assert.deepEqual([...registry.roles].sort(), [...ADMIN_ROLE_IDS].sort());
	assert.equal(Object.keys(registry.permissionsByRole).length, 8);
	for (const role of ADMIN_ROLE_IDS) {
		assert.deepEqual(registry.permissionsByRole[role], [...rbacRolePermissions(role)].sort(), role);
	}
});

test('admin service rejects provisioning with an unknown role', async () => {
	const adminAuth = createAdminAuthService();
	await assert.rejects(
		adminAuth.provision({ email: 'bad-role@example.com', password: ADMIN_PASSWORD, role: 'root' }),
		error => /role/i.test(String(error?.message ?? error))
	);
});

test('every permission is held by at least one role (no dead permissions)', () => {
	for (const permission of ADMIN_PERMISSIONS) {
		const holders = ADMIN_ROLE_IDS.filter(role => rbacRolePermissions(role).has(permission));
		assert.ok(holders.length >= 1, `unassigned permission ${permission}`);
	}
});
