# Project THOR Engineering Assignment 006

**December 1, 2026 · Submitted for architectural review**

This release candidate builds on `2739106` on `engineering/002-workout-integrity`. All data and accounts used in verification were synthetic. No code was merged or deployed. The live Supabase project and actual user records were outside the workflow.

## Weekly workflow

1. Open **Coaching** from either program or use **Complete training week** in Check-in. Pick any date in the intended Monday–Sunday week and choose one, four, eight or twelve weeks of history. The default is the last closed week and four weeks of context.
2. Confirm the coaching profile once and update it when the baseline, objectives, restrictions or preferences change. Review missing workouts, incomplete sets and check-in coverage. Fill in actual records or acknowledge the gaps. The app records the review as pending and downloads the coaching JSON.
3. Share only the intended file and the linked prescription schema with ChatGPT. A suitable request is “Review these records using their coverage and exercise IDs. Return one prescription-proposal JSON document for the exported target week. Cite evidence IDs for changes and explain uncertainty.”
4. Return to the same review week and select the proposal file. Compare the day-by-day old and new schedules, set targets, rest, progression, cardio, nutrition and decision rationale. Approve explicitly or reject with a reason. The app never sends data to ChatGPT or makes AI decisions on the athlete's behalf.

## Data capture and historical integrity

The export separates planned set targets, recorded actual values and missing data. An absent set has `actual: null`. A set without an exact historical target has `planned: null` and retains any rep-range text captured with its workout. Progression lists completed recorded sets in date order. Legacy snapshots can contain zero placeholders that are indistinguishable from empty values. The export treats ambiguous legacy zero weights and reps as missing and marks those rows as legacy. New explicitly recorded zero weights remain zero. No historical values are inferred.

The export includes user-confirmed baseline and objectives, restrictions and preferences, relevant prescriptions, workout and exercise outcomes, per-set RPE and RIR, measurements, nutrition, steps, sleep, cardio and athlete-reported recovery. **Set effort and skips** lets the athlete record RPE or explicitly skip planned sets. Check-in supports optional symptoms and exercise tolerance. Free-text log notes, symptoms, exercise tolerance and meal names are excluded unless the athlete selects them. The confirmed coaching profile and explicit gap acknowledgment are included in the packet. Review the file before sharing it.

The schemas use Draft 2020-12. These are the first implemented `1.0.0` wire contracts, building on the Assignment 003 design draft. The import validates both schema and local relationships. It requires a matching review packet, catalog, scope, one upcoming week, valid exercise and evidence IDs, bounded contiguous sets and a supported weight unit. The app accepts pounds for planned loads because the workout editor logs pounds. An empty target remains unspecified. A replacement uses an existing catalog ID. The backend commits the approval, effective week and reviewed state in one IndexedDB transaction. Versions are independent of the workout record and can be superseded by re-exporting the review and approving a new proposal.

Rejection leaves the effective schedule intact. Rollback restores the preceding approved version for that week, or the built-in program if no prior version exists. Every workout retains its saved plan and actual rows. A newly started workout saves its effective prescription ID and set targets as part of its immutable snapshot. Historical workouts continue to show those targets after rollback. Coaching history records review time, approved and rejected proposals, rationale, rollback reason and the workouts logged against each version. A later export links outcomes within the selected reporting window to their proposal IDs.

## Changed files

| Files | Purpose |
| --- | --- |
| [thor-coach.js](thor-coach.js), [thor-coaching-data.js](thor-coaching-data.js) | Week review, export, packet validation, preview, explicit decisions, rollback, history and outcome construction. |
| [index.html](index.html), [phase1.html](phase1.html) | Coaching entry points, symptoms and tolerance, optional cardio steps, and assigned date-specific workout presentation. |
| [thor-local.js](thor-local.js), [thor-storage.js](thor-storage.js) | Per-set effort and skips, IndexedDB version 4, coaching transactions, plan snapshots and JSON backup integration. |
| [Export schema](coaching/coaching-exchange-v1.schema.json), [Import schema](coaching/prescription-proposal-v1.schema.json), [thor-sw.js](thor-sw.js) | Versioned contracts and offline availability of the coaching UI and schemas. |
| [Cloud migration](supabase/migrations/202612010001_thor_record_sync.sql) | Extends the undeployed migration to validate reported effort and skips and protect the immutable workout prescription reference. |
| [Coaching browser tests](tests/browser-coaching.py), [Regression](tests/browser-integrity.mjs), [Hardening](tests/browser-hardening.py), [Cloud browser](tests/browser-cloud.py), [SQL fixture](tests/cloud-fixture.mjs) | Synthetic workflow and preservation of previous coverage, including RPE and skips recovered on another device through the cloud fixture. |

