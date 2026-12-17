-- Qase PostgreSQL migration 087: qa_runs_browser_channel (P13-2, #24990)
-- P13-2 (#24990): Edge browser channel pin for QA runs.
-- Additive, nullable column on qa_runs: the Microsoft Edge release channel
-- (stable/beta/dev/canary) a run is pinned to. NULL = not pinned (the
-- QASE_EDGE_CHANNEL env default applies at launch; also all legacy rows and
-- every non-Edge engine). Values are validated app-side at admission
-- (server/qa/browserChannelSelection.js) — the column itself stays
-- unconstrained so rows written by other writers or future vocabulary
-- changes never fail hydration.
ALTER TABLE qa_runs
    ADD COLUMN IF NOT EXISTS browser_channel text;

COMMENT ON COLUMN qa_runs.browser_channel IS
    'P13-2 (#24990): Edge release channel pin (stable/beta/dev/canary). NULL = env default / legacy rows / non-Edge engines. Validated app-side, intentionally unconstrained here.';
