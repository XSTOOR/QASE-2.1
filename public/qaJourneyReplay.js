// One panel per report. Keep the in-progress selection across evidence refreshes.
export function journeyPanel(doc, api, id) {
	const path = '/sessions/' + encodeURIComponent(id);
	const endpoint = path + '/qa-journeys';
	function el(tag, text) {
		const node = doc.createElement(tag);
		if (text != null) node.textContent = text;
		return node;
	}
	const panel = el('details');
	panel.className = 'qe-card qa-journeys';
	panel.dataset.run = id;
	const message = el('p');
	message.setAttribute('role', 'status');
	const body = el('fieldset');
	panel.append(el('summary', 'Record or replay a journey'), message, body);
	let data, loading = false, selected = [], chosen, draft;
	const action = (label, fn) => {
		const b = el('button', label);
		b.type = 'button';
		b.onclick = fn;
		return b;
	};
	function select(label, options, fn) {
		const field = el('select');
		field.setAttribute('aria-label', label);
		for (const [value, text] of options) {
			const option = el('option', text);
			option.value = value;
			field.append(option);
		}
		field.onchange = () => fn(field.value);
		return field;
	}
	async function load() {
		if (loading || data || !panel.open) return;
		loading = true;
		message.textContent = 'Loading verified links…';
		try {
			data = await api(endpoint);
			chosen = data.history[0]?.id;
			draft = !chosen;
			render();
		} catch (err) { message.textContent = err.message; }
		finally { loading = false; }
	}
	panel.ontoggle = load;
	async function send(payload) {
		if (body.disabled) return;
		body.disabled = true;
		message.textContent = payload.action === 'record' ? 'Saving journey…' : 'Replaying in a fresh browser…';
		const requestId = Array.from(crypto.getRandomValues(new Uint8Array(18)), n => n.toString(16).padStart(2, '0')).join('');
		try {
			const row = await api(endpoint, { method: 'POST', body: JSON.stringify({ ...payload, requestId }) });
			data.history.unshift(row);
			chosen = row.id;
			draft = false;
			selected = [];
			render();
		} catch (err) { message.textContent = err.message; }
		finally { body.disabled = false; }
	}
	function render() {
		body.replaceChildren();
		message.textContent = data.reason || [data.device, data.engine, 'Read-only navigation'].join(' · ');
		if (data.history.length) {
			const history = select('Journey history', data.history.map((r, i) => [r.id,
				(r.action === 'record' ? 'Recording' : 'Replay') + ' ' + (data.history.length - i) + ' · ' +
				(r.recording ? 'Verified' : 'Needs review') + ' · ' + new Date(r.capturedAt).toLocaleString()
			]), value => { chosen = value; draft = false; render(); });
			history.value = chosen;
			const tools = el('div');
			tools.append(history);
			if (!data.reason) tools.append(action(draft ? 'View history' : 'New journey', () => { draft = !draft; render(); }));
			body.append(tools);
		}
		if (draft) {
			if (data.links.length) body.append(el('p', 'Choose links verified in this report. Saving uses existing evidence. Replay opens a fresh browser.'));
			if (data.reason) return;
			const next = selected.length ? new URL(selected.at(-1).expected, selected.at(-1).source).href : null;
			const choices = data.links.filter(s => (!next || s.source === next) && !selected.includes(s));
			if (selected.length) {
				const list = el('ol');
				for (const item of selected) list.append(el('li', item.label + ' → ' + item.expected + ' · ' + item.heading));
				body.append(list);
			}
			if (choices.length && selected.length < 20) {
				const pick = select('Add verified link', [['', selected.length ? 'Add next link (optional)' : 'Select a starting link'],
					...choices.map(s => [s.artifactId, new URL(s.source).pathname + ' · ' + s.section + ' · ' + s.label + ' → ' + s.expected])],
				value => { if (value) { selected.push(choices.find(s => s.artifactId === value)); render(); } });
				body.append(pick);
			} else body.append(el('p', 'End of the verified path.'));
			if (selected.length) {
				const tools = el('div');
				tools.append(action('Remove last step', () => { selected.pop(); render(); }),
					action('Save journey', () => send({ action: 'record', controls: selected.map(s => s.artifactId) })));
				body.append(tools);
			}
			return;
		}
		const row = data.history.find(r => r.id === chosen);
		const plan = row.recording ?? row.attempted;
		const status = row.action === 'record' ? 'Journey saved' : row.recording ? 'Replay passed'
			: row.results.some(r => r.state === 'failed') ? 'Replay failed' : 'Replay blocked';
		body.append(el('h3', status), el('p', plan.start), el('p', (row.action === 'record' ? 'Original run ' : 'Replay ID ') + row.runId), el('p', 'Browser · ' + row.runtime +
			(row.browserVersion ? ' ' + row.browserVersion : '') + ' · ' + row.viewport.width + ' × ' + row.viewport.height));
		if (row.startFailure?.reason) body.append(el('p', row.startFailure.reason));
		const list = el('ol');
		for (const [i, result] of row.results.entries()) {
			const step = plan.steps[i];
			const item = el('li');
			item.append(el('strong', step.label + ' → ' + step.expected), el('p', step.id + ' · Revision ' + step.revision +
				' · ' + result.state.replaceAll('_', ' ') + (result.status ? ' · HTTP ' + result.status : '')));
			item.append(el('p', (result.state === 'passed' ? 'Verified heading “' : 'Expected heading “') + step.heading + '”'));
			if (result.reason) item.append(el('p', result.reason));
			if (result.artifactId) {
				const link = el('a', 'View screenshot');
				link.href = '/api' + path + '/artifacts/' + encodeURIComponent(result.artifactId);
				link.target = '_blank';
				link.rel = 'noopener';
				item.append(link);
			}
			list.append(item);
		}
		body.append(list);
		if (data.reason) return;
		const recordingId = row.recording ? row.id : row.sourceId;
		const base = data.history.find(r => r.id === recordingId)?.recording;
		if (!base) return;
		const edit = el('details');
		const input = el('input');
		input.setAttribute('aria-label', 'New link label');
		input.maxLength = 120;
		const step = select('Step to revise', base.steps.map(s => [s.id, s.label]), key => {
			input.value = base.steps.find(s => s.id === key).label;
		});
		input.value = base.steps[0].label;
		edit.append(el('summary', 'Update one link label'), el('p', 'Only the label can change. The destination and heading stay fixed.'), step, input);
		body.append(edit, action(row.recording ? 'Replay journey' : 'Retry saved journey', () => send({
			action: 'replay', recordingId, edit: edit.open ? { stepId: step.value, label: input.value } : undefined
		})));
	}
	return panel;
}
