# Project THOR release candidate 1

**Submitted for architectural review · December 1, 2026**

Candidate branch `engineering/009-release-candidate` starts at the approved Assignment 008B commit `715bd3f`. The changes are limited to cross-device continuity, backup restoration and release validation. The checked-in cloud configuration remains blank. All validation data was synthetic. Production deployment, database changes and merge remain outside this submission.

## What changed

- A device can explicitly enable coaching cloud backup from **Settings → Cloud backup** after linking to an account. This includes both program profiles' coaching restrictions, review tickets, prescriptions and reasons. Existing opt-ins for workout backup do not imply coaching consent. An enabled device seeds existing coaching data and replays the cloud cursor. Coaching changes wait for initial hydration. Already hydrated devices can continue coaching and logging offline.
- The coaching profile and each review week use independent record revisions. A weekly write carries the review ticket, proposal history and effective schedule atomically. Concurrent approvals require explicit review. Either choice sets one effective schedule and retains distinct proposals from both sides. The superseded version is also retained in the resolving browser's recovery records. Weekly version labels can match across devices during an offline conflict. Proposal UUIDs remain the durable identifiers.
- Existing cloud entries already cover nutrition, body measurements, cardio and check-ins. The workout and set synchronization format stays unchanged. Previously recorded workouts keep their captured plans and prescription IDs. The v1 reader excludes coaching records. The new v2 reader is owner-scoped and available after opt-in.
- Full backup imports into a cloud-hydrated browser ignore only derived workout revision, projection timestamp and set-array ordering when comparing identical IDs. Divergent workout content, set identity or measurements still require review. The import remains atomic. Legacy archives and recovery edits stay local and require separate exports when needed.

[Local transactions and backup restore](thor-storage.js) · [Coaching outbox and conflict review](thor-sync-storage.js) · [Database migration](supabase/migrations/202612010001_thor_record_sync.sql) · [Release browser test](tests/browser-release-continuity.py)

## Synthetic validation

| Suite | Result |
| --- | --- |
| Workout integrity | 16 passed |
| Hardening | 15 passed and one known browser-data-deletion gap reproduced with successful JSON recovery |
| Coaching and published contract regression | 12 passing checks |
| Existing cloud browser fixture | 8 passed |
| PostgreSQL fixture and native PostgreSQL | SQL validation, exact replay, stale-write rejection, owner isolation, immutable coaching proposals and native concurrent writes passed |
| Exact ChatGPT Revision 2 | Validated and retested using attachment SHA-256 `2c4a2254498681b9278a58b7d94a58ca6ed48ae9b42cf455adfb265fce0c0dd2`. Preview, explicit synthetic approval, duplicate rejection, subsequent export and rollback passed. |
| Cross-device release scenarios | Passed opt-in, pending review hydration, concurrent weekly approval with an independent profile update, cloud-hydrated backup import, JSON and cloud recovery after browser-data deletion, cross-account isolation, and cross-device rollback. |
| WebKit and iPhone | Playwright WebKit executable absent. Physical iPhone testing remains pending. |

The cloud suite uses loopback Auth and API handlers backed by PostgreSQL/PGlite. Hosted Supabase authentication, browser CORS, service limits and operating behavior still need staging validation. The manual recovery test used disposable browser state. All existing historical performance in the fixture was checked by workout ID, captured plan and individual set values.

See [test logs](/workspace/scratch/thor-review-009) for the recorded output. To reproduce, use local Chromium, Python Playwright and jsonschema, Node and the existing test-only PGlite dependency. Run the commands from checkout root, with the unchanged Attachment 008B and the saved Assignment 007 synthetic Phase 1 backup supplied locally.

```sh
export PYTHONDONTWRITEBYTECODE=1
export THOR_PGLITE_MODULE=/path/to/@electric-sql/pglite/dist/index.js
node tests/browser-integrity.mjs
python3 tests/browser-hardening.py --working-tree
python3 tests/browser-coaching.py
node tests/cloud-fixture.mjs
python3 tests/browser-cloud.py
python3 tests/postgres-concurrency.py
python3 tests/browser-prescription-contract.py /path/to/revision2.json /path/to/synthetic-backup.json
python3 tests/browser-release-continuity.py /path/to/revision2.json /path/to/synthetic-backup.json
```

## Owner actions for private, free staging

