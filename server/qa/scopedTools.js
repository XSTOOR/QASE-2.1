import { allowedTool, inspectNavigation } from './pageTools.js';
import { navigationAdapter, navigationRequest, navigationScenarios, navigationOutcome } from './navigationTool.js';
import { candidate } from './findings.js';
import { emailRecovery } from './detectors/forms.js';
import { QA_STANDARD_TESTS } from '../qaTestCatalog.js';

const titles = { forms: 'Required field validation', layout: 'Horizontal overflow', scroll: 'Scroll and return' };
const layoutScopes = ['desktop-layout', 'mobile-layout'];
const defaults = QA_STANDARD_TESTS.filter(test => test.category === 'standard' && test.availability?.available !== false).map(test => test.id);

// The launcher has separate Tests and Coverage selections. Never infer permission
// for a tool from an unselected test or widen a saved selection on resume.
export function scopedRequest(session, goal) {
	const tests = session.selectedTests;
	if (session.mode !== 'qa' || !Array.isArray(tests) || !tests.length) return;
	const nav = navigationRequest(session, goal);
	if (nav) return { tools: allowedTool(session, { unit: 'navigation' }) ? ['navigation'] : [], navigation: nav };
	const scope = session.scopeSelection?.filter(id => id !== 'browser-compatibility');
	const names = new Map([['form', 'forms'], ['forms', 'forms'], ['scroll', 'scroll'], ['scrolling', 'scroll'],
		['layout', 'layout'], ['responsive layout', 'layout'], ['navigation', 'navigation']]);
	const focus = goal?.toLowerCase().replace(/^(?:only )?(?:test |check )?/, '').replace(/(?: only)?[.!]?$/, '')
		.split(/\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+/).map(name => names.get(name));
	if (focus?.some(unit => !unit)) return; // Leave custom workflows with the journey executor.
	const supported = ['navigation', 'forms', 'responsive'];
	const focusedScope = scope?.length && scope.every(id => ['forms', ...layoutScopes, 'navigation'].includes(id));
	// Previous runs saved the eight general checks before the Edge-only option existed.
	const standard = !focus && !focusedScope && tests.every(id => defaults.includes(id))
		&& defaults.every(id => id === 'edge_interaction' || tests.includes(id));
	if (!standard && !focus && !tests.every(id => supported.includes(id)) && !focusedScope) return;
	const wanted = focus ?? ['navigation', 'forms', 'layout', 'scroll'];
	const tools = [...new Set(wanted)].filter(unit => layoutScopes.some(layoutScope => allowedTool(session, { unit, layoutScope })));
	// A contradictory selection must stay unresolved, never fall back to a full sweep.
	return { tools, navigation: {}, standard, scrollOnly: Boolean(focus?.includes('scroll')) };
}

// Plan once from counts and registered unit names. The reasoner can rank the
// available tools, but cannot supply selectors, URLs, extra checks or actions.
export async function prioritizePageTools(checks, models, signal) {
	const counts = {};
	for (const item of checks) if (item.scoped) counts[item.unit] = (counts[item.unit] ?? 0) + 1;
	const units = Object.keys(counts);
	const fallback = reason => ({ source: 'deterministic', order: units, reason });
	if (!units.length || !models.reasonerAvailable()) return fallback('No available planner or page tools.');
	// The completion budget includes private reasoning before the short JSON reply.
	// Keep ranking to one call so a slow planner cannot consume the review budget.
	const result = await models.json([
		{ role: 'system', content: 'Plan the order of a read-only browser QA run. Rank the supplied keys by user impact and discovery of new destinations. Return only {"order":[...]} with each key once. No explanation.' },
		{ role: 'user', content: JSON.stringify({ availableChecksByUnit: counts }) }
	], { purpose: 'planning', signal, maxTokens: 2048, temperature: 0, singleAttempt: true, requireComplete: true }).catch(() => undefined);
	const order = result?.order;
	if (!Array.isArray(order) || order.length !== units.length || !units.every(unit => order.includes(unit))) {
		return fallback('The planner returned no usable order. The launch order was retained.');
	}
	return { source: 'reasoner', order };
}

