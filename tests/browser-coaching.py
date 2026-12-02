"""Synthetic weekly coaching flow served on loopback. No ChatGPT or Supabase calls."""
import copy
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import subprocess

from jsonschema import Draft202012Validator, FormatChecker
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
spec = importlib.util.spec_from_file_location("hardening", HERE / "browser-hardening.py")
helpers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helpers)
nav, date, row, snapshot, seed_set, settled, status = (
    helpers.nav, helpers.date, helpers.row, helpers.snapshot, helpers.seed_set, helpers.settled, helpers.status
)
FIRST = datetime(2026, 12, 1, 15, tzinfo=timezone.utc)
NEXT = datetime(2026, 12, 8, 15, tzinfo=timezone.utc)


def out(name, document):
    folder = os.getenv("THOR_COACH_ARTIFACTS")
    if folder:
        Path(folder, name).write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")


def schema(name, document):
    contract = json.loads((ROOT / f"coaching/{name}.schema.json").read_text())
    Draft202012Validator.check_schema(contract)
    Draft202012Validator(contract, format_checker=FormatChecker()).validate(document)


def assert_agreement(page, proposal, schema, ticket, catalog):
    both, empty, rpe_only, neither, extra = (copy.deepcopy(proposal) for _ in range(5))
    both["sessions"][0]["exercises"][0]["sets"][0]["targetRpe"] = 8
    empty["sessions"][0]["exercises"] = []
    rpe_only["sessions"][0]["exercises"][0]["sets"][0].update(targetRpe=8, targetRir=None)
    neither["sessions"][0]["exercises"][0]["sets"][0]["targetRir"] = None
    extra["sessions"][0]["exercises"][0]["sets"][0]["unexpected"] = True

    for label, document, expected in [
        ("RIR with recovery guidance", proposal, [True, True]),
        ("RPE only", rpe_only, [True, True]),
        ("Neither effort target", neither, [True, True]),
        ("Both effort targets", both, [False, False]),
        ("Explicit empty session", empty, [False, False]),
        ("Unknown set field", extra, [False, True]),
    ]:
        published = schema.is_valid(document)
        browser_schema, semantic = page.evaluate("""async ([document, ticket, catalog]) => {
            const [, schema] = await ThorCoachingData.contracts();
            const fits = action => { try { action(); return true; } catch { return false; } };
            return [fits(() => ThorCoachingData.validate(document, schema)),
                    fits(() => ThorCoachingData.validateProposal(document, ticket, catalog, date()))];
        }""", [document, ticket, catalog])
        assert [published, semantic] == expected and browser_schema == published, label
        print(f"PASS contract {label}: schema={published}, browser schema={browser_schema}, semantic={semantic}", flush=True)


def exact_workout(page, when):
    return next(item for item in snapshot(page)["sessions"] if item["date"] == when)


def coaching_status(page, words):
    page.wait_for_function("words => document.querySelector('#coaching-status').textContent.includes(words)", arg=words)


def fill_form(page, selector, values):
    page.evaluate("""([selector, values]) => {
      const form = document.querySelector(selector);
      for (const [name, value] of Object.entries(values)) form.elements[name].value = value;
      form.requestSubmit();
    }""", [selector, values])


def file_input(page, doc, selector='input[onchange="ThorCoach.importProposal(event)"]'):
    page.locator(selector).set_input_files({
        "name": "synthetic.json", "mimeType": "application/json", "buffer": json.dumps(doc).encode()
    })


def export(page, notes=False):
    ack = page.get_by_label("Acknowledge missing records")
    if ack.count():
        ack.check()
        page.get_by_label("Context for gaps (optional)").fill("Synthetic review acknowledges incomplete sessions.")
    if notes:
        page.get_by_label("Include meal names, symptoms, exercise tolerance and free-text log notes").check()
    with page.expect_download() as downloaded:
        page.get_by_role("button", name="Complete week and export").click()
    return json.loads(downloaded.value.path().read_text())


