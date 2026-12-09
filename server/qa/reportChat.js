import { completedQaCoverage } from '../../public/qaResultCoverage.js';
import { executionScope, scenarioInScope } from './planner.js';
import { createHash } from 'node:crypto';

const retryScopes = { interactions: 'ui-consistency', forms: 'forms', search: 'forms', explore: 'forms',
	history: 'navigation', persistence: 'navigation', links: 'navigation', hover: 'ui-consistency',
	viewports: 'desktop-layout', keyboard: 'accessibility', accessibility: 'accessibility' };
const openStates = new Set(['inconclusive', 'not_executed', 'blocked', 'interrupted', 'unsupported', 'failed']);
const words = text => String(text).toLowerCase().match(/[a-z0-9]+/g) ?? [];
const stop = new Set(words('please the a an does why was were is did this it that which and what in for me check checks test tests retry retest rerun re run skipped inconclusive gap gaps explain on my of again continue'));

// The run stores already enforce a unique UUID on create. Namespace a delivery
// by its parent so redelivery cannot allocate a second child, even after restart.
export function retryChildId(parentId, requestId) {
	const bytes = createHash('sha256').update(JSON.stringify(['qa-retry', parentId, requestId])).digest().subarray(0, 16);
	bytes[6] = (bytes[6] & 15) | 128;
	bytes[8] = (bytes[8] & 63) | 128;
	const hex = bytes.toString('hex');
	return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
}

