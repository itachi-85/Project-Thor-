# Project THOR Engineering Assignment 005

**December 1, 2026 · Submitted for architectural review**

Implemented on the isolated `engineering/002-workout-integrity` branch, based on `7d62deb`. The normal checkout remains local-only with blank cloud configuration. The existing live Supabase project, actual user records, production site, and primary checkout were untouched.

## Implementation and changed files

| Files | Purpose |
| --- | --- |
| [thor-storage.js](thor-storage.js), [thor-sync-storage.js](thor-sync-storage.js) | IndexedDB version 3, transactional capture of local writes, persistent per-record outbox, immutable in-flight operation, cloud revisions and cursor, account binding and conflict recovery. |
| [thor-cloud.js](thor-cloud.js), [thor-config.js](thor-config.js) | Publishable-key Supabase Auth and REST transport, bounded upload batches, retries, reauthentication, consent to link data, local lock, status and conflict review. |
| [index.html](index.html), [phase1.html](phase1.html), [thor-local.js](thor-local.js) | Shared integration on both routes. Cloud updates refresh the local view without replacing an active workout editor or unsent form. The user can reload a stale view explicitly. |
| [thor-offline.js](thor-offline.js), [thor-sw.js](thor-sw.js) | Versioned cache for both application routes and their scripts. The worker caches the static shell, including public configuration. Auth and sync requests bypass it. |
| [SQL migration](supabase/migrations/202612010001_thor_record_sync.sql) | Private owner-scoped tables, RLS, transactional RPCs, durable receipts, revision checks, cursor and natural-key constraints. |
| [Chromium regression harness](tests/browser-integrity.mjs), [hardening harness](tests/browser-hardening.py), [browser cloud harness](tests/browser-cloud.py), [SQL and HTTP fixture](tests/cloud-fixture.mjs), [native PostgreSQL concurrency harness](tests/postgres-concurrency.py) | Reproducible synthetic checks. The runtime has no new third-party dependencies. |

### Persistence and conflict behavior

- Linking an account requires consent before uploading existing data from either program. An existing binding can only be unlocked by that account against the configured project URL. Use a separate browser profile for another account. Linking writes the initial outbox for both programs atomically. Local-only users retain the existing local backup workflow.
- Once linked, local record changes and their upload state commit together. A mutation in flight keeps its original ID, base revision, and payload through retries and browser restarts. Later edits remain pending until the first operation is acknowledged. Uploads use batches of up to 32 mutations, and the browser verifies the receipt ID, record identity, payload and revision before clearing pending work.
- Workout metadata, individual sets, nutrition and recovery entries, check-ins, measurements, and preferences synchronize independently. Each workout preserves its original plan. A set uses its workout and planned position as its cloud key, with its stable set ID preserved. A same-position conflict from independently created rows retains the original attempted ID in the recovery journal if the device chooses to adopt the cloud identity. A same-slot workout conflict requires explicit separation before both workouts can enter the cloud. The app keeps both histories and retains a single default slot.
- The server derives the owner from `auth.uid()`. It locks that owner's watermark row, checks the expected revision, validates the record and its relationships, and commits the record and its receipt together. Identical replays return the recorded outcome. A reused operation ID with different content rejects the whole batch. Cursors are updated in commit order, and reads request at most 100 latest records per page. The receiver commits projection and cursor in a single local transaction. It retains a cloud set while waiting for its workout parent.
- Revision conflicts show the device and cloud values. An explicit choice can adopt the cloud version or submit the reviewed device version against the reviewed revision. Both choices keep the superseded value in the local recovery journal. Unresolvable validation or identity mismatches remain visible and exportable instead of silently overwriting either version. Assignment 004's local record and form protections still apply.
- An already-cached app launches offline after the first worker installation completes. The dashboard separates local saves, pending uploads, confirmed cloud state, and conflicts. The app retries while open and wakes on reconnect and focus. Unsent data on a suspended or terminated app remains on the device until the app can run again.

## Database security and privacy

The migration adds a private schema. Browser roles receive execute access only to the two authenticated RPCs. Anonymous callers cannot execute them. Authenticated callers have no direct table privileges and cannot bypass the revision checks by writing a table. Owner RLS policies are additional protection. The RPCs have a fixed empty search path, qualify private objects, check `auth.uid()`, and contain explicit owner predicates. Their owner must remain a trusted migration role.

The public config accepts only an `sb_publishable_` key. It contains no service-role key, database connection string or other privileged credentials. Passwords are submitted to the configured Auth endpoint and cleared in the form. Access and refresh tokens live in the private browser profile's IndexedDB to support offline restart and reconnect. Explicit sign-out removes the local tokens and locks the cached views in related tabs. This is an application lock. Browser storage is readable to its browser profile and same-origin code. Use a trusted HTTPS origin and a private profile. Browser-data clearing removes the local cache, outbox, and unexported conflict journal.