def proposal_for(packet, exercise, outcome_id):
    return {
        "format": "project-thor-prescription-proposal", "schemaVersion": "1.0.0",
        "proposalId": "3fca1300-c15e-4e7a-8011-0ccde21e431d",
        "basedOn": {key: packet[key] for key in ("packetId", "subjectRef", "dataAsOf", "catalogRevision", "appliedPrescription")},
        "period": packet["targetPeriod"], "summary": "Synthetic example authored for the review fixture.",
        "sessions": [
            {"ref": "upper-monday", "date": packet["targetPeriod"]["startDate"],
             "label": "Reviewed bench session", "rationale": "Use a comparable repetition target and record tolerance at the proposed load.",
             "exercises": [{"exerciseId": exercise, "sets": [{
                 "ordinal": 1, "kind": "working", "reps": {"min": 6, "max": 8, "counting": "total"},
                 "load": {"value": 85, "unit": "lb", "convention": "total"},
                 "targetRpe": None, "targetRir": 2, "restSeconds": 120
             }], "progressionTarget": "Compare completed sets at the same load before the next review."}]}
        ],
        "cardio": {"sessionsPerWeek": 2, "minutesPerSession": 20, "guidance": "Use the previously tolerated pace."},
        "nutrition": {"energyKcal": None, "proteinG": 170, "carbohydrateG": None, "fatG": None,
                      "guidance": "Review log coverage first."},
        "decisions": [{"exerciseId": exercise, "action": "INCREASE", "replacementExerciseId": None,
                       "rationale": "The synthetic set reached 8 reps at 2 RIR. Trial a small increase and review tolerance.",
                       "evidenceIds": [outcome_id]}]
    }