export function reportReply(session, text, selectedId) {
	const coverage = completedQaCoverage(session);
	const planned = session.report.qaEngine?.plan?.scenarios ?? session.hybrid?.plan?.scenarios ?? [];
	const openPrevious = /^(?:please\s+)?open (?:the )?previous retry\b/i.test(text.trim()) && !text.includes('?');
	const repeat = /^(?:please\s+)?run again\b/i.test(text.trim()) && !text.includes('?');
	const command = openPrevious || repeat || (/^(?:please\s+)?(?:retry|retest|re-?run|continue)\b/i.test(text.trim()) && !text.includes('?'));
	const items = planned.filter(s => openStates.has(s.state));
	// Keep historical check numbers stable. Append completed read-only checks.
	items.push(...planned.filter(s => s.state === 'passed' && Object.hasOwn(retryScopes, s.unit) && !s.sideEffects && !s.saveTarget && !session.testCaseId));
	const name = item => item.title?.replace(/\?utm_[^\s]+/g, '') || item.unit;
	const labels = items.map((s,i) => (i+1)+'. '+name(s));
	const query = text.trim().replace(/^(?:please\s+)?(?:open (?:the )?previous retry|run again)\s*/i, '');
	const number = query.match(/^(?:(?:please\s+)?(?:retry|retest|rerun|explain)\s+)?(?:check\s+)?#?(\d+)$/i);
	const terms = words(query).filter(w => !stop.has(w));
	const scores = items.map(s => {
		const tokens = words(name(s)+' '+s.unit).map(w => w.replace(/s$/, ''));
		const hits = terms.filter(w => tokens.includes(w.replace(/s$/, ''))).length;
		// Prefer the dedicated check when a general journey also mentions it.
		return hits * 2 + Number(terms.includes(s.unit));
	});
	const max = Math.max(0,...scores);
	let matches = items.filter((_,i)=>max && scores[i]===max);
	if (number) matches = items[Number(number[1])-1] ? [items[Number(number[1])-1]] : [];
	if (command && !matches.length && !number && !terms.length) {
		const last = session.messages?.filter(m=>m.role==='agent').at(-1);
		matches = items.filter(s=>s.id===last?.qaScenarioId);
		if (!matches.length && items.length===1) matches=items;
	}
	if (selectedId !== undefined && repeat) matches = items.filter(s => s.id === selectedId);
	if (command || number || matches.length) {
		if (matches.length===1) {
			const s=matches[0];
			const evidence = (s.evidence ?? []).filter(x=>typeof x==='string').slice(0,3);
			return { scenarioId:s.id, retry:command && !openPrevious, openPrevious, text:name(s)+' — '+s.state.replaceAll('_',' ')+'. '+(s.reason || 'No specific reason was recorded.')+(evidence.length ? '\nSaved evidence: '+evidence.join('\n') : '') };
		}
		if (!command && matches.length > 1) {
			return { text: matches.map(s => name(s)+' — '+s.state.replaceAll('_',' ')+'. '+(s.reason || 'No specific reason was recorded.')).join('\n')+'\nTo retry one check, choose its number:\n'+labels.join('\n') };
		}
		if (command || number) return {text:labels.length?'Choose a check by number, for example “'+(openPrevious ? 'Open previous retry 1' : 'Retry 1')+'”.\n'+labels.join('\n'):'This report contains no checks available for retry.'};
	}
	if (/finding|bug|defect|fail/i.test(text) && !/gap|skip/i.test(text)) return {text:'Test verdict: '+coverage.verdict+'.\n'+((session.findings ?? []).map(f=>f.severity+' · '+f.title).join('\n') || 'No findings were recorded.')};
	const relevant = coverage.gaps.filter(g=>terms.some(w=>w.length>2 && words(g.title+' '+g.reason).includes(w)));
	const gaps = relevant.length ? relevant : coverage.gaps;
	return {text:'Execution finished. Test verdict: '+coverage.verdict+'. '+coverage.coverage+'.\n'+gaps.map(g=>g.title+' — '+g.reason+' '+g.action).join('\n')+(labels.length?'\nChecks available for follow-up:\n'+labels.join('\n'):'')};
}

export function retrySpec(session, id) {
	const s = session.hybrid?.plan?.scenarios?.find(s=>s.id===id);
	if (!s || !(openStates.has(s.state) || s.state === 'passed') || !Object.hasOwn(retryScopes,s.unit) || s.sideEffects || s.saveTarget || session.testCaseId) return null;
	const saved = executionScope(session);
	if (!scenarioInScope(s.unit, saved)) return null;
	const supported = s.unit === 'explore' ? ['navigation','forms'] : s.unit === 'viewports' ? ['desktop-layout','mobile-layout'] : [retryScopes[s.unit]];
	let scopes = [retryScopes[s.unit]];
	if (saved.scopeSelection) {
		scopes = supported.filter(value => saved.scopeSelection.includes(value));
	} else if (s.unit === 'explore' && saved.selectedTests) {
		scopes = supported.filter(value => value === 'navigation' ? saved.selectedTests.includes('navigation')
			: saved.selectedTests.some(id => id === 'forms' || id === 'search'));
	}
	if (!scopes.length) return null;
	const check = {history:'navigation', persistence:'navigation', links:saved.selectedTests?.includes('navigation') ? 'navigation' : 'broken_links',
		forms:'forms', search:'search', viewports:'responsive'}[s.unit];
	const selectedTests = !saved.selectedTests ? undefined : check ? [check] : s.unit === 'explore'
		? saved.selectedTests.filter(id => ['forms','search','navigation'].includes(id)) : saved.selectedTests;
	const origin = new URL(session.targetUrl).origin;
	const route = raw => {
		const url=new URL(raw,session.targetUrl);
		if (url.origin!==origin || url.username || url.password || !['https:','http:'].includes(url.protocol)) throw Error('The recorded target is outside the original site.');
		return url.href;
	};
	const targets=(s.targets ?? []).map(route);
	const start=route(s.start || targets[0] || session.targetUrl);
	const graphPages = session.hybrid?.graph?.pages ?? {};
	const protectedTarget = [start, ...targets].some(url => ['protected','signed-in'].includes(graphPages[url]?.auth));
	const accessMode = session.hybrid.accessMode === 'public' || session.hybrid.credentialsDeclined ? 'public'
		: protectedTarget || session.hybrid.accessMode === 'signed-in' ? 'signed-in' : 'auto';
	if (protectedTarget && accessMode === 'public') return null;
	return {start, accessMode, scopes, selectedTests, scenario:{id:s.id,title:s.title,unit:s.unit,targets,start,goal:s.goal,capabilities:s.capabilities ?? [],expected:s.expected,
		...(s.unit === 'search' && s.searchExpectation ? {searchExpectation:s.searchExpectation} : {}), priority:1}};
}
