import assert from 'node:assert/strict';
import test from 'node:test';
import { reportReply, retrySpec } from './reportChat.js';
const targetUrl = 'https://example.test/';
const scenarios = ['Campus menu', 'Campus form', 'Business form'].map((title,i) => ({
	title, id: String(i), unit: i ? 'forms' : 'interactions', state: 'inconclusive',
	reason: 'Missing rendered state', targets: [targetUrl+'campus'], evidence: ['First observation']
}));
const session = { targetUrl, status:'done', hybrid:{plan:{scenarios}}, report:{verdict:'partial',qaEngine:{plan:{scenarios}}}};
test('questions use saved evidence and ambiguous retries require a selection', () => {
	assert.match(reportReply(session,'why was the campus menu skipped?').text,/First observation/);
	assert.equal(reportReply(session,'Retry the form').retry,undefined);
	assert.equal(reportReply(session,'Can I retry the campus menu?').retry,false);
	assert.equal(reportReply({...session,messages:[{role:'agent',qaScenarioId:'0'}]},'retry it').scenarioId,'0');
	assert.equal(reportReply(session,'retry 99').scenarioId,undefined);
});
test('retry uses the stored same-origin check and discards prior evidence and outcomes', () => {
	const spec=retrySpec(session,'0');
	assert.equal(spec.start,targetUrl+'campus');
	assert.equal(spec.scenario.evidence,undefined);
	assert.equal(spec.scenario.state,undefined);
	for(const changed of [{sideEffects:true},{unit:'injection'},{unit:'security_origin'}]) {
		assert.equal(retrySpec({...session,hybrid:{plan:{scenarios:[{...scenarios[0],...changed}]}}},'0'),null);
	}
	assert.throws(()=>retrySpec({...session,hybrid:{plan:{scenarios:[{...scenarios[0],targets:['https://different.test']}]}}},'0'));
});

test('search check selects the dedicated scenario when a broad journey mentions search', () => {
 const items = [{id:'search',unit:'search',title:'Search and filters',state:'inconclusive'}, {id:'journey',unit:'explore',title:'Navigation, search and forms',state:'inconclusive'}];
 const result = reportReply({...session,report:{...session.report,qaEngine:{plan:{scenarios:items}}}},'Why was the search check inconclusive?');
 assert.equal(result.scenarioId,'search');
});