## Test results and synthetic example

The workflow test independently validates downloaded exports and the proposal with Python's `jsonschema`. In Chromium it covers missing information, disclosure controls, invalid and incompatible proposals, duplicate IDs, approval, rejection, revision and rollback, historical outcomes, an offline export, and full JSON backup restoration. The inherited suites cover the 16 Assignment 002 regressions, the 16 browser hardening cases, the 8 cloud browser fixture scenarios, SQL access and idempotency, and native PostgreSQL concurrent writes. The cloud fixture uses synthetic Auth/PostgREST HTTP handling against PostgreSQL, while the separate concurrency check uses native PostgreSQL. Hosted Supabase validation remains pending.

Run `PYTHONDONTWRITEBYTECODE=1 python3 tests/browser-coaching.py` with Playwright, Chromium, and Python `jsonschema`. Set `THOR_COACH_ARTIFACTS` to an existing output directory to record sample JSON and screenshots. See [Assignment 005](/workspace/thor-assignment-002/ENGINEERING-005.md) for the other suite commands.

- [Synthetic first coaching export](/workspace/scratch/thor-review-006/sample-coaching-export.json) · [Matching synthetic prescription import](/workspace/scratch/thor-review-006/sample-prescription-import.json) · [Subsequent export with outcomes](/workspace/scratch/thor-review-006/sample-subsequent-export.json)
- [Mobile preview screenshot](/workspace/scratch/thor-review-006/prescription-preview-mobile.png) · [Mobile weekly review screenshot](/workspace/scratch/thor-review-006/weekly-review-mobile.png)
- [Coaching tests](/workspace/scratch/thor-review-006/coaching.txt) · [Regression tests](/workspace/scratch/thor-review-006/assignment-002.txt) · [Hardening probes](/workspace/scratch/thor-review-006/hardening.jsonl) · [Cloud fixture tests](/workspace/scratch/thor-review-006/cloud.txt) · [SQL tests](/workspace/scratch/thor-review-006/sql.txt) · [Native PostgreSQL tests](/workspace/scratch/thor-review-006/postgres.txt) · [WebKit launch result](/workspace/scratch/thor-review-006/webkit.txt)

## Release requirements

- Coaching profile, review tickets, proposals and decision history are scoped to the current program and browser. They are included in the normal JSON backup. These new coaching records do not replicate to Supabase. Workout snapshots, actual set data and their prescription references continue to use Assignment 005 sync. Restore a versioned backup to recover the coaching ledger on another device.
- A finished week can be re-exported, which supersedes its previous packet for imports. Already approved schedules stay active until a new approval or rollback. The v1 format supports one assigned workout per date and uses the exported catalog. A proposal cannot add an unknown exercise or use an unsupported load unit. Cardio and nutrition recommendations are displayed for review and do not overwrite logging preferences.
- Test the flow on approved hosted Supabase staging before production use. Confirm native Safari downloads and file selection, VoiceOver, offline schema access, sign-out and restoration on both iOS Safari and an installed Home Screen app. Verify the real ChatGPT handoff with synthetic records and both contract files. The delivered matching proposal is a deterministic test fixture.
- Production remains on hold pending hosted validation and real-device testing. WebKit was unavailable in this environment. Releasing a static build requires serving the two coaching scripts and both JSON schemas at their documented relative paths and updating the shell cache version.
