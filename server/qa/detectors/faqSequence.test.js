import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { testInteractions } from './interactions.js';

async function sequence(t, mode) {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	let loads = 0;
	const clicks = [];
	await page.exposeFunction('mark', (id, version) => clicks.push([id, version]));
	const aria = mode === 'linked';
	const entry = n => `<div data-faq>
		<button type="button" id="q${n}" ${aria ? `aria-controls="a${n}" aria-expanded="false"` : ''}>Question ${n}</button>
		<p id="a${n}" hidden ${aria ? `role="region" aria-labelledby="q${n}"` : ''}>Private answer ${n}</p>
	</div>`;
	const timing = mode.startsWith('timing');
	const reload = () => page.setContent(`<section>${entry(1)}${entry(2)}${entry(3)}</section>
		${timing ? '<style>@keyframes reveal {from{opacity:.3}to{opacity:1}} button.active {animation:reveal 800ms linear}</style>' : ''}
		<script>
			document.querySelectorAll('button').forEach(button => button.onclick = () => {
				window.mark(button.id, ${++loads});
				const answer = button.nextElementSibling;
				answer.hidden = !answer.hidden;
				if (${timing}) {
					button.classList.add('active');
					if (${loads === 1}) setTimeout(() => {
						const end = performance.now() + 285;
						while (performance.now() < end) {}
					}, 175);
					if (${mode === 'timing changed' && loads === 2} && button.id === 'q1') document.querySelector('#a2').textContent = 'Changed';
				}
				if (${aria}) button.setAttribute('aria-expanded', String(!answer.hidden));
				if (button.id !== 'q1') return;
				if (${mode === 'changed'}) document.querySelector('#a2').textContent = 'Changed';
				if (${mode === 'opened'}) document.querySelector('#a2').hidden = false;
				if (${mode === 'replaced'}) document.querySelector('#a2').replaceWith(document.querySelector('#a2').cloneNode(true));
				if (${mode === 'modal'}) document.body.insertAdjacentHTML('beforeend', '<div aria-modal="true"></div>');
			});
		</script>`);
	await reload();
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false, limit: 3,
		save: async () => 'shot', reload, readOnlyPublic: mode !== 'private',
		browser: {
			interact: fn => fn(),
			blocked: () => {
				const analytics = ['analytics', 'mixed'].includes(mode) ? clicks.length * 2 : 0;
				const writes = ['write', 'mixed'].includes(mode) && clicks.length ? 1 : 0;
				return { write_blocked: analytics + writes, blockedAnalyticsPosts: analytics,
					policy: mode === 'policy' ? clicks.length : 0 };
			},
			pointAt: async (tab, control) => {
				if (mode === 'point' && await control.getAttribute('id') === 'q2') {
					await tab.locator('#a2').evaluate(el => { el.hidden = false; });
				}
			}
		}
	});
	assert.doesNotMatch(JSON.stringify(result), /Private answer/);
	return { clicks, loads, result };
}

for (const mode of ['timing', 'timing changed']) {
	test('screenshot-free repeats keep only verified FAQ siblings on a clean document: ' + mode, async t => {
		const { clicks, result } = await sequence(t, mode);
		const second = mode === 'timing' ? 2 : 3;
		assert.deepEqual(clicks, [['q1', 1], ['q2', 1], ['q3', 1], ['q1', 2], ['q2', second], ['q3', second]]);
		assert.equal(result.tested, 3);
		assert.equal(result.timingGap, undefined);
		assert.equal(result.timings.filter(line => line.includes('repeat without screenshots')).length, 3);
		assert.deepEqual(result.filmstrips.map(f => f.frames.length), [3, 3, 3]);
	});
}

for (const mode of ['plain', 'linked', 'analytics']) {
	test('read-only ' + mode + ' FAQ keeps every click and filmstrip on a single page', async t => {
		const { clicks, loads, result } = await sequence(t, mode);
		assert.equal(loads, 1);
		assert.deepEqual(clicks, [['q1', 1], ['q2', 1], ['q3', 1]]);
		assert.equal(result.tested, 3);
		assert.deepEqual(result.filmstrips.map(f => f.frames.length), [3, 3, 3]);
		assert.equal(result.timingGap, undefined);
	});
}

for (const mode of ['changed', 'opened', 'replaced', 'modal', 'private', 'write', 'mixed', 'policy']) {
	test('restore before the next FAQ when ' + mode, async t => {
		const { clicks, result } = await sequence(t, mode);
		assert.deepEqual(clicks.slice(0, 2), [['q1', 1], ['q2', 2]]);
		if (['write', 'mixed', 'policy'].includes(mode)) {
			assert.match(result.timingGap, /request was blocked/);
			assert.equal(result.filmstrips.some(f => f.label.includes('Question 1')), false);
		}
		assert.equal(clicks.length, 3);
		assert.equal(result.tested, 3);
	});
}

test('a question that changes during pointing is never pressed', async t => {
	const { clicks, result } = await sequence(t, 'point');
	assert.deepEqual(clicks.map(c => c[0]), ['q1', 'q3']);
	assert.equal(result.tested, 2);
	assert.match(result.timingGap, /Question 2.*before clicking/);
});

test('an expired budget names every outstanding control without pressing it', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	await page.setContent('<button>Question A</button><button>Question B</button>');
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false, deadline: 0 });
	assert.equal(result.tested, 0);
	assert.match(result.timingGap, /Question A.*budget ended/);
	assert.match(result.timings[1], /Question B.*budget ended/);
});
