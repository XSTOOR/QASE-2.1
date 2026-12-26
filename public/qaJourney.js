/** Presentation controller for the launcher; execution remains owned by app.js. */
export function normalizeWebsite(value) {
	const text = String(value ?? '').trim();
	if (!text) return '';
	const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
	try {
		const url = new URL(candidate);
		if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || /\s/.test(text)) return '';
		return url.toString();
	} catch { return ''; }
}

/** Recognize scope-only instructions. Keep open-ended workflows as written. */
export function qaGoalSelection(goal) {
	const text = String(goal ?? '').trim().toLowerCase().replace(/[.!]$/, '').replace(/[^\S\r\n]+/g, ' ');
	const match = /^(?:only )?(?:test |check )?(navigation|forms?)(?: (?:and|&) (navigation|forms?))?(?: only)?$/.exec(text);
	if (!match) return undefined;
	return [...new Set(match.slice(1).filter(Boolean).map(name => name === 'navigation' ? name : 'forms'))].sort();
}

export function createSignedJourneyEditor(document, changed) {
	const $ = id => document.getElementById(id);
	const toggle = $('qa-six');
	const editor = $('qa-six-editor');
	const list = $('qa-six-steps');
	const add = $('qa-six-add');
	const login = $('qa-account-login-url');
	const writes = $('qa-allow-test-writes');
	const active = () => toggle.checked && !$('qa-six-option').hidden;

	function numberSteps() {
		Array.from(list.children).forEach((row, index) => {
			row.querySelector('legend').textContent = 'Link ' + (index + 1);
			row.querySelector('button').hidden = list.children.length === 1;
		});
		add.disabled = list.children.length >= 20;
	}

	function addStep() {
		const row = $('qa-six-template').content.firstElementChild.cloneNode(true);
		row.querySelector('button').addEventListener('click', () => {
			row.remove();
			numberSteps();
			add.focus();
		});
		list.append(row);
		numberSteps();
		return row;
	}

	function sync(available) {
		$('qa-six-option').hidden = !available || $('qa-full-review').checked;
		if ($('qa-six-option').hidden) toggle.checked = false;
		const enabled = active();
		$('qa-test-account').querySelector('legend').textContent = enabled ? 'Test account' : 'Test account (optional)';
		login.previousElementSibling.textContent = enabled ? 'Sign-in page URL' : 'Sign-in page URL (optional)';
		$('qa-start').classList.toggle('six-view', enabled);
		editor.hidden = editor.disabled = !enabled;
		$('qa-six-help').hidden = !enabled;
		$('journey-coverage-title').textContent = enabled ? 'Signed-in navigation' : 'Browser and checks';
		writes.disabled = enabled;
		for (const field of [login, $('qa-account-username'), $('qa-account-password'), $('qa-account-consent')]) {
			field.required = enabled;
		}
		login.setCustomValidity('');
		if (enabled && !list.children.length) addStep();
	}

	toggle.addEventListener('change', () => {
		sync(true);
		changed();
	});
	add.addEventListener('click', () => addStep().querySelector('input').focus());
	function plan() {
		const steps = Array.from(list.children, (row, index) => {
			const fields = Array.from(row.querySelectorAll('[data-step]'), field => [field.dataset.step, field.value.trim()]);
			return { id: 'step-' + (index + 1), ...Object.fromEntries(fields) };
		});
		return { startHeading: $('qa-six-heading').value.trim(), steps, replay: false };
	}

	function validate(panel) {
		if (panel === 0) {
			const target = new URL(normalizeWebsite($('qa-target-url').value));
			let problem = '';
			if (login.value && login.validity.typeMismatch === false) {
				const url = new URL(login.value);
				if (url.origin !== target.origin || url.href === target.href || url.username || url.password || url.search || url.hash) {
					problem = 'Use a separate sign-in page on the same site without a query or fragment.';
				}
			}
			login.setCustomValidity(problem);
			return $('qa-test-account').querySelector(':invalid')?.reportValidity() ?? true;
		}
		const invalid = editor.querySelector('input:invalid, select:invalid');
		if (invalid && !editor.hidden && !editor.closest('[hidden]')) invalid.reportValidity();
		return !invalid;
	}
	login.addEventListener('input', () => login.setCustomValidity(''));
	return { active, sync, plan, validate,
		reset(available) { list.replaceChildren(); sync(available); },
		views: ['chromium', 'firefox'].flatMap(engine => ['desktop', 'tablet', 'mobile'].map(size => ({ engine, size })))
	};
}

