#!/usr/bin/env python3
"""Assignment 003 review probes and Assignment 004 regressions using synthetic records."""
import argparse
import json
import subprocess
import threading
import time
import traceback
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import Error, sync_playwright


PREVIOUS = "28231c58aea89424931473bec86193d4a6c3a6c3"
SCOPE = "thor-phase1-v1"
DATE = "2026-11-21"


@contextmanager
def serve(repo, revision, working_tree):
    original = ("index.html", "phase1.html", "thor-storage.js", "thor-local.js")
    names = original + ("thor-config.js", "thor-cloud.js", "thor-sync-storage.js", "thor-offline.js", "thor-sw.js", "thor-coaching-data.js", "thor-coach.js", "coaching/coaching-exchange-v1.schema.json", "coaching/prescription-proposal-v1.schema.json")
    files = {
        name: (repo / name).read_bytes() if working_tree else
        subprocess.check_output(["git", "-C", str(repo), "show", f"{revision}:{name}"])
        for name in names
    }
    files.update({
        "previous/" + name: subprocess.check_output(["git", "-C", str(repo), "show", f"{PREVIOUS}:{name}"])
        for name in original
    })
    files[""] = files["index.html"]
    files["fixture"] = b"<!doctype html><title>Synthetic fixture</title>"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            name = self.path.split("?", 1)[0][1:]
            body = files.get(name)
            self.send_response(200 if body is not None else 404)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "text/javascript" if name.endswith(".js") else "text/html")
            self.end_headers()
            if body is not None:
                self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def launch_context(browser, origin):
    ctx = browser.new_context(accept_downloads=True)
    ctx.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    ctx.on("page", lambda page: page.on("dialog", lambda dialog: dialog.accept()))
    return ctx


def open_app(page, origin, route="/phase1.html"):
    page.goto(origin + route)
    page.locator("#nav button").first.wait_for()


def nav(page, name):
    page.locator(f'#nav button[onclick*="{name}"]').click()


def date(page, value):
    page.get_by_label("Workout date").fill(value)


def row(page, index=0):
    return page.locator(".item .set").nth(index)


def status(page, fragment):
    try:
        page.wait_for_function("(word) => document.querySelector('#storage-alert').textContent.includes(word)", arg=fragment)
    except Error as error:
        actual = page.locator("#storage-alert").inner_text(timeout=2000)
        raise AssertionError(f"Expected status {fragment!r}, got {actual!r}") from error


def settled(page):
    status(page, "Saved on this device")
    page.wait_for_function("document.querySelector('#export-draft').hidden")


def snapshot(page):
    return page.evaluate("""async scope => {
      globalThis.reviewStore ??= await ThorStorage.open(scope);
      return reviewStore.snapshot();
    }""", SCOPE)["records"]


def seed_set(page, weight=75.5):
    row(page).get_by_label("Weight pounds").fill(str(weight))
    row(page).get_by_label("Repetitions").fill("8")
    row(page).get_by_label("Reps in reserve").fill("2")
    row(page).get_by_label("Completed").check()
    settled(page)


def seed_legacy(page, origin, route="/phase1.html", measurements=None):
    raw = {
        "workouts": [{"date": DATE, "name": "Chest + Back A", "day": 0,
                      "sets": [{"exercise": "Barbell bench press", "set": 1,
                                "weight": 80, "reps": 8, "rir": 2, "done": True}]}],
        "meals": [{"date": DATE, "name": "Initial synthetic meal", "cal": 500, "p": 20, "c": 50, "f": 12}],
        "measurements": measurements or [],
    }
    page.goto(origin + "/fixture")
    page.evaluate("([scope, raw]) => localStorage.setItem(scope, JSON.stringify(raw))", [SCOPE, raw])
    open_app(page, origin, route)
    nav(page, "settings")
    with page.expect_download() as download:
        page.get_by_role("button", name="Download original legacy data").click()
    assert json.loads(download.value.path().read_text()) == raw
    return raw


