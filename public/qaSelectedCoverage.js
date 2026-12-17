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

export function selectedCoverage({ selectedTests, scenarios = [], graph, loaded, signedIn, titles = {}, findings = [] }) {
	if (!Array.isArray(selectedTests)) return [];
	const pages = Object.values(graph?.pages ?? {});
	const mapped = loaded !== false && pages.some(page => page.status >= 200 && page.status < 400);
	const auth = { ...graph?.auth, signedIn: signedIn || graph?.auth?.signedIn };
	return [...new Set(selectedTests)].map(id => {
		const matches = scenarios.filter(item => units.get(id)?.includes(item.unit));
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
			return row('Not run', 'No verified sign-in was recorded.');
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
				item.evidence?.some(line => /console, network/.test(line)));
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
