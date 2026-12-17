# Edge Deployment — Installation & Provisioning

**Scope (P14-3 #25130):** how the REAL Microsoft Edge binary reaches each
deployment topology. The app image ships **no browser binaries of its own
beyond the Playwright-managed Chromium/Firefox/WebKit set** — Edge is always
an explicit, operator-provisioned input, and its absence is reported
honestly (`edge_not_available`, never a Chromium substitution).

## 1. What the app expects

| Setting | Value | Where |
|---|---|---|
| Registry root | `QASE_LOCAL_BROWSERS_ROOT` (default `/workspace/.local-browsers`) | `server/localBrowserRegistry.js` |
| Binary path | `<root>/edge/opt/microsoft/msedge/microsoft-edge` (also `/usr/bin/microsoft-edge-stable`, `/usr/bin/microsoft-edge`, `/opt/microsoft-edge/microsoft-edge`) | registry candidate paths |
| Enable flag | `QASE_EDGE_ENABLED=true` | `server/edge/adapter.js` (default-off) |
| Version pinning | none hardcoded — the registry probes `--version` and records what is ACTUALLY installed | `localBrowserRegistry.js` |

The compatibility facts in `docs/edge-deployment/compatibility-report.md`
were measured on the validation host (Edge 142.0.3595.94 at the time of the
report); re-run `node scripts/edge-compatibility-report.mjs` on YOUR host to
regenerate honest facts for your binary.

## 2. Populating the volume (once per host/cluster)

The pattern is the same everywhere: download the official
`microsoft-edge-stable_<ver>_amd64.deb`, extract the tree, place it under
`<registry-root>/edge/`, fix ownership, verify.

```bash
# On the Docker HOST (or any machine with network access):
cd /tmp
curl -L -o edge.deb \
  "https://packages.microsoft.com/repos/edge/pool/main/m/microsoft-edge-stable/microsoft-edge-stable_142.0.3595.94-1_amd64.deb"
#   ^ pin the version your compatibility report validated; Microsoft's repo
#     lists current versions at the same URL pattern.

ar x edge.deb
tar -xf data.tar.xz            # → opt/microsoft/msedge/, usr/, etc.

# Docker (compose): copy into the named volume
docker run --rm -v qase-production_local-browsers:/target -v /tmp/opt:/src alpine \
  sh -c 'mkdir -p /target/edge && cp -r /src/microsoft /target/edge/opt-part && exit 0'
#   (or simply: extract into a bind dir and switch the volume to a bind mount)

# Kubernetes: copy into the PVC
kubectl -n qase cp /tmp/opt/microsoft qase-worker-0:/tmp/msedge
kubectl -n qase exec qase-worker-0 -- sh -c \
  'mkdir -p /app/.local-browsers/edge/opt && mv /tmp/msedge /app/.local-browsers/edge/opt/microsoft'
```

Then verify from inside the app container:

```bash
/app/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge --version
node scripts/validate-edge-env.js   # registry probe → present + version
```

Ownership: the app runs as uid 1000 (`node`); the binary only needs **read +
execute**, never write. The k8s mount is `readOnly: true`.

## 3. Topology wiring

### Docker Compose (deploy/production/compose.yaml)

```yaml
services:
  app:
    environment:
      QASE_LOCAL_BROWSERS_ROOT: /app/.local-browsers
      QASE_EDGE_ENABLED: 'true'
    volumes:
      - local-browsers:/app/.local-browsers
volumes:
  local-browsers:   # populated once per host (§2)
```

### Kubernetes (deploy/kubernetes/base/qase.yaml — worker)

```yaml
volumeMounts:
  - { name: local-browsers, mountPath: /app/.local-browsers, readOnly: true }
volumes:
  - name: local-browsers
    persistentVolumeClaim: { claimName: qase-local-browsers }
```

Create the PVC from `deploy/kubernetes/local-browsers-pvc.example.yaml`.
The API and control pods do not mount it — only the worker launches
browsers.

## 4. Why volume mount (and not baked into the image)

Chosen deliberately (#25130):

1. **No image bloat / rebuild coupling** — the image stays free of a ~700 MB
   binary; upgrading Edge does not require a new image release.
2. **Pinning is an operator decision** — the version validated by the
   compatibility report can be held independent of app releases.
3. **Trust boundary clarity** — the image (verified by source manifest +
   release gates) never changes when the browser binary changes.
4. **Honest fallback preserved** — an operator who skips provisioning simply
   gets `edge_not_available` from the Edge layer; nothing silently
   downgrades.

Trade-off: the binary is not covered by the image's supply-chain
verification (SOURCE_MANIFEST / verify-release). Mitigation: pin the .deb
version, download from `packages.microsoft.com` over TLS, and record the
sha256 in your ops notes; the registry records the binary's self-reported
version, and `scripts/edge-compatibility-report.mjs` re-measures real
launch facts on the actual binary.

## 5. Upgrades

1. Provision the new version into the volume (it may coexist: the registry
   probes the fixed path, so replace in place only after validation).
2. Re-run `node scripts/edge-compatibility-report.mjs` — confirm launch,
   automation, CDP, and brand (Edg/) facts on the new binary.
3. Update the compatibility report artifact and your ops notes with the new
   version + sha256.

## 6. Related documents

- `docs/edge-deployment/compatibility-report.md` — measured facts (this host).
- `docs/edge-security/launch-args-decision.md` — the `--no-sandbox` decision.
- `docs/edge-security/threat-model.md` T14 — Edge-availability honesty.
- `scripts/validate-edge-env.js` — env-level validation (no launch).