def transaction_boundary(ctx, origin):
    page = ctx.new_page()
    open_app(page, origin)
    nav(page, "workouts")
    date(page, DATE)
    page.evaluate("""() => {
      window.originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(record) {
        const request = originalPut.call(this, record);
        if (this.name === "sessions") {
          const tx = this.transaction;
          request.addEventListener("success", () => {
            window.phaseAtRequestSuccess = document.querySelector("#storage-alert").textContent;
            tx.abort();
          }, { once: true });
        }
        return request;
      };
    }""")
    row(page).get_by_label("Weight pounds").fill("75.5")
    status(page, "Pending changes not saved")
    assert "Saving" in page.evaluate("phaseAtRequestSuccess")
    assert not snapshot(page)["sessions"]
    page.evaluate("() => { IDBObjectStore.prototype.put=originalPut; }")
    page.get_by_role("button", name="Retry save").click()
    settled(page)
    first = snapshot(page)["sessions"][0]
    seed_set(page)
    page.reload()
    nav(page, "workouts")
    page.locator(f'button[onclick*="{first["id"]}"]').click()
    later = snapshot(page)["sessions"][0]
    assert first["id"] == later["id"] and first["rows"][0]["id"] == later["rows"][0]["id"]
    assert row(page).get_by_label("Weight pounds").input_value() == "75.5"
    return {"after_put_success_before_commit": "Saving", "after_abort": "no record", "retry_and_ids": "committed and stable"}


def queue_conflict(ctx, origin):
    a, b = ctx.new_page(), ctx.new_page()
    for page in (a, b):
        open_app(page, origin)
        nav(page, "workouts")
        date(page, DATE)
    seed_set(a)
    a_value = row(a).get_by_label("Weight pounds")
    a_value.fill("81")
    settled(a)
    row(b).get_by_label("Weight pounds").fill("82")
    status(b, "Another tab changed this set field")
    row(b).get_by_label("Repetitions").fill("7")
    status(b, "2 unresolved edits")
    next_day = "2026-11-22"
    date(b, next_day)
    row(b).get_by_label("Weight pounds").fill("55")
    status(b, "Saved on this device")
    assert b.locator("#retry-local").is_hidden()
    assert "2 unresolved edits" in b.locator("#storage-alert").inner_text()
    assert sorted((session["date"], session["rows"][0]["w"], session["rows"][0]["r"])
                  for session in snapshot(a)["sessions"]) == [
        (DATE, 81, 8), (next_day, 55, None),
    ]
    with b.expect_download() as downloaded:
        b.get_by_role("button", name="Export unsaved edits").click()
    recovery = json.loads(downloaded.value.path().read_text())
    assert [edit["run"]["date"] for edit in recovery["edits"]] == [DATE, DATE]
    assert [edit["patch"]["value"] for edit in recovery["edits"]] == [82, 7]
    b.close()
    c = ctx.new_page()
    open_app(c, origin)
    status(c, "unresolved edit")
    c.get_by_role("button", name="Reload saved records").click()
    status(c, "Loaded saved records")
    assert c.locator("#export-draft").is_visible()
    c.get_by_role("button", name="Review unresolved edits").click()
    assert c.get_by_text("Attempted w = 82.", exact=False).is_visible()
    return {"saved_weights": [81, 55], "held_attempts": [82, 7], "conflict_survived_tab_close": True}


def stale_finish(ctx, origin):
    a, b = ctx.new_page(), ctx.new_page()
    open_app(a, origin)
    nav(a, "workouts")
    date(a, DATE)
    seed_set(a)
    open_app(b, origin)
    nav(b, "workouts")
    date(b, DATE)
    assert row(b).get_by_label("Weight pounds").input_value() == "75.5"
    row(a).get_by_label("Weight pounds").fill("91")
    settled(a)
    b.get_by_role("button", name="Mark workout complete").click()
    status(b, "Reload and review its sets")
    session = snapshot(b)["sessions"][0]
    assert session["status"] == "in-progress" and session["rows"][0]["w"] == 91
    b.get_by_role("button", name="Review unresolved edits").click()
    b.get_by_role("button", name="Keep saved record").click()
    status(b, "Held edit dismissed")
    nav(b, "workouts")
    date(b, DATE)
    assert row(b).get_by_label("Weight pounds").input_value() == "91"
    b.get_by_role("button", name="Mark workout complete").click()
    settled(b)
    assert snapshot(b)["sessions"][0]["status"] == "complete"
    return {"stale_finish_rejected": True, "reviewed_weight": 91, "reviewed_finish_committed": True}