// Keep the regular launcher's additional checks in the same plan. Only
// the scoped rows go through the page selector, never through both paths.
export function standardChecks(scenarios, session) {
	const scope = session.scopeSelection;
	const enabled = id => !scope || scope.includes(id);
	const units = new Set(['search', 'media', 'links']);
	if (enabled('navigation')) for (const id of ['history', 'persistence', 'hover', 'ui_map']) units.add(id);
	if (enabled('accessibility')) units.add('keyboard');
	if (enabled('console-errors')) units.add('websocket');
	if (['console-errors', 'accessibility', 'ui-consistency', 'content-validation'].some(enabled)) units.add('page_audit');
	if (enabled('ui-consistency')) for (const id of ['interactions', 'dom_idle', 'reduced_motion', 'dark_mode']) units.add(id);
	return scenarios.filter(item => units.has(item.unit)).map(item => ({ ...item, standardCheck: true }));
}

export function scopedScenarios(pages, request, session, primary, graph) {
	const checks = [];
	for (const [rank, url] of pages.entries()) {
		const path = new URL(url).pathname;
		const features = graph.page(url)?.features;
		if (request.tools.includes('navigation') && (!rank || features?.links)) {
			checks.push({ ...navigationScenarios([url], request.navigation)[0], pageRank: rank, scoped: true });
		}
		const add = (unit, profile = 'primary', layoutScope) => {
			const suffix = layoutScope ? ' · ' + layoutScope.replace('-layout', '') : '';
			checks.push({
				id: unit + ':' + path + (layoutScope ? ':' + layoutScope : ''), unit, page: url, phase: 'page',
				title: titles[unit] + ' — ' + path + suffix, pageRank: rank, targets: [url],
				layoutScope, profile, sideEffects: false, priority: 1, capabilities: [unit], scoped: true
			});
		};
		if (request.tools.includes('forms') && ((!rank && !request.standard) || features?.forms)) {
			add('forms');
			if (request.standard) checks.at(-1).title = 'Form validation — ' + path;
		}
		const ownScope = primary.isMobile ? 'mobile-layout' : 'desktop-layout';
		for (const layoutScope of [ownScope, ...layoutScopes.filter(id => id !== ownScope)]) {
			if (session.scopeSelection ? !session.scopeSelection.includes(layoutScope) : layoutScope !== ownScope) continue;
			const profile = layoutScope === ownScope ? 'primary' : layoutScope === 'mobile-layout' ? 'mobile' : 'desktop';
			for (const unit of ['layout', 'scroll']) if (request.tools.includes(unit)) add(unit, profile, layoutScope);
		}
	}
	return checks;
}

// Local read-only adapters for the handoff. Never send field names, values or
// site text to the selector. No click on Submit and no simulated account data.
function requiredFields(selected) {
	const counts = {};
	for (const field of document.querySelectorAll('input[required],textarea[required]')) {
		const form = field.form;
		if (!form || !field.willValidate || field.value || !['text', 'email', 'tel', 'url', 'textarea'].includes(field.type)
			|| form.noValidate || form.matches('[role=search]') || form.closest('search')
			|| [...form.elements].some(item => ['password', 'search'].includes(item.type) || /^(q|query|search)$/i.test(item.name))
			|| field.closest('[hidden],[inert],[aria-hidden=true]') || !field.getClientRects().length
			|| getComputedStyle(field).visibility !== 'visible') continue;
		const section = field.closest('header,[role=banner]') ? 'header' : field.closest('footer,[role=contentinfo]') ? 'footer' : 'main';
		counts[section] = (counts[section] ?? 0) + 1;
		if (selected === section) {
			if (field.type === 'email') field.setAttribute('data-qase-recovery', 'email');
			const invalid = !field.reportValidity();
			return { rejected: invalid && field.validity.valueMissing && Boolean(field.validationMessage), type: field.type };
		}
	}
	return selected ? null : counts;
}

