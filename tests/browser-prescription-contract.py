"""Verify an exact return-trip prescription against its saved synthetic review."""
import argparse
import hashlib
import importlib.util
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import subprocess

from jsonschema import Draft202012Validator, FormatChecker
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("coaching_tests", Path(__file__).with_name("browser-coaching.py"))
test = importlib.util.module_from_spec(spec)
spec.loader.exec_module(test)


def put_file(page, name, raw, selector):
    page.locator(selector).set_input_files({"name": name, "mimeType": "application/json", "buffer": raw})


def validate(path, backup_path):
    raw = path.read_bytes()
    proposal = json.loads(raw)
    backup = json.loads(backup_path.read_bytes())
    ticket = next(item for item in backup["records"]["coaching"] if item.get("state") == "pending")
    assert ticket["basis"] == proposal["basedOn"] and ticket["targetPeriod"] == proposal["period"]
    contract = json.loads((ROOT / "coaching/prescription-proposal-v1.schema.json").read_bytes())
    Draft202012Validator.check_schema(contract)
    schema = Draft202012Validator(contract, format_checker=FormatChecker())
    schema.validate(proposal)
    targets = [s for session in proposal["sessions"] for ex in session["exercises"] for s in ex["sets"]]
    references = [i for d in proposal["decisions"] for i in d["evidenceIds"]]
    assert set(references) <= set(ticket["evidence"])
    print("PASS exact SHA-256", hashlib.sha256(raw).hexdigest(),
          f"| matching basis and period | {len(targets)} sets ({sum(s['load'] is None for s in targets)} null loads)",
          f"| {len(proposal['decisions'])} decisions | {len(references)} resolved evidence references", flush=True)

    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    with sync_playwright() as pw, test.helpers.serve(ROOT, revision, True) as origin:
        browser = pw.chromium.launch(executable_path=os.environ.get("THOR_CHROMIUM", "/usr/bin/chromium"))
        context = browser.new_context(timezone_id="America/New_York", accept_downloads=True)
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        page = context.new_page()
        approvals = []
        consent = False

        def dialog(dialog):
            if dialog.message.startswith("Apply this prescription"):
                approvals.append(consent)
                (dialog.accept if consent else dialog.dismiss)()
            else:
                dialog.accept()

        page.on("dialog", dialog)
        page.clock.set_fixed_time(datetime(2026, 12, 2, 15, tzinfo=timezone.utc))
        test.helpers.open_app(page, origin)
        test.nav(page, "settings")
        put_file(page, backup_path.name, backup_path.read_bytes(), 'input[onchange="ThorLocal.restore(event)"]')
        test.status(page, "Backup restored")
        previous = test.snapshot(page)

        selector = 'input[onchange="ThorCoach.importProposal(event)"]'
        test.nav(page, "coach")
        put_file(page, path.name, raw, selector)
        page.get_by_role("heading", name="Preview prescription").wait_for()
        panel = page.locator("section").filter(has=page.get_by_role("heading", name="Preview prescription"))
        preview = panel.text_content()
        assert proposal["summary"] in preview and proposal["cardio"]["guidance"] in preview
        assert proposal["nutrition"]["guidance"] in preview
        labels = {"sessionsPerWeek": "Sessions per week", "minutesPerSession": "Minutes per session",
                  "energyKcal": "Energy (kcal)", "proteinG": "Protein (g)",
                  "carbohydrateG": "Carbohydrate (g)", "fatG": "Fat (g)"}
        for recommendation in (proposal["cardio"], proposal["nutrition"]):
            for key, value in recommendation.items():
                if key in labels:
                    assert f"{labels[key]} · {value if value is not None else 'unspecified'}" in preview
        assert panel.get_by_role("heading", name="Existing", include_hidden=True).count() == 7
        assert panel.get_by_role("heading", name="Proposed", include_hidden=True).count() == 7
        assert all(d["rationale"] in preview for d in proposal["decisions"])
        for session in proposal["sessions"]:
            assert session["label"] in preview and session["rationale"] in preview
        # Each planned set and each load-convention note is rendered in its own day.
        for session in proposal["sessions"]:
            details = panel.locator("details").filter(has=page.locator("summary").get_by_text(session["date"], exact=True))
            assert details.count() == 1
            content = details.text_content()
            for exercise in session["exercises"]:
                if exercise["progressionTarget"]:
                    assert exercise["progressionTarget"] in content
                for row in exercise["sets"]:
                    label = page.evaluate("row => ThorCoach.targetLabel(row)", row)
                    assert label in content
        assert test.snapshot(page) == previous
        page.get_by_role("button", name="Approve prescription").click()
        assert approvals == [False] and test.snapshot(page) == previous
        consent = True
        page.get_by_role("button", name="Approve prescription").click()
        test.coaching_status(page, "Prescription approved")
        approved = test.snapshot(page)
        record = next(row for row in approved["coaching"] if row["id"] == proposal["proposalId"])
        assert record["proposal"] == proposal and approvals == [False, True]
        assert approved["sessions"] == previous["sessions"] and approved["entries"] == previous["entries"]
        print("PASS exact preview values, Cancel preserved state, explicit synthetic confirmation approved original decisions", flush=True)

        for session in proposal["sessions"]:
            active = page.evaluate("day => ThorCoach.training(day)", session["date"])
            assert active["prescriptionId"] == proposal["proposalId"] and active["name"] == session["label"]
            assert [group["targets"] for group in active["plan"]] == [ex["sets"] for ex in session["exercises"]]
        for when in ("2026-12-05", "2026-12-06"):
            assert not page.evaluate("day => ThorCoach.training(day).plan.length", when)
        put_file(page, path.name, raw, selector)
        test.coaching_status(page, "already been recorded")
        assert test.snapshot(page) == approved
        print("PASS dated activation for all five sessions, weekend without lifting, and exact approved duplicate rejection", flush=True)

        test.nav(page, "workouts")
        test.date(page, proposal["period"]["startDate"])
        assert test.row(page).get_by_label("Weight pounds").input_value() == ""
        planned = proposal["sessions"][0]["exercises"][0]["sets"][0]
        test.seed_set(page, planned["load"]["value"])
        logged = test.exact_workout(page, proposal["period"]["startDate"])
        assert logged["prescriptionId"] == proposal["proposalId"]

        def subsequent(expected, is_first):
            test.nav(page, "coach")
            page.get_by_label("Week starting").fill(proposal["period"]["startDate"])
            page.get_by_label("Acknowledge missing records").check()
            button = "Complete week and export" if is_first else "Refresh coaching export"
            with page.expect_download() as event:
                page.get_by_role("button", name=button).click()
            packet = json.loads(event.value.path().read_bytes())
            test.schema("coaching-exchange-v1", packet)
            decision = next(d for d in packet["coachingHistory"] if d["id"] == proposal["proposalId"])
            assert decision["proposal"] == proposal and decision["state"] == expected
            assert logged["id"] in decision["outcomeWorkoutIds"]
            test.coaching_status(page, "Review pending")

        page.clock.set_fixed_time(datetime(2026, 12, 8, 15, tzinfo=timezone.utc))
        subsequent("approved", True)
        page.get_by_text("2026-11-30 · approved · v1", exact=True).click()
        page.get_by_label("Rollback reason").fill("Synthetic return-trip validation")
        page.get_by_role("button", name="Roll back prescription").click()
        test.coaching_status(page, "Prescription rolled back")
        assert page.evaluate("ThorCoach.training('2026-11-30')") is None
        assert test.exact_workout(page, "2026-11-30") == logged
        assert {x["id"]: x for x in previous["sessions"]} == {
            x["id"]: x for x in test.snapshot(page)["sessions"] if x["id"] != logged["id"]}
        subsequent("rolled-back", False)
        print("PASS historical snapshots preserved, approved and rolled-back exports contain original proposal and linked outcome", flush=True)
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("proposal", type=Path)
    parser.add_argument("backup", type=Path)
    args = parser.parse_args()
    validate(args.proposal, args.backup)
