"""Exercise the browser against the loopback PostgreSQL fixture with synthetic users."""
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.request

from playwright.sync_api import sync_playwright


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("hardening", HERE / "browser-hardening.py")
browser_helpers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(browser_helpers)
nav, date, row, snapshot = browser_helpers.nav, browser_helpers.date, browser_helpers.row, browser_helpers.snapshot
CHROMIUM = os.environ.get("THOR_CHROMIUM", "/usr/bin/chromium")
D1, D2, D3 = "2026-11-24", "2026-11-25", "2026-11-26"

def settled(page):
    browser_helpers.status(page, "Saved on this device")


def seed_set(page, weight):
    row(page).get_by_label("Weight pounds").fill(str(weight))
    row(page).get_by_label("Repetitions").fill("8")
    row(page).get_by_label("Reps in reserve").fill("2")
    row(page).get_by_label("Completed").check()
    settled(page)


@contextmanager
def fixture():
    node = subprocess.Popen(["node", str(HERE / "cloud-fixture.mjs"), "--serve"],
                            stdout=subprocess.PIPE, text=True)
    try:
        origin = node.stdout.readline().strip()
        assert origin.startswith("http://127.0.0.1:"), origin
        yield origin
    finally:
        node.terminate()
        try:
            node.wait(timeout=8)
        except subprocess.TimeoutExpired:
            node.kill()
            node.wait()


def control(origin, action):
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
        origin + "/fixture/" + action, timeout=8
    ) as reply:
        return json.load(reply)


def configure(context):
    context.set_default_timeout(15000)
    context.on("page", lambda page: page.on("dialog", lambda dialog: dialog.accept()))
    for page in context.pages:
        page.on("dialog", lambda dialog: dialog.accept())
    return context


def open_phase(page, origin):
    page.goto(origin + "/phase1.html")
    page.locator("#nav button").first.wait_for()
    return page


def log_in(page, account="a", claim=False):
    if page.locator("#nav button").count():
        nav(page, "settings")
    form = page.locator('form[onsubmit="ThorCloud.signIn(event)"]')
    form.get_by_label("Email").fill(account + "@example.invalid")
    form.get_by_label("Password").fill("synthetic-password")
    if claim:
        form.get_by_role("checkbox").check()
    form.get_by_role("button", name="Sign in").click()


def cloud_status(page, fragment, timeout=24000):
    try:
        page.wait_for_function("(text) => document.querySelector('#cloud-summary')?.textContent.includes(text)",
                               arg=fragment, timeout=timeout)
    except Exception as error:
        raise AssertionError(page.locator("#cloud-summary").inner_text()) from error


def sync_now(page):
    nav(page, "settings")
    page.get_by_role("button", name="Sync now").click()


def upload_confirmed(page):
    cloud_status(page, "Cloud backup confirmed")


def tracked(page, when, scope="thor-phase1-v1"):
    records = page.evaluate("async scope => (await (await ThorStorage.open(scope)).snapshot()).records", scope)
    return next(record for record in records["sessions"] if record["date"] == when)

def first_planned_set(page, when):
    return next(item for item in tracked(page, when)["rows"] if item["group"] == 0 and item["set"] == 1)


def put_form(page, selector, values):
    page.evaluate("""([selector, values]) => {
      const form = document.querySelector(selector);
      for (const [name, value] of Object.entries(values)) form.elements[name].value = value;
      form.requestSubmit();
    }""", [selector, values])
    settled(page)


def durable_pending(page):
    return page.evaluate("""async () => {
      const cloud = (await ThorStorage.open('thor-phase1-v1')).cloud;
      return cloud.status((await cloud.binding()).owner);
    }""")


