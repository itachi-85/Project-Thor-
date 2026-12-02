# Project THOR Engineering Assignment 008B

**December 1, 2026 · Submitted for architectural review**

Revision 2 passed the independent coaching return trip in Phase 1 on loopback Chromium. The test restored the saved Assignment 007 pending-review backup into a fresh synthetic browser profile and sent the uploaded bytes through the application's file picker. The approval was a synthetic test action. The attachment was unchanged, and no merge, deployment, or live Supabase access took place.

## Exact prescription results

| Check | Observed result |
| --- | --- |
| Attachment | 46,484 bytes. SHA-256 `2c4a2254498681b9278a58b7d94a58ca6ed48ae9b42cf455adfb265fce0c0dd2`. Proposal `02c0903c-6400-4abc-9d4b-041f461815fe`. |
| Schema and local semantics | Draft 2020-12 validation and the actual browser import passed. Packet `f64438c8-6490-488e-b5c9-dd969ab01c27`, athlete `5b651492-9c38-476b-8781-cbf3b3f66a9f`, source timestamp, catalog revision and prior prescription matched the saved ticket. The effective week was November 30 through December 6 in America/New_York. All 150 evidence-reference occurrences resolved against the ticket. |
| Preview | Seven-day comparison showed the five lifting sessions, all 60 set targets, rest intervals, progression and load-convention guidance, and the 20 decision rationales. Forty set loads were intentionally unspecified and displayed that way. Cardio, nutrition and recovery guidance appeared with the author's values. Evidence IDs are preserved in the submitted and exported JSON. The preview displays the rationale without listing those IDs. |
| Explicit approval | Opening the preview and dismissing confirmation each left the full saved snapshot unchanged. Confirming in the synthetic test saved a structurally identical proposal and activated the five dated sessions. December 5 and 6 had no prescribed lifting. The optional walk and rest instructions remained in cardio guidance. |
| Duplicate and historical records | Importing the same approved proposal again reported that it had already been recorded and made no changes. The nine saved workout snapshots and existing non-workout entries matched their preapproval versions. |
| Subsequent export and rollback | After logging a new synthetic set, the following week's schema-valid export included the exact approved proposal, rationale, evidence and linked workout outcome. Rollback removed the dated override, returning the week to the built-in program, while retaining the original history and the new workout's captured targets. The refreshed export retained the same proposal and outcome and reported it as rolled back. |

Comparison with the original 008 attachment showed the 60 RPE targets set to null, two empty weekend sessions removed, a new proposal ID, and the appended weekend recovery wording. RIR, all other set targets, 20 decisions, 150 evidence references, nutrition and the review basis matched the original.

## Published contract changes

[Prescription proposal schema](coaching/prescription-proposal-v1.schema.json) now requires at least one exercise per explicit session and allows at most one non-null effort target per set. An omitted lifting session can still represent a rest day, with recovery guidance in `cardio.guidance`. Both effort fields remain required keys and may both be null. The wire version remains `1.0.0` because the changes align the contract with existing import behavior.

The [bundled validator](thor-coaching-data.js#L43) now supports minimum array length and applies `anyOf` alongside the parent shape, preserving rejection of unknown fields. The [service worker](thor-sw.js#L3) cache version changed so future clients receive the validator and schema together. [Coaching regression tests](tests/browser-coaching.py) exercise RPE only, RIR only with recovery guidance, neither target, both targets, an empty explicit session, and an unknown set property. The tests compare independent Draft 2020-12 results with browser schema and semantic results.

## Runtime restrictions beyond the published schema

- Import reads one JSON file of at most 1,048,576 bytes. Browser UUID validation requires lowercase hexadecimal text. Use the exact identifier and timestamp strings carried by the packet. [File and schema validation](thor-coach.js#L113) · [Browser format checks](thor-coaching-data.js#L31)
- The selected week must have a saved review whose packet, athlete, export timestamp, catalog revision and prior prescription exactly match the proposal. The effective start, exclusive end and time zone must match that review. The week must still be in progress or upcoming. The active schedule must still match the packet basis at preview and approval. A recorded proposal ID cannot be reused. [Import checks](thor-coach.js#L121) · [Transaction checks](thor-coaching-data.js#L158)
- Dates and session references must each be unique. Dates must fall within the proposed week and session labels must contain non-whitespace text. Each session allows at most 120 total sets. Each exercise must be known and appear at most once per session, with at least one set. Set ordinals must start at 1 and be contiguous. Minimum reps must be at most maximum reps. [Semantic checks](thor-coaching-data.js#L98)
- The summary must contain non-whitespace text and there must be at least one decision. Each decision needs a distinct known exercise, non-whitespace rationale, and evidence references that resolve against the selected packet. A `REPLACE` decision requires a different known replacement exercise. Other decisions require `replacementExerciseId: null`. [Decision checks](thor-coaching-data.js#L119)
- Applying a proposal requires explicit approval. Rejection and rollback require a reason. Rollback is available only while the proposal is active for its week. [Approval and rollback](thor-coach.js#L136) · [Rollback transaction](thor-coaching-data.js#L148)

## Reproduction

The exact test requires the uploaded Revision 2 file and Assignment 007's saved synthetic pending-review backup. It sets the browser clock to December 2 for import and December 8 for the subsequent review. The standard coaching suite generates isolated inputs and runs without either file. Both require Chromium, Playwright and Python `jsonschema`.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tests/browser-coaching.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/browser-prescription-contract.py \
  /path/to/THOR-synthetic-prescription-2026-11-30-rev2.json \
  /path/to/synthetic-phase1-pending-review-backup.json
```

The exact return-trip and standard coaching suites passed, along with 16 workout-integrity scenarios, 16 hardening probes and eight loopback cloud-fixture scenarios. The hardening suite reproduced the known browser-data deletion gap and recovered the records from a downloaded backup. The cloud suite uses synthetic local Auth and API handlers. [Exact return-trip output](/workspace/scratch/thor-review-008/rev2-results.txt) · [Coaching regression output](/workspace/scratch/thor-review-008/rev2-regression.txt) · [Workout integrity output](/workspace/scratch/thor-review-008/rev2-integrity.txt) · [Hardening output](/workspace/scratch/thor-review-008/rev2-hardening.txt) · [Cloud fixture output](/workspace/scratch/thor-review-008/rev2-cloud-fixture.txt)

## Release blockers

The independent coaching compatibility gate passed for this synthetic return trip. Production still needs authorized hosted Supabase staging validation, real iPhone Safari and Home Screen acceptance, and a recovery drill with release approval. The coaching profile, review tickets, proposals and decision history still require a full JSON backup and restore to move between devices. Hosted workout recovery and full coaching continuity have separate acceptance criteria. [Assignment 007 staging and device procedure](/workspace/scratch/thor-review-007/release-readiness.md)
