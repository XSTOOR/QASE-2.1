# QA mode — handover (5 Dec 2026)

> For the December 16 integration branch, see the [current QA handover](qa-handover/README.md). The following results describe the December 5 build.

Status of QASE's QA mode at handover, what was validated and how, and what is still open.
Branch: `qa-agent-upgrade-2026-11-24`. Engine details: [QA-ENGINE.md](QA-ENGINE.md).

**Update 9 Dec 2026:** the Full review (QA, compliance and Founder review in one run, with one combined report) is on the branch `full-review-2026-12-09`. See [FULL-REVIEW.md](FULL-REVIEW.md). The state before it is tagged `qase-r41-before-full-review` and kept on `backup/qa-agent-r41`.

## Validation results

| Check | Result |
| --- | --- |
| Full test suite (`npm test`) | 1,900+ tests pass. The only failures are 3 WebKit fixture tests, which fail only on machines without the WebKit browser installed. |
| QA Lab benchmark, desktop Chromium (`npm run qa:benchmark`) | 32/34 seeded defects found, 0 false findings on the clean page, 2.4 min (no models) |
| QA Lab benchmark, Pixel 8 (`npm run qa:benchmark -- --device "Pixel 8"`) | 31/34 before the mobile press fix; the missed animation defect is found after it (see below) |
| Device catalog | All 1,138 device × browser pairs resolve to a plan or a clear refusal. One environment per platform, browser and form factor was launched; viewport, touch and user agent matched the catalog every time. |
| Chrome, Edge, Opera, Brave | Run on Chromium (the real binary when installed, otherwise labelled as emulated); validated on desktop, Android phone, Android tablet and Windows |
| Firefox, Safari (WebKit) | Code paths reviewed and covered by unit tests. **Not executed in the validation environment** (the browser downloads were blocked there). Run `npm run qa:browsers` on a machine with them installed. |

The two misses without models (`motion.dead_control`, `forms.no_validation`) are by design. They are low-confidence candidates (55–60%) that are only reported after the AI model confirms them on the screenshot, so with models on they are found.

## Fixed in this round (r40–r41)

- **Safari runs blocked on Linux/Drytis.** WebKit died on start because QASE trusted a stale virtual-display lock. The display is now checked and replaced if stale; a failed launch is retried once, and a second failure names the fix.
- **Wrong device sizes.**
  - 37 Android phones used one placeholder size (390×844).
  - Several devices listed physical pixels as their viewport (Xiaomi 15 Pro 1440×3200, Surface Pro 2880×1920).
  - Every desktop ran at a fixed 1440×900 with density 1, ignoring QHD/FHD profiles, retina density and touch laptops.
  - All devices now use their real CSS viewport and density.
- **Mobile pages wider than the screen.** Presses landed on the wrong element, so controls below the first screen went untested. Viewports are now aligned before every press, and touch devices tap.
- **Cross-browser false findings.**
  - Cancelled requests are no longer reported as failures in Firefox and Safari.
  - Memory growth (Chrome-only) is now "not applicable" instead of a coverage gap in Firefox and Safari.
  - Safari on macOS now tabs with Option+Tab, so link-only pages no longer read as keyboard-unreachable.
  - Missing timing APIs in Firefox and Safari are reported, not silently passed.
- **Screenshot size.** Retina/QHD screenshots are captured in CSS pixels (smaller, faster). Phones keep device resolution.
- **Coverage gaps on Brave/Opera (r39).** Quick checks get a grace period when a page's time runs out.

## How to validate on your machines

```
npm test                                         # full suite
npm run qa:benchmark                             # desktop Chromium, compared with the last run
npm run qa:benchmark -- --device "Pixel 8"       # any catalog phone or tablet
npm run qa:benchmark -- --browser webkit         # Safari engine (needs: npx playwright install --with-deps webkit)
npm run qa:browsers                              # every browser this machine can run, side by side
```

Benchmarks are saved in `reports/benchmarks/`. Add `--fail-on-regression` in CI.

## Open items

- Run `npm run qa:browsers` once on a Mac and on Drytis with Firefox and WebKit installed, and record the results here.
- Real Safari, iPhone and Android devices need a device farm (BrowserStack credentials). Without one, iPhone/iPad run on WebKit emulation and Android on Chromium emulation, and the report says so.
- Performance: on a page with many controls, the UI map and the interaction check both press the same controls (about 50 s each, in parallel). Sharing their results would save about a third of a page's time. This is a larger refactor and was not done before handover.
- Roadmap (not started): resume after a server restart, archive or delete old runs, regression comparison between runs, scheduled runs.
