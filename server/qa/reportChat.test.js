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

test('a saved navigation journey inherits its only check on retry without a coverage list', () => {
	const plan = {launch:{checks:[{id:'navigation'}]}, scenarios:[{...scenarios[0], unit:'explore'}, scenarios[1]]};
	const source = {...session, selectedTests:['forms'], hybrid:{plan}};
	assert.deepEqual(retrySpec(source, '0').scopes, ['navigation']);
	assert.deepEqual(retrySpec(source, '0').selectedTests, ['navigation']);
	assert.equal(retrySpec(source, '1'), null);
});

test('run again can select a passed read-only check without renumbering older choices', () => {
	const passed = {...scenarios[0], id:'passed', state:'passed', unit:'history', title:'Back navigation'};
	const plan = {scenarios:[passed, ...scenarios]};
	const run = {...session, report:{qaEngine:{plan}}, hybrid:{accessMode:'public', plan}};
	assert.equal(reportReply(run, 'Retry 1').scenarioId, '0');
	assert.equal(reportReply(run, 'Run again', 'passed').scenarioId, 'passed');
	assert.equal(reportReply(run, 'Run again', 'unknown').scenarioId, undefined);
	assert.equal(reportReply(run, 'Open previous retry 4').openPrevious, true);
	assert.equal(reportReply(run, 'Open previous retry 4').retry, false);
	assert.equal(retrySpec(run, 'passed').accessMode, 'public');
	run.hybrid.graph = {pages:{[passed.targets[0]]:{auth:'protected'}}};
	assert.equal(retrySpec(run, 'passed'), null);
	run.hybrid.accessMode = 'signed-in';
	assert.equal(retrySpec(run, 'passed').accessMode, 'signed-in');
});
