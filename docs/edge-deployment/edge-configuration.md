# Edge Production Configuration — Safe Defaults (Phase 14 P14-6, #25133)

Defaults are fail-safe: every Edge capability is OFF or bounded unless deliberately armed. Dev/staging may run with the same defaults; production additionally requires QASE_EDGE_REQUIRED=true posture coherence (validated at startup by server/edge/productionConfig.js).

| Key | Safe default | Notes |
| --- | --- | --- |
| QASE_EDGE_ENABLED | false — Edge layer off unless deliberately armed | validated by validateEdgeProductionConfig |
| QASE_EDGE_REQUIRED | unset — Edge absence is a warning, not a failure | validated by validateEdgeProductionConfig |
| QASE_EDGE_CHANNEL | msedge (stable channel) | validated by validateEdgeProductionConfig |
| QASE_EDGE_EXECUTABLE_PATH | unset — registry resolution (QASE_LOCAL_BROWSERS_ROOT) | validated by validateEdgeProductionConfig |
| QASE_EDGE_MAX_CONCURRENT | 2 concurrent Edge sessions | validated by validateEdgeProductionConfig |
| QASE_LOCAL_BROWSERS_ROOT | /workspace/.local-browsers (mount the Edge volume here in production, P14-3) | validated by validateEdgeProductionConfig |
| QASE_BROWSER_POLICY_VERDICT_TTL_MS | 120000 (2-minute verdict revalidation, P14-4) | validated by validateEdgeProductionConfig |
| QASE_BROWSER_ALLOWED_PRIVATE_HOSTS | empty — private destinations blocked in production | validated by validateEdgeProductionConfig |
| QASE_CLEANUP_WATCHER | unset — runtime cleanup watcher off (zero cost; P14-5) | validated by validateEdgeProductionConfig |

Dev/staging/prod separation: NODE_ENV marks the posture; QASE_ALLOW_PRIVATE_NETWORK and other development-only bypasses are ignored outside NODE_ENV=development, and startup validation FAILS them under QASE_EDGE_REQUIRED=true. No debug configuration is honored in the production posture — see the debug-leak test (productionConfig.test.js).
