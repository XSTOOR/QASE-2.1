import test from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { EXECUTORS } from './executors.js';
import { checkLinks } from './crawl.js';


for (const [loseSession, scriptError] of [[false, false], [true, false], [false, true], [true, true]]) {
	test('protected notebook reload and new tab: ' + (loseSession ? 'redirect to sign-in' : 'session kept') + (scriptError ? ' with a page error' : ''), async t => {
		const browser = await chromium.launch();
		t.after(() => browser.close());
		const context = await browser.newContext();
		let visits = 0;
		const site = createServer((req,res) => {
			if (req.url === '/notes' && ++visits === 2 && loseSession) return res.writeHead(302,{location:'/login'}).end();
			const script = scriptError ? '<script>throw new Error("Analytics unavailable")</script>' : '';
			res.writeHead(200,{'content-type':'text/html'}).end('<h1>' + (req.url === '/login' ? 'Sign in' : 'Staging notebook · QA account workspace') + '</h1>' + script);
		});
		await new Promise(resolve => site.listen(0,'127.0.0.1',resolve));
		t.after(() => { site.closeAllConnections(); site.close(); });
		const origin = 'http://127.0.0.1:' + site.address().port;
		const result = await EXECUTORS.persistence({signedIn:true, profile:{name:'desktop'}, browser:{settle:async () => {}},
			isSignInPage:async page => page.url().endsWith('/login'),
			open:async url => { const page = await context.newPage(); await page.goto(url); return {page}; }
		}, {id:'persistence:/notes',targets:[origin+'/notes']});
		assert.equal(visits,3);
		if (scriptError) assert.match(result.lastStep.actual, /page error/i);
		if (loseSession) {
			assert.equal(result.assertions?.length ?? 0,0);
			assert.equal(result.candidates[0]?.detector,'state.session_lost');
		} else {
			assert.match(result.evidence.join(' '), /Staging notebook.*after reload.*Staging notebook.*new tab.*Staging notebook/);
			assert.equal(result.assertions?.length ?? 0,1);
			assert.equal(result.assertions[0].capabilityId,'session_persistence');
			assert.match(result.assertions[0].actual,/Staging notebook/);
		}
	});
}

for (const [status, outcome] of [[200,'passed'],[404,'broken'],[null,'unverified']]) {
	test('link response ' + outcome, async () => {
		const url = 'https://sample:fixture-secret@fixture.test/doc?token=private-value#secret';
		const result = await checkLinks({origin:'https://fixture.test',links:new Map([[url,{text:url,pages:[url]}]]),
			fetchImpl:async () => {
				if (!status) throw new Error('private-value');
				return {url:'https://fixture.test/destination?secret=private-value', status};
			}});
		assert.equal(result.checked,1);
		assert.equal(result.observations[0].outcome,outcome);
		assert.equal(result.observations[0].status,status);
		assert.equal(result.observations[0].destination,status ? 'https://fixture.test/destination' : null);
		assert.equal(result.assertions.length, status === 200 ? 1 : 0);
		assert.doesNotMatch(JSON.stringify(result), /private-value|fixture-secret|#secret/);
	});
}

test('a protected link redirected to login records its final destination and earns no pass', async () => {
	const origin = 'https://fixture.test';
	const calls = [];
	const result = await checkLinks({origin, links:new Map([[origin+'/notes',{pages:[origin]}]]),
		isLoginUrl:url => new URL(url).pathname === '/login',
		fetchImpl:async (url, init) => {
			calls.push([url,init.redirect]);
			return url.endsWith('/notes')
				? {url,status:302,headers:new Headers({location:'/login?token=private-value'})}
				: {url,status:200};
		}});
	assert.equal(calls.length,2);
	assert.ok(calls.every(([,redirect]) => redirect === 'manual'));
	assert.equal(result.observations[0].destination,origin+'/login');
	assert.equal(result.observations[0].status,200);
	assert.match(result.observations[0].actual,/redirected to sign-in/);
	assert.equal(result.assertions.length,0);
	assert.doesNotMatch(JSON.stringify(result),/private-value/);
});

test('links left unrequested at the deadline earn zero passes', async () => {
	const origin = 'https://fixture.test';
	const result = await checkLinks({origin, links:new Map([[origin+'/notes',{pages:[origin]}]]),
		deadline:0, fetchImpl:() => assert.fail('deadline expired')});
	assert.equal(result.checked,0);
	assert.deepEqual(result.observations,[]);
	assert.deepEqual(result.assertions,[]);
	assert.ok(result.inconclusive);
});

test('signed-in link requests stay on the authorized origin and skip state-changing routes', async () => {
	const origin = 'https://fixture.test';
	const publicRequests = [], sessionRequests = [];
	const result = await checkLinks({
		origin, links:new Map(['/archive','/logout'].map(path => [origin+path,{pages:[origin]}])),
		signedInFetch:async url => {
			sessionRequests.push(url);
			return {url,status:302,headers:new Headers({location:'https://other.test/redirect'})};
		},
		fetchImpl:async url => {
			publicRequests.push(url);
			return url.startsWith(origin) ? {url,status:200} : {url,status:302,headers:new Headers({location:origin+'/public'})};
		}
	});
	assert.deepEqual(sessionRequests,[origin+'/archive']);
	assert.deepEqual(publicRequests,['https://other.test/redirect',origin+'/public']);
	assert.equal(result.checked,1);
	assert.equal(result.observations[1].requested,false);
	assert.equal(result.assertions.length,0);
});

test('an unanswered GET retains the HEAD response without granting credit', async () => {
	const origin = 'https://fixture.test';
	const result = await checkLinks({origin, links:new Map([[origin+'/doc',{pages:[origin]}]]),
		fetchImpl:async (url, {method}) => {
			if (method === 'GET') throw new Error('timeout');
			return {url,status:405};
		}});
	const [link] = result.observations;
	assert.deepEqual(link.responses,[{method:'HEAD',destination:origin+'/doc',status:405}]);
	assert.match(link.actual,/GET .*no response verified.*HEAD .*HTTP 405/);
	assert.equal(link.outcome,'unverified');
	assert.deepEqual(result.assertions,[]);
});
