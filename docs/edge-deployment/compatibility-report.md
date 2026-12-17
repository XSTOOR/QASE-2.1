# Edge Deployment Compatibility Report

Generated 2026-12-17T03:49:21.047Z · validation v1.0.0 · duration 4123 ms · host Node 24.22.1 (linux)

Every field is a measured value from this host or an honest null-with-reason. No compatibility is claimed from default-Chromium runs, and launch-level facts are absent (not invented) when Edge is not installed.

## 1. Edge binary resolution

| Probe | Result |
|---|---|
| Registry status | **present** |
| Registry executable | /workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge |
| Registry version (binary --version) | 142.0.3595.94 |
| Playwright channel `msedge` | resolvable (/home/coder/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome) |
| Explicit override (QASE_EDGE_EXECUTABLE_PATH) | unset |

## 2. Real launch

A **real Microsoft Edge launch was attempted** (strategy `executable-path`) and **succeeded**.
- browser.version(): 142.0.3595.94

## 3. Automation behavior (measured, this session)

| Behavior | Status | Evidence |
|---|---|---|
| Context + page creation | ✓ verified | measured this session |
| Navigation (about:blank) — 83 ms | ✓ verified | measured this session |
| Screenshot capture (4253 bytes png) | ✓ verified | measured this session |
| Script execution (page.evaluate) | ✓ verified | measured this session |
| User agent brand check (Edg/ token) | ✓ verified | `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0` |
| Shutdown + orphan accounting (0 live orphans) | ✓ verified | measured this session |

## 4. CDP domain capabilities (enable-attempt evidence)

Detector v1.0.0: 10 supported, 0 unsupported (of 10 probed).

- Supported: DOM, CSS, DOMSnapshot, Runtime, Page, Network, Log, Accessibility, Animation, Overlay
- Unsupported (honest records): —

## 5. Deployment posture

- Launch args used: `--no-sandbox --disable-gpu --disable-dev-shm-usage` (fixed set — no user-supplied args; the `--no-sandbox` decision is documented in docs/edge-security/launch-args-decision.md).
- Edge in the production image: see docs/edge-deployment/installation.md — this report validates the **validation host**, and deployment manifests must provide the binary (volume mount) for the same facts to hold there.
- Channel strategy resolution order: Playwright channel → registry/override executable → honest `edge_not_available`. Never a Chromium substitution (pinned by tests).

## 6. What was NOT claimed

- Compatibility facts hold for **this host's binary (142.0.3595.94) only** — other Edge versions are not claimed.
- Performance is not measured here (see the Phase 14 benchmark report when produced).
- No branded Chrome/Safari behavior is claimed by this report.
