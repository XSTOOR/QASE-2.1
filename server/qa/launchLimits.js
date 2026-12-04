// Resolve the same configured ceilings for the QA launcher and executor.
export function qaLaunchLimits(env, models, profile = 'standard') {
	const configured = (value, fallback, max) => {
		const n = Math.floor(Number(value));
		return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
	};
	const cap = (limit, demoLimit) => profile === 'demo' ? Math.min(limit, demoLimit) : limit;
	return {
		pages: cap(configured(env.QASE_QA_MAX_PAGES, 12, 60), 3),
		scenarios: cap(configured(env.QASE_QA_MAX_SCENARIOS, 80, 300), 6),
		journeys: cap(configured(env.QASE_QA_JOURNEYS, 6, 12), 1),
		minutes: cap(configured(env.QASE_QA_MAX_MINUTES, 25, 120), 7),
		reasonerCalls: cap(models.reasoner.enabled ? models.reasoner.maxCalls : 0, 8),
		jevCalls: cap(models.jev.enabled ? models.jev.maxCalls : 0, 3)
	};
}