def main():
    with fixture() as origin, tempfile.TemporaryDirectory(prefix="thor-cloud-browser-") as profile, sync_playwright() as pw:
        launch = lambda: configure(pw.chromium.launch_persistent_context(profile, executable_path=CHROMIUM))
        persistent = launch()
        a = open_phase(persistent.pages[0], origin)
        nav(a, "workouts")
        date(a, D1)
        seed_set(a, 80)
        a.locator(".item").first.get_by_text("Set effort and skips").click()
        rpe = a.get_by_label("Set 1 RPE", exact=True).first
        rpe.fill("8.5")
        rpe.blur()
        settled(a)
        a.get_by_label("Skip set 2", exact=True).first.check()
        settled(a)
        first = tracked(a, D1)
        nav(a, "nutrition")
        put_form(a, 'form[onsubmit="meal(event)"]', {"date": D1, "name": "Synthetic meal", "cal": 500, "p": 20, "c": 50, "f": 12})
        nav(a, "checkin")
        put_form(a, 'form[onsubmit="saveCheckin(event)"]', {"date": D1, "weight": 180, "waist": 34, "notes": "Synthetic check-in"})
        a.goto(origin + "/index.html")
        a.locator("#nav button").first.wait_for()
        nav(a, "workouts")
        date(a, D1)
        seed_set(a, 70)
        open_phase(a, origin)

        log_in(a)
        cloud_status(a, "Confirm that both programs")
        assert not control(origin, "records")["records"]
        log_in(a, claim=True)
        upload_confirmed(a)
        assert {record["type"] for record in control(origin, "records")["records"]} == {"workout", "entry", "set"}
        assert {record["type"] for record in control(origin, "records?scope=thor-app-v1")["records"]} == {"workout", "set"}
        a.wait_for_function("navigator.serviceWorker.controller !== null")
        print("PASS Browser explicit account linkage, both programs and initial SQL upload", flush=True)

        persistent.set_offline(True)
        a.reload(wait_until="domcontentloaded")
        a.locator("#nav button").first.wait_for()
        nav(a, "workouts")
        date(a, D2)
        seed_set(a, 90)
        offline_record = tracked(a, D2)
        assert durable_pending(a)["pending"] == 2
        persistent.close()
        persistent = launch()
        persistent.set_offline(True)
        a = open_phase(persistent.pages[0], origin)
        assert tracked(a, D2)["id"] == offline_record["id"]
        assert durable_pending(a)["pending"] == 2
        cloud_status(a, "Offline")
        print("PASS Browser cold offline reload and restart preserve workouts, IDs and pending outbox", flush=True)

        control(origin, "arm")
        persistent.set_offline(False)
        cloud_status(a, "Cloud backup pending")
        dropped = control(origin, "state")["dropped"]
        assert dropped and dropped[0]["status"] == "applied"
        assert durable_pending(a)["pending"] >= 1
        persistent.close()
        control(origin, "release")
        persistent = launch()
        a = open_phase(persistent.pages[0], origin)
        upload_confirmed(a)
        state = control(origin, "records")
        assert state["pushed"].count(dropped[0]["opId"]) >= 2
        match = [record for record in state["records"] if record["id"] == offline_record["id"]]
        assert len(match) == 1 and match[0]["revision"] == 1
        assert durable_pending(a)["pending"] == 0
        control(origin, "reject-token")
        sync_now(a)
        a.wait_for_function("document.querySelector('#cloud-summary').textContent.includes('Cloud backup confirmed')")
        assert control(origin, "state")["refreshes"] >= 1
        print("PASS Browser reconnect, lost ACK replay after restart, single revision and refresh-token retry", flush=True)

        other_browser = pw.chromium.launch(executable_path=CHROMIUM)
        device = configure(other_browser.new_context())
        b = open_phase(device.new_page(), origin)
        log_in(b)
        upload_confirmed(b)
        restored = tracked(b, D1)
        assert restored["id"] == first["id"] and restored["plan"] == first["plan"]
        assert sorted(restored["rows"], key=lambda row: row["set"]) == sorted(first["rows"], key=lambda row: row["set"])
        assert any(row.get("rpe") == 8.5 for row in restored["rows"])
        assert any(row.get("skipped") is True for row in restored["rows"])
        assert {entry["collection"] for entry in snapshot(b)["entries"]} == {"meals", "checkins"}
        assert tracked(b, D2)["rows"][0]["id"] == offline_record["rows"][0]["id"]
        print("PASS Browser new device recovers workout plans, set IDs, nutrition and check-ins", flush=True)

        persistent.set_offline(True)
        for page in (a, b):
            nav(page, "workouts")
            date(page, D1)
        row(a).get_by_label("Weight pounds").fill("100")
        settled(a)
        row(b).get_by_label("Weight pounds").fill("105")
        settled(b)
        sync_now(b)
        upload_confirmed(b)
        persistent.set_offline(False)
        nav(a, "settings")
        cloud_status(a, "cloud conflicts need review")
        assert first_planned_set(a, D1)["w"] == 100
        assert next(value for value in durable_pending(a)["conflicts"] if value["type"] == "set")["cloud"]["w"] == 105
        a.get_by_text("Review set conflict", exact=False).click()
        a.get_by_role("button", name="Use cloud version").click()
        upload_confirmed(a)
        assert first_planned_set(a, D1)["w"] == 105
        held = a.evaluate("async () => (await ThorStorage.open('thor-phase1-v1')).pendingConflicts()")
        assert any(item["details"]["record"]["w"] == 100 for item in held)

        persistent.set_offline(True)
        for page in (a, b):
            nav(page, "workouts")
            date(page, D1)
        row(a).get_by_label("Weight pounds").fill("110")
        settled(a)
        row(b).get_by_label("Weight pounds").fill("115")
        settled(b)
        sync_now(b)
        upload_confirmed(b)
        persistent.set_offline(False)
        nav(a, "settings")
        cloud_status(a, "cloud conflicts need review")
        a.get_by_text("Review set conflict", exact=False).click()
        a.get_by_role("button", name="Upload reviewed device version").click()
        upload_confirmed(a)
        sync_now(b)
        upload_confirmed(b)
        assert first_planned_set(b, D1)["w"] == 110
        held = a.evaluate("async () => (await ThorStorage.open('thor-phase1-v1')).pendingConflicts()")
        assert any(item["details"]["record"]["w"] == 115 for item in held)
        print("PASS Browser divergent sets support both reviewed choices and keep superseded values", flush=True)

        persistent.set_offline(True)
        for page in (a, b):
            nav(page, "workouts")
            date(page, D3)
        seed_set(a, 120)
        seed_set(b, 125)
        sync_now(b)
        upload_confirmed(b)
        persistent.set_offline(False)
        nav(a, "settings")
        cloud_status(a, "cloud conflicts need review")
        a.get_by_text("Review workout conflict (slot)", exact=True).click()
        a.get_by_role("button", name="Keep as a separate workout").click()
        upload_confirmed(a)
        same_day = [session for session in snapshot(a)["sessions"] if session["date"] == D3]
        assert len(same_day) == 2 and sum("slot" in session for session in same_day) == 1
        assert sorted(session["rows"][0]["w"] for session in same_day) == [120, 125]
        print("PASS Browser same-slot conflict blocks silent duplication and explicit separation keeps both sessions", flush=True)

        peer = open_phase(persistent.new_page(), origin)
        nav(a, "settings")
        a.get_by_role("button", name="Lock and sign out").click()
        a.get_by_role("heading", name="Records locked on this device").wait_for()
        peer.get_by_role("heading", name="Records locked on this device").wait_for()
        assert a.locator("#nav button").count() == 0
        assert a.evaluate("""async () => {
          try { await (await ThorStorage.open('thor-phase1-v1')).snapshot(); return false; }
          catch (error) { return error.message.includes('unlock'); }
        }""")
        log_in(a, "b")
        cloud_status(a, "different account")
        assert a.get_by_role("heading", name="Records locked on this device").is_visible()
        isolated = configure(other_browser.new_context())
        stranger = open_phase(isolated.new_page(), origin)
        log_in(stranger, "b")
        upload_confirmed(stranger)
        assert not snapshot(stranger)["sessions"]
        print("PASS Browser sign-out locks local views; another account cannot read the linked cache or cloud", flush=True)

        cdp = device.new_cdp_session(b)
        b.goto("about:blank")
        cdp.send("Storage.clearDataForOrigin", {"origin": origin, "storageTypes": "all"})
        open_phase(b, origin)
        assert not snapshot(b)["sessions"]
        log_in(b)
        upload_confirmed(b)
        assert first_planned_set(b, D1)["w"] == 110
        assert len(snapshot(b)["sessions"]) == 4
        assert {entry["collection"] for entry in snapshot(b)["entries"]} == {"meals", "checkins"}
        control(origin, "disable-cloud")
        b.evaluate("""async () => {
          for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
          for (const name of await caches.keys()) await caches.delete(name);
        }""")
        open_phase(b, origin)
        cloud_status(b, "Cloud backup is unavailable on this deployment")
        nav(b, "settings")
        assert b.get_by_role("button", name="Sync now").count() == 0
        b.get_by_role("button", name="Lock and sign out").click()
        b.get_by_role("heading", name="Records locked on this device").wait_for()
        print("PASS Browser origin-data recovery from SQL and local lock with cloud configuration removed", flush=True)
        isolated.close()
        device.close()
        other_browser.close()
        persistent.close()


if __name__ == "__main__":
    main()
