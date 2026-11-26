/**
 * #19388 · meetingCallState in-page predicate — application_capture path.
 * LiveKit-style meeting apps never expose window.stream; after joining they
 * hold granted getUserMedia capture internally and render a leave control.
 * That combination must be detected as joined+active; a bare permissions page
 * (probe requests only, no leave control) must NOT count as in-meeting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const button = (text, { disabled = false, visible = true } = {}) => ({
	innerText: text,
	disabled,
	title: '',
	getAttribute: () => '',
	getClientRects: () => (visible ? [{}] : [])
});

async function runPredicate(setup) {
	// snapshot & restore page-global surface the predicate reads
	const savedEvidence = globalThis.__qaseMediaEvidence;
	const savedDocument = globalThis.document;
	try {
		setup();
		const meetingMedia = await import('./browserMedia.js');
		// meetingCallState is module-private; drive it through a stub page whose
		// evaluate executes the serialized predicate against OUR globals.
		const page = { evaluate: async fn => fn() };
		const state = await meetingMedia.meetingCallStatePublic(page);
		return state;
	} finally {
		if (savedEvidence === undefined) delete globalThis.__qaseMediaEvidence;
		else globalThis.__qaseMediaEvidence = savedEvidence;
		if (savedDocument === undefined) delete globalThis.document;
		else globalThis.document = savedDocument;
	}
}

test('granted application capture + visible leave control ⇒ joined via application_capture', async () => {
	const state = await runPredicate(() => {
		globalThis.__qaseMediaEvidence = {
			read: () => [{
				source: 'application', outcome: 'granted',
				tracks: [
					{ kind: 'audio', enabled: true, readyState: 'live' },
					{ kind: 'video', enabled: true, readyState: 'live' }
				]
			}]
		};
		globalThis.document = { querySelectorAll: () => [button('Leave')] };
	});
	assert.equal(state.joined, true);
	assert.equal(state.active, true);
	assert.equal(state.via, 'application_capture');
	assert.equal(state.audioEnabled, true);
	assert.equal(state.videoEnabled, true);
	assert.equal(state.tracks.length, 2);
});

test('probe-only requests with a leave control must NOT count as joined', async () => {
	const state = await runPredicate(() => {
		globalThis.__qaseMediaEvidence = {
			read: () => [
				{ source: 'probe', outcome: 'granted', tracks: [{ kind: 'video', enabled: true, readyState: 'live' }] }
			]
		};
		globalThis.document = { querySelectorAll: () => [button('End Call')] };
	});
	assert.equal(state.joined, false, 'probe capture is pre-join preview, not an active call');
	assert.equal(state.active, false);
});

test('granted application capture but no visible/enabled leave control ⇒ not joined', async () => {
	const state = await runPredicate(() => {
		globalThis.__qaseMediaEvidence = {
			read: () => [{
				source: 'application', outcome: 'granted',
				tracks: [{ kind: 'audio', enabled: true, readyState: 'live' }]
			}]
		};
		globalThis.document = {
			querySelectorAll: () => [button('Leave', { visible: false }), button('Join Now')]
		};
	});
	assert.equal(state.joined, false, 'no leave control rendered — still on a join/permissions screen');
});

test('rejected application capture is ignored (denied media never fabricates a join)', async () => {
	const state = await runPredicate(() => {
		globalThis.__qaseMediaEvidence = {
			read: () => [{ source: 'application', outcome: 'rejected', error: 'NotAllowedError', tracks: [] }]
		};
		globalThis.document = { querySelectorAll: () => [button('Leave')] };
	});
	assert.equal(state.joined, false);
});

test('audio disabled in call ⇒ audioEnabled false (mute toggle evidence)', async () => {
	const state = await runPredicate(() => {
		globalThis.__qaseMediaEvidence = {
			read: () => [{
				source: 'application', outcome: 'granted',
				tracks: [
					{ kind: 'audio', enabled: false, readyState: 'live' },
					{ kind: 'video', enabled: true, readyState: 'live' }
				]
			}]
		};
		globalThis.document = { querySelectorAll: () => [button('Leave meeting')] };
	});
	assert.equal(state.joined, true);
	assert.equal(state.audioEnabled, false);
	assert.equal(state.videoEnabled, true);
});

test('window.stream path still wins when the app exposes it', async () => {
	const state = await runPredicate(() => {
		const track = { kind: 'video', enabled: true, readyState: 'live' };
		globalThis.__qaseMediaEvidence = { read: () => [] };
		globalThis.stream = { active: true, getTracks: () => [track], getAudioTracks: () => [], getVideoTracks: () => [track] };
		globalThis.document = { querySelectorAll: () => [] };
	});
	assert.equal(state.joined, true);
	assert.equal(state.active, true);
	assert.equal(state.via, undefined);
	delete globalThis.stream;
});