def redraw_preserves_form(ctx, origin):
    page = ctx.new_page()
    open_app(page, origin)
    nav(page, "nutrition")
    page.evaluate("""() => {
      const form = document.querySelector('form[onsubmit="meal(event)"]');
      for (const [key, value] of Object.entries({name:"First form",cal:400,p:21,c:32,f:17})) {
        form.elements[key].value = value;
      }
      form.requestSubmit();
      go("checkin");
      document.querySelector('form[onsubmit="saveCheckin(event)"] textarea[name=notes]').value = "Second form draft";
    }""")
    settled(page)
    assert page.locator('form[onsubmit="saveCheckin(event)"] textarea[name=notes]').input_value() == "Second form draft"
    assert snapshot(page)["entries"][0]["data"]["name"] == "First form"
    return {"first_form_committed": True, "unsent_second_form_draft_survived": True}


def overlapping_migration(ctx, origin):
    page = ctx.new_page()
    original = seed_legacy(page, origin)
    changed = json.loads(json.dumps(original))
    changed["meals"].append({"date": DATE, "name": "Late synthetic meal", "cal": 300, "p": 10, "c": 30, "f": 8})

    # A source change before the migration's last comparison is rejected.
    page.evaluate("([scope, changed]) => localStorage.setItem(scope, JSON.stringify(changed))", [SCOPE, changed])
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy data changed")
    assert not snapshot(page)["sessions"]
    page.evaluate("([scope, raw]) => localStorage.setItem(scope, JSON.stringify(raw))", [SCOPE, original])

    # Inject the same legacy write after the comparison and within the IDB write window.
    page.evaluate("""([scope, changed]) => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(record) {
        if (this.name === "sessions") localStorage.setItem(scope, JSON.stringify(changed));
        IDBObjectStore.prototype.put = put;
        return put.call(this, record);
      };
    }""", [SCOPE, changed])
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy data changed during import")
    first = snapshot(page)
    assert len(first["entries"]) == 1
    page.reload()
    status(page, "Legacy history found")
    nav(page, "settings")
    with page.expect_download():
        page.get_by_role("button", name="Download original legacy data").click()
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy history migrated")
    result = snapshot(page)
    assert len(result["sessions"]) == 1
    names = sorted(entry["data"]["name"] for entry in result["entries"])
    assert names == ["Initial synthetic meal", "Late synthetic meal"]
    assert result["sessions"][0]["id"] == first["sessions"][0]["id"]
    assert len(result["archives"]) == 2
    return {"precheck_rejected": True, "late_source_reported": True,
            "after_second_migration": names, "workout_copies": 1}


def migration_postcommit_status(ctx, origin):
    page = ctx.new_page()
    seed_legacy(page, origin)
    page.evaluate("""() => {
      const get = IDBIndex.prototype.getAll;
      const put = IDBObjectStore.prototype.put;
      let inhibitRefresh = false;
      IDBObjectStore.prototype.put = function(record) {
        const request = put.call(this, record);
        if (this.name === "archives") request.addEventListener("success", () => { inhibitRefresh = true; });
        return request;
      };
      IDBIndex.prototype.getAll = function(query) {
        if (inhibitRefresh) {
          inhibitRefresh = false;
          throw new Error("Synthetic post-commit view read failure");
        }
        return get.call(this, query);
      };
    }""")
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Import committed. Could not refresh")
    result = snapshot(page)
    assert len(result["sessions"]) == len(result["archives"]) == 1
    page.get_by_role("button", name="Reload saved records").click()
    status(page, "Loaded saved records")
    assert page.get_by_role("button", name="Confirm backup and migrate").count() == 0
    nav(page, "workouts")
    date(page, DATE)
    assert row(page).get_by_label("Weight pounds").input_value() == "80"
    return {"displayed": "Import committed", "workout_and_archive_committed": True, "reload_unlocks": True}


