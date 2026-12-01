# Project THOR Engineering Assignment 002

**December 1, 2026 · Ready for architectural review**

**Development branch** `engineering/002-workout-integrity`
**Baseline** `bbeb72d5f5fbb15ffb451922d93750f8d1db4b61`

The [full Audit 001 report](/workspace/scratch/thor-audit-001/report.md) and [baseline browser results](/workspace/scratch/thor-audit-001/test-results.txt) guided this change. Work and verification used a separate checkout and disposable Chromium profiles with synthetic records. The production branch, actual records, network permissions, deployment, and Supabase database were untouched.

## Implementation plan and rationale

1. **Preserve recovery sources first.** Keep both legacy localStorage keys intact. Show a route-specific migration preview and require the user to start downloading the original and confirm they saved it. Archive the source alongside the migrated records in one transaction. This lets the old app read its original data during rollback and makes partial migration recoverable.
2. **Move writes to IndexedDB.** Add schema version 1 and two namespaces for the main and Phase 1 programs. A workout, a meal, a walk, a measurement, a check-in and a preference each have their own persisted record. Each set has its own UUID inside its workout record. A transaction reads the latest workout, patches one set field, and commits only that workout. Keeping sets inside their session makes the planned row, completion state, and set edit atomic. The UI can still read both a whole session and a full backup in a consistent snapshot.
3. **Protect concurrent edits and make the result visible.** For a set field, compare the value rendered to the user with the latest stored value. Independent fields and sessions can update concurrently. A stale edit to the same field reports a conflict and leaves the saved value available to reload. An identical edit is harmless. The unique default date/template slot lets simultaneous starts share one workout. Explicitly imported same-slot workouts keep distinct IDs and are separately reopenable. The save banner reports a local save after transaction completion. A failed write stays queued in memory for retry or export. A conflicting edit can be exported, then re-entered after reloading the saved record.
4. **Freeze historical prescriptions.** Store the phase, ordered exercise names, planned set numbers and rep ranges at the first save. Opening history uses the workout's UUID and saved prescription. Legacy sessions use their recorded set labels and numbers. Reconstructed draft positions are labeled as legacy. Unknown template positions and divergent draft rows are retained as recovery records. The migration infers sequential set numbers and completion for the launch format, which only persisted checked sets.
5. **Bound the change to local integrity.** The development build disables the legacy Supabase client on both routes. The live schema stays untouched. Enabling its old read/merge/upsert path alongside IndexedDB would restore the whole-document overwrite risk and create two competing authorities. Keep the existing logging, dashboard, program rules, check-in, nutrition, and coaching export. Phase 1 shows the latest measurement for a date and keeps earlier readings in its backup.

## Source files

| File | Change |
| --- | --- |
| [thor-storage.js](thor-storage.js) | Versioned storage, transaction helpers, scalar conflict checks, stable IDs, legacy conversion, backup validation and atomic import. |
| [thor-local.js](thor-local.js) | Shared editor and save queue, recovery actions, migration preview, and backup UI. |
| [index.html](index.html) and [phase1.html](phase1.html) | Route existing workflows through the new store, render historical prescriptions, preserve existing CSV columns and append IDs, and stop the legacy cloud writer. |
| [tests/browser-integrity.mjs](tests/browser-integrity.mjs) | Isolated two-route browser regression harness with synthetic records and baseline rollback fixtures. |

## Before and after

Baseline results come from Audit 001. The after run used Chromium 156 and Node 24 with no package install. The harness opens two loopback-only listeners, uses a disposable profile, and blocks external page requests. Faults were injected into real IndexedDB transactions in the test browser. The suite verified 16 scenarios. Download payloads and the clipboard API input were captured in the page.

| Scenario | Before | After |
| --- | --- | --- |
| Main and Phase 1 autosave, complete, refresh and restart | Both routes reloaded a logged set in one profile. | Both reloaded the same IDs and actual values. Workouts and meals survived a browser-process restart. |
| Route and origin separation | Different keys and browser origins showed independent histories. | Each program has an independent migrated namespace. A separate origin begins empty and can restore an exported file. |
| Simultaneous tabs | A saved workout from one date disappeared when another tab saved a different date. | Both dates and the original date survived. Two concurrently submitted meals survived as well. |
| Same workout and same field | Whole-snapshot writes provided no protection. | Two tabs created different sets in one session and changed independent fields without overwrites. A stale edit to the same weight field was rejected and exportable. Reload showed the saved weight. |
| Historical retrieval after setting change | A fifth set disappeared from the editor and the phase was rewritten. | The fifth set stayed visible and retained its ID. The original phase and plan survived another edit. |
| Partial set and clearing | An RIR-only draft was absent from workout history. Clearing fields left a stale zero-valued completion. | The RIR-only entry reopened. Clearing the row removed it from the workout projection while preserving its set ID. |
| Interrupted save and quota-style failure | The old snapshot survived, but later edits were blocked in that tab even after writes were possible again. | An interrupted transaction and a simulated quota failure produced no partial record. Retrying the queued edit after storage recovered committed it. |
| Backup, restore and duplicate handling | JSON could restore one synthetic workout in another origin and replaced the local state on confirmation. | Versioned JSON restored with identical IDs. Re-import was idempotent. A conflicting ID rejected the import atomically. Legacy duplicate sessions were individually retained and reopenable. CSV included session and set IDs. |
| Migration and rollback | No migration mechanism. | Both source keys were exercised. Confirmation was disabled before backup initiation. An interruption after migration writes had begun left all stores empty and the source intact. The baseline app could still read the original history. Rolling forward again recovered records created after migration. Old launch-format sets imported with inferred completion and set numbers. |
| Corrupt source | Raw data survived, but the normal export contained the new in-memory record. | The exact corrupt test string could be downloaded directly. After that download, a versioned backup restored successfully, archived the corrupt payload, and reopened the profile without modifying the original key. |
| Mobile and existing features | On Chromium at 320 CSS px, layout expanded to 348 px and 367 px. At 390 it fit. Fractional input saved, and Phase 1 copied its report. | Both pages fit requested widths of 320 and 390 and saved 75.5 lb. The suite exercised meals, cardio, measurements, check-ins, settings, and the Phase 1 coaching report. |