## Reproducible verification

| Suite | Verified scope |
| --- | --- |
| Assignment 002 browser regression | All 16 scenarios, including JSON/CSV restoration, interrupted writes, concurrency, stable IDs, history and both legacy sources. |
| Assignment 004 browser hardening | All 16 assertions. The cold offline case now opens the cached shell. The explicit site-data deletion case still proves that a local-only browser loses its records unless restored from a file. |
| Browser with isolated HTTP fixture and PostgreSQL 17.5 via PGlite | Eight scenarios. Explicit linkage of both programs, offline launch and browser-process restart, loss of an acknowledgment after server commit, exact replay and Auth refresh retry, another device's recovery, both set conflict choices, duplicate slots, sign-out and owner isolation, and cloud rehydration after browser-data deletion. The Auth and PostgREST HTTP layer is simulated. All data uses synthetic users and records. |
| SQL migration in PGlite PostgreSQL | Four groups. Atomic application, exact replay and request binding, stale revisions, cursor and slot checks, immutable plan, ownership and parent checks, invalid-batch rollback, role isolation and denial of anonymous/direct table access. Test roles and `auth.uid()` are synthetic. |
| Native PostgreSQL 17 test | In a network-isolated container, two concurrent connections writing the same base revision produced one committed revision and one conflict. Both receipts replayed exactly and the cursor advanced once. |
| WebKit and real devices | Playwright WebKit had no installed executable. A previously attempted official download was blocked by the existing network policy. No real iPhone test ran. |

From the checkout, run `node tests/browser-integrity.mjs`, `python3 tests/browser-hardening.py`, and `python3 tests/postgres-concurrency.py`. The native suite uses Docker with the free official `postgres:17-alpine` image, no network, no published port, and disposable data. For the PGlite fixture, install the pinned free test package outside the app and set its module path. Chromium and Playwright are required for browser tests.

```sh
npm install --prefix /tmp/thor-test-pg --ignore-scripts --no-audit --no-fund @electric-sql/pglite@0.3.15
export THOR_PGLITE_MODULE=/tmp/thor-test-pg/node_modules/@electric-sql/pglite/dist/index.js
node tests/cloud-fixture.mjs
PYTHONDONTWRITEBYTECODE=1 python3 tests/browser-cloud.py
```

[Chromium regression output](/workspace/scratch/thor-review-005/assignment-002.txt) · [Hardening output](/workspace/scratch/thor-review-005/hardening.jsonl) · [Integrated browser fixture output](/workspace/scratch/thor-review-005/browser-cloud.txt) · [SQL output](/workspace/scratch/thor-review-005/sql.txt) · [Native PostgreSQL output](/workspace/scratch/thor-review-005/postgres.txt) · [WebKit launch result](/workspace/scratch/thor-review-005/webkit.txt)

**Hosted integration remains unverified.** The session has no approved staging Supabase URL, publishable key, or synthetic account for a real hosted test. The only existing live project is explicitly outside scope. PostgreSQL engine results and the loopback browser fixture do not establish real Supabase Auth, PostgREST/CORS, hosted tenancy settings, or provider backup behavior.

## Exact configuration for an eventual approved deployment

1. In a **separate approved staging Supabase project**, run [the SQL migration](supabase/migrations/202612010001_thor_record_sync.sql) through SQL Editor with a trusted migration role. It creates `thor_private`, leaves legacy `thor_documents` alone, and exposes `public.thor_sync_push_v1` and `public.thor_sync_pull_v1`. Keep the Data API enabled for `public`. Keep `thor_private` off the exposed-schema list. Verify the named policies, anonymous denial and authenticated execute grants in the SQL and API surfaces. Do not enable direct browser writes.
2. Keep email/password enabled in Supabase Auth for the QA pilot, disable public signup, and provision two confirmed synthetic users through the Dashboard. Use a staging site URL and exact allowed auth redirects for any email recovery workflow. Confirm both users can sign in and only access their data. The app's login uses a password grant. Signup and account recovery stay with the operator or Supabase Auth.
3. In a staging build copy of [thor-config.js](thor-config.js), set `url` to the project's HTTPS origin, such as `https://YOUR-STAGING-REF.supabase.co`, and `publishableKey` to its `sb_publishable_…` key from the Dashboard API Keys screen. Use neither the legacy service-role key nor any `sb_secret_` key. A blank config leaves the app local-only. The production build remains blank and unapproved.
4. Increment the version in [thor-sw.js](thor-sw.js) for each shell or public config change. On an approved HTTPS test origin, serve `index.html`, `phase1.html`, `thor-config.js`, `thor-sync-storage.js`, `thor-storage.js`, `thor-cloud.js`, `thor-local.js`, `thor-offline.js`, and `thor-sw.js`. Keep all runtime files in the same directory. Serve JavaScript with a JavaScript content type and allow worker update checks. Avoid serving a mix of builds; activation waits for old controlled tabs to close. The site root and direct Phase 1 URL are both supported, including a project subdirectory.
5. Before opening the app to real users, run the iPhone checklist on synthetic data and run the full hosted staging drill. Exercise login, token refresh and lock, multi-user access, stale writes, reconnect and retry, backup restore and browser-data deletion. Check that the auth and sync requests use the staging host and that the site never caches them. Export JSON from both programs to independent storage and verify recovery into an empty synthetic profile. Establish a regular independent backup cadence and assign someone to verify it. Cloud replication can restore browser loss after acknowledgment; it also replicates mistakes.
6. For rollback, export both route backups and any held conflicts first. Keep browser IndexedDB, queues, and the cloud tables intact. Assignment 004 cannot open the upgraded version 3 database in place. Use a separate isolated origin or browser profile and import the versioned backup if a prior build must be inspected. Switching code or project URL is no substitute for record reconciliation. Keep pending edits on the original deployment until they have been acknowledged or exported.

