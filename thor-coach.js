"use strict";

const ThorCoach = (() => {
  const data = ThorCoachingData;
  const { must, pick, offset, optionalNumber } = data;
  let snapshot, store, render, refresh, canWrite, templates, getTargets;
  let week, weeks = 4, preview, message = "", busy = false, notes = false;
  const esc = value => String(value ?? "").replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const records = () => snapshot?.coaching ?? [];
  const known = () => data.catalog(templates, snapshot.sessions);
  const today = () => date(); // The page's existing local date helper.
  const at = () => new Date().toISOString();
  const disabled = () => busy || !canWrite() ? " disabled" : "";
  const review = () => pick(records(), "review-" + week);

  function mount(options) {
    ({ store, render, refresh, canWrite, templates, getTargets } = options);
    week = offset(data.monday(today()), -7);
  }

  function update(value) { snapshot = value; }
  function lock() { snapshot = null; preview = null; message = ""; }

  function setStatus(text) {
    message = text;
    const element = document.getElementById("coaching-status");
    if (element) element.textContent = text;
  }

  function periodChanged(form) {
    const selected = new FormData(form);
    const date = selected.get("week");
    if (!ThorStorage.isoDate(date)) return;
    week = data.monday(date);
    weeks = Number(selected.get("weeks"));
    preview = null;
    message = "";
    render();
  }

  function privacyChanged(input) { notes = input.checked; }

  async function execute(action) {
    if (busy || !canWrite()) return;
    busy = true;
    const root = document.getElementById("root");
    const view = root.firstElementChild;
    const fieldState = () => JSON.stringify([...root.querySelectorAll("input:not([type=file]), select, textarea")]
      .map(input => input.type === "checkbox" ? input.checked : input.value));
    const fields = fieldState();
    try {
      await action();
      await refresh();
      busy = false;
      if (view === root.firstElementChild && fields === fieldState()) render();
    } catch (error) {
      setStatus(error.message);
    } finally {
      busy = false;
    }
  }

  function saveProfile(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = {
      confirmedAt: at(), weightLb: optionalNumber(form.get("weightLb")), waistIn: optionalNumber(form.get("waistIn")),
      objectives: String(form.get("objectives")).trim(), restrictions: String(form.get("restrictions")).trim(),
      preferences: String(form.get("preferences")).trim()
    };
    void execute(async () => {
      const [contract] = await data.contracts();
      data.validate(value, contract.properties.profile, contract, "Coaching profile");
      await store.coach({ kind: "profile", expected: pick(records(), "profile")?.value.confirmedAt ?? null,
        record: { id: "profile", value } });
      ThorLocal.coachingSaved();
      setStatus("Coaching profile confirmed.");
    });
  }

  function complete(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const chosen = week, lookback = weeks, privateNotes = notes;
    void execute(async () => {
      must(offset(chosen, 7) <= today(), "Choose a completed Monday–Sunday week.");
      const current = (await store.snapshot({ includeArchives: false })).records;
      const prior = pick(current.coaching ?? [], "review-" + chosen);
      const missing = data.missing(current, chosen, templates);
      must(!missing.length || form.has("acknowledge"),
        "Complete the missing records or acknowledge the gaps before exporting.");
      const acknowledgment = missing.length ?
        (String(form.get("missingNote") ?? "").trim() || "Missing records acknowledged by the athlete.") : null;
      const first = (current.coaching ?? []).find(record => record.basis);
      const packet = data.makePacket(current, {
        week: chosen, weeks: lookback, notes: privateNotes, acknowledgment, packetId: ThorStorage.uuid(),
        subjectRef: first?.basis.subjectRef ?? ThorStorage.uuid(),
        at: at(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, templates, targets: getTargets()
      });
      const pending = data.reviewFor(packet, chosen);
      packet.reviews = packet.reviews.filter(item => item.weekStart !== chosen);
      packet.reviews.push({ weekStart: chosen, state: pending.state, reviewedAt: pending.reviewedAt, acknowledgment });
      const [contract] = await data.contracts();
      data.validate(packet, contract);
      await store.coach({ kind: "complete", week: chosen, previousPacketId: prior?.basis.packetId ?? null, record: pending });
      ThorLocal.coachingSaved();
      download(JSON.stringify(packet, null, 2), "thor-coaching-" + chosen + ".json", "application/json");
      preview = null;
      setStatus("Review pending. Share your downloaded file with ChatGPT.");
    });
  }

  function importProposal(event) {
    const input = event.currentTarget;
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    const chosen = week;
    preview = null;
    void execute(async () => {
      if (file.size > 1048576) throw new Error("Choose a prescription JSON file below 1 MB.");
      const proposal = JSON.parse(await file.text());
      const [, contract] = await data.contracts();
      data.validate(proposal, contract);
      const current = (await store.snapshot({ includeArchives: false })).records;
      must(!pick(current.coaching ?? [], proposal.proposalId), "This proposal has already been recorded.");
      const ticket = pick(current.coaching ?? [], "review-" + chosen);
      data.validateProposal(proposal, ticket, data.catalog(templates, current.sessions), today());
      must(data.schedule(current.coaching ?? [], proposal.period.startDate) === proposal.basedOn.appliedPrescription,
        "The active prescription changed since this packet was created.");
      preview = { week: chosen, proposal };
      setStatus("Preview ready. Choose whether to approve or reject this proposal.");
    });
  }

  function decide(event, kind) {
    event.preventDefault();
    const authored = preview;
    if (!authored || !["approve", "reject"].includes(kind)) return;
    const entered = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (kind === "reject" && !entered) {
      setStatus("Enter a reason for rejecting this proposal.");
      return;
    }
    if (kind === "approve" && !confirm("Apply this prescription to its effective week? Existing workout snapshots keep their original plan.")) return;
    void execute(async () => {
      await store.coach({ kind, ...authored, catalog: known(), today: today(),
        reason: entered || "Athlete approved the reviewed prescription.", at: at() });
      ThorLocal.coachingSaved();
      preview = null;
      setStatus(kind === "approve" ? "Prescription approved for the effective dates." : "Prescription rejected. Your schedule is unchanged.");
    });
  }

  function rollback(event, proposalId) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (!reason || !confirm("Roll back this week’s prescription? Existing workout snapshots keep their original plan.")) return;
    void execute(async () => {
      await store.coach({ kind: "rollback", proposalId, reason, at: at() });
      ThorLocal.coachingSaved();
      preview = null;
      setStatus("Prescription rolled back. Saved workouts and the decision history were retained.");
    });
  }

  const repLabel = set => set.reps.min + (set.reps.max === set.reps.min ? "" : "–" + set.reps.max) +
    (set.reps.counting === "each_side" ? " per side" : "");
  function targetLabel(set) {
    const parts = [repLabel(set) + " reps", set.load ? set.load.value + " lb (" + set.load.convention.replaceAll("_", " ") + ")" : "load unspecified"];
    if (set.restSeconds !== null) parts.push(set.restSeconds + " s rest");
    if (set.targetRir !== null) parts.push(set.targetRir + " RIR");
    if (set.targetRpe !== null) parts.push("RPE " + set.targetRpe);
    return parts.join(" · ");
  }

  function previewPanel() {
    if (preview?.week !== week) return "";
    const proposal = preview.proposal;
    const names = new Map(known().map(item => [item.id, item.name]));
    const name = id => esc(names.get(id) ?? id);
    const existing = data.active(records(), proposal.period.startDate);
    const days = Array.from({ length: 7 }, (_, i) => offset(proposal.period.startDate, i));
    const current = existing ? existing.proposal.sessions : templates.map(([label, groups], index) => ({
      date: days[index], label, exercises: groups.map(([name, count, range]) => ({ name, count, range }))
    })).filter(item => item.exercises.length);
    const approvedDay = day => current.find(session => session.date === day);
    const proposedDay = day => proposal.sessions.find(session => session.date === day);
    const detail = session => session ? '<strong>' + esc(session.label) + '</strong><ul>' +
      session.exercises.map(item => '<li>' + (item.sets ? name(item.exerciseId) + '<ol>' +
        item.sets.map(set => '<li>' + esc(targetLabel(set)) + '</li>').join("") + '</ol>' +
        (item.progressionTarget ? '<p>' + esc(item.progressionTarget) + '</p>' : '') :
        esc(item.name + " " + item.count + " × " + item.range + " · load and rest unspecified")) + '</li>').join("") + '</ul>' : "Rest";
    const guidance = part => part ? Object.entries(part).map(([key, value]) => {
      const labels = { sessionsPerWeek: "Sessions per week", minutesPerSession: "Minutes per session", guidance: "Guidance",
        energyKcal: "Energy (kcal)", proteinG: "Protein (g)", carbohydrateG: "Carbohydrate (g)", fatG: "Fat (g)" };
      return esc(labels[key] + " · " + (value ?? "unspecified"));
    }).join("<br>") : "No recommendations supplied";
    return '<section class="coach"><h2>Preview prescription</h2><p>' + esc(proposal.summary) +
      '</p><p>Effective ' + proposal.period.startDate + ' through ' + offset(proposal.period.endDateExclusive, -1) +
      '</p><p>Previously saved workouts retain their original prescription.</p>' + days.map(day =>
        '<details' + (proposedDay(day) ? " open" : "") + '><summary>' + day +
        '</summary><h3>Existing</h3>' + detail(approvedDay(day)) + '<h3>Proposed</h3>' + detail(proposedDay(day)) +
        (proposedDay(day)?.rationale ? '<p>' + esc(proposedDay(day).rationale) + '</p>' : '') + '</details>').join("") +
      '<h3>Cardio</h3><p>' + guidance(proposal.cardio) + '</p><h3>Nutrition</h3><p>' + guidance(proposal.nutrition) +
      '</p><h3>Exercise decisions</h3><ul>' + proposal.decisions.map(item =>
        '<li><strong>' + esc(item.action) + ' · ' + name(item.exerciseId) + '</strong>' +
        (item.replacementExerciseId ? ' → ' + name(item.replacementExerciseId) : '') +
        '<br>' + esc(item.rationale) + '</li>').join("") + '</ul>' +
      '<form onsubmit="ThorCoach.decide(event,event.submitter?.value)"><label>Review reason <textarea name="reason" maxlength="1500"></textarea></label>' +
      '<button class="gold" value="approve"' + disabled() + '>Approve prescription</button> ' +
      '<button value="reject"' + disabled() + '>Reject prescription</button></form></section>';
  }

  function historyPanel() {
    const history = records().filter(item => item.proposal).sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt));
    if (!history.length) return "";
    return '<section class="coach"><h2>Coaching history</h2>' + history.map(item => {
      const outcomes = snapshot.sessions.filter(workout => workout.prescriptionId === item.id);
      const active = data.schedule(records(), item.proposal.period.startDate) === item.id;
      return '<details><summary>' + esc(item.proposal.period.startDate + ' · ' + item.state +
        (item.version ? ' · v' + item.version : '')) + '</summary><p>' + esc(item.proposal.summary) +
        '</p><p>Reviewed ' + esc(item.reviewedAt.slice(0, 10)) + ' · ' + esc(item.reason) + '</p>' +
        (item.rollbackReason ? '<p>Rollback · ' + esc(item.rollbackReason) + '</p>' : '') +
        '<p>Recorded outcomes · ' + outcomes.length + ' workouts, ' + outcomes.filter(workout => workout.status === "complete").length +
        ' marked complete</p>' +
        (active ? '<form onsubmit="ThorCoach.rollback(event,\'' + esc(item.id) + '\')">' +
          '<label>Rollback reason <input required name="reason" maxlength="1500"></label>' +
          '<button' + disabled() + '>Roll back prescription</button></form>' : '') + '</details>';
    }).join("") + '</section>';
  }

  function panel() {
    if (!snapshot) return "";
    const selected = review();
    const profile = pick(records(), "profile")?.value;
    const missing = data.missing(snapshot, week, templates);
    return '<section class="coach"><h2>Complete training week</h2><p id="coaching-status" role="status">' + esc(message) + '</p>' +
      '<form onchange="ThorCoach.periodChanged(this)"><label>Week starting <input type="date" name="week" value="' + week + '"></label>' +
      '<label>History to include <select name="weeks">' + [1, 4, 8, 12].map(value =>
        '<option value="' + value + '"' + (value === weeks ? ' selected' : '') + '>' + value + (value === 1 ? ' week' : ' weeks') + '</option>').join('') + '</select></label></form>' +
      '<p>' + week + ' through ' + offset(week, 6) + (selected ? ' · Review ' + selected.state : '') + '</p>' +
      (missing.length ? '<details open><summary>' + missing.length + ' missing or incomplete records</summary><ul>' +
        missing.map(item => '<li>' + esc(item) + '</li>').join("") +
        '</ul><button type="button" onclick="go(\'workouts\')">Open workouts</button> ' +
        '<button type="button" onclick="go(\'checkin\')">Open check-in</button></details>' : '<p>Week checks complete.</p>') +
      '<form onsubmit="ThorCoach.complete(event)">' +
      (missing.length ?
        '<label><input type="checkbox" name="acknowledge" required> Acknowledge missing records</label>' +
        '<label>Context for gaps (optional) <textarea name="missingNote" maxlength="1000"></textarea></label>' : '') +
      '<label><input type="checkbox" onchange="ThorCoach.privacyChanged(this)"' + (notes ? ' checked' : '') +
      '> Include meal names, symptoms, exercise tolerance and free-text log notes</label>' +
      '<p>The export includes your confirmed coaching profile. Review the file before sharing it with ChatGPT.</p>' +
      '<button class="gold"' + disabled() + '>' +
      (selected ? 'Refresh coaching export' : 'Complete week and export') +
      '</button></form></section><section class="coach"><h2>Import ChatGPT prescription</h2>' +
      '<p>Share the coaching export with ChatGPT. Ask for a proposal that follows the <a href="coaching/prescription-proposal-v1.schema.json" download>prescription schema</a> and uses the exported identifiers.</p>' +
      '<label>Select prescription JSON <input type="file" accept=".json,application/json" onchange="ThorCoach.importProposal(event)"' +
      (selected ? disabled() : ' disabled') + '></label>' +
      (!selected ? '<p>Complete this week to create its coaching export first.</p>' : '') + '</section>' +
      previewPanel() + '<section class="coach"><h2>Coaching profile</h2><details><summary>' +
      (profile ? 'Confirmed ' + esc(profile.confirmedAt.slice(0, 10)) : 'Confirm baseline and objectives') + '</summary>' +
      '<form onsubmit="ThorCoach.saveProfile(event)"><label>Baseline weight (lb) <input name="weightLb" type="number" min="0" max="1500" step="any" value="' + esc(profile?.weightLb) + '"></label>' +
      '<label>Baseline waist (in) <input name="waistIn" type="number" min="0" max="250" step="any" value="' + esc(profile?.waistIn) + '"></label>' +
      [["objectives", "Physique and training objectives"], ["restrictions", "Training restrictions"], ["preferences", "Training preferences"]].map(([key, label]) =>
        '<label>' + label + ' <textarea name="' + key + '" maxlength="2000">' + esc(profile?.[key]) + '</textarea></label>').join("") +
      '<button' + disabled() + '>Confirm coaching profile</button></form></details></section>' + historyPanel();
  }

  function training(date) {
    return snapshot && records().length ? data.training(records(), date, known()) : null;
  }

  function recommendations(date) {
    const selected = data.active(records(), data.monday(date));
    if (!selected) return "";
    const { cardio, nutrition } = selected.proposal;
    const line = (part, labels) => Object.entries(labels).flatMap(([key, label]) =>
      part?.[key] != null ? [esc(part[key]) + " " + label] : []).join(" · ");
    return '<section class="coach"><h2>Coaching prescription v' + selected.version + '</h2>' +
      (cardio ? '<p>' + line(cardio, { sessionsPerWeek: "sessions/week", minutesPerSession: "min/session" }) + '</p><p>' + esc(cardio.guidance) + '</p>' : '') +
      (nutrition ? '<p>' + line(nutrition, { energyKcal: "kcal", proteinG: "g protein", carbohydrateG: "g carbs", fatG: "g fat" }) +
        '</p><p>' + esc(nutrition.guidance) + '</p>' : '') + '</section>';
  }

  async function validateBackup(records) {
    if (!records?.length) return;
    validateBackupRecords(records, await data.contracts());
  }

  function validateBackupRecords(records, [exchange, proposal]) {
    const byId = new Map(records.map(record => [record.id, record]));
    for (const record of records) {
      assertBackupRecord(record);
      if (record.id === "profile") data.validate(record.value, exchange.properties.profile, exchange, "Coaching profile");
      if (record.proposal) data.validate(record.proposal, proposal);
      if (record.id.startsWith("schedule-") && record.proposalId) {
        const plan = byId.get(record.proposalId);
        must(plan?.state === "approved" && plan.proposal?.period.startDate === record.id.slice(9),
          "The backup schedule references a missing or inactive prescription.");
      }
    }
  }

  function assertBackupRecord(record) {
    const isDate = ThorStorage.isoDate;
    const states = ["pending", "approved", "rejected", "rolled-back"];
    const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
    if (record.id === "profile") {
      must(record.value && typeof record.value.confirmedAt === "string", "Invalid coaching profile.");
    } else if (record.id.startsWith("review-")) {
      must(isDate(record.weekStart) && record.id === "review-" + record.weekStart && states.includes(record.state) &&
        typeof record.reviewedAt === "string" && uuid(record.basis?.packetId) && uuid(record.basis.subjectRef) &&
        isDate(record.targetPeriod?.startDate) && isDate(record.targetPeriod.endDateExclusive) &&
        Array.isArray(record.evidence), "Invalid coaching review backup.");
    } else if (record.id.startsWith("schedule-")) {
      must(isDate(record.id.slice(9)) && (record.proposalId === null || uuid(record.proposalId)), "Invalid coaching schedule.");
    } else {
      must(uuid(record.id) && record.proposal?.proposalId === record.id && isDate(record.weekStart) &&
        states.slice(1).includes(record.state) && typeof record.reason === "string" &&
        typeof record.reviewedAt === "string" && (record.version === null || Number.isSafeInteger(record.version) && record.version > 0),
      "Invalid prescription history.");
    }
  }

  return { mount, update, lock, panel, training, recommendations, periodChanged, privacyChanged, saveProfile,
    complete, importProposal, decide, rollback, targetLabel, validateBackup, validateBackupRecords, assertBackupRecord };
})();