async function forms({ section }, { page }) {
	const field = await page.evaluate(requiredFields, section);
	if (!field?.rejected) return { reason: 'No native validation message was verified for the empty required field.' };
	if (field.type === 'email') {
		const email = page.locator('input[data-qase-recovery="email"]');
		try {
			const result = await emailRecovery(email, true, { fillInvalid: true });
			return { verdict: result.verified ? 'passed' : 'inconclusive', reason: result.verified ? undefined : 'Email validation needs review.',
				expected: 'Reject empty and malformed email, then clear the error for a valid address.', actual: result.evidence.join(' ') };
		} finally { await email.evaluate(el => el.removeAttribute('data-qase-recovery'), undefined, { timeout: 500 }).catch(() => {}); }
	}
	return { verdict: 'passed', expected: 'An empty required field is invalid.',
		actual: 'The browser rejected an empty required ' + field.type + ' field with a validation message. No submission.' };
}

async function scroll(_, { page, signal }) {
	const measure = () => page.evaluate(() => {
		const root = document.scrollingElement;
		return {
			y: scrollY, limit: Math.max(0, root.scrollHeight - innerHeight),
			locked: ['hidden', 'clip'].includes(getComputedStyle(root).overflowY)
				|| (getComputedStyle(root).overflowY === 'visible' && ['hidden', 'clip'].includes(getComputedStyle(document.body).overflowY))
		};
	});
	const before = await measure();
	if (before.limit <= 1) return { reason: 'This page fits vertically. There is no scroll distance.', fits: true };
	if (before.locked) return { reason: 'Vertical scrolling is restricted. User access to the bottom could not be confirmed.' };
	const move = y => page.evaluate(async top => {
		window.scrollTo({ top, behavior: 'instant' });
		await new Promise(resolve => {
			const timer = setTimeout(resolve, 500);
			requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
		});
	}, y);
	// A lazy-loaded page can grow during the first scroll. Make one more
	// attempt, then report the limit rather than chasing an infinite feed.
	let end, restored, shot;
	let moved = false;
	try {
		if (before.y >= before.limit - 1) {
			await move(0);
			moved = Math.abs((await measure()).y - before.y) > 1;
		}
		let target = before.limit;
		for (let attempt = 0; attempt < 2; attempt++) {
			signal.throwIfAborted();
			await move(target);
			end = await measure();
			if (end.locked || end.limit <= target + 1) break;
			target = end.limit;
		}
		shot = await page.screenshot({ type: 'jpeg', quality: 70, timeout: 3000 }).catch(() => undefined);
		end = await measure();
	} finally {
		await move(before.y);
		restored = await measure();
	}
	signal.throwIfAborted();
	const actual = 'Vertical position ' + [before.y, end.y, restored.y].join(' → ') + ' CSS px. Bottom at ' + end.limit + ' CSS px.';
	moved ||= Math.abs(end.y - before.y) > 1;
	if (!moved || end.locked || end.limit <= 1 || Math.abs(end.limit - end.y) > 1 || Math.abs(restored.y - before.y) > 1)
		return { reason: 'Could not confirm the bottom and return position. ' + actual, shot };
	return { verdict: 'passed', expected: 'Reach the bottom and restore the original vertical position.', actual, shot };
}

async function layout(_, { page }) {
	const width = page.viewportSize()?.width;
	const observed = await page.evaluate(() => {
		const root = document.scrollingElement;
		return { width: root.scrollWidth, clipped: [root, document.body].some(el => ['hidden', 'clip'].includes(getComputedStyle(el).overflowX)) };
	});
	if (!width || !observed.width) return { reason: 'Document width could not be measured.' };
	const actual = 'Document width ' + observed.width + ' CSS px in a ' + width + ' CSS px viewport.';
	const wide = observed.width > width + 2;
	if (wide && observed.clipped) return { reason: 'Overflow is clipped. Visibility needs review. ' + actual };
	return { verdict: wide ? 'failed' : 'passed', expected: 'The document fits within the selected viewport width.', actual };
}

