# QA validation and retest instructions

[Current handover](README.md) · [Check and navigation reference](reference.md)

## What has been verified

The code commit `0bec89f58bad4818d776371ef3d8358149863eb4` captures the source tested on December 16. Its source manifest SHA-256 is `58c23c18731a7afdea8e2bef8a70fc78f8b327970717696f9dd3c076402ffe23` for 744 files. The documentation commit regenerates the manifest to include the handover.

- 127 focused regressions passed with zero failures, skips or cancellations during the last live test cycle.
- The public launcher and saved report matched on all 68 check IDs and outcomes after refresh. Six navigation rows reported the JEV refusal with zero click evidence.
- The local fixtures cover a link moving between inventory and click, ambiguous duplicates, a changed destination, a dialog closing while background text rotates, and JEV recovery after a simulated 402.
- A successful local regression suite and a qualified live benchmark are separate decisions. Check CI on the SHA you intend to merge.

## Public results

| Run | Time to refreshed Results | Verified navigation | Interactions | Inconclusive |
|---|---:|---:|---:|---:|
| Earlier · `f6b7e4f5-d1b5-45f2-991e-92649a4b138e` | 6:26.367 | 123/123 | 185 | 3 |
| Earlier · `b25b7477-7912-4d7e-bc6c-201ab1c42e1b` | 5:23.841 | 123/123 | 188 | 0 |
| Earlier · `f2ff947b-f9c0-483d-8db8-aafd5a7bf417` | 7:16.561 | 122/123 | 190 | 1 |
| December 16 · `ddd07aaa-b45d-46c5-84ec-e0fadafab325` | 7:07.379 | 0/123 | 62 | 35 |

The first three runs predate the latest changes. The fastest recorded four UI views against the reference five. The old detector sometimes treated background text changes after a dialog click as a new panel. Reconcile those cases manually. Keep the raw comparison visible and count only views supported by evidence.

The December 16 result was **Partial** with 27 passed, 6 failed and 35 inconclusive. Of the 35, 33 cite JEV HTTP 402. An unverified animation delay and a reduced-motion page load timeout account for the other two. QASE ran 33 URL probes and four history checks. Those have different evidence from navigation clicks. It exercised zero forms. The four findings concerned a missing main landmark, low contrast, layout shift and a missing in-page destination.

Browser execution took 247.3 seconds. Review took 23.5 seconds and publishing took 131.2 seconds, including a summary request timeout and successful retry. GLM-5.2 responded to three of four requests. JEV refused all three requests. The subsequent one-call health check also returned a credit-related HTTP 402. Run IDs refer to private local stores. Request raw evidence from the operator through the approved team channel if needed.

## Restore live access

1. Ask the Drytis gateway administrator to check balance, model permissions and spending limits for `jev-1.13` on the TypeSafe Decisions endpoint. Use the team secret manager to provision the key.
2. In a clean checkout set the process environment or use the ignored root `.env` file. The QA engine takes `JEV_API_KEY` and `QASE_REASONER_API_KEY` first, with `QASE_API_KEY` as the shared fallback. Keep the live credentials outside Git, tickets and chat. For a dedicated JEV key, set the reasoning key explicitly too.
3. Confirm one live JEV choice before the timed runs. From the repo root the following command sends one synthetic request. It prints only HTTP status and the selected option. An HTTP 402 needs attention from the gateway administrator. A valid answer is a recognized choice with HTTP 200.

```sh
node --input-type=module -e "import 'dotenv/config'; import {prepareJevRequest,JEV_ENDPOINT} from './server/jevClient.js'; const key=process.env.JEV_API_KEY||process.env.QASE_API_KEY; if(!key) throw Error('Missing JEV key'); const body=prepareJevRequest({sections:['header']},{tool:{type:'choice',instructions:'Select inspect for a header in scope.',criteria:{inspect:'Inspect header',skip:'Skip'}}}); const r=await fetch(JEV_ENDPOINT,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(30000)}); const choice=(await r.json().catch(()=>null))?.answers?.tool?.choice; const valid=r.status===200&&['inspect','skip'].includes(choice); console.log(r.status,valid?choice:'No valid decision'); if(!valid) process.exitCode=1"
```

## Repeat the public test

Set these values in the local environment alongside the keys. The 12-minute execution cap lets a slow run finish. The acceptance threshold is strictly under 360 seconds.