def stable_identity_import(ctx, origin):
    page = ctx.new_page()
    open_app(page, origin)
    nav(page, "workouts")
    date(page, DATE)
    seed_set(page)
    before = snapshot(page)
    # A fixture with two sessions referencing the same persisted set UUID.
    duplicate = page.evaluate("""async () => {
      const journal = await reviewStore.snapshot();
      const clone = structuredClone(journal.records.sessions[0]);
      clone.id = crypto.randomUUID();
      clone.date = "2026-11-22";
      clone.slot = clone.date + "-0";
      journal.records.sessions = [clone];
      journal.records.entries = [];
      journal.records.preferences = [];
      journal.records.archives = [];
      return journal;
    }""")
    nav(page, "settings")
    with_file(page, duplicate)
    status(page, "A set ID is already assigned")
    assert snapshot(page) == before
    duplicate["records"]["sessions"].append(before["sessions"][0])
    with_file(page, duplicate)
    status(page, "A set ID appears in more than one workout")
    assert snapshot(page) == before
    return {"cross_backup_duplicate_rejected": True, "within_backup_duplicate_rejected": True, "original_intact": True}


def offline_existing_tab(ctx, origin):
    page = ctx.new_page()
    open_app(page, origin)
    nav(page, "workouts")
    date(page, DATE)
    page.wait_for_function("navigator.serviceWorker.controller !== null")
    ctx.set_offline(True)
    seed_set(page)
    assert len(snapshot(page)["sessions"]) == 1
    page.reload(wait_until="domcontentloaded")
    page.locator("#nav button").first.wait_for()
    nav(page, "workouts")
    date(page, DATE)
    assert row(page).get_by_label("Weight pounds").input_value() == "75.5"
    ctx.set_offline(False)
    assert len(snapshot(page)["sessions"]) == 1
    return {"open_tab_saved_offline": True, "cold_offline_reload": "cached app opened", "record_present": True}


def site_data_deletion(ctx, origin):
    page = ctx.new_page()
    original = seed_legacy(page, origin)
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy history migrated")
    nav(page, "workouts")
    date(page, "2026-11-22")
    seed_set(page)
    nav(page, "settings")
    with page.expect_download() as saved:
        page.get_by_role("button", name="Export JSON backup").click()
    contents = saved.value.path().read_bytes()
    records = json.loads(contents)["records"]
    assert len(records["sessions"]) == 2
    browser_policy = page.evaluate("""async () => ({
      persisted: await navigator.storage.persisted(),
      estimate: await navigator.storage.estimate()
    })""")
    page.close()

    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    cdp.send("Storage.clearDataForOrigin", {"origin": origin, "storageTypes": "indexeddb"})
    open_app(page, origin)
    status(page, "Legacy history found")
    assert len(snapshot(page)["sessions"]) == 0
    assert page.evaluate("scope => JSON.parse(localStorage.getItem(scope))", SCOPE) == original
    page.close()

    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    cdp.send("Storage.clearDataForOrigin", {"origin": origin, "storageTypes": "all"})
    open_app(page, origin)
    status(page, "Local storage ready")
    assert len(snapshot(page)["sessions"]) == 0

    nav(page, "settings")
    page.locator('input[type="file"]').set_input_files({
        "name": "recorded-backup.json", "mimeType": "application/json", "buffer": contents,
    })
    status(page, "Backup restored")
    assert snapshot(page) == records
    return {"idb_only_clear": "only legacy snapshot remains", "all_clear": "fresh/ready banner",
            "downloaded_backup_restored": True, "persisted": browser_policy["persisted"],
            "estimated_usage_bytes": browser_policy["estimate"]["usage"]}


