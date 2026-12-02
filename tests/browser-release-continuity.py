"""Verify exact Revision 2 and coaching recovery against the isolated SQL/HTTP fixture."""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path

from playwright.sync_api import sync_playwright


def load(name):
    path = Path(__file__).with_name(name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cloud = load("browser-cloud")
coach = load("browser-coaching")
NOW = datetime(2026, 12, 2, 15, tzinfo=timezone.utc)
REVIEW = "review-2026-11-23"
SCHEDULE = "schedule-2026-11-30"
EFFECTIVE = "2026-11-30"


def put(page, raw, selector):
    page.locator(selector).set_input_files({
        "name": "synthetic.json", "mimeType": "application/json", "buffer": raw
    })


def restore(page, raw, expected="Backup restored"):
    cloud.nav(page, "settings")
    put(page, raw, 'input[onchange="ThorLocal.restore(event)"]')
    cloud.browser_helpers.status(page, expected)


def device(browser, origin):
    context = cloud.configure(browser.new_context(timezone_id="America/New_York", accept_downloads=True))
    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    page = context.new_page()
    page.clock.set_fixed_time(NOW)
    return context, cloud.open_phase(page, origin)


def enable(page):
    cloud.nav(page, "settings")
    page.get_by_role("button", name="Enable coaching cloud backup").click()
    page.get_by_text("Coaching cloud backup is enabled.").wait_for()
    cloud.upload_confirmed(page)


def confirm_sync(page):
    cloud.sync_now(page)
    cloud.upload_confirmed(page)


def approve(page, raw):
    cloud.nav(page, "coach")
    put(page, raw, 'input[onchange="ThorCoach.importProposal(event)"]')
    page.get_by_role("heading", name="Preview prescription").wait_for()
    page.get_by_role("button", name="Approve prescription").click()
    coach.coaching_status(page, "Prescription approved")


def ledger(page):
    return {record["id"]: record for record in cloud.snapshot(page).get("coaching", [])}


def training(page):
    return page.evaluate("ThorCoach.training('2026-11-30')?.prescriptionId ?? null")


def workout_content(records):
    result = {}
    for workout in records["sessions"]:
        content = {key: value for key, value in workout.items() if key not in ("revision", "updatedAt")}
        content["rows"] = sorted(content["rows"], key=lambda row: (row["group"], row["set"]))
        result[workout["id"]] = content
    return result


def exported_backup(page):
    cloud.nav(page, "settings")
    with page.expect_download() as download:
        page.get_by_role("button", name="Export JSON backup", exact=True).click()
    return download.value.path().read_bytes()


def test(proposal_path, backup_path):
    raw = proposal_path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == "2c4a2254498681b9278a58b7d94a58ca6ed48ae9b42cf455adfb265fce0c0dd2"
    exact = json.loads(raw)
    proposal_id = exact["proposalId"]
    backup = backup_path.read_bytes()
    with cloud.fixture() as origin, sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=cloud.CHROMIUM)
        _, a = device(browser, origin)
        b_context, b = device(browser, origin)
        restore(a, backup)
        baseline = cloud.snapshot(a)
        cloud.log_in(a, claim=True)
        cloud.upload_confirmed(a)
        cloud.log_in(b)
        cloud.upload_confirmed(b)
        assert not ledger(b)
        enable(a)
        assert not ledger(b)
        enable(b)
        assert ledger(a) == ledger(b) and ledger(b)[REVIEW]["state"] == "pending"
        assert cloud.snapshot(b)["entries"] == baseline["entries"]
        assert workout_content(cloud.snapshot(b)) == workout_content(baseline)
        print("PASS Opt-in is device-specific. A previously linked profile uploads its existing coaching state and a fresh device recovers the pending review, profile, workouts and all entries.", flush=True)

        _, other = device(browser, origin)
        cloud.log_in(other, account="b")
        cloud.upload_confirmed(other)
        enable(other)
        assert not ledger(other) and not cloud.snapshot(other)["sessions"]

        b_context.set_offline(True)
        variant = {**exact, "proposalId": "bdf833de-281f-459e-9f25-32a4dea3cec2",
                   "summary": "Synthetic concurrent approval for release QA."}
        approve(b, json.dumps(variant).encode())
        assert training(b) == variant["proposalId"]
        approve(a, raw)
        cloud.nav(a, "workouts")
        cloud.date(a, EFFECTIVE)
        cloud.seed_set(a, 225)
        confirm_sync(a)
        assert ledger(a)[proposal_id]["proposal"] == exact and training(a) == proposal_id
        b_context.set_offline(False)
        cloud.sync_now(b)
        cloud.cloud_status(b, "1 cloud conflicts")
        assert training(b) == variant["proposalId"]
        cloud.nav(b, "coach")
        b.locator("summary").filter(has_text="Confirmed ").click()
        coach.fill_form(b, 'form[onsubmit="ThorCoach.saveProfile(event)"]',
                        {"preferences": "Synthetic profile update while a week conflict is held."})
        coach.coaching_status(b, "Coaching profile confirmed")
        cloud.sync_now(b)
        cloud.cloud_status(b, "0 pending uploads.")
        cloud.cloud_status(b, "1 cloud conflicts")
        confirm_sync(a)
        assert ledger(a)["profile"]["value"]["preferences"] == "Synthetic profile update while a week conflict is held."
        cloud.nav(b, "settings")
        b.get_by_text("Review coaching conflict (revision)", exact=True).click()
        b.get_by_role("button", name="Use cloud version").click()
        cloud.upload_confirmed(b)
        assert ledger(b)[variant["proposalId"]]["proposal"] == variant
        assert ledger(b)[proposal_id]["proposal"] == exact and training(b) == proposal_id
        confirm_sync(a)
        assert ledger(a) == ledger(b) and ledger(a)[SCHEDULE]["proposalId"] == proposal_id
        print("PASS Competing offline approvals hold one week while a profile update syncs. The reviewed schedule and both decisions replicate, including exact Revision 2.", flush=True)

        exported = exported_backup(a)
        original = cloud.snapshot(b)
        backup_records = json.loads(exported)["records"]
        assert workout_content(backup_records) == workout_content(original)
        assert backup_records["sessions"] != original["sessions"]
        restore(b, exported)
        assert cloud.snapshot(b) == original
        altered = json.loads(exported)
        workout = next(item for item in altered["records"]["sessions"] if item["date"] == EFFECTIVE)
        workout["rows"][0]["w"] += 1
        restore(b, json.dumps(altered).encode(), "ID with different saved data")
        assert cloud.snapshot(b) == original
        print("PASS A full backup restores idempotently into a cloud-hydrated profile despite differing workout revisions. Divergent actual weights still fail atomically.", flush=True)

        def erase_and_open(page):
            b_context.new_cdp_session(page).send("Storage.clearDataForOrigin", {"origin": origin, "storageTypes": "all"})
            page.close()
            opened = b_context.new_page()
            opened.clock.set_fixed_time(NOW)
            return cloud.open_phase(opened, origin)

        b = erase_and_open(b)
        assert not ledger(b) and not cloud.snapshot(b)["sessions"]
        restore(b, exported)
        assert ledger(b) == ledger(a) and workout_content(cloud.snapshot(b)) == workout_content(original)
        assert cloud.snapshot(b)["entries"] == original["entries"]
        b = erase_and_open(b)
        assert not ledger(b) and not cloud.snapshot(b)["sessions"]
        cloud.log_in(b)
        cloud.upload_confirmed(b)
        enable(b)
        assert ledger(b) == ledger(a) and training(b) == proposal_id
        assert workout_content(cloud.snapshot(b)) == workout_content(original)
        assert cloud.snapshot(b)["entries"] == original["entries"]
        print("PASS After clearing browser data, both JSON and cloud recovery restore the profile, active schedule, decisions, nutrition, physique entries and exact historical sets.", flush=True)

        cloud.nav(a, "coach")
        active_card = a.locator("details").filter(has=a.get_by_role("button", name="Roll back prescription", include_hidden=True))
        active_card.locator("summary").click()
        active_card.get_by_label("Rollback reason").fill("Synthetic release continuity test")
        active_card.get_by_role("button", name="Roll back prescription").click()
        coach.coaching_status(a, "Prescription rolled back")
        confirm_sync(a)
        confirm_sync(b)
        assert training(b) is None and ledger(a) == ledger(b)
        assert ledger(b)[proposal_id]["state"] == "rolled-back"
        assert workout_content(cloud.snapshot(b)) == workout_content(original)
        print("PASS Rollback on one device clears the effective schedule on the other and preserves both proposals and all workout snapshots.", flush=True)
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("proposal", type=Path)
    parser.add_argument("backup", type=Path)
    args = parser.parse_args()
    test(args.proposal, args.backup)