```dotenv
QASE_HOST=127.0.0.1
PORT=5173
QASE_RUN_STORE=local
QASE_EXECUTION_MODE=local
QASE_HEADLESS=true
QASE_QA_DRIVER=jev
QASE_QA_JEV=true
QASE_QA_REASONER=true
QASE_REASONER_MODEL=z-ai/glm-5.2
QASE_REASONER_BASE_URL=https://llm.drytis.ai/v1
QASE_REASONER_VISION=false
QASE_QA_REASONER_CALLS=5
QASE_QA_JEV_CALLS=25
QASE_QA_JEV_TRIAGE_RESERVE=1
QASE_QA_MAX_PAGES=6
QASE_QA_MAX_MINUTES=12
QASE_QA_ASK_CREDENTIALS=false
QASE_ALLOW_PRIVATE_NETWORK=false
```

1. Run `npm run start:local` and open [the local launcher](http://127.0.0.1:5173/). Use QA mode with public, read-only access. The earlier timed automation used an isolated local server and a loopback model relay with upstream timeouts of 30 seconds for JEV and 70 seconds for GLM. Record any difference in transport and timing when reproducing through the UI.
2. Enter only [drytis.com](https://drytis.com/). Keep the goal blank and use the standard eight checks. Confirm navigation, forms, authentication, search, responsive layout, console/network health, broken links and media. Confirm desktop and mobile layout, UI consistency, content validation, forms, console errors, navigation and accessibility in Coverage.
3. Match iMac 24-inch M1 at 1440 × 900 and the mobile viewport at 390 × 844. Record the observed runtime and both viewport measurements. The reference used Chromium 159.0.8154.59 in emulation.
4. Time from pressing Start through opening Results, refreshing once and seeing the filters. Capture the run ID, actual models and answered calls, execution, review and publishing times, verdict, gaps, findings and screenshots. Refresh Plan and Results and reconcile each check ID. Reopen evidence after stopping the timer.
5. Repeat three fresh runs sequentially on the same revision. Compare the slowest run with the six-minute limit. A run that loses required coverage fails the comparison even if it finishes early.

### Acceptance checklist

- [ ] Each run uses both live models, the same selected scope and runtime profiles. No interruption or silent fallback.
- [ ] Match all 68 checks, including each prior conclusive result, and reconcile new or removed content with the reviewer.
- [ ] Verify all 123 controls with separate destination and screenshot evidence. Reference counts are Home 19, Solutions 24, Pricing 16, About 16, Contact 18 and Blog 30.
- [ ] Compare six pages, four form exercises, 33 URL probes, 184 interactions, five recorded views, per-check measurements, history, contrast and findings. Review any drop before sign-off. Avoid counting incidental changes as coverage.
- [ ] Each run reaches usable refreshed Results in under six minutes. Record the slowest time and the median. A six-page sample can still have wider site coverage gaps.
- [ ] Confirm the merged SHA passes CI, Docker smoke and independent review.

## Repeat the signed-in Studio check

The earlier operator used a targeted read-only probe with QASE's sign-in, browser and layout tools. It allowed login and blocked other writes. Model inputs contained check names and counts. Use an approved disposable account and a known conversation supplied privately by the app owner. Keep private chat content, screenshots, authorization headers and session stores local.

1. Start with a fresh signed-out browser. Observe the login redirect, wait for the password field, and supply credentials through the secure sign-in prompt. The public benchmark disables credential prompts, so use a separate launch with `QASE_QA_ASK_CREDENTIALS=true` for the signed-in flow.
2. Confirm the exact protected route and a known piece of history. Check the session lookup on desktop, reload, a fresh tab and phone. A visible composer alone proves only that the interface loaded.
3. Inspect the full-screen introduction layer, keyboard focus and accessible names at 390 × 844. Verify any suspected obstruction after an authorized dismissal on a disposable account. Keep outbound messages and project edits outside the test.
4. Record the model responses, HTTP status, elapsed time, and redacted observations. Compare like-for-like probes separately from public site timing.

On December 16 the targeted check took 1:56.133 from credential entry to the final sample. Login returned 200. The session lookup returned 404 at each load and history remained unverified. Four phone controls were covered in both samples and two lacked names in the accessibility snapshot. The layer may be intentional onboarding. Eight blocked first-party background writes may have affected the result. The live reasoner replied and both JEV calls returned 402.