def large_history(ctx, origin):
    page = ctx.new_page()
    open_app(page, origin)
    scale = [2600, 16, 10950]
    result = page.evaluate("""async ([scope, sessions, setsPerSession, logCount]) => {
      const start = Date.UTC(2016, 0, 1);
      const dateAt = index => new Date(start+index*86400000).toISOString().slice(0,10);
      const plan=["Barbell bench press","Lat pulldown","Incline barbell press","Chest-supported row"]
        .map(exercise=>({exercise, range:"6–10", numbers:[1,2,3,4]}));
      const workouts = Array.from({length:sessions}, (_, i) => ({
        id: "session-"+i, date:dateAt(i), day:0, slot:dateAt(i)+"-0", name:"Synthetic workout",
        phase:"Synthetic program", createdAt:dateAt(i)+"T12:00:00.000Z", updatedAt:dateAt(i)+"T12:00:00.000Z",
        status:"complete", plan,
        rows:Array.from({length:setsPerSession}, (_, n) => ({
          id:"set-"+i+"-"+n, group:Math.floor(n/4), set:n%4+1, w:80, r:8, rir:2, done:true
        }))
      }));
      const entries = Array.from({length:logCount}, (_, i)=>({
        id:"meal-"+i, collection:"meals", createdAt:dateAt(Math.floor(i/3))+"T12:00:00.000Z",
        data:{date:dateAt(Math.floor(i/3)),name:"Synthetic meal",cal:400,p:20,c:50,f:10}
      }));
      const backup = {format:"project-thor-backup",schemaVersion:1,scope,
        records:{sessions:workouts, entries, preferences:[], archives:[]}};
      const bytes = new TextEncoder().encode(JSON.stringify(backup)).byteLength;
      const store = await ThorStorage.open(scope);
      const before = performance.now();
      await store.importBackup(backup);
      const importMs = performance.now()-before;
      return { bytes, import_ms:Math.round(importMs) };
    }""", [SCOPE, *scale])
    started = time.perf_counter()
    open_app(page, origin)
    result["read_and_boot_ms"] = round((time.perf_counter() - started) * 1000)
    started = time.perf_counter()
    nav(page, "workouts")
    buttons = page.locator(".entry button").count()
    result["workout_view_ms"] = round((time.perf_counter() - started) * 1000)
    assert buttons == scale[0]
    page.locator('button[onclick="openStored(\'session-0\')"]').click()
    assert row(page).get_by_label("Weight pounds").input_value() == "80"
    times = []
    for value in ("81", "82", "83", "84", "85"):
        started = time.perf_counter()
        row(page).get_by_label("Weight pounds").fill(value)
        settled(page)
        times.append(round((time.perf_counter() - started) * 1000))
    result["edit_through_ready_ms"] = times
    result["history_buttons"] = buttons
    result["dom_nodes"] = page.evaluate("document.querySelectorAll('*').length")
    backup = snapshot(page)
    target = next(item for item in backup["sessions"] if item["id"] == "session-0")
    assert target["rows"][0]["id"] == "set-0-0" and target["rows"][0]["w"] == 85
    assert len(backup["entries"]) == scale[2]
    result["fixture"] = {"workouts": scale[0], "sets": scale[0] * scale[1], "meals": scale[2]}
    return result


def with_file(page, document):
    page.locator('input[type="file"]').set_input_files({
        "name": "synthetic.json", "mimeType": "application/json", "buffer": json.dumps(document).encode()
    })


def download_legacy(page):
    with page.expect_download() as exported:
        page.get_by_role("button", name="Download original legacy data").click()
    return json.loads(exported.value.path().read_text())


