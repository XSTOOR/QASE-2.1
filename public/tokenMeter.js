/**
 * Token meter: the run's model usage in the run header.
 *
 * A compact chip (a two-part bar for Opus and JEV, and the total) that opens a
 * small panel with the breakdown: tokens in and out per model, the number of
 * calls, and each model's share. Values come only from session.tokenUsage,
 * which the server fills from the gateway's usage reports; nothing is invented,
 * and estimated counts are marked.
 */

const nf = new Intl.NumberFormat('en-US');

/** 1234 → "1.2K", 1_234_567 → "1.23M". */
export function compactTokens(value) {
	const count = Number(value) || 0;
	if (count < 1_000) return String(count);
	if (count < 1_000_000) return `${Number((count / 1_000).toFixed(count < 100_000 ? 1 : 0))}K`;
	if (count < 1_000_000_000) return `${Number((count / 1_000_000).toFixed(2))}M`;
	return `${Number((count / 1_000_000_000).toFixed(2))}B`;
}

/** Which of the two models spent a usage row. */
export function roleOf(model) {
	const name = String(model ?? '').toLowerCase();
	if (/\bjev\b|jev-/.test(name)) return 'jev';
	if (name === 'unknown' || !name) return 'other';
	return 'reasoner';
}

const ROLE_TEXT = {
	reasoner: { name: 'Opus', job: 'Reasoning · reviews screens, plans, writes the report' },
	jev: { name: 'JEV', job: 'Actions and verification' },
	other: { name: 'Earlier usage', job: 'Not attributed to a model' }
};

/** Usage split into Opus, JEV and anything unattributed, with totals and shares. */
export function tokenBreakdown(usage) {
	if (!usage) return undefined;
	const rows = { reasoner: { input: 0, output: 0, calls: 0, models: [] }, jev: { input: 0, output: 0, calls: 0, models: [] }, other: { input: 0, output: 0, calls: 0, models: [] } };
	const byModel = usage.byModel && Object.keys(usage.byModel).length ? usage.byModel : { unknown: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
	for (const [model, entry] of Object.entries(byModel)) {
		const row = rows[roleOf(model)];
		row.input += Number(entry?.inputTokens) || 0;
		row.output += Number(entry?.outputTokens) || 0;
		row.calls += Number(entry?.calls) || 0;
		if (model !== 'unknown') row.models.push(model);
	}
	const total = Object.values(rows).reduce((sum, row) => sum + row.input + row.output, 0);
	for (const row of Object.values(rows)) {
		row.total = row.input + row.output;
		row.share = total ? row.total / total : 0;
	}
	return { rows, total, input: Object.values(rows).reduce((sum, row) => sum + row.input, 0), output: Object.values(rows).reduce((sum, row) => sum + row.output, 0), estimated: usage.estimated === true };
}

function node(tag, className, text) {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text !== undefined) element.textContent = text;
	return element;
}

/**
 * Renders the meter into `root` (the chip button + its panel). Hidden when the
 * run has no usage and is not running; "Waiting for usage" while running.
 */
export function renderTokenMeter(root, session) {
	if (!root) return;
	const chip = root.querySelector('.token-meter-chip');
	const panel = root.querySelector('.token-meter-panel');
	const breakdown = tokenBreakdown(session?.tokenUsage);
	const running = session?.status === 'running';
	if (!breakdown?.total) {
		root.hidden = !running;
		if (running) {
			chip.dataset.state = 'pending';
			chip.querySelector('.token-meter-value').textContent = '—';
			chip.querySelector('.token-meter-bar').style.setProperty('--opus', '0');
			chip.setAttribute('aria-label', 'Tokens: waiting for the first usage report');
			panel.replaceChildren(node('p', 'token-meter-empty', 'No model usage reported yet for this run.'));
		}
		return;
	}
	root.hidden = false;
	chip.dataset.state = running ? 'live' : 'done';
	const { rows, total, input, output, estimated } = breakdown;
	const approx = estimated ? '~' : '';
	chip.querySelector('.token-meter-value').textContent = `${approx}${compactTokens(total)}`;
	chip.querySelector('.token-meter-bar').style.setProperty('--opus', String(rows.reasoner.share));
	chip.querySelector('.token-meter-bar').style.setProperty('--jev', String(rows.jev.share));
	chip.setAttribute('aria-label', `Tokens used: ${nf.format(total)} in total — Opus ${nf.format(rows.reasoner.total)}, JEV ${nf.format(rows.jev.total)}${estimated ? ' (includes estimates)' : ''}. Show breakdown.`);

	const head = node('div', 'token-meter-head');
	head.append(node('span', 'token-meter-title', running ? 'Tokens · live' : 'Tokens · this run'));
	const big = node('div', 'token-meter-total');
	big.append(node('span', 'token-meter-total-value', `${approx}${nf.format(total)}`), node('span', 'token-meter-total-unit', 'tokens'));
	head.append(big);
	const split = node('div', 'token-meter-split');
	split.style.setProperty('--opus', String(rows.reasoner.share));
	split.style.setProperty('--jev', String(rows.jev.share));
	split.setAttribute('aria-hidden', 'true');
	split.append(node('span', 'is-opus'), node('span', 'is-jev'), node('span', 'is-other'));
	head.append(split);

	const list = node('dl', 'token-meter-rows');
	for (const role of ['reasoner', 'jev', 'other']) {
		const row = rows[role];
		if (role === 'other' && !row.total) continue;
		const item = node('div', `token-meter-row is-${role === 'reasoner' ? 'opus' : role}`);
		const label = node('dt');
		label.append(node('span', 'token-meter-swatch'), node('span', 'token-meter-name', ROLE_TEXT[role].name));
		const share = node('span', 'token-meter-share', `${Math.round(row.share * 100)}%`);
		label.append(share);
		const value = node('dd');
		value.append(node('span', 'token-meter-row-total', `${approx}${nf.format(row.total)}`));
		const detail = node('span', 'token-meter-row-detail', `${compactTokens(row.input)} in · ${compactTokens(row.output)} out${row.calls ? ` · ${nf.format(row.calls)} call${row.calls === 1 ? '' : 's'}` : ''}`);
		value.append(detail);
		item.append(label, value);
		item.title = `${ROLE_TEXT[role].job}${row.models.length ? `\nModel: ${row.models.join(', ')}` : ''}`;
		list.append(item);
	}
	const foot = node('div', 'token-meter-foot');
	foot.append(node('span', '', `${compactTokens(input)} in · ${compactTokens(output)} out`), node('span', '', estimated ? 'Includes estimates' : 'Reported by the gateway'));
	panel.replaceChildren(head, list, foot);
}

/** Opens and closes the panel: click, Escape, and clicks outside. */
export function bindTokenMeter(root) {
	if (!root || root.dataset.bound) return;
	root.dataset.bound = 'true';
	const chip = root.querySelector('.token-meter-chip');
	const panel = root.querySelector('.token-meter-panel');
	const set = open => {
		chip.setAttribute('aria-expanded', String(open));
		panel.hidden = !open;
	};
	chip.addEventListener('click', event => { event.stopPropagation(); set(panel.hidden); });
	document.addEventListener('click', event => { if (!panel.hidden && !root.contains(event.target)) set(false); });
	document.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { set(false); chip.focus(); } });
}