export function scopedAdapters(context) {
	const adapter = (inspect, run) => ({
		inspect, async execute(selection, options) {
			const { page, signal } = options;
			signal.throwIfAborted();
			const result = await context.browser.interact(() => run(selection, options));
			signal.throwIfAborted();
			const identity = { runId: selection.runId, checkId: selection.checkId };
			if (page.url() !== selection.sourceUrl) return { ...identity, reason: 'Page changed while the tool was running.' };
			const { shot, ...observation } = result;
			if (result.fits) return { ...identity, ...observation };
			const capture = shot ?? await page.screenshot({ type: 'jpeg', quality: 70, timeout: 3000 }).catch(() => undefined);
			const label = selection.tool === 'scroll' && shot ? 'scroll · target position' : selection.tool + ' · ' + selection.section;
			const artifactId = await context.save(capture, label);
			return { ...identity, ...observation, artifactId };
		}
	});
	const documentSection = async page => await page.locator('body').isVisible() ? { document: 1 } : {};
	const navigate = navigationAdapter(context);
	return {
		navigation: {
			inspect: inspectNavigation,
			async execute(selection, options) {
				// This tab belongs to this one navigation check. Interrupt even a
				// load/settle that doesn't accept AbortSignal, then release the tab.
				const { signal, page } = options;
				const close = () => { void page.close().catch(() => {}); };
				signal.addEventListener('abort', close, { once: true });
				try { return await navigate(selection, options); }
				finally { signal.removeEventListener('abort', close); }
			}
		},
		forms: context.standardForms ? {
			inspect: async page => ({ document: await page.locator('form:visible').count() }),
			execute: context.standardForms
		} : adapter(page => page.evaluate(requiredFields), forms),
		scroll: adapter(documentSection, scroll),
		layout: adapter(documentSection, layout)
	};
}

// Only checks in the saved plan get coverage. Discovery and model decisions
// cannot pass categories that share an underlying executor.
export function scopedCoverage(plan, published) {
	return plan.scenarios.map((check, i) => {
		const findingIds = published.filter(item => item.scenarioIds?.includes(check.id)).map(item => item.id);
		return {
			number: i + 1, id: check.unit === 'navigation' && i === 0 ? 'navigation' : check.id,
			checkId: check.id, name: check.title, group: ['scroll', 'layout'].includes(check.unit) ? 'layout' : 'functional',
			state: check.state, reason: check.reason ?? check.evidence?.at(-1), findings: findingIds.length, findingIds
		};
	});
}

export function scopedOutcome(dispatch, check, profile, engine, addCandidates, request) {
	if (dispatch.status !== 'dispatched') return { tested: 0, inconclusive: dispatch.reason };
	const { selection, result } = dispatch;
	const { section, tool, runId, checkId } = selection;
	const { expected, actual, verdict, artifactId } = result;
	check.toolResult = { runId, checkId, tool, section, engine, viewport: profile.viewport, expected, actual, artifactId };
	const runtime = engine + ' · ' + profile.viewport.width + '×' + profile.viewport.height;
	if (tool === 'navigation') {
		const outcome = navigationOutcome(dispatch, check, profile.name, addCandidates);
		outcome.evidence.push(runtime);
		return outcome;
	}
	const evidence = ['JEV selected ' + tool + ' · ' + section + '.', runtime];
	check.artifactId = artifactId;
	if (result.fits && !request.scrollOnly) return { tested: 0, evidence, notApplicable: result.reason };
	if (actual && verdict === 'inconclusive') evidence.push(actual);
	if (!expected || !actual || !['passed', 'failed'].includes(verdict)) return { tested: 0, evidence, inconclusive: result.reason || 'No verified outcome.' };
	evidence.push(expected, actual);
	if (verdict === 'failed' && tool !== 'layout') return { tested: 0, evidence, inconclusive: 'Tool failure needs a matching finding.' };
	if (verdict === 'failed') addCandidates([candidate({
		detector: 'page.horizontal_overflow', severity: 'medium', category: 'responsive', confidence: 0.9,
		title: 'Document exceeds the viewport width', expected, actual, evidence: evidence.join(' '),
		steps: ['Open the page at ' + runtime, 'Compare document and viewport widths.'], url: selection.sourceUrl,
		viewport: profile.name, artifactId, data: { key: check.id }
	})]);
	return { tested: 1, evidence };
}
