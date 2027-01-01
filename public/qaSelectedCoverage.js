// One row per launcher choice. These describe execution, never additional passes.
// Also accepts the compact application graph and scenarios from older reports.
import { securityOutcomes } from './qaSecurityCoverage.js';

const units = new Map([
	['navigation', ['navigation', 'history']],
	['forms', ['forms']], ['search', ['search']],
	['responsive', ['viewports', 'layout', 'scroll']],
	['console_health', ['page_audit']], ['broken_links', ['links']], ['media', ['media']],
	['security_authorization', ['roles', 'authz']],
	['security_input_validation', ['forms']], ['security_sql_injection', ['injection']]
]);

// Player pages group several tools in one check. Read the tool's record rather
// than awarding a category coverage based on the overall page outcome.
function playerCoverageChecks(id, scenarios, views) {
	const tool = { navigation: 'navigation', forms: 'forms', console_health: 'page_audit', responsive: 'page_audit', media: 'media' }[id];
	if (id === 'broken_links') return scenarios.filter(check => check.unit === 'site');
	if (id === 'navigation' && scenarios.some(check => check.unit === 'signed_in_view')) {
		return scenarios.filter(check => check.unit === 'signed_in_view').map(check => ({
			...check, tested: check.signedInView?.actions?.filter(action => action.startedAt).length ?? 0
		}));
	}
	if (!tool) return [];
	return scenarios.flatMap(check => {
		if (id === 'forms' && check.unit === 'reviewed_case' && check.reviewedCase?.pilotId === 'BO-001') {
			const verified = check.reviewedCase.businessOutcome?.decision?.verdict === check.state
				&& ['passed', 'failed'].includes(check.state);
			return [{ ...check, tested: Number(verified) }];
		}
		const result = check.toolEvidence?.[tool];
		if (id === 'media' && (result?.inconclusive || (check.mediaObserved > 0 && !(result?.tested > 0)))) {
			return [{ ...check, tested: result?.tested ?? 0, state: 'inconclusive', reason: result?.inconclusive || 'Media was observed but its outcome was not verified.' }];
		}
		if (id === 'responsive' && check.unit === 'page' && !(result?.tested > 0)) {
			return [{ ...check, tested: 0, state: 'inconclusive', reason: result?.inconclusive || 'No browser view was measured on this page.' }];
		}
		if (!(result?.tested > 0)) return [];
		const viewGap = id === 'responsive' && (result.tested < views.length ||
			views.some(view => !view.key || !result.auditedViews?.some(audit => audit.key === view.key)));
		return [{ ...check, tested: result.tested, state: result.inconclusive || viewGap ? 'inconclusive' : 'passed',
			reason: result.inconclusive || (viewGap ? 'Some browser views were missing a page audit.' : undefined) }];
	});
}

