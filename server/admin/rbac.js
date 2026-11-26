/**
 * Admin RBAC matrix (#21520, Phase 1).
 *
 * Single permission registry for the whole admin plane. Every route enforces
 * one permission via requirePermission(); the matrix test asserts the exact
 * role × permission grid.
 */

export const ADMIN_ROLE_IDS = Object.freeze([
	'super_admin', 'platform_admin', 'organization_admin', 'project_admin',
	'security_admin', 'operations_admin', 'support_admin', 'read_only_admin'
]);

/**
 * Permission registry. Naming: admin.<domain>.<action>. Read permissions are
 * required for every view; write permissions gate mutations; admin.* grants
 * for the cross-cutting workflows (approvals, audit, governance).
 */
export const ADMIN_PERMISSIONS = Object.freeze([
	// Users, organizations, projects
	'admin.users.read', 'admin.users.write', 'admin.users.suspend',
	'admin.organizations.read', 'admin.organizations.write', 'admin.organizations.archive',
	'admin.projects.read', 'admin.projects.write',
	'admin.roles.read', 'admin.roles.assign',
	// Dashboard, usage, reports
	'admin.dashboard.read', 'admin.usage.read', 'admin.usage.quotas.write', 'admin.reports.read',
	// Executions (QA/SQA/Founder)
	'admin.executions.read', 'admin.executions.cancel', 'admin.executions.retry',
	'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
	// AI
	'admin.ai.providers.read', 'admin.ai.models.read', 'admin.ai.models.write',
	'admin.ai.credentials.write', 'admin.ai.policies.write', 'admin.ai.usage.read',
	// Infrastructure
	'admin.infrastructure.read', 'admin.workers.read', 'admin.workers.drain',
	'admin.queues.read',
	// Security & audit
	'admin.audit.read', 'admin.audit.export', 'admin.security.read',
	'admin.approvals.request', 'admin.approvals.read', 'admin.approvals.approve',
	// Governance & settings
	'admin.governance.read', 'admin.governance.write',
	'admin.settings.read', 'admin.settings.write',
	// Notifications
	'admin.notifications.read', 'admin.notifications.write'
]);

const READ_ONLY_PERMISSIONS = Object.freeze(ADMIN_PERMISSIONS.filter(permission => permission.endsWith('.read')));

/**
 * Role → permission mapping. super_admin holds everything; read_only_admin
 * holds exactly the *.read set. The other six roles receive curated sets that
 * match their operational domain — least privilege, full coverage of their
 * module, no cross-domain write access.
 */
const ROLE_MATRIX = Object.freeze({
	super_admin: new Set(ADMIN_PERMISSIONS),
	platform_admin: new Set([
		'admin.users.read', 'admin.users.write', 'admin.users.suspend',
		'admin.organizations.read', 'admin.organizations.write', 'admin.organizations.archive',
		'admin.projects.read', 'admin.projects.write',
		'admin.roles.read',
		'admin.dashboard.read', 'admin.usage.read', 'admin.usage.quotas.write', 'admin.reports.read',
		'admin.executions.read', 'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
		'admin.ai.providers.read', 'admin.ai.models.read', 'admin.ai.usage.read',
		'admin.infrastructure.read', 'admin.workers.read', 'admin.queues.read',
		'admin.audit.read', 'admin.audit.export', 'admin.security.read',
		'admin.approvals.request', 'admin.approvals.read', 'admin.approvals.approve',
		'admin.governance.read',
		'admin.settings.read', 'admin.settings.write',
		'admin.notifications.read', 'admin.notifications.write'
	]),
	organization_admin: new Set([
		'admin.users.read', 'admin.users.write', 'admin.users.suspend',
		'admin.organizations.read', 'admin.organizations.write',
		'admin.projects.read', 'admin.projects.write',
		'admin.roles.read',
		'admin.dashboard.read', 'admin.usage.read', 'admin.reports.read',
		'admin.executions.read', 'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
		'admin.ai.providers.read', 'admin.ai.models.read', 'admin.ai.usage.read',
		'admin.audit.read',
		'admin.approvals.request', 'admin.approvals.read',
		'admin.governance.read',
		'admin.notifications.read'
	]),
	project_admin: new Set([
		'admin.users.read',
		'admin.organizations.read',
		'admin.projects.read', 'admin.projects.write',
		'admin.dashboard.read', 'admin.usage.read',
		'admin.executions.read', 'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
		'admin.executions.cancel', 'admin.executions.retry',
		'admin.ai.models.read', 'admin.ai.usage.read',
		'admin.approvals.request', 'admin.approvals.read',
		'admin.notifications.read'
	]),
	security_admin: new Set([
		'admin.users.read', 'admin.users.suspend',
		'admin.organizations.read', 'admin.projects.read',
		'admin.dashboard.read', 'admin.usage.read', 'admin.reports.read',
		'admin.audit.read', 'admin.audit.export', 'admin.security.read',
		'admin.approvals.read', 'admin.approvals.approve',
		'admin.governance.read', 'admin.governance.write',
		'admin.settings.read',
		'admin.notifications.read'
	]),
	operations_admin: new Set([
		'admin.organizations.read', 'admin.projects.read',
		'admin.users.read',
		'admin.dashboard.read', 'admin.usage.read', 'admin.usage.quotas.write', 'admin.reports.read',
		'admin.executions.read', 'admin.executions.cancel', 'admin.executions.retry',
		'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
		'admin.ai.providers.read', 'admin.ai.models.read', 'admin.ai.usage.read', 'admin.ai.policies.write',
		'admin.infrastructure.read', 'admin.workers.read', 'admin.workers.drain', 'admin.queues.read',
		'admin.security.read',
		'admin.approvals.request', 'admin.approvals.read',
		'admin.settings.read',
		'admin.notifications.read'
	]),
	support_admin: new Set([
		'admin.users.read',
		'admin.organizations.read', 'admin.projects.read',
		'admin.dashboard.read',
		'admin.executions.read', 'admin.qa.read', 'admin.sqa.read', 'admin.founder.read',
		'admin.ai.providers.read', 'admin.ai.usage.read',
		'admin.audit.read',
		'admin.notifications.read'
	]),
	read_only_admin: new Set(READ_ONLY_PERMISSIONS)
});

export function rbacRolePermissions(role) {
	const permissions = ROLE_MATRIX[role];
	return permissions ?? new Set();
}

export function rbacHasPermission(role, permission) {
	return rbacRolePermissions(role).has(permission);
}

/** Registry view for /api/admin/roles and the UI's permission-aware nav. */
export function rbacRegistry() {
	return {
		roles: ADMIN_ROLE_IDS,
		permissions: ADMIN_PERMISSIONS,
		permissionsByRole: Object.fromEntries(
			ADMIN_ROLE_IDS.map(role => [role, [...rbacRolePermissions(role)].sort()])
		)
	};
}
