/**
 * CSS & Layout Analysis Engine (Phase 06.7): read-only REST surface for
 * layout-analysis report blocks, scoped per QA run — the same pattern and
 * session-scoping contract as the Phase 05.5 DOM snapshot routes.
 *
 * Routes (all under /api/sessions/:id, owner-gated via requireSession):
 *   GET /api/sessions/:id/layout-analysis — the run's layout-analysis
 *        report blocks (status, summary, capabilities, records, findings),
 *        newest first, bounded limit.
 *
 * The layout engine commits report blocks via runStore.commit('layout-analysis',
 * { layoutVersion, status, url, summary, baseline, comparison, responsive,
 *   records, findings }) (server/layout/engine.js). This route surfaces those
 * stored blocks. Local mode keeps the blocks in the run activity stream, so
 * the route serves what the run actually stored — nothing fabricated.
 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

/** Extracts layout-analysis report blocks from a session aggregate. */
function layoutBlocksFromSession(session) {
	// The QA engine stores committed blocks on the session activity list and
	// (postgres) the runs table; local sessions carry session.activities.
	const blocks = [];
	const sources = [
		...(Array.isArray(session?.activities) ? session.activities : []),
	];
	for (const activity of sources) {
		if (activity?.type === 'layout-analysis' && activity?.payload) {
			blocks.push(activity.payload);
		} else if (activity?.type === 'layout-analysis') {
			// activity bodies carry the payload fields inline (runStore.commit
			// flattens payload into the activity record).
			const { type, id, runId, ...payload } = activity;
			if (payload.status || payload.records || payload.findings) blocks.push(payload);
		}
	}
	// Some run stores attach the latest committed block directly.
	if (!blocks.length && session?.layoutAnalysis) blocks.push(session.layoutAnalysis);
	return blocks;
}

export function createLayoutAnalysisRoutes({ services, repository = null, onError }) {
	return (app) => {
		/** Owner-scoped session lookup — same contract as every run route. */
		async function requireSession(request, response) {
			const session = await services.runs.get(request.params.id);
			if (!session) {
				response.status(404).json({ error: 'No such session.' });
				return undefined;
			}
			return session;
		}

		app.get('/api/sessions/:id/layout-analysis', async (request, response) => {
			try {
				const session = await requireSession(request, response);
				if (!session) return;
				const limit = boundedLimit(request.query?.limit);
				let blocks = [];
				if (repository?.listLayoutAnalysis) {
					blocks = await repository.listLayoutAnalysis({ runId: session.id, limit });
				} else {
					blocks = layoutBlocksFromSession(session);
				}
				blocks = Array.isArray(blocks) ? blocks.slice(0, limit) : [];
				response.set('Cache-Control', 'no-store').json({
					analyses: blocks.map(block => publicLayoutBlock(block)),
				});
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}

/** Projects a stored block to its public, UI-safe fields. */
function publicLayoutBlock(block) {
	if (!block || typeof block !== 'object') return null;
	// #23142: records keep their artifactId so the UI can render the REAL
	// stored screenshot inline (screenshotArtifactId where present).
	const projectRecord = record => record && typeof record === 'object'
		? { ...record, artifactId: record.artifactId ?? record.screenshotArtifactId ?? null }
		: record;
	return {
		layoutVersion: block.layoutVersion ?? null,
		status: block.status ?? null,
		url: block.url ?? null,
		summary: block.summary ?? null,
		baseline: block.baseline ?? null,
		comparison: block.comparison ?? null,
		visual: block.visual ?? null,
		responsive: Array.isArray(block.responsive) ? block.responsive : [],
		records: Array.isArray(block.records) ? block.records.slice(0, 200).map(projectRecord) : [],
		findings: Array.isArray(block.findings) ? block.findings.slice(0, 100).map(projectRecord) : [],
	};
}