Run the suite from the development checkout with `node tests/browser-integrity.mjs`. It requires Node with a global WebSocket implementation, Chromium, and the baseline Git commit. `THOR_CHROMIUM` can select a browser executable. The raw [Assignment 002 results](/workspace/scratch/thor-audit-001/assignment-002-results.txt) accompany this report.

## Migration procedure for a later approved release

1. From the original origin and browser profile, close every older Project THOR tab and any Home Screen instance that uses the same records. Keep the baseline revision available for local recovery. If a different profile or installation has its own history, back it up separately.
2. Open the updated version of one route. In **Settings**, check the source profile and preview counts. Select **Download original legacy data**, verify the file exists and keep a separate copy. Confirm backup and migration. Check older workouts, sets, drafts, nutrition and any repeated sessions. Repeat separately for the other route. A fresh profile can import an original backup through **Import JSON backup** on the matching route. Legacy files lack a route marker, so identify the source before choosing a route.
3. Export a versioned backup from each route and restore it into a fresh test profile or origin. Compare counts and representative values. Keep original and versioned files apart. A restore preserves existing records. It refuses same-ID conflicts, including conflicting preference values, and the user can inspect both versions by restoring into a fresh profile.
4. If legacy content has changed, reload, download the latest source and inspect it before attempting another import. The migration recognizes identical content. Edited legacy snapshots can overlap with already migrated records and need review. If the source is unreadable, download the raw content before attempting recovery. A valid versioned backup can restore the profile and archive the unreadable source. If a usable backup is unavailable, preserve the raw file for separate recovery.

## Rollback procedure

1. Pause logging and close updated tabs after all transactions have settled. Export a versioned backup for each route and export any pending edits separately. Keep the browser data and original migration files.
2. For local inspection, open the baseline revision against the original browser origin with the legacy cloud client prevented from reaching Supabase. The old app reads the untouched legacy keys. If the original profile is unavailable, use its original JSON export with the matching baseline route in an empty isolated profile.
3. Use the updated version to view or export records created after migration. They remain in IndexedDB and can be restored from a versioned backup into a clean origin if required. The baseline cannot read IndexedDB records. Avoid parallel logging in the old and new versions during rollback to prevent divergent histories. After returning to the updated build, reconcile any independently created legacy records through review.

## Remaining limitations and risks

- IndexedDB is local to the origin and browser profile. Device loss, storage eviction, or clearing site data can remove the local store. Keep independent backups. Safari, iOS Home Screen, native download UX and assistive technology behavior still need device testing.
- A strict durability hint is supplied where supported. An edit interrupted before commit may exist only in the active tab queue. The UI warns before closing with pending edits, and its unsaved export is intended for manual reconciliation. The harness forced transaction aborts and restarted the browser after successful saves. It did not simulate sudden device power loss.
- Legacy workouts contain recorded performance and may lack a full historical plan. Only known rows can be reconstructed reliably. Equivalent draft projections are deduplicated, and ambiguous or divergent rows are preserved separately against an archived source. Distinct legacy records sharing a slot are kept even when their values appear identical. Edited, overlapping legacy snapshots require review. The standard editor still starts one default workout per date and template.
- Backup files remain plaintext. Restore validates the current formats and aborts on conflicts. There is no interactive per-record merge, encrypted backup, or cloud recovery. The two namespaces remain separate during compatibility. Large histories still require reading the local view to refresh the dashboard.
- Cloud sync is intentionally paused in this branch. The audit's live concurrency and RLS questions remain outside this implementation.

## Recommendation for Assignment 003

Validate this release on real iOS Safari and Home Screen contexts with synthetic histories. Exercise actual download, reinstall, low-storage and roll-forward behavior, then add a versioned coaching packet and previewable prescription import. Keep cloud sync disabled until an isolated backend proves tenant separation, idempotent mutations, revision conflicts, and recoverable backups.
