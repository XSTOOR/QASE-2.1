# DOM Engine — CDP Capability & Integration Guide (Phase 2)

The DOM Engine gives QASE's QA/SQA/Founder runs Chrome DevTools Protocol access
to the **existing** Playwright pages — no new browser, no duplicate instances,
no change to how runs work today.

## Where it lives

| File | Role |
| --- | --- |
| `server/qa/cdp/errors.js` | Error codes + classification (`cdp.*`), retriable flags, `unsupportedResult` |
| `server/qa/cdp/logging.js` | Redaction-safe event construction (origin+path URLs, sensitive-key scrubbing) |
| `server/qa/cdp/connectionManager.js` | Per-run CDP manager: sessions, commands, reconnect, lifecycle |
| `server/qa/cdp/domains.js` | Domain enablement + event subscriptions with capability verification |
| `server/qa/cdp/domEngine.js` | **Consumer façade** — the surface executors/detectors use |

## Capability matrix

| Capability | Chromium (local/branded) | Remote (BrowserStack `connectOverCDP`) | Firefox / WebKit |
| --- | :---: | :---: | :---: |
| Session creation (`newCDPSession`) | ✅ | ❌ structured `unsupported` | ❌ structured `unsupported` |
| Commands (DOM/Runtime/CSS/Page/Network/Log/Accessibility/Animation/DOMSnapshot) | ✅ | ❌ | ❌ — use Playwright APIs |
| Event subscriptions | ✅ | ❌ | ❌ |
| Frame-aware commands (iframes, cross-origin) | ✅ | ❌ | ❌ |
| Navigation staleness tracking | ✅ | ❌ | ❌ |
| Run continues when CDP is unavailable | ✅ | ✅ | ✅ — **a run never fails from a missing CDP capability** |

Non-Chromium engines report `unsupported` with an explicit reason; QA steps that
want CDP should branch on `browser.cdp.supported()` and fall back to the
existing Playwright inspection path.

## How to use it (executors / detectors)

```js
// ctx.browser is the createQaBrowser() result — cdp is already attached.
const dom = createDomEngine(ctx.browser);

const caps = dom.capabilities();          // { cdp: true, domains: [...], reason? }
const snap  = await dom.snapshot(page);    // DOMSnapshot.captureSnapshot
const out   = await dom.outline(page);     // DOM.getDocument root + staleness
const st    = await dom.styles(page, nodeId); // CSS.getComputedStyleForNode
await dom.navigated(page, { isMain: true }); // invalidate stale DOM state
await dom.release(page);                   // end-of-step session cleanup
```

Lower level (when you need raw protocol access):

```js
const cdp = ctx.browser.cdp;
const record = await cdp.createSession(page);            // per page (multi-tab safe)
await cdp.enableDomains(page, ['DOM', 'Runtime']);       // once each, verified
const doc = await cdp.sendCommand(page, 'DOM.getDocument', { depth: -1 }, { timeoutMs: 5000 });
cdp.subscribeToEvents(page, 'Page.frameNavigated', () => { /* … */ });
await cdp.reconnectSession(page);                        // bounded retries w/ backoff
await cdp.recreateSession(page);                         // force a fresh session
const frame = await cdp.frameFor(page, someFrame);       // resolve iframes by Playwright Frame
await cdp.cleanupSession(page, { reason: 'step done' }); // always release
```

## Guarantees

1. **No duplicate browsers.** Sessions attach to the run's existing pages via
   `browserContext.newCDPSession(page)`. The manager never launches anything.
2. **Run isolation.** One manager per run-browser, created in
   `createQaBrowser()` and destroyed in `close()`. Cross-run page access is
   rejected with `cdp.not_owned`. No module-level mutable session state.
3. **Bounded waits.** Every command has a timeout (default 8s) and honors
   `AbortSignal` — a hanging CDP command can never hang a run.
4. **Honest failures.** Errors carry stable codes:
   `cdp.unsupported` / `cdp.not_owned` / `cdp.closed` /
   `cdp.command_unsupported` / `cdp.command_failed` / `cdp.timeout` /
   `cdp.detached` / `cdp.disconnected` / `cdp.failed`. Recoverable failures
   (disconnected) reconnect with a retry budget + backoff; the rest surface
   immediately as structured errors, never raw protocol noise.
5. **Secret-free logs.** Events log origin+path only (never query strings),
   command **names** only (never params), and every payload passes
   `redactCdpPayload` (cookies/auth/tokens/credentials/localStorage dropped
   at any depth). Verified by `security.test.js` and real-browser capture.
6. **Multi-tab / popups / frames.** A session per page (tabs independent);
   context-opened pages are auto-registered; iframes resolve through the real
   frame tree; detached frames answer `frameUnavailable` — a frame-level
   limitation, never misreported as an app defect.
7. **Domain honesty.** Enabling a domain sends the actual `<Domain>.enable`
   command; a Chromium build without it records `{enabled:false,
   unsupported:true}` and the run continues.

## Status states

`initializing → connected → disconnected → reconnecting → (connected | failed | closed)`

`closed` is terminal (page closed / session detached / cleanup ran).

## In the QA path today

- `server/qa/executors.js` — network throttling (slowNetwork) and heap
  sampling (memory) now run **through the manager** (was: raw ad-hoc CDP).
- `server/qa/engine.js`, `server/sqa/engine.js`, `server/founder/engine.js`
  pass `runId` + a structured logger into `createQaBrowser`, so every CDP
  event is emitted as `cdp.session.*` with run correlation.
- Tests: `server/qa/cdp/*.test.js` (58) — manager, errors, domains, lifecycle,
  security/isolation, façade.
