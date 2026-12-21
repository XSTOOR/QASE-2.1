// Older reports store these notices as prose. Match the affected operation,
// since a single run can have successful text calls AND a failed model request.
export function modelNotice(message) {
	const text = message.trim();
	if (/^Screenshot interpretation is (?:unavailable|incomplete|restricted)\b/i.test(text)) return 'screenshot';
	if (/^JEV (?:decisions were unavailable|could not drive)\b/i.test(text)
		&& /JEV action budget reached|QASE_QA_JEV_TRIAGE_RESERVE/i.test(text)
		&& !/reasoning model was unavailable/i.test(text)) return 'budget';
	if (/\b(?:model|reasoner|JEV|OpenAI|LLM|AI models?)(?: decisions| request| call| \(the brain\))?(?: is| was| are| were)? (?:unavailable|not (?:available|configured|enabled|responding)|failed|error|disabled|missing)\b/i.test(text)
		|| /^JEV could not drive the browser actions\b/i.test(text)
		|| /\bno (?:reasoning model|JEV key) (?:is )?configured\b/i.test(text)) return 'outage';
}

// Keep the published set of gaps authoritative. The runtime also supplies
// check IDs for blockers, including different checks with the same reason.
export function qaLimitations(session) {
	const report = session?.report;
	const runtime = session?.hybrid?.limitations;
	const saved = runtime?.length ? runtime : report?.qaEngine?.limitations ?? [];
	const published = report?.notCovered ?? [];
	const messageOf = item => String(item?.message ?? item ?? '').trim();
	const gaps = [...new Set((published.length ? published : saved).map(messageOf).filter(Boolean))];
	const blockers = [];
	const shown = new Set();
	const seen = new Set();
	const savedMessages = new Set(saved.map(messageOf));
	for (const item of [...saved, ...gaps.filter(text => !savedMessages.has(text))]) {
		const detail = messageOf(item);
		let category;
		if (modelNotice(detail) === 'outage') category = 'ai_model_unavailable';
		else if (/permission|geolocation|camera|microphone|notification/i.test(detail) && /denied|blocked|disabled|not granted|restrict/i.test(detail)) category = 'permission_restriction';
		if (!category) continue;
		const checkId = item?.checkId ?? null;
		const key = JSON.stringify([checkId, detail]);
		if (seen.has(key)) continue;
		seen.add(key);
		shown.add(detail);
		blockers.push({ category, detail, checkId, evidenceRef: null });
	}
	return { gaps, blockers, limitations: gaps.filter(text => !shown.has(text)) };
}
