/**
 * Phase 14 P14-1 (#25128): request-scope access guard shared by the hardened
 * route surfaces (bugs, reruns, config, environments, security grants,
 * artifacts).
 *
 * Policy: authenticated viewer/pilot roles are read-only — every mutation of
 * shared QA/instance state requires owner/admin/developer. Owner-scoped
 * resources (a run) additionally allow the owning non-viewer.
 */
export const EXECUTION_ROLES = Object.freeze(['owner', 'admin', 'developer']);
export const READ_ONLY_ROLES = Object.freeze(['viewer', 'pilot']);

/**
 * Gate a mutating operation. Returns true when allowed. When denied, sends
 * 403 with the audit record already written (never throws into the request).
 * `authRequired=false` deployments (no authService) pass through — the /api
 * middleware already injects an ambient actor, and unauthenticated instances
 * keep their previous single-tenant behavior (pinned by app.test.js).
 */
export function requireExecutionRole({ request, response, auditLog, operation, resourceType, resourceId, authRequired }) {
	const role = request.auth?.role;
	if (!authRequired) return true;
	if (EXECUTION_ROLES.includes(role)) return true;
	auditRecord(auditLog, {
		category: 'security-event',
		operation: operation,
		resourceType,
		resourceId,
		outcome: 'DENIED',
		authorizationDecision: role ? `role=${role}` : 'no-role',
		request,
	});
	if (response && !response.headersSent) {
		response.status(403).json({ error: 'This action is limited to owners, admins, and developers.', code: 'QASE_FORBIDDEN_ROLE' });
	}
	return false;
}

/**
 * Owner-or-execution-role access to a single resource (a run). The owning
 * user always passes regardless of role; a viewer/pilot who is NOT the owner
 * is denied. Non-owner developer/admin pass.
 */
export function authorizeRunAccess({ session, request, authRequired }) {
	if (!authRequired) return { allowed: true, reason: 'owner' };
	const actorUserId = request.auth?.userId;
	const ownerId = session?.ownerUserId ?? null;
	if (ownerId && actorUserId && ownerId === actorUserId) {
		return { allowed: true, reason: 'owner' };
	}
	if (EXECUTION_ROLES.includes(request.auth?.role)) {
		return { allowed: true, reason: `role=${request.auth.role}` };
	}
	return { allowed: false, reason: 'non-owner' };
}

/** Safe audit wrapper — audit failures NEVER break the request. */
export function auditRecord(auditLog, { request, category, operation, resourceType, resourceId, outcome, authorizationDecision, detail }) {
	try {
		return auditLog?.record?.({
			userId: request?.auth?.userId ?? null,
			projectId: null,
			category,
			operation,
			resourceType,
			resourceId,
			outcome,
			authorizationDecision,
			detail: detail ?? undefined,
			at: Date.now(),
		}) ?? null;
	} catch {
		return null;
	}
}
