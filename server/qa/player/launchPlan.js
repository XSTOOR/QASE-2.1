export function playerLaunchProfiles(maxPages) {
	return {
		focused: { maxPages: Math.min(3, maxPages) },
		'site-audit': { maxPages }
	};
}

export function playerLaunchScope(profile, { maxPages, suites, selectedTests, scopeSelection }) {
	const limits = playerLaunchProfiles(maxPages);
	if (!Object.hasOwn(limits, profile)) throw new Error('Choose Focused run or Site audit.');
	const checks = [...new Set(selectedTests ?? [])];
	const has = id => checks.includes(id);
	const coverage = [...new Set(scopeSelection ?? [])];
	const layout = has('responsive');
	const navigation = has('navigation');
	const pageTools = [];
	if (layout || has('console_health')) pageTools.push('page_audit');
	if (navigation) pageTools.push('navigation');
	if (navigation && layout) pageTools.push('interactions', 'hover_menus', 'ui_walk');
	if (layout) pageTools.push('idle_dom', 'reduced_motion');
	if (has('forms')) pageTools.push('forms');
	if (has('media')) pageTools.push('media');
	if (profile === 'site-audit') {
		if (has('forms')) pageTools.push('case_boundaries');
		if (has('search')) pageTools.push('case_filter');
	}

	const suiteIds = [];
	if (suites) {
		if (has('search')) suiteIds.push('search');
		if (profile === 'site-audit') {
			if (navigation) suiteIds.push('history');
			if (has('authentication')) suiteIds.push('persistence');
			if (layout) suiteIds.push('dark_mode', 'i18n', 'performance');
			if (layout && coverage.includes('accessibility')) suiteIds.push('keyboard');
			if (has('console_health')) suiteIds.push('permissions', 'websocket');
		}
	}
	return {
		version: 1, profile, maxPages: limits[profile].maxPages, checks, coverage, pageTools, suiteIds,
		siteTools: has('broken_links') ? ['links'] : [],
		discoverJourneys: navigation
	};
}
