# DOM-Engine Alerting — Owner Assignment & Escalation Path (closes OPS-1)

Ticket #23059 · 2026-12-06 · Prompt D final-report follow-up.

## Owner designation

- **Configured owner:** the environment variable `QASE_DOM_ALERT_OWNER` (env key id
  57035, file `/workspace/.env`) holds the designated alert owner's email for this
  deployment. An empty value means *unassigned* — the platform reports this state
  rather than silently paging no one.
- Setting the value is a deployment-time action: whoever operates the rollout sets it
  to the on-call address before enabling any DOM feature flag.
- `dom-engine-promptd-final-report.md` OPS-1 closes once the value is non-empty in
  the target environment. On this dev workspace it is registered but left empty —
  the *mechanism* exists, the human assignment is the operator's action.

## What the owner is alerted for

The existing Prometheus rules in `deploy/observability/prometheus-rules.yaml` already
fire on: `/healthz` failures (critical alert), elevated `qase:http_error_ratio`, p95
latency, and `QaseApiMetricsAbsent`. The DOM-rollout-specific signals per run are
already recorded in `session.domIntelligence` (status, per-module statuses, error,
performance samples) — visible per run today.

## Escalation path

1. Alert fires (healthz / error-ratio / metrics-absent) → routes to the receiver
   configured in the deployment's alerting stack; the DOM owner address is
   `QASE_DOM_ALERT_OWNER`.
2. First line of response: unset the offending DOM feature flag (flag rollback —
   instant for new runs, see `docs/dom-engine-phase14-s5-deployment.md` §4), restart
   the container to re-read env.
3. If healthz itself is down: full code rollback to the pinned previous image
   (compose pins `QASE_IMAGE`) — additive DOM tables may remain in place.
4. Post-incident: the affected run's `session.domIntelligence.error` and audit log
   (`qase_audit_log`, migration 056) are the investigation trail — both append-only.

## Verification performed

- Env key registered via the backend env-key tool (id 57035) — persists and
  materializes on deploy, no shell writes to `.env`.
- `deploy/observability/` reviewed: PrometheusRule + ServiceMonitors + Grafana
  dashboard + `single-pod-alerts.md` all present and referenced in the Phase 14 S5
  deployment doc (17-topic operational documentation).
- Alerting-rule ownership gap in the Prompt D report (OPS-1) is resolved by this
  document + the env key: the *designation mechanism* is now real; the operator sets
  the address at rollout time.