## Real iPhone Safari and Home Screen acceptance

Use an approved HTTPS staging origin and both synthetic accounts, on the oldest supported iOS release and a current iOS release. Record exact iOS and build versions. Repeat the relevant cases in Safari and after Add to Home Screen. Determine whether the two containers share storage on that device.

1. Open both routes online and allow the app shell to install. Link the synthetic account. Record a known set, meal and check-in. Capture IDs and observe both local and cloud confirmation.
2. Turn on airplane mode. Fully close and reopen the app offline after the successful online visit. Record a second workout, including decimal weight. Terminate the app and relaunch offline again. Verify the new values and pending state. If the app cannot launch, record the exact origin and installation mode, then test cache readiness on the next online visit.
3. Restore connectivity with the app open. Verify the pending workout reaches confirmed cloud status. Interrupt a connection mid-request using the approved test fixture, then relaunch. Compare the workout/set IDs and revisions to confirm one durable record.
4. Sign into the same synthetic account from a second device or independent test profile. Edit different sets and then the same set offline on both, resolve explicitly, and verify both versions are visible for review. Also test signing out in another tab while a private view is open, and try the other synthetic account in a separate private profile.
5. Export actual versioned files and held edits to Files. Verify readability. Clear only the staging origin's browser data or reinstall only the QA Home Screen app. Sign back in and verify confirmed records, plan snapshots and IDs. Restore a downloaded test backup in a fresh profile as a separate drill.
6. Verify VoiceOver status announcements, focus preservation in a dirty form, and keyboard entry. Observe behavior when the app is backgrounded, updated, or the network changes. Record app shell behavior under storage pressure if feasible. These checks require a real device and are pending.

## Free-tier design and remaining risk

For one user, budget roughly **20–40 MB of database growth per year** including normalized records, indexes and receipts. This assumes 300 workouts, 20 sets each, 1,500 other entries and about 25,000 accepted mutations per year. Example sizing uses about 0.6 KB per set with indexes, 0.8 KB per other entry, and 0.25 KB per ordinary receipt, with headroom for workout plans, conflicts, WAL/setup overhead and changing payloads. Estimate **5–20 MB per month** in application traffic for roughly one to two hours a day of active use, excluding initial large imports, backups, and unusually long open sessions. Actual usage depends on update frequency and retained receipts. Monitor Supabase disk and egress. Confirm current quota and backup retention before relying on a free project. No paid dependency, paid service, or server worker is required for this release candidate.

- The app requires a successful shell installation before offline launch. OS eviction or clearing site data removes both the cache and unsynced changes. Confirmed server records and independent files provide recovery. Unacknowledged device-only changes require the original device or a preexisting export.
- Sync runs from the app while it can execute. iOS suspension can defer it until the next foreground launch. The browser binding is an application-level separation on a trusted profile. It is not encrypted storage or a remote-wipe guarantee.
- Raw legacy archives and conflict journal files remain local. App uploads do not include them. Keep independent exports. The migration retains receipts and latest record state, and has no automated retention purge, server-side point-in-time backup, or user-facing server deletion workflow.
- An old profile with irreconcilable schedule or set identities may require documented manual review. Device export remains available. Current large history views still reread and render an unpaginated list. Native iPhone performance, behavior after power loss, real hosted authentication, RLS configuration, and backup retention are release gates.

**Ready for architectural review. Hold production merge and deployment pending hosted staging validation, the real-device checks, and an independent backup drill.**
