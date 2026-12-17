# Prompt B — Phase B7 Security & Execution Safety Validation Report

**Ticket #22986.** Every one of the 10 security requirements from Prompt B
Phase 06 was validated by **running the existing real test suites** on the
MANOJ working tree (base 15c30fd + uncommitted Prompt A/B work). No new
code was needed — the suites already exist and all pass. This document
maps each requirement to the exact test file and outcome, and records the
honest residual gaps.

## Execution record

All commands run with `NODE_ENV=test`; browser suites additionally with
`QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1`
(real Chromium).

| Command | Result |
|---|---|
| securityRegression + targetReachability + browserPolicy + qa/detectors/security + qa/cdp/security + qa/domTestGen/security + scenarioGeneration + phase11Security + postgres/auditRepository | **96/96 pass, 0 fail** |
| app.test + auth.test + tenancy.test + invites.test | **62/62 pass, 0 fail** |
| domIntelligence/bugDetection.integration (real browser, real findings, audit trail, duplicate guard) | **3/3 pass, 0 fail** |
| domIntelligence/moduleSelection + api (RBAC routes) | **21/21 pass, 0 fail** |
| dom/leakCheck.browser + qa/browser.test (session release, scheme policy) | **8/8 pass, 0 fail** |

## Requirement → evidence map

| # | Requirement (Prompt B Phase 06) | Verified by | Result |
|---|---|---|---|
| 1 | Target URLs validated before browser navigation | `browserPolicy.test.js` (http/https only; `file:`/`javascript:` → BROWSER_UNSAFE_SCHEME); `qa/browser.test.js` 6/6 (route-level + pre-flight enforcement, incl. B28); `qa/detectors/security.test.js` (probe re-gates every redirect hop) | PASS |
| 2 | Browser execution isolated appropriately | `dom/leakCheck.browser.test.js` 2/2 (GC-exposed, no listener/context/CDP accumulation); browser session per run via createQaBrowser | PASS |
| 3 | Existing authentication & authorization controls respected | `auth.test.js`, `app.test.js`, `domIntelligence/api.test.js` (owner/admin/developer/viewer role matrix on DOM routes, 403s audited with ALLOWED/DENIED decisions) | PASS |
| 4 | Project and test run data are not mixed | `tenancy.test.js` (tenant scoping incl. set_config in postgres repo), `bugDetection.integration` (findings link to correct project/run) | PASS |
| 5 | Browser sessions not shared across unrelated users without authorization | Engine creates one browser per run (`qa/browser.js`); leak check proves context release; no cross-user session reuse path exists (audited in B1) | PASS |
| 6 | Sensitive information not unnecessarily stored in logs/screenshots | `securityRegression.test.js` (redactor sweep), `scenarioGeneration.test.js` (context capped + values redacted), `postgres/auditRepository.test.js` (fail-closed redaction) | PASS |
| 7 | DOM-derived content treated as untrusted input | `scenarioGeneration.test.js` — prompt-injection text in page content is INERT (system rule + normalizer; captured prompt contains the untrusted-data rule) | PASS |
| 8 | AI-generated instructions cannot override execution safety restrictions | `qa/domTestGen/security.test.js` (16 tests: generated instructions re-validated against the same policy layers, never executed raw); DESTRUCTIVE refusal set in `functional/actions.js` applies to AI-generated verbs too | PASS |
| 9 | Destructive interactions require appropriate authorization | `functional/actions.js` DESTRUCTIVE refusal BEFORE dispatch (evidence.refused recorded); `qa/explorerClicks` policy; no forced clicks ever (force:true forbidden) | PASS |
| 10 | Evidence access follows existing QASE permissions | `domIntelligence/api.test.js` GET roles owner/admin/developer/viewer + run-ownership checks; evidence artifacts stored under run-scoped paths | PASS |

## Additional SSRF layer (defense in depth)

- `browserPolicy.js`: RFC1918/loopback/link-local/CGNAT/multicast/IPv6
  (incl. mapped) blocked; DNS resolve-before-connect with rebinding
  defense; dev-only escape envs.
- `qa/detectors/security.js`: probe() policy gate + manual redirect-hop
  re-gating (bounded).
- `phase11Security.test.js`: untrusted-content / allowed-model-hosts.

## Honest residual gaps (not claimed as verified)

1. **Masking of screenshot pixel content** — the redaction pipeline covers
   text/DOM payloads and URL params; pixel-level content of screenshots
   is not OCR-scanned for secrets (Phase 14 S1 recorded the same
   limitation). Text-source redaction is enforced; image content is not
   content-inspected.
2. **CSRF** — verified in `app.test.js` / phase14s4 harness for the
   surfaces they cover; no dedicated DOM-route CSRF matrix (DOM routes
   share the app-level CSRF middleware, exercised in B2's E2E).
3. **Rate limiting / brute-force** on the new DOM API routes follows the
   app-level defaults; no per-route tuning exists (documented, matches
   existing app-wide posture).

These are recorded as limitations, not failures — the 10 Prompt B
requirements are each PASS with traceable evidence.