export function selectedCoverage({ selectedTests, scenarios = [], graph, loaded, signedIn, titles = {}, findings = [], playerViews }) {
	if (!Array.isArray(selectedTests)) return [];
	const pages = Object.values(graph?.pages ?? {});
	const mapped = loaded !== false && pages.some(page => page.status >= 200 && page.status < 400);
	const auth = { ...graph?.auth, signedIn: signedIn || graph?.auth?.signedIn };
	return [...new Set(selectedTests)].map(id => {
		const ordinary = scenarios.filter(item => units.get(id)?.includes(item.unit));
		const matches = [...ordinary, ...(playerViews ? playerCoverageChecks(id, scenarios, playerViews) : [])];
		const indirectNavigation = id === 'navigation' && !matches.some(item => item.unit === 'navigation');
		if (indirectNavigation) matches.push(...scenarios.filter(item => item.unit === 'interactions'));
		const label = id.replace(/^security_/, '').replaceAll('_', ' ').replace(/^sql /, 'SQL ');
		const title = (id.startsWith('security_') ? 'Security · ' : '') +
			(titles[id] ?? label.charAt(0).toUpperCase() + label.slice(1));
		const observations = securityOutcomes({ id, auth, mapped, pages, scenarios, findings });
		const row = (status, reason, gap = true) => ({
			id, title, status, reason, gap, checkIds: matches.map(item => item.id),
			...(observations.length ? { observations } : {})
		});
		const absent = reason => row('No target', reason, id.startsWith('security_'));
		if (observations.length) {
			const first = observations[0];
			if (first.status === 'No target') return absent(first.reason);
			if (first.status === 'Blocked') return row('Blocked', first.reason);
			if (observations.some(observation => observation.status === 'Finding recorded'))
				return row('Finding recorded', 'A linked finding was confirmed. Other outcomes remain unverified.');
			const observed = observations.filter(observation => observation.status === 'Observed');
			if (observed.length) {
				const missed = matches.find(check => check.state === 'not_executed' || check.state === 'blocked');
				const status = missed ? 'Partial' : 'Limited';
				return row(status, [observed[0].reason, missed?.reason, 'See the individual outcomes for remaining coverage.'].filter(Boolean).join(' '));
			}
			return row(matches.length ? 'Unverified' : 'Not run', first.reason);
		}
		if (id === 'authentication') {
			if (auth.blockedReason) return row('Blocked', auth.blockedReason);
			if (auth.signedIn) return row('Executed', auth.verifiedBy || 'The signed-in session was verified.', false);
			if (mapped && auth.detected === false) return absent('No sign-in entry was detected on the mapped pages.');
			if (playerViews && auth.detected === true) return row('Blocked', 'A sign-in entry was detected, but no authorized signed-in session was verified.' +
				(auth.loginEntries?.length ? ' Observed sign-in entry: ' + auth.loginEntries.slice(0, 3).join(', ') + '.' : ''));
			return row('Not run', 'No verified sign-in was recorded.');
		}
		if (playerViews && id === 'navigation' && !matches.length) {
			const sampled = scenarios.filter(check => check.unit === 'explore' && check.origin === 'observed' && check.state === 'passed' && check.artifactId);
			if (sampled.length) {
				matches.push(...sampled);
				return row('Limited', 'A browser journey verified a link destination. Wider navigation coverage was unverified.');
			}
		}
		if (playerViews && id === 'responsive' && matches.some(item => item.tested > 0) && new Set(playerViews.map(view =>
			JSON.stringify([view.viewport?.width, view.viewport?.height]))).size < 2) {
			return row('Limited', 'Layout was measured at one viewport size.');
		}
		if (playerViews && !matches.length && (id === 'search' || id === 'forms')) {
			const tool = id === 'search' ? 'case_filter' : 'case_boundaries';
			const local = scenarios.filter(check => check.toolEvidence?.[tool]?.cases?.length);
			if (local.length) {
				matches.push(...local);
				if (!local.some(check => check.toolEvidence[tool].tested > 0))
					return row('Unverified', 'Local interactions did not establish a verifiable outcome.');
				return row('Limited', id === 'search'
					? 'Local filtering was checked. The full search workflow remains unverified.'
					: 'Field constraints were checked. The full form workflow remains unverified.');
			}
		}
		if (!matches.length) {
			if (mapped && graph.features && ['search', 'forms', 'media'].includes(id) && !graph.features[id])
				return absent('No matching control was detected on the mapped pages.');
			return row('Not run', 'No matching check was scheduled for this selection.');
		}
		// A contrast or animation gap on a shared page audit says nothing
		// about whether its console and network monitors ran.
		if (id === 'console_health') {
			const observed = matches.filter(item => item.tested > 0 &&
				(playerViews || item.evidence?.some(line => /console, network/.test(line))));
			if (observed.length === matches.length)
				return row('Monitored', 'Console and network activity was recorded during page audits.', false);
			return row(observed.length ? 'Partial' : 'Unverified', 'Monitoring recorded for ' + observed.length + ' of ' + matches.length + ' page audits.');
		}
		const executed = matches.filter(item => ['passed', 'failed'].includes(item.state) && item.tested > 0);
		const missing = matches.filter(item => !executed.includes(item) && item.state !== 'not_applicable');
		const first = missing.find(item => item.state === 'not_executed') ?? missing[0];
		if (indirectNavigation && graph?.features?.navigation) return row('Limited',
			'Menu or history checks do not verify link destinations. No dedicated navigation check was recorded.' +
			(first?.reason ? ' ' + first.reason : ''));
		if (!first && !executed.length) return absent(matches[0].reason || 'The planned checks did not apply.');
		const count = matches.length === 1
			? (executed.length ? 'One check has a recorded outcome.' : 'No outcome was verified.')
			: executed.length + ' of ' + matches.length + ' checks have outcomes.';
		if (first) {
			const status = executed.length ? 'Partial' : first.state === 'blocked' ? 'Blocked'
				: first.state === 'not_executed' ? 'Not run' : 'Unverified';
			return row(status, [count, first.reason].filter(Boolean).join(' '));
		}
		return row('Executed', count, false);
	});
}
