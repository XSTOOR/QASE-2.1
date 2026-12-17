# Edge Connection & Automation Engine — Configuration (Phase 02)

Microsoft Edge connection layer (`server/edge/`) — every setting is an
environment variable under the strict env-catalogue convention
(`server/qa/connectionConfig.js` pattern): unknown keys are ignored, values
are validated and clamped, and nothing is hardcoded. All defaults are safe:
the layer is **default-off**.

## Enabling the layer

| Variable | Default | Meaning |
| --- | --- | --- |
| `QASE_EDGE_ENABLED` | *(unset → off)* | Must be the exact literal `true` to enable the Edge layer. Any other value (including `1`, `TRUE`) is honestly reported as not enabled — never a silent on. |

## Browser discovery & launch

| Variable | Default | Range / constraint | Meaning |
| --- | --- | --- | --- |
| `QASE_EDGE_CHANNEL` | `msedge` | `stable` / `beta` / `dev` / `canary` / `msedge` | Preferred channel. `msedge` maps to stable (Playwright's channel id). Channel-first, executable-path-fallback resolution; never a silent Chromium substitution. |
| `QASE_EDGE_CHANNELS` | `stable` | comma list of channels | Channels to probe in discovery. Only `stable` exists on this host today; `beta`/`dev`/`canary` are honestly reported `NOT_INSTALLED`. |
| `QASE_EDGE_EXECUTABLE_PATH` | *(registry)* | absolute path | Explicit executable override. Validated against existence + exec permission; a failing override is an honest error, never a fallback to Chromium. |
| `QASE_EDGE_LAUNCH_TIMEOUT_MS` | `20000` | 2000–120000 (clamped) | Bound for the Playwright launch call. |

## Sessions

| Variable | Default | Range / constraint | Meaning |
| --- | --- | --- | --- |
| `QASE_EDGE_MAX_CONCURRENT` | `2` | 1–8 (clamped) | Concurrent isolated Edge sessions (browser contexts). Beyond the bound: honest `session_limit_reached`. |
| `QASE_EDGE_NAVIGATION_TIMEOUT_MS` | `30000` | 1000–300000 (clamped) | Default `page.goto` bound per session. |
| `QASE_EDGE_ACTION_TIMEOUT_MS` | `15000` | 1000–120000 (clamped) | Default per-action bound per session. |

## Retry (connect/launch)

| Variable | Default | Range / constraint | Meaning |
| --- | --- | --- | --- |
| `QASE_EDGE_RETRY_MAX` | `2` | 0–5 (clamped) | Extra attempts after a transient failure. 0 = single attempt. |
| `QASE_EDGE_RETRY_BACKOFF_MS` | `500` | 0–10000 (clamped) | Linear backoff base between attempts. |

Permanent failures (e.g. `edge_not_available`, `channel_unavailable`) are
never retried. Retries never re-launch a different channel and never
substitute Chromium.

## Semantics

- **Storage state**: isolated contexts by default; storage-state reuse only
  when explicitly authorized by the caller. No session cookies cross sessions.
- **CDP**: optional enrichment layer only — a CDP failure never kills a
  session; unsupported domains/methods return honest structured verdicts.
- **Secrets**: none of these settings are secrets. The diagnostics layer
  masks forbidden fields; nothing logs credentials.
- **Validation**: every read produces a `configValidation` verdict
  (`invalid`, `clamped`) surfaced by `GET /api/edge/status` — misconfiguration
  is visible, never silent.

Tooling note (see memory `infra-audit-19388`): the env-key backend tool
cannot store a literal `true` default for `QASE_EDGE_ENABLED`, so the flag is
default-off in code; operators set it at deploy scope.

## Verification

`node scripts/validate-edge-env.js` — offline config validation report.