def test():
    revision = subprocess.check_output(["git", "-C", str(ROOT), "rev-parse", "HEAD"], text=True).strip()
    with sync_playwright() as playwright, helpers.serve(ROOT, revision, True) as origin:
        browser = playwright.chromium.launch(executable_path=os.environ.get("THOR_CHROMIUM", "/usr/bin/chromium"))
        context = helpers.launch_context(browser, origin)
        context.set_default_timeout(18000)
        page = context.new_page()
        page.set_viewport_size({"width": 390, "height": 844})
        page.clock.set_fixed_time(FIRST)
        helpers.open_app(page, origin)
        nav(page, "workouts")
        date(page, "2026-11-23")
        seed_set(page, 80)
        page.locator(".item").first.get_by_text("Set effort and skips").click()
        page.get_by_label("Set 1 RPE", exact=True).first.fill("8")
        page.get_by_label("Set 1 RPE", exact=True).first.blur()
        settled(page)
        page.get_by_label("Skip set 2", exact=True).first.check()
        settled(page)
        before = exact_workout(page, "2026-11-23")

        for tab, handler, values in [
            ("nutrition", "meal", {"date":"2026-11-24","name":"Synthetic meal","cal":500,"p":20,"c":50,"f":10}),
            ("measure", "bodylog", {"date":"2026-11-24","weight":183,"waist":34.5,"steps":6200,"sleep":7.5}),
            ("cardio", "walk", {"date":"2026-11-24","minutes":20,"sleep":7,"recovery":3,"steps":3200}),
        ]:
            nav(page, tab)
            fill_form(page, f'form[onsubmit="{handler}(event)"]', values)
            settled(page)

        nav(page, "coach")
        assert page.get_by_text("No coaching check-in recorded in this week.").is_visible()
        page.locator('form[onsubmit="ThorCoach.complete(event)"]').evaluate(
            "form => form.dispatchEvent(new Event('submit', {bubbles:true,cancelable:true}))")
        coaching_status(page, "acknowledge the gaps")
        assert not snapshot(page).get("coaching")
        nav(page, "checkin")
        fill_form(page, 'form[onsubmit="saveCheckin(event)"]', {"date":"2026-11-26","weight":183,"waist":34.5,
                    "symptoms":"Synthetic tightness","tolerance":"Typical warmup tolerated","notes":"Synthetic note"})
        settled(page)
        nav(page, "coach")
        page.get_by_text("Confirm baseline and objectives").click()
        fill_form(page, 'form[onsubmit="ThorCoach.saveProfile(event)"]',
                  {"weightLb":184,"waistIn":35,"objectives":"Establish consistent baseline performance.",
                   "restrictions":"Only the listed equipment.","preferences":"Shorter sessions."})
        coaching_status(page, "Coaching profile confirmed.")
        redacted = export(page)
        assert redacted["checkins"][0]["symptoms"] is None and redacted["nutrition"][0]["food"] is None
        assert redacted["coverage"]["acknowledgment"]
        coaching_status(page, "Review pending")
        assert snapshot(page)["coaching"][-1]["state"] == "pending" or any(
            item.get("state") == "pending" for item in snapshot(page)["coaching"])
        # Refreshing the packet issues a new review basis. The old file remains readable.
        page.get_by_label("Acknowledge missing records").check()
        page.get_by_label("Include meal names, symptoms, exercise tolerance and free-text log notes").check()
        with page.expect_download() as downloaded:
            page.get_by_role("button", name="Refresh coaching export").click()
        packet = json.loads(downloaded.value.path().read_text())
        schema("coaching-exchange-v1", packet)
        assert packet["profile"]["weightLb"] == 184
        assert packet["checkins"][0]["symptoms"] == "Synthetic tightness"
        assert packet["measurements"][0]["steps"] == 6200
        assert packet["cardio"][0]["minutes"] == 20 and packet["cardio"][0]["steps"] == 3200
        assert packet["workouts"][0]["exercises"][0]["sets"][0]["actual"]["rpe"] == 8
        assert packet["workouts"][0]["exercises"][0]["sets"][1]["actual"]["status"] == "skipped"
        assert packet["workouts"][0]["exercises"][0]["sets"][2]["actual"] is None
        assert packet["workouts"][0]["exercises"][0]["sets"][0]["planned"] is None
        assert packet["progression"][0]["completedSets"][0]["weightLb"] == 80
        out("sample-coaching-export.json", packet)
        print("PASS Missing check-in and set coverage, explicit acknowledgment, consented notes, factual schema-valid export", flush=True)

        exercise = packet["workouts"][0]["exercises"][0]["exerciseId"]
        proposed = proposal_for(packet, exercise, before["rows"][0]["id"])
        schema("prescription-proposal-v1", proposed)
        contract = json.loads((ROOT / "coaching/prescription-proposal-v1.schema.json").read_text())
        validator = Draft202012Validator(contract, format_checker=FormatChecker())
        ticket = next(item for item in snapshot(page)["coaching"] if item.get("state") == "pending")
        assert_agreement(page, proposed, validator, ticket, page.evaluate("ThorCoachingData.catalog(EX, [])"))
        bad = {**proposed, "schemaVersion":"2.0.0"}
        file_input(page, bad)
        coaching_status(page, "schema")
        bad = copy.deepcopy(proposed)
        bad["sessions"][0]["exercises"][0]["exerciseId"] = "exercise-not-in-catalog"
        file_input(page, bad)
        coaching_status(page, "Unknown or repeated exercise")
        bad = copy.deepcopy(proposed)
        bad["basedOn"]["packetId"] = redacted["packetId"]
        file_input(page, bad)
        coaching_status(page, "superseded coaching export")
        bad = copy.deepcopy(proposed)
        bad["sessions"][0]["exercises"][0]["sets"][0]["reps"] = {"min":9,"max":3,"counting":"total"}
        file_input(page, bad)
        coaching_status(page, "Check set numbering")
        assert not any(item["id"].startswith("schedule-") for item in snapshot(page)["coaching"])
        print("PASS Unsupported version, unknown exercise, superseded packet and inverted rep range rejected", flush=True)

        rejected = {**proposed, "proposalId":"9fca1300-c15e-4e7a-8011-0ccde21e431e"}
        file_input(page, rejected)
        page.get_by_role("heading", name="Preview prescription").wait_for()
        assert proposed["cardio"]["guidance"] in page.locator("h3").filter(has_text="Cardio").locator("+ p").text_content()
        assert page.get_by_role("heading", name="Existing", include_hidden=True).count() == 7
        page.get_by_label("Review reason").fill("Synthetic rejection for fixture coverage.")
        page.get_by_role("button", name="Reject prescription").click()
        coaching_status(page, "Your schedule is unchanged")
        assert not any(item["id"].startswith("schedule-") for item in snapshot(page)["coaching"])
        assert exact_workout(page, "2026-11-23") == before
        file_input(page, rejected)
        coaching_status(page, "already been recorded")
        print("PASS Comparison preview, rejection and duplicate ID leave the schedule and records intact", flush=True)

        file_input(page, proposed)
        page.get_by_role("heading", name="Preview prescription").wait_for()
        folder = os.getenv("THOR_COACH_ARTIFACTS")
        if folder:
            page.screenshot(path=str(Path(folder, "prescription-preview-mobile.png")), full_page=True)
        page.get_by_role("button", name="Approve prescription").click()
        coaching_status(page, "Prescription approved")
        out("sample-prescription-import.json", proposed)
        nav(page, "workouts")
        date(page, "2026-11-30")
        assert page.get_by_role("heading", name="Reviewed bench session").is_visible()
        assert page.get_by_text("Set 1 · 6–8 reps · 85 lb (total) · 120 s rest · 2 RIR").is_visible()
        assert row(page).get_by_label("Weight pounds").input_value() == ""
        seed_set(page, 82.5)
        after = exact_workout(page, "2026-11-30")
        assert after["prescriptionId"] == proposed["proposalId"]
        assert after["plan"][0]["targets"][0]["load"]["value"] == 85
        nav(page, "coach")
        file_input(page, proposed)
        coaching_status(page, "already been recorded")
        assert exact_workout(page, "2026-11-23") == before
        print("PASS Approval activates only the dated plan; actual entry is blank and historical snapshots stay intact", flush=True)

        page.get_by_label("Acknowledge missing records").check()
        with page.expect_download() as refreshed:
            page.get_by_role("button", name="Refresh coaching export").click()
        revision_packet = json.loads(refreshed.value.path().read_text())
        assert revision_packet["appliedPrescription"] == proposed["proposalId"]
        revision = proposal_for(revision_packet, exercise, before["rows"][0]["id"])
        revision["proposalId"] = "6fca1300-c15e-4e7a-8011-0ccde21e431d"
        revision["sessions"][0]["label"] = "Proposed revision"
        file_input(page, revision)
        page.get_by_role("heading", name="Preview prescription").wait_for()
        assert page.get_by_text("Reviewed bench session", exact=True).first.is_visible()
        page.get_by_role("button", name="Approve prescription").click()
        coaching_status(page, "Prescription approved")
        page.get_by_text("2026-11-30 · approved · v2", exact=True).click()
        page.get_by_label("Rollback reason").fill("Restore the earlier version.")
        page.get_by_role("button", name="Roll back prescription").click()
        coaching_status(page, "Prescription rolled back")
        assert next(record for record in snapshot(page)["coaching"]
                    if record["id"] == "schedule-2026-11-30")["proposalId"] == proposed["proposalId"]
        page.get_by_text("2026-11-30 · approved · v1", exact=True).click()
        page.get_by_label("Rollback reason").fill("Synthetic rollback after testing the prescription.")
        page.get_by_role("button", name="Roll back prescription").click()
        coaching_status(page, "Prescription rolled back")
        assert exact_workout(page, "2026-11-30") == after
        assert all(record["proposalId"] is None for record in snapshot(page)["coaching"] if record["id"].startswith("schedule-"))
        page.clock.set_fixed_time(NEXT)
        page.wait_for_function("navigator.serviceWorker.controller !== null")
        context.set_offline(True)
        page.reload(wait_until="domcontentloaded")
        page.locator("#nav button").first.wait_for()
        nav(page, "coach")
        page.get_by_label("Week starting").fill("2026-11-30")
        subsequent = export(page)
        schema("coaching-exchange-v1", subsequent)
        outcome = next(item for item in subsequent["coachingHistory"] if item["id"] == proposed["proposalId"])
        assert outcome["state"] == "rolled-back" and outcome["outcomeWorkoutIds"] == [after["id"]]
        assert "Rollback:" in outcome["reason"]
        outcome_workout = next(item for item in subsequent["workouts"] if item["id"] == after["id"])
        assert outcome_workout["exercises"][0]["sets"][0]["planned"]["load"]["value"] == 85
        assert outcome_workout["exercises"][0]["sets"][0]["actual"]["weightLb"] == 82.5
        out("sample-subsequent-export.json", subsequent)
        context.set_offline(False)
        if folder:
            page.screenshot(path=str(Path(folder, "weekly-review-mobile.png")), full_page=True)
        print("PASS Rollback restores the prior plan without rewriting workouts, and the next offline export links outcomes", flush=True)

        nav(page, "settings")
        with page.expect_download() as saved:
            page.get_by_role("button", name="Export JSON backup").click()
        backup = json.loads(saved.value.path().read_text())
        other = helpers.launch_context(browser, origin)
        restored = other.new_page()
        restored.clock.set_fixed_time(NEXT)
        helpers.open_app(restored, origin)
        nav(restored, "settings")
        file_input(restored, backup, 'input[onchange="ThorLocal.restore(event)"]')
        status(restored, "Backup restored")
        assert snapshot(restored) == snapshot(page)
        print("PASS JSON backup recovers coaching profile, decisions and workout snapshots together", flush=True)
        context.close()
        other.close()
        browser.close()


if __name__ == "__main__":
    test()