def simultaneous_migrations(ctx, origin):
    a, b = ctx.new_page(), ctx.new_page()
    original = seed_legacy(a, origin)
    open_app(b, origin)
    nav(b, "settings")
    assert download_legacy(b) == original
    for page in (a, b):
        page.evaluate("() => { void ThorLocal.migrate(); }")
    for page in (a, b):
        status(page, "Legacy history migrated")
    result = snapshot(a)
    assert {key: len(result[key]) for key in ("sessions", "entries", "archives")} == {
        "sessions": 1, "entries": 1, "archives": 1,
    }
    assert snapshot(b) == result
    return {"tabs": 2, "shared_workout": 1, "archives": 1, "same_commit_visible": True}


def simultaneous_overlapping_backups(ctx, origin):
    a, b = ctx.new_page(), ctx.new_page()
    original = seed_legacy(a, origin)
    a.evaluate("scope => localStorage.removeItem(scope)", SCOPE)
    open_app(a, origin)
    open_app(b, origin)
    for page, label in ((a, "A-only meal"), (b, "B-only meal")):
        nav(page, "settings")
        backup = json.loads(json.dumps(original))
        backup["meals"].append({"date": DATE, "name": label, "cal": 300, "p": 12, "c": 30, "f": 8})
        with_file(page, backup)
    for page in (a, b):
        status(page, "Backup restored")
    result = snapshot(a)
    assert len(result["sessions"]) == 1 and len(result["archives"]) == 2
    names = sorted(record["data"]["name"] for record in result["entries"])
    assert names == ["A-only meal", "B-only meal", "Initial synthetic meal"]
    return {"overlap_preserved_once": True, "meals": names}


def migration_abort_retry(ctx, origin):
    page = ctx.new_page()
    source = seed_legacy(page, origin)
    page.evaluate("""() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(record) {
        const response = put.call(this, record);
        if (this.name === "archives") {
          const tx = this.transaction;
          response.addEventListener("success", () => tx.abort(), {once:true});
        }
        return response;
      };
    }""")
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Migration could not complete")
    assert all(not records for records in snapshot(page).values())
    assert page.evaluate("scope=>JSON.parse(localStorage.getItem(scope))", SCOPE) == source
    page.reload()
    nav(page, "settings")
    assert download_legacy(page) == source
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy history migrated")
    result = snapshot(page)
    assert all(len(result[key]) == 1 for key in ("sessions", "entries", "archives"))
    return {"interrupted_after_archive_put": True, "partial_records": 0, "retry_imported_once": True}


def ambiguous_legacy_edits(ctx, origin):
    page = ctx.new_page()
    source = seed_legacy(page, origin, measurements=[{"date": DATE, "weight": "180", "waist": "35"}])
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy history migrated")
    first = snapshot(page)["sessions"][0]
    edited = json.loads(json.dumps(source))
    edited["workouts"][0]["sets"][0]["weight"] = 90
    edited["measurements"][0]["weight"] = "181"
    nav(page, "settings")
    with_file(page, edited)
    status(page, "Review legacy overlaps")
    result = snapshot(page)
    assert result["sessions"] == [first]
    assert [item["data"]["weight"] for item in result["entries"] if item["collection"] == "measurements"] == ["180"]
    assert page.get_by_role("heading", name="Legacy overlaps to review").is_visible()
    assert any(json.loads(archive["raw"]) == edited and archive["issues"] for archive in result["archives"])
    # Retaining the original workout with an additional distinct same-slot
    # occurrence is a different case from replacing the earlier occurrence.
    appended = json.loads(json.dumps(source))
    appended["workouts"].append(edited["workouts"][0])
    with_file(page, appended)
    status(page, "Backup restored")
    assert sorted(record["rows"][0]["w"] for record in snapshot(page)["sessions"]) == [80, 90]
    return {"edited_workout_and_measurement_archived": True, "same_slot_addition_preserved": True}


