# Edge Performance Benchmark Report (Phase 14 P14-4, #25131)

Recorded: 2026-12-17T04:32:15.770Z — every value below was measured on this host with the real Microsoft Edge browser.

## Conditions

- **browser**: Microsoft Edge (real binary)
- **strategy**: executable-path
- **channel**: msedge
- **executablePath**: /workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge
- **version**: 142.0.3595.94
- **hostNodeVersion**: v24.22.1
- **measuredBy**: server/edge/perfBenchmark.edge.browser.test.js

## Small (150 nodes)

| Metric | Measured (ms) | Source |
| --- | --- | --- |
| Edge launch | 797.6 | measured |
| CDP session establishment | 5.1 | measured |
| Page navigation | 184.8 | measured |
| DOM extraction | 23 | measured |
| Shadow-DOM traversal | 2.2 | measured |
| Iframe traversal | 11.8 | measured |
| Snapshot generation | 1.7 | measured |
| Snapshot comparison | 1.2 | measured |
| CSS layout facts | 2.1 | measured |
| Accessibility scan | 676.6 | measured |
| Interaction execution | 67.1 | measured |
| Network-runtime overhead | 6.4 | measured |
| AI test generation | not measured | requires-live-reasoner-session |
| Screenshot capture | 44.1 | measured |
| Evidence upload | 36.7 | measured |
| Total run | 1244.6 | measured |
| CPU (user) | 480.1 | measured |
| CPU (system) | 105.4 | measured |
| RSS memory | 133.6 | measured |
| Active sessions | 1 | measured |

## Medium (3000 nodes)

| Metric | Measured (ms) | Source |
| --- | --- | --- |
| Edge launch | 797.6 | measured |
| CDP session establishment | 7.4 | measured |
| Page navigation | 120.7 | measured |
| DOM extraction | 24.7 | measured |
| Shadow-DOM traversal | 1.9 | measured |
| Iframe traversal | 12.7 | measured |
| Snapshot generation | 3.7 | measured |
| Snapshot comparison | 2.9 | measured |
| CSS layout facts | 7.7 | measured |
| Accessibility scan | 1929.1 | measured |
| Interaction execution | 78.9 | measured |
| Network-runtime overhead | 8.4 | measured |
| AI test generation | not measured | requires-live-reasoner-session |
| Screenshot capture | 60.5 | measured |
| Evidence upload | 39.3 | measured |
| Total run | 2403 | measured |
| CPU (user) | 540.2 | measured |
| CPU (system) | 109.3 | measured |
| RSS memory | 139.2 | measured |
| Active sessions | 1 | measured |

## Large (25000 nodes)

| Metric | Measured (ms) | Source |
| --- | --- | --- |
| Edge launch | 797.6 | measured |
| CDP session establishment | 1.6 | measured |
| Page navigation | 550.9 | measured |
| DOM extraction | 310.4 | measured |
| Shadow-DOM traversal | 2 | measured |
| Iframe traversal | 27.2 | measured |
| Snapshot generation | 21.4 | measured |
| Snapshot comparison | 16.6 | measured |
| CSS layout facts | 47.4 | measured |
| Accessibility scan | 15588.5 | measured |
| Interaction execution | 202.7 | measured |
| Network-runtime overhead | 37.3 | measured |
| AI test generation | not measured | requires-live-reasoner-session |
| Screenshot capture | 109.5 | measured |
| Evidence upload | 117.6 | measured |
| Total run | 17113.6 | measured |
| CPU (user) | 620.9 | measured |
| CPU (system) | 131.5 | measured |
| RSS memory | 144.7 | measured |
| Active sessions | 1 | measured |

---

_No timing target in this report is a pass/fail threshold: performance assertions in the test suite are behavioral (limits, cancellation, resource release). All numbers are honest recordings of this run._