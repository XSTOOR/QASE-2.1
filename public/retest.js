/**
 * One-click bug retest control: a "Retest" button plus the latest result
 * (Fixed / Still broken / Could not confirm) with its evidence and the
 * before and after screenshots.
 */

export const RETEST_LABEL = { fixed: 'Fixed', still_broken: 'Still broken', inconclusive: 'Could not confirm' };

function when(ts) {
	if (!Number.isFinite(ts)) return '';
	try { return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch { return ''; }
}

/** Renders the result box for a finding's latest retest, or undefined. */
export function renderRetestResult(session, finding, doc = globalThis.document) {
	const last = finding?.lastRetest;
	if (!last) return undefined;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const box = create('div', 'rt-result');
	box.dataset.result = last.result;
	const head = create('p', 'rt-head');
	head.append(create('strong', '', RETEST_LABEL[last.result] ?? last.result), doc.createTextNode(` · retested ${when(last.at)}`));
	box.append(head);
	if (last.evidence) box.append(create('p', 'rt-evidence', last.evidence));
	const shots = [['Before', finding.artifactId], ['Now', last.artifactId]].filter(([, id]) => id);
	if (shots.length) {
		const row = create('div', 'rt-shots');
		for (const [label, id] of shots) {
			const figure = create('figure', 'rt-shot');
			const image = create('img');
			image.loading = 'lazy';
			image.alt = `${label}: ${finding.title}`;
			image.src = `/api/sessions/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(id)}`;
			figure.append(image, create('figcaption', '', label));
			row.append(figure);
		}
		box.append(row);
	}
	return box;
}

/**
 * The Retest button. `onDone(result)` runs after a retest so the caller can
 * refresh; `notify(text, tone)` reports errors.
 */
export function renderRetestButton(session, finding, { api, onDone, notify, className = 'btn btn-ghost btn-sm', document: doc = globalThis.document } = {}) {
	const button = doc.createElement('button');
	button.type = 'button';
	button.className = `${className} rt-button`;
	button.textContent = finding.lastRetest ? 'Retest again' : 'Retest';
	button.title = 'Check this bug again now, read-only, and compare with when it was reported.';
	// A run with its final report has finished, even if its status was left as running or queued.
	const running = ['running', 'awaiting_input', 'queued'].includes(session?.status) && !session?.report;
	if (running) { button.disabled = true; button.title = 'Retest is available when the run has finished.'; }
	button.onclick = async () => {
		button.disabled = true;
		const label = button.textContent;
		button.textContent = 'Retesting…';
		button.setAttribute('aria-busy', 'true');
		try {
			const result = await api(`/sessions/${encodeURIComponent(session.id)}/findings/${encodeURIComponent(finding.id)}/retest`, { method: 'POST', body: '{}' });
			if (result?.finding) Object.assign(finding, result.finding);
			notify?.(`Retest: ${RETEST_LABEL[result?.retest?.result] ?? 'done'}.`, result?.retest?.result === 'fixed' ? 'good' : result?.retest?.result === 'still_broken' ? 'bad' : undefined);
			onDone?.(result);
		} catch (error) {
			notify?.(error?.message || 'The retest could not run. Try again.', 'bad');
			button.textContent = label;
		} finally {
			button.disabled = false;
			button.removeAttribute('aria-busy');
			if (button.textContent === 'Retesting…') button.textContent = 'Retest again';
		}
	};
	return button;
}
