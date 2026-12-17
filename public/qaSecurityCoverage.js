// Interpret saved evidence only. These rows neither schedule checks nor add
// passes to the report. A broad scenario may have several unrelated outcomes.
export function securityOutcomes({ id, auth, mapped, pages, scenarios, findings }) {
	const observed = (title, reason, checks = []) => outcome(title, 'Observed', reason, checks);
	const missing = (title, reason, checks = []) => outcome(title, 'Unverified', reason, checks);
	const noTarget = (title, reason) => outcome(title, 'No target', reason);
	const issue = (title, reason, checks) => outcome(title, 'Finding recorded', reason, checks);
	const outcome = (title, status, reason, checks = []) => ({ title, status, reason, checkIds: checks.map(check => check.id) });
	const checksFor = unit => scenarios.filter(check => check.unit === unit);
	const recorded = (checks, detector) => checks.filter(check => findings.some(finding =>
		finding.detector === detector && (finding.scenarioIds ?? [finding.scenarioId]).includes(check.id)));
	const withEvidence = (checks, pattern) => checks.filter(check => check.tested > 0 &&
		check.evidence?.some(line => pattern.test(line)));

	switch (id) {
	case 'security_authentication': {
		if (mapped && auth.detected === false && !auth.signedIn && !auth.blockedReason)
			return [noTarget('Sign-in and session checks', 'No sign-in entry was detected on the mapped pages.')];
		const signin = auth.blockedReason ? outcome('Sign-in', 'Blocked', auth.blockedReason)
			: auth.signedIn ? observed('Sign-in', 'A signed-in session was recorded.')
				: missing('Sign-in', 'No verified sign-in was recorded.');
		const reload = auth.signedIn && /reload kept the session/i.test(auth.verifiedBy ?? '')
			? observed('Session after reload', 'The browser remained signed in after reload.')
			: missing('Session after reload', 'No linked reload outcome was recorded.');
		return [signin, reload, missing('Rejected credentials', 'No verified rejection outcome was recorded.'),
			missing('Session after sign-out', 'No verified session invalidation was recorded.')];
	}
	case 'security_authorization': {
		const anonymous = checksFor('authz');
		const roles = checksFor('roles');
		if (mapped && !anonymous.length && !roles.length && !pages.some(page => page.auth === 'protected'))
			return [noTarget('Protected routes and roles', 'No protected page or role check was identified in this run.')];
		const refused = withEvidence(anonymous, /signed out → .+ ✓$/);
		const exposed = recorded(anonymous, 'authz.protected_page_public');
		const signedOut = exposed.length
			? issue('Signed-out access', 'The report contains a confirmed access finding for a protected page.', exposed)
			: refused.length
				? observed('Signed-out access', refused.length + ' check(s) recorded a refusal or sign-in redirect.', refused)
				: missing('Signed-out access', 'No verified refusal or redirect was recorded.', anonymous);
		return [signedOut, missing('Differences between roles or accounts',
			'The report has no verified comparison between two roles or accounts.', roles)];
	}
	case 'security_input_validation': {
		const checks = checksFor('forms');
		const client = withEvidence(checks, /client-side validation|^(?:Empty email|Malformed email|Corrected email)/i);
		const ui = client.length
			? observed('Browser-side validation', client.length + ' form check(s) recorded browser-side feedback.', client)
			: missing('Browser-side validation', 'No form check recorded browser-side validation evidence.', checks);
		return [ui, missing('Server-side validation', 'No linked server response verifies rejection of invalid input.')];
	}
	case 'security_sql_injection': {
		const checks = checksFor('injection');
		const evidence = withEvidence(checks, /SQL-error/i);
		const errors = recorded(checks, 'security.sql_error');
		const responses = errors.length ? issue('Database errors in responses', 'The report contains a confirmed database error finding.', errors)
			: evidence.length ? observed('Database errors in responses', evidence.length + ' check(s) recorded SQL-error observations. No confirmed database error was linked.', evidence)
				: missing('Database errors in responses', 'No SQL-specific observation was recorded.', checks);
		return [responses, missing('Database-query behavior', 'The recorded responses leave broader query handling unverified.')];
	}
	default:
		return [];
	}
}
