import { createAuditLog } from './auditLog.js';

/**
 * Security-event stream (#21560, Phase 2).
 *
 * Security events ARE audit records with actionType 'security' — a derived
 * view over the append-only ledger rather than a parallel store (single
 * source of truth, no divergence). This module provides the emit helpers and
 * the read view.
 *
 * Emitters are wired in adminApi.js: failed logins, MFA failures/lockouts,
 * permission denials, session revocations, suspensions, MFA resets.
 */

const SECURITY_EVENT_SEVERITY = Object.freeze({
	admin_login_failed: 'warning',
	admin_login_locked: 'critical',
	admin_login_suspension_blocked: 'critical',
	admin_mfa_failed: 'warning',
	admin_mfa_locked: 'critical',
	admin_permission_denied: 'warning',
	admin_csrf_rejected: 'warning',
	admin_session_revoked: 'info',
	admin_suspended: 'warning',
	admin_mfa_reset: 'critical',
	admin_role_assigned: 'critical',
	admin_recovery_code_used: 'warning',
	stuck_runs_detected: 'warning',
	maintenance_enabled: 'critical',
	maintenance_disabled: 'info'
});

export function createSecurityEvents(options = {}) {
	const auditLog = options.auditLog ?? createAuditLog(options);

	function emit(event, { actorAdminId, actorRole, actorEmail, requestId, metadata, targetId } = {}) {
		const severity = SECURITY_EVENT_SEVERITY[event];
		if (!severity) {
			throw new Error(`Unknown security event: ${event}`);
		}
		return auditLog.append({
			action: event,
			actionType: 'security',
			severity,
			outcome: securityOutcome(event),
			actorAdminId, actorRole, actorEmail, requestId,
			targetType: 'admin',
			targetId: targetId ?? actorAdminId,
			metadata
		});
	}

	function list(filters = {}) {
		return auditLog.list({ ...filters, actionType: 'security' });
	}

	return Object.freeze({ emit, list });
}

function securityOutcome(event) {
	// Login/MFA failures and denials are the observed security-relevant
	// outcomes; administrative actions (suspension, role assignment, MFA
	// reset) themselves succeeded — their record outcome is 'success' while
	// severity still flags criticality.
	switch (event) {
		case 'admin_login_failed':
		case 'admin_login_locked':
		case 'admin_login_suspension_blocked':
		case 'admin_mfa_failed':
		case 'admin_mfa_locked':
		case 'admin_permission_denied':
		case 'admin_csrf_rejected':
			return 'failed';
		default:
			return 'success';
	}
}