export function createQaJourney({ document, getState, changed, onBlocked, signedJourney }) {
	const sixViews = () => signedJourney?.active() === true;
	const $ = id => document.getElementById(id);
	const form = $('qa-form');
	const target = $('qa-target-url');
	const submit = $('qa-submit');
	const nextButton = $('journey-next');
	const panels = [...form.querySelectorAll('[data-journey-panel]')];
	const steps = [...form.querySelectorAll('[data-journey-step]')];
	let step = 0;
	let lastAnnouncement = '';

	const normalize = () => {
		const normalized = normalizeWebsite(target.value);
		if (normalized) target.value = normalized;
		target.setCustomValidity(normalized || !target.value ? '' : 'Enter a website address, such as https://example.com.');
		return normalized;
	};
	function go(next, validate = true) {
		if (next > step && validate) {
			if (!normalize()) {
				// #17933: the URL input lives on panel 0; if the user is on a
				// later step the validity bubble renders invisibly. Jump back
				// to the Website panel so the error is seen, then report it.
				if (step !== 0) go(0, false);
				target.reportValidity(); target.focus();
				return;
			}
			if (sixViews()) {
				if (!signedJourney.validate(0)) { go(0, false); return; }
				if (next > 1 && !signedJourney.validate(1)) {
					if (step === 0) { go(1, false); signedJourney.validate(1); }
					return;
				}
			}
			const blocked = !sixViews() && (getState().coverageBlocked || getState().blocked);
			if (next > 1 && blocked) {
				// #17933: never a silent dead click. The footer hint carries
				// the reason; onBlocked also surfaces it on the form error
				// element (visible on every step) and can offer a retry.
				$('journey-footer-hint').textContent = blocked;
				lastAnnouncement = blocked;
				try { onBlocked?.(blocked); } catch { /* UI callback must not break navigation */ }
				return;
			}
		}
		step = Math.max(0, Math.min(2, next));
		panels.forEach((panel, index) => { panel.hidden = index !== step; });
		steps.forEach((button, index) => {
			if (index === step) button.setAttribute('aria-current', 'step');
			else button.removeAttribute('aria-current');
			button.dataset.complete = String(index < step);
		});
		$('qa-start').dataset.journeyStep = String(step);
		$('journey-back').hidden = step === 0;
		$('qa-cancel').hidden = step !== 0;
		nextButton.hidden = step === 2;
		nextButton.className = step === 1 ? 'btn btn-primary' : 'btn btn-ghost';
		nextButton.textContent = step === 0 ? 'Customize checks' : 'Review test run';
		$('qa-start').querySelector('.modal-body').scrollTop = 0;
		sync(); changed();
		panels[step].querySelector('h2')?.focus({ preventScroll: true });
	}
	function sync() {
		const state = getState();
		const six = sixViews();
		const ready = six || Boolean(state.config?.ready);
		const blocked = !six && (state.coverageBlocked || state.blocked);
		if (step === 0) nextButton.textContent = six ? 'Set journey steps' : 'Customize checks';
		const normalized = normalizeWebsite(target.value);
		submit.hidden = step === 1 || (six && step === 0);
		submit.disabled = Boolean(state.busy || !ready || blocked || !normalized);
		$('journey-review-url').textContent = normalized || 'Add a website';
		$('journey-review-checks').textContent = state.checkNames?.join(', ') || `${state.checks} selected`;
		const scope = !six && state.playerScope;
		if ($('qa-player-profile-field')) $('qa-player-profile-field').hidden = !scope;
		if ($('qa-player-case-picker')) $('qa-player-case-picker').hidden = !scope;
		if ($('qa-player-profile-detail')) $('qa-player-profile-detail').textContent = scope?.summary ?? '';
		if ($('journey-review-scope-row')) $('journey-review-scope-row').hidden = !scope;
		if ($('journey-review-scope')) $('journey-review-scope').textContent = scope?.summary ?? '';
		const deviceLabel = state.environmentLabel || state.browserLabel || 'Choose one browser and one device';
		const companion = scope?.companion;
		$('journey-review-devices').textContent = companion ? deviceLabel + ' · additional ' + companion + ' viewport' : deviceLabel;
		$('journey-review-model').textContent = state.config?.model || 'Provided by Qase';
		const writes = $('qa-allow-test-writes');
		if ($('journey-review-access')) {
			const access = writes?.checked
				? 'Reads, local input checks and marked test records (up to 10 submissions)'
				: 'Reads and local input checks; no test-record submissions';
			$('journey-review-access').textContent = state.signIn ? 'Test account provided. ' + access : access;
		}
		const goal = $('qa-goal').value.trim();
		const workflow = qaGoalSelection(goal) ? '' : goal;
		$('journey-review-goal-row').hidden = !workflow;
		$('journey-review-goal').textContent = workflow;
		if (six) {
			const { startHeading, steps } = signedJourney.plan();
			$('journey-review-checks').textContent = 'Sign-in and navigation · Replay off';
			$('journey-review-devices').textContent = 'Chromium and Firefox · Desktop 1440 × 900, tablet 820 × 1180, mobile 390 × 844';
			$('journey-review-model').textContent = 'Browser checks only';
			$('journey-review-access').textContent = 'Read-only · Six independent sign-ins';
			$('journey-review-goal-row').hidden = false;
			$('journey-review-goal').textContent = ['Start at “' + startHeading + '”', ...steps.map((link, i) =>
				(i + 1) + '. ' + link.section + ' · ' + link.label + ' → ' + link.expected + ' · “' + link.heading + '”')].join('\n');
		}
		const reason = state.busy ? 'Creating your run…'
			: six ? 'Six fresh browser views will run in parallel.'
			: blocked || (!ready ? 'Qase’s model service is unavailable. Your test setup is preserved.'
				: step === 1 ? 'One browser configuration will run.'
				: 'Qase will discover the application and save evidence from executed checks.');
		if (reason !== lastAnnouncement) { $('journey-footer-hint').textContent = reason; lastAnnouncement = reason; }
		nextButton.disabled = Boolean(state.busy) || (step === 1 && Boolean(blocked));
		$('journey-back').disabled = Boolean(state.busy);
		$('qa-launch-sqa').disabled = Boolean(state.busy);
		$('qa-launch-founder').disabled = Boolean(state.busy);
		steps.forEach(button => { button.disabled = Boolean(state.busy); });
	}
	steps.forEach(button => button.addEventListener('click', () => go(Number(button.dataset.journeyStep))));
	form.querySelectorAll('[data-journey-edit]').forEach(button => button.addEventListener('click', () => go(Number(button.dataset.journeyEdit), false)));
	nextButton.addEventListener('click', () => go(step + 1));
	$('qa-player-profile')?.addEventListener('change', sync);
	$('journey-back').addEventListener('click', () => go(step - 1, false));
	target.addEventListener('blur', () => { normalize(); changed(); });
	target.addEventListener('input', () => target.setCustomValidity(''));
	$('qa-goal').addEventListener('input', sync);
	$('qa-allow-test-writes')?.addEventListener('change', sync);
	form.addEventListener('submit', event => {
		if (sixViews() && step === 0) {
			event.preventDefault();
			event.stopImmediatePropagation();
			go(1);
			return;
		}
		if (step === 1) {
			event.preventDefault();
			event.stopImmediatePropagation();
			go(2);
			return;
		}
		const valid = normalize();
		if (!valid || submit.disabled) {
			event.preventDefault();
			event.stopImmediatePropagation();
			if (!valid) { go(0, false); target.reportValidity(); target.focus(); }
		}
	}, true);
	form.addEventListener('invalid', event => {
		if (event.target.closest('[data-journey-panel="1"]') && step !== 1) go(1, false);
		else if ((event.target === target || (sixViews() && event.target.closest('#qa-test-account'))) && step !== 0) go(0, false);
	}, true);
	return {
		start() { go(0, false); },
		sync,
		showCoverage() { go(1, false); },
		get step() { return step; }
	};
}
