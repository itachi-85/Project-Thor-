"use strict";

const ThorCoachingData = (() => {
  const version = "1.0.0";
  const catalogRevision = "thor-exercises-1";
  const day = date => (new Date(date + "T12:00:00Z").getUTCDay() + 6) % 7;
  function offset(date, days) {
    const value = new Date(date + "T12:00:00Z");
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
  }
  const monday = date => offset(date, -day(date));
  const within = (date, period) => date >= period.startDate && date < period.endDateExclusive;
  const period = (start, days, timeZone) => ({ startDate: start, endDateExclusive: offset(start, days), timeZone });
  const pick = (records, id) => records.find(record => record.id === id);
  const schedule = (records, start) => pick(records, "schedule-" + start)?.proposalId ?? null;
  const active = (records, start) => pick(records, schedule(records, start)) ?? null;
  const compareBasis = (a, b) => ["packetId", "subjectRef", "dataAsOf", "catalogRevision", "appliedPrescription"]
    .every(key => a?.[key] === b?.[key]);
  const text = (value, max = 2000) => typeof value === "string" ? value.slice(0, max) : "";
  const optionalNumber = value => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  function exerciseId(name) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 86);
    let hash = 2166136261;
    for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    return "ex-" + (slug || "exercise") + "-" + (hash >>> 0).toString(36);
  }
  const must = (condition, message) => { if (!condition) throw new Error(message); };
  const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  const validDate = date => ThorStorage.isoDate(date);
  const samePeriod = (a, b) => ["startDate", "endDateExclusive", "timeZone"].every(key => a?.[key] === b?.[key]);
  const setsFor = (workout, group) => workout.rows.filter(row => row.group === group);
  let schemas;
  function contracts() {
    schemas ??= Promise.all(["coaching-exchange-v1", "prescription-proposal-v1"].map(async name => {
      const response = await fetch("coaching/" + name + ".schema.json");
      if (!response.ok) throw new Error("The coaching file schema is unavailable.");
      return response.json();
    })).catch(error => { schemas = null; throw error; });
    return schemas;
  }

  // The bundled schemas use only these Draft 2020-12 keywords. Validate shape
  // before checking relationships that require the local review and catalog.
  function validate(value, shape, root = shape, path = "File") {
    const fail = () => { throw new Error(path + " does not match the supported coaching schema."); };
    if (shape.$ref) return validate(value, root.$defs[shape.$ref.split("/").at(-1)], root, path);
    if (shape.anyOf) {
      const matches = shape.anyOf.some(option => {
        try { validate(value, option, root, path); return true; }
        catch { return false; }
      });
      if (!matches) fail();
    }
    if (Object.hasOwn(shape, "const") && value !== shape.const || shape.enum && !shape.enum.includes(value)) fail();
    switch (shape.type) {
      case "object":
        if (value === null || typeof value !== "object" || Array.isArray(value)) fail();
        if (shape.required?.some(key => !Object.hasOwn(value, key))) fail();
        for (const key of Object.keys(value)) {
          if (shape.properties && Object.hasOwn(shape.properties, key)) {
            validate(value[key], shape.properties[key], root, path + "." + key);
          } else if (shape.additionalProperties === false) fail();
        }
        break;
      case "array":
        if (!Array.isArray(value) || value.length < (shape.minItems ?? 0) || value.length > shape.maxItems) fail();
        value.forEach((item, index) => validate(item, shape.items, root, path + "[" + index + "]"));
        break;
      case "string":
        if (typeof value !== "string" || Array.from(value).length > (shape.maxLength ?? Infinity) ||
          shape.pattern && !new RegExp(shape.pattern).test(value) ||
          shape.format === "uuid" && !uuid(value) || shape.format === "date" && !validDate(value) ||
          shape.format === "date-time" && !/^\d{4}-\d\d-\d\dT/.test(value) ||
          shape.format === "date-time" && !Number.isFinite(Date.parse(value))) fail();
        break;
      case "integer":
      case "number":
        if (!Number.isFinite(value) || shape.type === "integer" && !Number.isSafeInteger(value) ||
          value < shape.minimum || value > shape.maximum) fail();
        break;
      case "boolean": if (typeof value !== "boolean") fail(); break;
      case "null": if (value !== null) fail(); break;
    }
  }

  function catalog(templates, workouts) {
    const entries = new Map();
    for (const [, template] of templates) {
      for (const [name] of template) entries.set(exerciseId(name), text(name, 240));
    }
    for (const workout of workouts) {
      for (const group of workout.plan) entries.set(group.exerciseId ?? exerciseId(group.exercise), text(group.exercise, 240));
    }
    return [...entries].map(([id, name]) => ({ id, name }));
  }

  function validateProposal(proposal, review, known, today) {
    must(review && compareBasis(proposal.basedOn, review.basis), "This proposal belongs to a different or superseded coaching export.");
    must(samePeriod(proposal.period, review.targetPeriod), "The proposed dates and time zone must match the next week in the export.");
    must(proposal.period.endDateExclusive > today, "The proposed week has already ended.");
    const dates = new Set(), references = new Set();
    const ids = new Set(known.map(entry => entry.id));
    for (const session of proposal.sessions) {
      must(within(session.date, proposal.period) && !dates.has(session.date) && !references.has(session.ref) &&
        session.exercises.length && session.label.trim(), "Use one named workout per date in the proposed week.");
      must(session.exercises.reduce((count, exercise) => count + exercise.sets.length, 0) <= 120,
        "Use at most 120 prescribed sets in one workout.");
      dates.add(session.date);
      references.add(session.ref);
      const exercises = new Set();
      for (const exercise of session.exercises) {
        must(ids.has(exercise.exerciseId) && !exercises.has(exercise.exerciseId) && exercise.sets.length,
          "Unknown or repeated exercise identifier, or an exercise without sets.");
        exercises.add(exercise.exerciseId);
        exercise.sets.forEach((set, index) => must(set.ordinal === index + 1 && set.reps.min <= set.reps.max &&
          (set.targetRpe === null || set.targetRir === null), "Check set numbering, rep ranges and effort targets."));
      }
    }
    must(proposal.summary.trim() && proposal.decisions.length, "Include a summary and exercise coaching decisions.");
    const evidence = new Set(review.evidence);
    const decisions = new Set();
    for (const decision of proposal.decisions) {
      must(ids.has(decision.exerciseId) && !decisions.has(decision.exerciseId) && decision.rationale.trim() &&
        decision.evidenceIds.every(id => evidence.has(id)), "Each decision needs a known exercise, a rationale and valid evidence references.");
      decisions.add(decision.exerciseId);
      must(decision.action === "REPLACE" ? ids.has(decision.replacementExerciseId) &&
        decision.replacementExerciseId !== decision.exerciseId : decision.replacementExerciseId === null,
      "A replacement needs a different exercise from the exported catalog.");
    }
  }

  function apply(records, action) {
    if (action.kind === "profile") {
      must((pick(records, "profile")?.value.confirmedAt ?? null) === action.expected,
        "The coaching profile changed in another tab. Reload before saving.");
      return [action.record];
    }
    const id = "review-" + action.week;
    const previous = pick(records, id);
    if (action.kind === "complete") {
      must((previous?.basis.packetId ?? null) === action.previousPacketId, "This week changed in another tab. Reload and review again.");
      must(schedule(records, action.record.targetPeriod.startDate) === action.record.basis.appliedPrescription,
        "The next week's plan changed. Reopen the review.");
      return [action.record];
    }
    if (action.kind === "rollback") {
      const current = pick(records, action.proposalId);
      must(current?.state === "approved" && schedule(records, current.proposal.period.startDate) === current.id,
        "This prescription is no longer active.");
      const prior = pick(records, current.proposal.basedOn.appliedPrescription);
      const linked = pick(records, "review-" + current.weekStart);
      return [
        { ...current, state: "rolled-back", rollbackReason: action.reason, rolledBackAt: action.at },
        { id: "schedule-" + current.proposal.period.startDate, proposalId: prior?.state === "approved" ? prior.id : null },
        ...(linked?.proposalId === current.id ? [{ ...linked, state: "rolled-back" }] : [])
      ];
    }
    const { proposal } = action;
    must(!pick(records, proposal.proposalId), "This proposal has already been recorded.");
    validateProposal(proposal, previous, action.catalog, action.today);
    must(schedule(records, proposal.period.startDate) === proposal.basedOn.appliedPrescription,
      "The active prescription changed since this packet was created.");
    const approved = action.kind === "approve";
    const nextVersion = Math.max(0, ...records.filter(record => record.proposal).map(record => record.version ?? 0)) + 1;
    const saved = { id: proposal.proposalId, weekStart: action.week, proposal,
      version: approved ? nextVersion : null, state: approved ? "approved" : "rejected", reason: action.reason, reviewedAt: action.at };
    return [saved, { ...previous, state: saved.state, proposalId: saved.id },
      ...(approved ? [{ id: "schedule-" + proposal.period.startDate, proposalId: saved.id }] : [])];
  }

  function training(records, date, known) {
    const selected = active(records, monday(date));
    if (!selected) return null;
    const session = selected.proposal.sessions.find(entry => entry.date === date);
    const names = new Map(known.map(entry => [entry.id, entry.name]));
    return {
      name: session?.label ?? "Rest · no prescribed workout",
      phase: "Coaching prescription v" + selected.version, prescriptionId: selected.id, day: day(date),
      plan: (session?.exercises ?? []).map(exercise => {
        const first = exercise.sets[0].reps;
        return {
          exercise: names.get(exercise.exerciseId) ?? exercise.exerciseId, exerciseId: exercise.exerciseId,
          range: first.min + "–" + first.max + (first.counting === "each_side" ? "/side" : ""),
          numbers: exercise.sets.map(set => set.ordinal), targets: exercise.sets, progressionTarget: exercise.progressionTarget
        };
      })
    };
  }

  function missing(snapshot, week, templates) {
    const records = snapshot.coaching ?? [];
    const workouts = snapshot.sessions.filter(workout => workout.date >= week && workout.date < offset(week, 7));
    const selected = active(records, week);
    const days = selected ? selected.proposal.sessions.map(item => item.date) :
      templates.flatMap(([, groups], index) => groups.length ? [offset(week, index)] : []);
    const missing = days.filter(date => !workouts.some(workout => workout.date === date && workout.day === day(date)))
      .map(date => date + " · scheduled workout not recorded" + (selected ? "" : " (current template)"));
    for (const workout of workouts) {
      if (workout.status !== "complete" || workout.plan.some((group, index) =>
        group.numbers.some(set => !setsFor(workout, index).some(row => row.set === set && (row.done || row.skipped))))) {
        missing.push(workout.date + " · incomplete workout: " + text(workout.name, 170));
      }
    }
    if (!snapshot.entries.some(entry => entry.collection === "checkins" && entry.data.date >= week && entry.data.date < offset(week, 7))) {
      missing.push("No coaching check-in recorded in this week.");
    }
    return missing;
  }

  function makePacket(snapshot, { week, weeks, notes, acknowledgment, packetId, subjectRef, at, timeZone, templates, targets }) {
    const records = snapshot.coaching ?? [];
    const window = period(week, 7, timeZone);
    const historyWindow = { ...window, startDate: offset(week, -(weeks - 1) * 7) };
    const targetPeriod = period(window.endDateExclusive, 7, timeZone);
    const appliedPrescription = schedule(records, targetPeriod.startDate);
    const profile = pick(records, "profile")?.value ?? null;
    const actual = (row, legacy) => row && ThorStorage.populated(row) ? {
      id: row.id, weightLb: legacy && row.w === 0 ? null : row.w ?? null,
      reps: legacy && row.r === 0 ? null : row.r ?? null, rpe: row.rpe ?? null, rir: row.rir ?? null,
      status: row.done ? "completed" : row.skipped ? "skipped" : "partial", source: legacy ? "legacy_record" : "athlete_logged"
    } : null;
    const workouts = snapshot.sessions.filter(item => within(item.date, historyWindow)).map(workout => ({
      id: workout.id, date: workout.date, name: text(workout.name, 300), completion: workout.status,
      prescriptionId: workout.prescriptionId ?? null,
      exercises: workout.plan.map((group, index) => {
        const sets = group.numbers.map(ordinal => ({
          ordinal, planned: group.targets?.find(target => target.ordinal === ordinal) ?? null,
          plannedRepRange: group.range ? text(group.range, 300) : null,
          actual: actual(setsFor(workout, index).find(row => row.set === ordinal), !group.range && !group.targets)
        }));
        return {
          exerciseId: group.exerciseId ?? exerciseId(group.exercise), sets,
          status: sets.every(set => set.actual?.status === "completed") ? "completed" :
            sets.every(set => set.actual?.status === "skipped") ? "skipped" : sets.some(set => set.actual) ? "partial" : "missing"
        };
      })
    }));
    const latestRecords = snapshot.entries.filter(entry => within(entry.data.date, historyWindow));
    const entries = (collection, format) => latestRecords.filter(entry => entry.collection === collection)
      .map(entry => ({ id: entry.id, date: entry.data.date, ...format(entry.data) }));
    const freeText = value => notes && text(value) ? text(value) : null;
    const exercises = catalog(templates, snapshot.sessions);
    const progression = new Map();
    for (const workout of [...workouts].sort((a, b) => a.date.localeCompare(b.date))) {
      for (const exercise of workout.exercises) for (const set of exercise.sets) {
        if (set.actual?.status !== "completed") continue;
        if (!progression.has(exercise.exerciseId)) progression.set(exercise.exerciseId, []);
        const { weightLb, reps, rpe, rir, id } = set.actual;
        progression.get(exercise.exerciseId).push({ workoutId: workout.id, setId: id, date: workout.date, weightLb, reps, rpe, rir });
      }
    }
    const decisions = records.filter(record => record.proposal);
    const relevant = decisions.filter(record => record.proposal.period.endDateExclusive > historyWindow.startDate &&
      record.proposal.period.startDate <= targetPeriod.startDate || workouts.some(workout => workout.prescriptionId === record.id));
    return {
      format: "project-thor-coaching-exchange", schemaVersion: version, packetId, subjectRef, dataAsOf: at, catalogRevision,
      appliedPrescription, reviewedPrescription: schedule(records, week), window, historyWindow, targetPeriod, profile,
      coverage: { missing: missing(snapshot, week, templates), acknowledgment, privateNotesIncluded: notes },
      exercises, builtInTemplate: templates.map(([label, exercises], day) => ({
        day, label, exercises: exercises.map(([name, setCount, repRange]) => ({ exerciseId: exerciseId(name), setCount, repRange }))
      })),
      localNutritionTargets: { energyKcal: targets.cal, proteinG: targets.p, carbohydrateG: targets.c, fatG: targets.f },
      prescriptions: relevant.filter(record => record.version).map(record => ({
        id: record.id, version: record.version, state: record.state, proposal: record.proposal
      })),
      workouts,
      nutrition: entries("meals", data => ({ food: freeText(data.name), energyKcal: data.cal, proteinG: data.p, carbohydrateG: data.c, fatG: data.f })),
      measurements: entries("measurements", data => ({ weightLb: optionalNumber(data.weight), waistIn: optionalNumber(data.waist),
        steps: optionalNumber(data.steps), sleepHours: optionalNumber(data.sleep) })),
      cardio: entries("walks", data => ({ minutes: optionalNumber(data.minutes), sleepHours: optionalNumber(data.sleep),
        recoveryScore: optionalNumber(data.recovery), steps: optionalNumber(data.steps), notes: freeText(data.notes) })),
      checkins: entries("checkins", data => ({ reportedWeightLb: optionalNumber(data.weight), waistIn: optionalNumber(data.waist),
        performanceScore: optionalNumber(data.performance), recoveryScore: optionalNumber(data.recovery),
        adherencePercent: optionalNumber(data.adherence), symptoms: freeText(data.symptoms), exerciseTolerance: freeText(data.tolerance),
        notes: freeText(data.notes) })),
      progression: [...progression].map(([exerciseId, completedSets]) => ({ exerciseId, completedSets })),
      reviews: records.filter(record => record.id.startsWith("review-") && within(record.weekStart, historyWindow)).map(record => ({
        weekStart: record.weekStart, reviewedAt: record.reviewedAt, state: record.state, acknowledgment: record.acknowledgment
      })),
      coachingHistory: relevant.map(record => ({
        id: record.id, version: record.version, state: record.state, reviewedAt: record.reviewedAt,
        reason: record.rollbackReason ? (record.reason + " Rollback: " + record.rollbackReason).slice(0, 1500) : record.reason,
        proposal: record.proposal, outcomeWorkoutIds: workouts.filter(workout => workout.prescriptionId === record.id).map(workout => workout.id)
      }))
    };
  }

  function reviewFor(packet, week) {
    const { packetId, subjectRef, dataAsOf, catalogRevision, appliedPrescription } = packet;
    return { id: "review-" + week, weekStart: week, reviewedAt: dataAsOf, state: "pending",
      acknowledgment: packet.coverage.acknowledgment, targetPeriod: packet.targetPeriod,
      basis: { packetId, subjectRef, dataAsOf, catalogRevision, appliedPrescription },
      evidence: [...packet.workouts.flatMap(workout => [workout.id, ...workout.exercises.flatMap(exercise =>
        exercise.sets.flatMap(set => set.actual ? [set.actual.id] : []))]),
      ...["measurements", "nutrition", "cardio", "checkins", "coachingHistory"].flatMap(name => packet[name].map(item => item.id))] };
  }

  function syncKey(record) {
    if (record.id === "profile") return record.id;
    if (record.id.startsWith("schedule-")) return "review-" + offset(record.id.slice(9), -7);
    return "review-" + record.weekStart;
  }

  function syncRecord(id, records) {
    return { id, records: records.filter(record => syncKey(record) === id)
      .map(({ scope, ...record }) => record).sort((a, b) => (a.id > b.id) - (a.id < b.id)) };
  }

  return { contracts, validate, validateProposal, apply, training, missing, catalog, makePacket, reviewFor, syncKey, syncRecord,
    pick, schedule, active, monday, day, offset, period, must, optionalNumber };
})();
