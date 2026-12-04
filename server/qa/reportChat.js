import { completedQaCoverage } from '../../public/qaResultCoverage.js';

const retryScopes = { interactions: 'ui-consistency', forms: 'forms', search: 'forms', explore: 'forms',
	history: 'navigation', persistence: 'navigation', links: 'navigation', hover: 'ui-consistency',
	viewports: 'desktop-layout', keyboard: 'accessibility', accessibility: 'accessibility' };
const openStates = new Set(['inconclusive', 'not_executed', 'blocked', 'interrupted', 'unsupported', 'failed']);
const words = text => String(text).toLowerCase().match(/[a-z0-9]+/g) ?? [];
const stop = new Set(words('please the a an does why was were is did this it that which and what in for me check checks test tests retry retest rerun re run skipped inconclusive gap gaps explain on my of again continue'));

export function reportReply(session, text) {
	const coverage = completedQaCoverage(session);
	const items = (session.report.qaEngine?.plan?.scenarios ?? session.hybrid?.plan?.scenarios ?? []).filter(s => openStates.has(s.state));
	const name = item => item.title?.replace(/\?utm_[^\s]+/g, '') || item.unit;
	const labels = items.map((s,i) => (i+1)+'. '+name(s));
	const command = /^(?:please\s+)?(?:retry|retest|re-?run|continue)\b/i.test(text.trim()) && !text.includes('?');
	const number = text.trim().match(/^(?:(?:please\s+)?(?:retry|retest|rerun|explain)\s+)?(?:check\s+)?#?(\d+)$/i);
	const terms = words(text).filter(w => !stop.has(w));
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
	if (command || number || matches.length) {
		if (matches.length===1) {
			const s=matches[0];
			const evidence = (s.evidence ?? []).filter(x=>typeof x==='string').slice(0,3);
			return { scenarioId:s.id, retry:command, text:name(s)+' — '+s.state.replaceAll('_',' ')+'. '+(s.reason || 'No specific reason was recorded.')+(evidence.length ? '\nSaved evidence: '+evidence.join('\n') : '') };
		}
		if (!command && matches.length > 1) {
			return { text: matches.map(s => name(s)+' — '+s.state.replaceAll('_',' ')+'. '+(s.reason || 'No specific reason was recorded.')).join('\n')+'\nTo retry one check, choose its number:\n'+labels.join('\n') };
		}
		if (command || number) return {text:labels.length?'Choose a check by number, for example “Retry 1”.\n'+labels.join('\n'):'This report contains no failed or incomplete scenarios to retry.'};
	}
	if (/finding|bug|defect|fail/i.test(text) && !/gap|skip/i.test(text)) return {text:'Test verdict: '+coverage.verdict+'.\n'+((session.findings ?? []).map(f=>f.severity+' · '+f.title).join('\n') || 'No findings were recorded.')};
	const relevant = coverage.gaps.filter(g=>terms.some(w=>w.length>2 && words(g.title+' '+g.reason).includes(w)));
	const gaps = relevant.length ? relevant : coverage.gaps;
	return {text:'Execution finished. Test verdict: '+coverage.verdict+'. '+coverage.coverage+'.\n'+gaps.map(g=>g.title+' — '+g.reason+' '+g.action).join('\n')+(labels.length?'\nChecks available for follow-up:\n'+labels.join('\n'):'')};
}

export function retrySpec(session, id) {
	const s = session.hybrid?.plan?.scenarios?.find(s=>s.id===id);
	if (!s || !openStates.has(s.state) || !Object.hasOwn(retryScopes,s.unit) || s.sideEffects || s.saveTarget || session.testCaseId) return null;
	const origin = new URL(session.targetUrl).origin;
	const route = raw => {
		const url=new URL(raw,session.targetUrl);
		if (url.origin!==origin || url.username || url.password || !['https:','http:'].includes(url.protocol)) throw Error('The recorded target is outside the original site.');
		return url.href;
	};
	const targets=(s.targets ?? []).map(route);
	const start=route(s.start || targets[0] || session.targetUrl);
	const graphPages = session.hybrid?.graph?.pages ?? {};
	const protectedTarget = graphPages[start]?.auth === 'protected' || graphPages[start]?.auth === 'signed-in';
	return {start, accessMode: protectedTarget ? 'signed-in' : 'auto', scope:retryScopes[s.unit], scenario:{id:s.id,title:s.title,unit:s.unit,targets,start,goal:s.goal,capabilities:s.capabilities ?? [],expected:s.expected,priority:1}};
}
