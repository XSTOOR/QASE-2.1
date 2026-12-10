# Full review: QA, compliance and Founder review in one run

A Full review runs all three QASE modes on one product and gives one combined report. It is built as a coordinator around the existing engines, not as a new engine: QA, SQA (compliance) and the Founder review each run exactly as they do on their own.

Code: `server/fullReview/` (state, coordinator, report), the route in `server/app.js`, the view in `public/fullReviewView.js` and `public/fullReview.css`.

## How a run works

1. **One intake.** In the QA launcher, under *Optional choices*, check **Full review**. Three optional fields feed the other parts: where the product is sold (compliance), what it should achieve and who its customers are (Founder review). One permission box covers all three. The QA settings (tests, browser, test account, focus) apply to the QA part.
2. **Three child runs.** `POST /api/full-review/sessions` creates three ordinary runs with the same creators the launchers use (`createQaSession`, `createSqaSession`, `createFounderSession`). Their titles end in "(Full review)". If any part cannot be created, the parts already created are deleted and nothing is left behind.
3. **The parent run** (`mode: 'full'`, state in `session.fullReview`) runs no engine. The coordinator (`server/fullReview/coordinator.js`) checks the parts every 1.5 s. It does five things:
   - **Starts parts:** at most `QASE_FULL_REVIEW_CONCURRENCY` at a time (default 3, so all at once; set 2 on a 4 GB host), QA first.
   - **Shows progress:** the parent's status line reads, for example, "1 of 3 parts done · running: QA".
   - **Relays questions:** a part's question (the secure sign-in card, the Founder brief question) appears on the parent and is answered there.
   - **Finishes:** when every part has finished, it publishes the combined report.
   - **Stops:** stopping the parent stops every running part (each publishes what it found so far) and never starts the waiting ones.
4. **One pre-flight.** The reachability check runs once for the whole review, and any warning is passed to each part.

## Sign-in

- **Shared once:** a test account is entered once, in the launcher or on the parent's sign-in card. It is written straight into **each part's own encrypted vault**.
- **Later questions:** a part that asks afterwards is told to use the stored account.
- **Skip:** if the person skips sign-in, every part continues with the public pages.
- **Failed sign-in:** "Signing in didn't work" is always shown to the person, never retried with the same account.
- **No password on the parent:** the parent and the coordinator never store or hold a password.

## Isolation

- **Ends without a report:** a part that ends with an error counts as finished, and the other parts carry on.
- **Interrupted:** a part that stays interrupted for 5 minutes after a server restart also counts as finished.
- **Report:** the combined report is then marked *Part of the review did not finish* and lists what is missing under *Not covered*.

## The combined report

`session.fullReview.report` (`server/fullReview/report.js`):

- **Overall result:**
  - *Action needed before launch*: any critical/high issue, QA failed, serious compliance gaps, or a Founder verdict of not ready / major gaps.
  - *Issues to fix*.
  - *No issues found*.
  - *Part of the review did not finish*.
- **Each part:** its own verdict (QA verdict, compliance verdict, Founder verdict and readiness score) and its finding count.
- **One list of issues.** A problem found by two parts is shown once with both sources. Two findings merge only when all of these are true:
  - They come from different parts (each engine already merges its own duplicates).
  - They share a specific topic: contrast, alt text, form labels, keyboard, page language, captions, skip links/landmarks, touch targets, zoom, cookie consent, privacy policy, HTTPS/HSTS, security headers, accessibility statement or page speed.
  - They point at the same page, or one of them is about the whole site.
  - If one of them is Founder advice, the topic is page speed, privacy policy, cookie consent or accessibility statement. Business advice is not a duplicate of an accessibility bug.
- **Markdown export:** `GET /api/sessions/:id/report.md`.

Each part remains a normal run: it has its own report, findings on the Bugs board, fix prompts and exports, and it opens from the Full review with *Open QA testing / Open Compliance / Open Founder review*.

## The final report (plain-language brief)

When every part has finished, the coordinator builds a brief for non-technical readers (`server/fullReview/brief.js`) and stores it at `fullReview.report.brief`. It is published in three places:

- **The Full review chat:** one `full-review-report` message, rendered as a card (`renderFinalBrief`, chat variant). It shows the verdict, what it means, one row per question ("Does it work?", "Is it compliant?", "Will it win customers?"), the top three fixes, the plan (before launch / soon after / when you can), what is working, what was and was not checked, a disclaimer, and buttons to open the report or download it as a PDF or Markdown.
- **Each part's chat:** one `full-review-pointer` note with a button that opens the review.
- **The Full review tab, PDF and Markdown:** all lead with the same brief (five fixes, each with how to fix it), followed by the per-part results and the full issue list.

How the brief is built:
- Duplicate fixes across laws and parts are listed once, with every law they affect and every part that found them.
- Each fix has an owner (Developer, Legal & privacy, Product & legal, Product & marketing, Marketing & content) and a one-line reason in plain words.
- Top fixes take the most serious item from each part first, then fill by severity, up to five.
- Critical and high items are "before launch", medium are "soon after", and the rest are "when you can".

Reviews that finished before this existed get the brief, and the notes in their parts, the first time they are opened.

## Storage and restarts

- **File store:** keeps `mode: 'full'` and normalizes `fullReview` on load.
- **PostgreSQL:** migration `046_full_review.sql` (forward-only, additive) adds the `full_review` column and allows `run_mode = 'full'`. The state is written in the same transaction as the run.
- **Restarts:** after a restart the server re-attaches the coordinator to every unfinished Full review. The parts resume exactly as standalone runs do (see *Known limits*).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `QASE_FULL_REVIEW_CONCURRENCY` | 3 | Parts that run at the same time (1–3). Use 2 on a 4 GB host such as Drytis; QA's browsers are the heavy part. A part waiting for its turn shows "Waiting to start". |

## Validation (9 Dec 2026)

- **Unit tests:** `server/fullReview/fullReview.test.js` and `public/fullReviewView.test.js`. They cover merge rules, ordering and concurrency, isolation, shared sign-in (no password on the parent), retries, the brief relay, stop, and the restart grace period.
- **End-to-end:** two tests in `server/app.test.js` drive the real route on a real server with fake engines. They check that one request creates three parts, that a shared account reaches all three vaults and not the parent, that the combined report is built, and that bad input rolls back.
- **Real run on the QA Lab** with the real engines, no models:
  - All three parts finished.
  - Result: *Action needed before launch*: QA failed (48 findings), serious compliance gaps (13), Founder 41/100 (5).
  - 60 issues, with 6 correct cross-part merges: missing HTTPS ↔ HTTPS/HSTS requirement, missing alt text ↔ WCAG 1.1.1, contrast ↔ WCAG 1.4.3, page language ↔ WCAG 3.1.1, missing CSP ↔ security-headers requirement, and privacy notice (compliance) ↔ "fix privacy policy" (Founder).
  - The sign-in question raised by QA appeared on the Full review and its answer reached QA.

## Known limits

- **Restart during a run.** Parts behave as standalone runs do after a restart:
  - A QA run that is stopped by a shutdown publishes what it has (possibly nothing, if it was waiting for an answer).
  - Compliance and Founder parts resume only when they have a saved snapshot.
  - The Full review reports such parts as not finished rather than hiding the gap. Making the engines resume from their last phase after a restart would close this; it is an engine change, not a Full review one.
- **No shared site discovery yet.** Each part still explores the site itself. Handing QA's page map to the other two parts would save several minutes per review; it needs a small "known pages" input on the SQA and Founder engines.
- The public API (`/api/v1`) does not create Full reviews yet.
