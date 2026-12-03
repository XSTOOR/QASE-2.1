import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine, signInSentence } from './engine.js';
import { qaModelSettings } from './models.js';

const ENV = { QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1', QASE_QA_MAX_MINUTES: '2', QASE_QA_MAX_PAGES: '2', QASE_QA_REASONER: 'false', QASE_QA_JEV: 'false' };

function site(loginPage) {
	const server = http.createServer((request, response) => {
		response.setHeader('content-type', 'text/html');
		if (request.url.startsWith('/login')) return response.end(loginPage);
		response.end('<!doctype html><html lang="en"><head><title>Home</title></head><body><nav><a href="/login">Log in</a></nav><main><h1>Welcome</h1><p>Public page</p></main></body></html>');
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function firstLook(loginPage) {
	const server = await site(loginPage);
	const url = `http://127.0.0.1:${server.address().port}/`;
	const session = { id: `signin-${Date.now()}`, mode: 'qa', targetUrl: url, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [] };
	const runStore = {
		async commit() {}, publish() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity() {}, async setStatus(s, status) { s.status = status; }
	};
	try {
		await runQaEngine({ session, runStore, record: {}, env: { ...ENV, QASE_QA_CREDENTIAL_WAIT_MINUTES: '0.05' }, settings: qaModelSettings({}, {}), artifactStore: { save: () => ({ artifactId: 'a' }) } });
	} finally { server.close(); }
	const messages = session.messages.map(item => item.text ?? '').join('\n');
	// Asking pauses for an answer; with no answer the run says so and continues.
	return { asked: /I didn't get an answer within/.test(messages), messages };
}

test('a "Log in" link that leads to no sign-in form does not ask for an account', { timeout: 240_000 }, async () => {
	const result = await firstLook('<!doctype html><html lang="en"><head><title>Log in</title></head><body><h1>Download our app to log in</h1></body></html>');
	assert.equal(result.asked, false, 'no credential question');
	assert.match(result.messages, /has no sign-in form, so I won't ask for an account/);
});

test('a "Log in" link that leads to a real sign-in form does ask', { timeout: 240_000 }, async () => {
	const result = await firstLook('<!doctype html><html lang="en"><head><title>Sign in</title></head><body><form><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form></body></html>');
	assert.equal(result.asked, true, 'the owner is asked for a test account');
	assert.match(result.messages, /There is a sign-in page \(\/login\)/);
});

test('the first-look sentence says why it will or will not ask', () => {
	assert.match(signInSentence({ form: true, url: 'https://a.test/login' }), /sign-in page \(\/login\)/);
	assert.match(signInSentence({ form: false, link: 'https://a.test/login', elsewhere: { host: 'studio.a.ai' } }), /goes to studio\.a\.ai, a different site/);
	assert.match(signInSentence({ form: false, link: 'https://a.test/login' }), /has no sign-in form/);
	assert.match(signInSentence(undefined, { sso: ['Google'] }), /single sign-on \(Google\)/);
	assert.equal(signInSentence(undefined), 'I saw no sign-in.');
});
