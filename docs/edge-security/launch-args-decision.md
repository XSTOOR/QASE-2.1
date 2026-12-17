# Launch Args Decision — `--no-sandbox` in QASE Edge launches

**Status: DECIDED (retained, with written justification and compensating controls).**
Decision ticket: #25130 (PHASE 14 · P14-3). Threat-model reference: T15, residual §2.1 item 3.

## 1. What the flag set is

Every QASE-controlled browser launch (Edge, Chrome, and the shared Chromium
engine used for cross-browser testing) uses this fixed set:

```
--no-sandbox --disable-gpu --disable-dev-shm-usage
```

Sources (fixed constants — no user-supplied args are ever accepted by
`createQaBrowser` or the Edge launch resolver):

| Site | File | Purpose |
|---|---|---|
| Edge launch resolver | `server/edge/launchResolver.js` (`DEFAULT_LAUNCH_ARGS`, used at channel + executable strategies) | Edge DOM engine |
| Compatibility validator | `server/edge/deploymentCompatibility.js` (`LAUNCH_ARGS`) | P14-3 validation launches |
| Environment health | `server/environmentHealth.js` | health probes |
| Local registry smoke | `server/localBrowserRegistry.js` | binary probes |
| Gated browser tests | `server/edge/adapter.browser.test.js` etc. | CI pins |

## 2. Why each flag is present

1. **`--no-sandbox`** — the Chromium/Edge sandbox requires user namespaces
   (`CLONE_NEWUSER`) and unprivileged userns support. QASE's production
   container runs `cap_drop: [ALL]` (all Linux capabilities dropped,
   `no-new-privileges: true`), so the browser sandbox cannot initialize
   there. With the flag absent, Edge crashes at launch on the production
   image — there is no "safe failure" mode: the Edge engine would be
   entirely unavailable. The browser would also be unusable in the
   container-based dev workspace for the same reason.
2. **`--disable-gpu`** — headless testing hosts frequently have no GPU; the
   flag avoids GPU-process crashes and spurious compositor errors. It does
   not disable any security control.
3. **`--disable-dev-shm-usage`** — the default `/dev/shm` (64 MB) is too
   small for real page loads; Edge falls back to `/tmp` (tmpfs, size-limited
   in compose). Purely a stability measure, no security effect.

## 3. Risk analysis (what `--no-sandbox` gives up)

The Chromium/Edge sandbox normally confines renderer processes so that a
compromised renderer (via a malicious page) cannot escape to the host
processes. With `--no-sandbox`:

- A renderer exploit has a direct path to the browser process and, from
  there, to the container's user (`node`, uid 1000).

## 4. Compensating controls (why the residual is acceptable here)

Layered, concrete containment that does NOT depend on the browser sandbox:

1. **Container capability drop**: `cap_drop: [ALL]` +
   `no-new-privileges: true` (deploy/production/compose.yaml) — the
   container cannot gain privileges, and a process inside cannot `setuid`.
2. **Read-only root filesystem** with tmpfs-only `/tmp` and `/home/node` —
   persistence after compromise is limited to mounted volumes.
3. **Ephemeral, isolated browser contexts**: `createQaBrowser` builds
   per-run contexts with `serviceWorkers: 'block'`,
   `acceptDownloads: false`, and never touches a user profile. Browser
   state is not shared between runs; cookies/storage die with the context.
4. **No user-supplied launch args, ever**: the arg set is a code constant.
   A caller cannot widen it (T15 mitigated).
5. **SSRF policy before any navigation**: `server/browserPolicy.js`
   validates scheme/host/DNS before the page is allowed to navigate, and
   a blocked-navigation listener stops in-flight redirects to private
   addresses.
6. **Least-privilege process user**: the app runs as `node` (uid 1000),
   non-root, with no write access outside `/app/.qase`, `/app/evidence`,
   and tmpfs.
7. **Targets are QA targets, not arbitrary web pages**: navigation is
   restricted by the browser policy allow-list posture.

## 5. The decision

**Retain `--no-sandbox` as a fixed, documented launch arg.**

- Removing it would make the Edge engine (and Chromium-engine testing)
  entirely non-functional in the deployment target, with no partial-safe
  mode — a far larger operational and honesty cost than the residual.
- The residual (renderer escape in a capability-dropped, read-only,
  non-root container) is confined to the container boundary, which is the
  designed security boundary for this deployment.
- The flag is *pinned by tests* (`server/edgeE2eValidation/checks/security.js`
  `checkLaunchFlagSafety` asserts the arg set contains **no
  security-control-disabling flags** — `--no-sandbox` is deliberately not in
  that deny-list because of this decision, while flags like
  `--disable-web-security` and `--ignore-certificate-errors` remain banned).
- NEVER extend this set with anything that disables web security,
  certificate validation, or site isolation. The deny-list test enforces it.

## 6. Revisit triggers

Re-evaluate this decision if any of these change:

1. The deployment image gains unprivileged-userns support (kernel or
   runtime change) — then flip to sandboxed launches and update this doc +
   the security test.
2. The threat model changes such that the target pages are adversarial
   rather than QA targets.
3. A future Edge/Chromium release provides a container-friendly sandbox
   mode.

## 7. Traceability

- Threat model: `docs/edge-security/threat-model.md` T15, residual §2.1
  item 3 (updated by this decision).
- Pinned tests: `server/edge/deploymentCompatibility.browser.test.js`
  (asserts the documented set), `server/edgeE2eValidation/phase5.test.js`
  (`checkLaunchFlagSafety` deny-list).
- Ticket: #25130.