1. Approve a **new empty Supabase Free project** reserved for synthetic QA. In SQL Editor run the [candidate migration](supabase/migrations/202612010001_thor_record_sync.sql) once in that project. Keep `public` exposed on the Data API and `thor_private` unexposed. Disable public sign-ups, leave email/password Auth enabled, and create two confirmed disposable users in **Authentication → Users** with distinct passwords. Use only the staging project URL and its `sb_publishable_…` key in the static shell. Keep passwords in the chosen secure sharing channel.
2. For the fewest steps, start a **personal GitHub Codespace** from the candidate branch if the account has included free usage and spending is disabled. Run the command below. Enter the two public staging values when prompted. In **Ports**, keep port 3000 **Private** and use its forwarded HTTPS URL. Sign in to GitHub as the Codespace owner on the iPhone. Stop the Codespace after QA and delete it when finished. A free alternative for a tester who already has a private tailnet and host is Tailscale Serve over HTTPS. Keep the staging shell private and serve only the app assets.
3. Use **Phase 1** on the forwarded URL. On the first browser, link the first synthetic account, enable coaching backup, and wait for **Cloud backup confirmed**. Use the second account to check isolation. Give engineering the candidate SHA and pass/fail results before authorizing any release.

```bash
set -e
stage_dir=$(mktemp -d)
git archive HEAD index.html phase1.html thor-*.js coaching/*.schema.json | tar -x -C "$stage_dir"
read -r -p 'Staging Supabase HTTPS project URL: ' stage_url
read -r -p 'Staging public sb_publishable_ key: ' stage_key
python3 - "$stage_dir" "$stage_url" "$stage_key" <<'PY'
import json, pathlib, re, sys
target, url, key = sys.argv[1:]
assert re.fullmatch(r"https://[a-z0-9]+\.supabase\.co/?", url) and re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]+", key)
config = json.dumps({"url": url.rstrip("/"), "publishableKey": key})
pathlib.Path(target, "thor-config.js").write_text("const THOR_SYNC_CONFIG = Object.freeze(" + config + ");\n")
PY
python3 -m http.server 3000 --bind 0.0.0.0 --directory "$stage_dir"
```

Use a new staging origin or increase the service-worker cache version when staging configuration changes. If a disposable staging project already contains the old candidate migration, use a fresh empty staging project within free limits. This release supplies the reviewed initial schema for a clean installation.

## iPhone acceptance and recovery drill

1. On the supported iOS versions, open the staging URL in Safari while online. Verify sign-in, local saves, cloud confirmation, a downloadable backup in Files and a coaching export with optional private notes excluded unless selected. Use a fresh synthetic review week for calendar testing. The verified November 30 Revision 2 attachment deliberately expires after December 6.
2. In Safari use **Share → Add to Home Screen** and open the installed app online once. Sign in and opt in there if it uses a separate browser-data store. Confirm the shell opens and files can be imported and exported. Record any extra authentication prompts. If the private proxy denies Home Screen launch, run this gate from the private tailnet staging origin.
3. In both Safari and the Home Screen app, enable airplane mode, force close and reopen the app, log a decimal weight, reps and RIR, then force close again. Confirm that the log survives and reads as pending after reopening. Reconnect with the app foregrounded and wait for cloud confirmation.
4. On a second synthetic browser or phone, sign in as the same account, enable coaching backup and wait for confirmation. Compare the profile, active and historical prescriptions, pending review, decision history, nutrition, check-ins and exact set values. Make one divergent edit to the same record on both devices while offline and verify the cloud conflict prompts for review. Roll back the active prescription and confirm the historical sets still show their captured targets.
5. Export a full JSON backup and keep it in a private location. Clear only the disposable staging origin. First recover from cloud in a clean profile. Then use a second clean profile to restore the JSON locally, and repeat the import over the hydrated profile. Confirm the same historical records and restored coaching state each time. Confirm sign-out locks records and the other synthetic account receives an empty data set.

## Remaining blockers, costs and operating limits

- Hosted Supabase staging, the private forwarded origin, physical Safari and Home Screen checks and a witnessed recovery drill are release gates. The project owner must approve production separately after reviewing these results.
- The estimate is **$0 additional per month** with Supabase Free and included GitHub Codespaces usage or an existing private free host. Paid AI, hosting upgrades and paid database services are unnecessary. Stop and review if free eligibility, account quota or usage caps are unavailable. At the observed 46 KB proposal size, one new proposal per week adds about 2.4 MB of raw proposal data per year per program before database overhead, retries and extra revisions. The existing workout estimate is 20–40 MB of database growth per user per year and 5–20 MB of monthly traffic. [Supabase pricing](https://supabase.com/pricing) · [GitHub Codespaces billing](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces)
- A weekly coaching operation larger than 3.5 MB is reported as a held sync conflict and remains in IndexedDB for export. Forecast storage and transport using actual staging reports if review history grows substantially. Sync runs in the foreground and queued local records require a successful upload or an independent copy for recovery. Keep exported backups outside the browser. Free-tier database recovery and host availability remain staging and operations considerations.
- Before an eventual cutover, save independent JSON backups and close old tabs. The candidate upgrades IndexedDB to version 5. Keep the RC files and backups available for recovery. An older app cannot open the upgraded browser database.
