# Phase 3.1 — DOM Engine foundation: CDP connection manager + inspection record model

Branch: MANOJ @ b5a7a79 (rebuilt architecture). Deviation note: the request cites a
"Phase 2 CDP Connection Manager" — no such module exists in this tree (only ad-hoc
`newCDPSession` calls in server/qa/executors.js:189,250). This phase builds it.

## Goal
A reusable, pooled CDP session service + the shared inspection record model and status
taxonomy that all later DOM-Engine phases build on. Read-only, no new browser launches.

## Files
- NEW `server/dom/cdp.js` — `createCdpManager({ bridge })`: acquires `context.newCDPSession(page)`
  sessions, caches one per page, `send(command, params)` wrapper with structured error codes
  (`DOM_CDP_UNAVAILABLE`, `DOM_CDP_COMMAND_FAILED`), honest `engine === 'chromium'` gating
  (non-chromium → `{ status: 'skipped', reason: 'CDP needs Chromium' }`), `dispose()` per run.
- NEW `server/dom/inspection.js` — inspection record schema (fields per spec §12 table:
  projectId, runId, pageUrl, frameId, inspectionId, elementId, parentElementId, tagName,
  elementType, attributes, text, cssSelector, xpathSelector, rect, visibilityState,
  interactionState, selectorReliability, inspectionStatus, timestamp), status enum
  `COMPLETED | PARTIAL | FAILED | SKIPPED` (frozen), `INSPECTION_VERSION`, `newInspectionId()`.
- NEW `server/dom/cdp.test.js`, `server/dom/inspection.test.js` — unit tests (stub page/context).
- MODIFY `package.json` — add `server/dom/*.test.js` to the test glob (no other script changes).

## Reuse & conventions
- Sessions come from the existing `createQaBrowser` bridge (server/qa/browser.js) — the engine
  NEVER launches its own browser. One CDP session per page, disposed at run end.
- ESM, factory functions, frozen constants, `Object.assign(new Error(), { code })` errors —
  match server/qa conventions. Logging via `createOperationalLogger({ component: 'dom-engine' })`.

## Acceptance criteria
- [ ] CDP manager returns a working session for a chromium page and rejects/codes cleanly when the engine is not chromium, the page navigates, or the browser disconnects.
- [ ] Inspection record factory produces records with all spec-table fields and rejects unknown statuses.
- [ ] Unit tests pass; no existing test broken by the glob change.
- [ ] No new browser instance is ever launched (asserted in tests via bridge stub call counts).

## Edge cases
- Page navigation during command send → command failure surfaces as `DOM_CDP_COMMAND_FAILED`, never a hang.
- Double-dispose is a no-op.