def upgrade_v1(ctx, origin):
    page = ctx.new_page()
    source = seed_legacy(page, origin, "/previous/phase1.html")
    page.get_by_role("button", name="Confirm backup and migrate").click()
    status(page, "Legacy history migrated")
    old = snapshot(page)
    assert old["archives"][0].get("accepted") is None
    open_app(page, origin)
    assert snapshot(page) == old
    source["meals"].append({"date": DATE, "name": "After upgrade", "cal": 300, "p": 12, "c": 30, "f": 8})
    nav(page, "settings")
    with_file(page, source)
    status(page, "Backup restored")
    result = snapshot(page)
    assert result["sessions"] == old["sessions"]
    assert sorted(item["data"]["name"] for item in result["entries"]) == ["After upgrade", "Initial synthetic meal"]
    assert page.evaluate("async () => (await indexedDB.databases()).find(x => x.name === 'project-thor-records').version") == 4
    return {"real_v1_data_preserved": True, "v4_upgrade": True, "v1_archive_deduplicated": True}


def same_form_and_peer_updates(ctx, origin):
    a, b = ctx.new_page(), ctx.new_page()
    open_app(a, origin)
    open_app(b, origin)
    nav(a, "nutrition")
    a.evaluate("""() => {
      const form = document.querySelector('form[onsubmit="meal(event)"]');
      for (const [key, value] of Object.entries({name:"Submitted",cal:420,p:21,c:32,f:17})) {
        form.elements[key].value = value;
      }
      form.requestSubmit();
      form.elements.name.value = "Edited after submission";
    }""")
    settled(a)
    assert a.locator('input[name="name"]').input_value() == "Edited after submission"
    assert snapshot(a)["entries"][0]["data"]["name"] == "Submitted"
    nav(b, "workouts")
    date(b, DATE)
    seed_set(b)
    status(a, "Another tab updated")
    assert a.locator('input[name="name"]').input_value() == "Edited after submission"
    return {"submitted_record": "Submitted", "unsent_value_after_both_updates": "Edited after submission"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--working-tree", action="store_true")
    parser.add_argument("--revision", default="HEAD")
    parser.add_argument("--browser", choices=["chromium", "webkit"], default="chromium")
    parser.add_argument("--browser-binary", default="/usr/bin/chromium")
    args = parser.parse_args()
    scenarios = [
        ("passed", transaction_boundary), ("passed", queue_conflict), ("passed", stale_finish),
        ("passed", redraw_preserves_form), ("passed", overlapping_migration),
        ("passed", migration_postcommit_status), ("passed", stable_identity_import),
        ("passed", offline_existing_tab), ("passed_with_known_gap", site_data_deletion),
        ("passed", large_history), ("passed", simultaneous_migrations),
        ("passed", simultaneous_overlapping_backups), ("passed", migration_abort_retry),
        ("passed", ambiguous_legacy_edits), ("passed", upgrade_v1),
        ("passed", same_form_and_peer_updates),
    ]
    failures = 0
    revision = subprocess.check_output(
        ["git", "-C", str(args.repo), "rev-parse", args.revision], text=True).strip()
    with sync_playwright() as playwright, serve(args.repo, revision, args.working_tree) as origin:
        engine = getattr(playwright, args.browser)
        browser = engine.launch(executable_path=args.browser_binary) if args.browser == "chromium" else engine.launch()
        print(json.dumps({"commit": revision, "working_tree": args.working_tree, "browser": args.browser, "version": browser.version}), flush=True)
        for classification, scenario in scenarios:
            if args.browser != "chromium" and scenario == site_data_deletion:
                print(json.dumps({"result": "skipped", "probe": scenario.__name__, "reason": "Uses Chromium CDP"}), flush=True)
                continue
            context = launch_context(browser, origin)
            context.set_default_timeout(12000)
            try:
                evidence = scenario(context, origin)
                print(json.dumps({"result": classification, "probe": scenario.__name__, **evidence}), flush=True)
            except Exception as error:
                failures += 1
                print(json.dumps({"result": "failed", "probe": scenario.__name__, "error": repr(error)}), flush=True)
                traceback.print_exc()
            finally:
                context.close()
        browser.close()
    raise SystemExit(bool(failures))


if __name__ == "__main__":
    main()
