"use strict";

// Shared browser UI for the transactional store. Page-specific training rules stay
// in the existing pages so both programs retain their current behavior.
const ThorLocal = (() => {
  const { uuid, isoDate, blank, populated, workout } = ThorStorage;
  let scope, defaults, exercises, renderPage, items, preferences, storage, channel, current, legacyRaw;
  let phaseMeasurements, migration, migrationError, backupStarted, legacyReadError, opened = false;
  let jobs = [], rejected = new Map(), saving = false, failure, message = "Opening local storage…";
  let remote = false, refreshNeeded = false, staleLegacySource = false;
  let editSequence = 0, refreshSequence = 0;
  let renderedWorkout;
  const escaped = text => String(text ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const statusElement = () => document.getElementById("storage-alert");
  const canWrite = () => opened && legacyRaw === null && !legacyReadError && !staleLegacySource;
  const legacyIssues = () => (current?.records.archives ?? []).flatMap(archive => archive.issues ?? []);

  function showStatus() {
    const banner = statusElement();
    const count = rejected.size;
    const volatile = [...rejected.values()].some(item => item.volatile);
    banner.textContent = message + (count ? " Review " + count + (count === 1 ? " unresolved edit." : " unresolved edits.") : "") +
      (legacyIssues().length && !message.includes("legacy overlaps") ? " Legacy overlaps are available for review in Settings." : "") +
      (failure && jobs.length && !message.startsWith("Pending changes not saved") ? " Pending changes still need retry or export." : "") +
      (volatile ? " Some edits could not be kept on disk. Export them before closing this tab." : "") +
      (remote && canWrite() ? " Another tab updated records. Reload to see them here." : "");
    const retry = document.getElementById("retry-local");
    const reload = document.getElementById("reload-local");
    const exportDraft = document.getElementById("export-draft");
    retry.hidden = !failure || failure.name === "ConflictError";
    reload.hidden = !failure && !remote && !refreshNeeded && !count && !staleLegacySource;
    exportDraft.hidden = !jobs.length && !count;
    document.getElementById("review-local").hidden = !count && !legacyIssues().length;
  }

  function setStatus(text) {
    message = text;
    showStatus();
  }

  async function refresh(includeArchives = true) {
    const sequence = ++refreshSequence;
    const next = await storage.snapshot({ includeArchives });
    if (sequence !== refreshSequence || !includeArchives && !current) return;
    if (!includeArchives) next.records.archives = current.records.archives;
    current = next;
    ThorCoach.update(current.records);
    const { sessions, entries, preferences: stored } = current.records;
    preferences = new Map(stored.map(item => [item.id, item.value]));
    const sorted = [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt) ||
      (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
    for (const collection of ["meals", "walks", "measurements", "checkins"]) {
      const records = sorted.filter(entry => entry.collection === collection).map(entry => entry.data);
      items[collection] = collection === "measurements" && phaseMeasurements
        ? [...new Map(records.map(entry => [entry.date, entry])).values()] : records;
    }
    items.workouts = sessions.filter(session => session.rows.some(populated)).map(workout)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    items.start = preferences.get("start") ?? defaults.start;
    for (const part of ["targets", "baseline"]) {
      items[part] = Object.fromEntries(Object.entries(defaults[part]).map(([key, value]) =>
        [key, preferences.get(key) ?? value]));
    }
  }

  async function init(options) {
    ({ scope, defaults, exercises, renderPage, phaseMeasurements } = options);
    items = options.db;
    statusElement().insertAdjacentHTML("afterend",
      '<div><button id="retry-local" onclick="ThorLocal.retry()" hidden>Retry save</button> ' +
      '<button id="reload-local" onclick="ThorLocal.reload()" hidden>Reload saved records</button> ' +
      '<button id="export-draft" onclick="ThorLocal.exportUnsaved()" hidden>Export unsaved edits</button> ' +
      '<button id="review-local" onclick="go(\'settings\')" hidden>Review unresolved edits</button></div>');
    statusElement().setAttribute("aria-live", "polite");
    document.getElementById("root").insertAdjacentHTML("beforebegin", '<p id="cloud-summary" role="status" hidden></p>');
    try { legacyRaw = localStorage.getItem(scope); }
    catch (error) { legacyReadError = error; }
    try {
      storage = await ThorStorage.open(scope);
      const locked = await ThorCloud.mount(storage, {
        scope,
        changed: cloudChanged,
        onLocked: showLocked,
        onUnlocked: () => location.reload(),
        canLock: () => !saving && !jobs.length
      });
      if (locked) {
        showLocked();
        return;
      }
      ThorCoach.mount({ store: storage, render: renderPage, refresh: () => refresh(false),
        canWrite, templates: exercises, getTargets: () => items.targets });
      await refresh();
      await loadRejected();
      if (!legacyReadError) {
        const initialSource = legacyRaw;
        await assessLegacy(initialSource);
        staleLegacySource = localStorage.getItem(scope) !== initialSource;
      }
      opened = true;
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel("project-thor-records-" + scope);
        channel.onmessage = () => {
          remote = true;
          showStatus();
        };
      }
      window.addEventListener("storage", event => {
        if (event.key !== scope && event.key !== null) return;
        staleLegacySource = true;
        if (!saving) setStatus("Legacy data changed in another tab. Reload saved records to review it.");
      });
      window.addEventListener("beforeunload", event => {
        if (jobs.length || [...rejected.values()].some(item => item.volatile)) {
          event.preventDefault();
          event.returnValue = "";
        }
      });
      if (canWrite()) setStatus("Local storage ready.");
      else if (legacyReadError) setStatus("Legacy storage could not be checked. Logging is paused to protect your history.");
      else if (staleLegacySource) setStatus("Legacy data changed while opening storage. Reload saved records to review it.");
      else setStatus(migrationError || "Legacy history found. Open Settings to back it up and review migration.");
      renderPage();
    } catch (error) {
      setStatus("Storage could not open. Reload to try again or open Settings for recovery. " + error.message);
      renderPage();
    }
  }

  function showLocked() {
    opened = false;
    refreshSequence++;
    current = undefined;
    ThorCoach.lock();
    Object.assign(items, structuredClone(defaults));
    document.getElementById("nav").replaceChildren();
    document.getElementById("root").innerHTML = '<section><h2>Records locked on this device</h2>' +
      '<p>Sign in with the linked account to view these records.</p></section>' + ThorCloud.panel();
    ThorCloud.paint();
  }

  async function cloudChanged() {
    if (!opened) return;
    remote = true;
    showStatus();
    try { channel?.postMessage("committed"); } catch { /* Other tabs can reload. */ }
    if (saving) return;
    const update = retainView();
    const workoutOpen = !!document.querySelector("#root .set");
    try {
      await refresh(false);
      await loadRejected();
      if (opened && !saving && !workoutOpen) update();
    } catch {
      refreshNeeded = true;
      showStatus();
    }
  }

  async function loadRejected() {
    const pending = await storage.pendingConflicts();
    rejected = new Map([...rejected].filter(([, item]) => item.volatile));
    pending.sort((a, b) => a.queuedAt - b.queuedAt || a.sequence - b.sequence);
    for (const item of pending) rejected.set(item.id, item);
  }

  const blocked = lane => [...rejected.values()].find(item => item.lane === lane);

  function notifySaved() {
    ThorCloud.localChanged();
    try { channel?.postMessage("committed"); } catch { /* Other tabs can reload manually. */ }
  }

  function enqueue(lane, action, details, after) {
    if (!canWrite()) {
      setStatus("Logging is paused. Open Settings for storage recovery.");
      return;
    }
    jobs.push({ id: uuid(), lane, action, details, after, queuedAt: Date.now(), sequence: ++editSequence });
    showStatus();
    if (!failure) void drain();
  }

  async function keepRejected(job, message) {
    const { id, lane, details, queuedAt, sequence } = job;
    const item = { id, lane, details, queuedAt, sequence, message };
    try {
      await storage.keepConflict(item);
    } catch {
      item.volatile = true;
    }
    rejected.set(item.id, item);
  }

  async function drain() {
    if (saving || !jobs.length) return;
    saving = true;
    failure = null;
    setStatus("Saving on this device…");
    const completed = [];
    let conflictMessage;
    while (jobs.length) {
      const job = jobs[0];
      const prior = blocked(job.lane);
      try {
        if (prior) {
          conflictMessage = prior.message;
          await keepRejected(job, conflictMessage);
        } else {
          await job.action();
          if (job.after) completed.push(job.after);
          notifySaved();
        }
      } catch (error) {
        if (error.name !== "ConflictError") {
          failure = error;
          break;
        }
        conflictMessage = error.message;
        await keepRejected(job, conflictMessage);
      }
      jobs.shift();
    }
    try {
      await refresh(false);
      if (!failure) for (const after of completed) after();
      if (failure) {
        setStatus("Pending changes not saved. " + failure.message);
      } else if (!jobs.length) {
        setStatus(conflictMessage ? "Conflicting edit held for review. " + conflictMessage : "Saved on this device.");
      }
    } catch (error) {
      setStatus(failure ? "Pending changes not saved. " + failure.message :
        "Could not refresh the view. Saved records and held edits can be reviewed after reloading. " + error.message);
    } finally {
      saving = false;
      if (!failure && jobs.length) void drain();
    }
  }

  function retry() {
    void drain();
  }

  async function reload() {
    if (saving) return;
    if (!storage || !opened || legacyReadError) {
      location.reload();
      return;
    }
    saving = true;
    remote = false;
    try {
      await refresh();
      await loadRejected();
      refreshNeeded = false;
      const latest = localStorage.getItem(scope);
      await assessLegacy(latest);
      staleLegacySource = localStorage.getItem(scope) !== latest;
      setStatus(staleLegacySource ? "Legacy data changed again. Close old tabs and reload to review." :
        legacyRaw !== null ? migrationError || "Legacy history found. Open Settings to back it up and review migration." :
        "Loaded saved records on this device.");
      if (!dirtyForm()) renderPage();
    } catch (error) {
      refreshNeeded = true;
      setStatus("Could not reload saved records. " + error.message);
    } finally {
      saving = false;
      if (jobs.length && !failure) void drain();
    }
  }

  async function dismissConflict(id) {
    const item = rejected.get(id);
    if (!item || saving) return;
    if (!confirm("Keep the saved record and discard this held edit? Export unsaved edits first if you need a copy.")) return;
    const updateView = retainView();
    saving = true;
    try {
      await storage.dismissConflicts([id]);
      rejected.delete(id);
      await refresh();
      await loadRejected();
      setStatus("Held edit dismissed. Saved records were kept.");
      updateView();
    } catch (error) {
      setStatus("Could not review the held edit. " + error.message);
    } finally {
      saving = false;
      if (jobs.length && !failure) void drain();
    }
  }

  function activeSession(id, slot) {
    const sessions = current?.records.sessions || [];
    return id ? sessions.find(item => item.id === id) : sessions.find(item => item.slot === slot);
  }

  function editor({ date, day, id, name, phase, template, suggestion, placeholder, assigned }) {
    const slot = date + "-" + day;
    const session = activeSession(id, slot);
    const plan = session?.plan ?? assigned?.plan ?? template.map(([exercise, count, range]) => ({
      exercise, range, numbers: Array.from({ length: count }, (_, i) => i + 1)
    }));
    renderedWorkout = {
      id: session?.id, proposedId: uuid(), slot, date, day,
      lane: session?.slot ?? (session ? session.id : slot), reviewRevision: session?.revision ?? 0,
      name: session?.name ?? assigned?.name ?? name, phase: session?.phase ?? assigned?.phase ?? phase, plan,
      prescriptionId: session ? session.prescriptionId : assigned?.prescriptionId
    };
    const disabled = canWrite() ? "" : " disabled";
    const inputs = (row, group, set, hint) => [
      ["w", "Weight pounds", hint || "lb"], ["r", "Repetitions", "reps"], ["rir", "Reps in reserve", "RIR"]
    ].map(([field, label, hint]) =>
      '<input type="number" min="0" step="any" aria-label="' + label + '" placeholder="' + escaped(hint) +
      '" value="' + escaped(row?.[field]) + '" oninput="ThorLocal.edit(this,' + group + ',' + set + ',\'' + field + '\')"' +
      disabled + '>'
    ).join("") + '<input type="checkbox" aria-label="Completed" ' + (row?.done ? "checked " : "") +
      'oninput="ThorLocal.edit(this,' + group + ',' + set + ',\'done\')"' + disabled + '>';
    const html = plan.map(({ exercise, range, numbers, targets, progressionTarget }, group) =>
      '<div class="item"><strong>' + escaped(exercise) + '</strong>' +
      (range ? ' <small>' + numbers.length + ' × ' + escaped(range) + '</small>' : '') +
      (!targets && range ? suggestion(exercise, range, numbers.length) : '') +
      (progressionTarget ? '<p>' + escaped(progressionTarget) + '</p>' : '') +
      numbers.map(set => {
        const row = session?.rows.find(candidate => candidate.group === group && candidate.set === set);
        const target = targets?.find(candidate => candidate.ordinal === set);
        const hint = targets ? target?.load?.value ?? "" : range ? placeholder(exercise, range, numbers.length) : "";
        return (target ? '<small class="muted">Set ' + set + ' · ' + escaped(ThorCoach.targetLabel(target)) + '</small>' : '') +
          '<div class="set"><small>' + set + '</small>' + inputs(row, group, set, hint) + '</div>';
      }).join("") +
      '<details class="coach"><summary>Set effort and skips</summary>' + numbers.map(set => {
        const row = session?.rows.find(candidate => candidate.group === group && candidate.set === set);
        const onchange = field => ' onchange="ThorLocal.coachingEdit(this,' + group + ',' + set + ',\'' + field + '\')"';
        return '<div class="flex"><label>Set ' + set + ' RPE <input type="number" min="1" max="10" step="any" value="' +
          escaped(row?.rpe) + '"' + onchange("rpe") + disabled + '></label>' +
          '<label><input type="checkbox" data-skip="' + group + '-' + set + '"' + (row?.skipped ? ' checked' : '') +
          onchange("skipped") + disabled + '> Skip set ' + set + '</label></div>';
      }).join("") + '</details></div>'
    ).join("");
    return {
      name: renderedWorkout.name,
      phase: renderedWorkout.phase,
      personalized: Boolean(renderedWorkout.prescriptionId),
      html: html ? html + '<button class="gold" onclick="ThorLocal.finish()"' + disabled + '>Mark workout complete</button>' :
        '<div class="callout">No prescribed sets for this session.</div>'
    };
  }

  const expectedInputs = new WeakMap();
  function edit(input, group, set, field) {
    const run = renderedWorkout;
    const isCheck = field === "done";
    const parse = value => value === "" ? null : Number(value);
    const value = isCheck ? input.checked : parse(input.value);
    const row = input.closest(".set");
    const controls = row?.querySelectorAll("input");
    if (!isCheck && (input.validity.badInput || value !== null && (!Number.isFinite(value) || value < 0))) {
      setStatus("Input not saved. Enter a non-negative number or clear the field.");
      return;
    }
    if (isCheck && value && (!controls[0].value || !(Number(controls[1].value) > 0))) {
      input.checked = false;
      setStatus("Enter a weight and at least one rep before checking off this set.");
      return;
    }
    const initial = isCheck ? input.defaultChecked : parse(input.defaultValue);
    const expected = expectedInputs.has(input) ? expectedInputs.get(input) : initial ?? blank(field);
    const context = { w: parse(controls[0].value), r: parse(controls[1].value), done: controls[3].checked };
    expectedInputs.set(input, value);
    const patch = { group, set, field, value, expected, context };
    if (!isCheck && (field === "w" || field === "r") &&
      (!controls[0].value || !(Number(controls[1].value) > 0))) {
      controls[3].checked = false;
      expectedInputs.set(controls[3], false);
    }
    if (isCheck && value) {
      const skipped = document.querySelector('[data-skip="' + group + '-' + set + '"]');
      if (skipped) { skipped.checked = false; expectedInputs.set(skipped, false); }
    }
    saveSet(run, patch);
  }

  function coachingEdit(input, group, set, field) {
    const isSkip = field === "skipped";
    if (!input.validity.valid) {
      setStatus("RPE must be between 1 and 10.");
      return;
    }
    const parse = value => value === "" ? null : Number(value);
    const value = isSkip ? input.checked : parse(input.value);
    const initial = isSkip ? input.defaultChecked : parse(input.defaultValue);
    const expected = expectedInputs.has(input) ? expectedInputs.get(input) : initial;
    expectedInputs.set(input, value);
    saveSet(renderedWorkout, { group, set, field, value, expected });
  }

  function saveSet(run, patch) {
    enqueue(run.lane, async () => {
      const result = await storage.set(run, patch);
      if (run.reviewRevision === result.previousRevision) run.reviewRevision = result.revision;
    }, { kind: "set", run, patch });
  }

  function finish() {
    const run = renderedWorkout;
    if (!document.querySelector("#root .set input[type=checkbox]:checked")) {
      setStatus("Check at least one finished set before completing a workout.");
      return;
    }
    const controls = workoutInputs();
    enqueue(run.lane, () => storage.finish(run), { kind: "finish", run }, () => {
      if (renderedWorkout === run && workoutInputs() === controls && document.querySelector("#root .set")) renderPage();
      if (confirm("Workout saved on this device. Download a backup now?")) void backup();
    });
  }

  function workoutInputs() {
    return JSON.stringify(Array.from(document.querySelectorAll("#root .item input"), input =>
      input.type === "checkbox" ? input.checked : input.value));
  }

  function refreshSubmittedForm(form) {
    const fields = JSON.stringify([...new FormData(form)]);
    return () => {
      if (form.isConnected && JSON.stringify([...new FormData(form)]) === fields) renderPage();
    };
  }

  function append(collection, data, form) {
    const record = { id: uuid(), data, createdAt: new Date().toISOString() };
    enqueue(record.id, () => storage.append(collection, record), { kind: collection, record }, refreshSubmittedForm(form));
  }

  function updateSettings(data, form) {
    const changes = Object.entries(data).map(([id, change]) => ({ id, ...change }));
    enqueue("settings", () => storage.settings(changes), { kind: "settings", changes }, refreshSubmittedForm(form));
  }

  async function assessLegacy(raw) {
    if (legacyRaw !== raw) backupStarted = false;
    legacyRaw = raw;
    migration = null;
    migrationError = null;
    if (raw === null) return;
    try {
      migration = await ThorStorage.prepareLegacy(raw, scope, exercises);
      if (current.records.archives.some(archive => archive.id === migration.id)) {
        legacyRaw = null;
        migration = null;
      }
    } catch (error) {
      const recovery = await ThorStorage.recoveryArchive(raw, scope);
      if (current.records.archives.some(archive => archive.id === recovery.id && archive.raw === raw)) {
        legacyRaw = null;
      } else {
        migrationError = error.message;
      }
    }
  }

  function retainView() {
    const root = document.getElementById("root");
    const section = root.firstElementChild;
    const fields = fieldState(root);
    const alreadyDirty = dirtyForm();
    return () => {
      if (!alreadyDirty && root.firstElementChild === section && fieldState(root) === fields) renderPage();
    };
  }

  function fieldState(root) {
    return JSON.stringify([...root.querySelectorAll("input:not([type=file]), textarea, select")].map(input =>
      input.type === "checkbox" || input.type === "radio" ? input.checked : input.value));
  }

  function dirtyForm() {
    return [...document.querySelectorAll("#root form input, #root form textarea")].some(input =>
      input.type === "checkbox" || input.type === "radio" ? input.checked !== input.defaultChecked :
        input.value !== input.defaultValue);
  }

  function migrationPanel() {
    if (legacyReadError) return '<section><h2>Legacy storage unavailable</h2><p>Open this page in the original browser profile and reload.</p></section>';
    if (legacyRaw === null) return "";
    const plan = migration?.counts;
    return '<section><h2>Review legacy migration</h2><p>Close other Project THOR tabs. Save and keep a copy of the original legacy file before importing.</p>' +
      '<button type="button" onclick="ThorLocal.downloadLegacy()">Download original legacy data</button>' +
      (!plan ? '<p role="alert">' + escaped(migrationError || "Migration is unavailable until local storage opens.") + '</p>' :
        '<p>Preview · ' + plan.workouts + ' workouts · ' + plan.meals + ' meals · ' + plan.recoveredDrafts +
        ' additional recovered drafts · ' + plan.duplicateSlots + ' repeated workout slots. Repeated sessions are preserved.</p>' +
        '<button type="button" onclick="ThorLocal.migrate()"' + (backupStarted ? "" : " disabled") + '>Confirm backup and migrate</button>') +
      '</section>';
  }

  function downloadLegacy() {
    if (typeof legacyRaw !== "string") return;
    download(legacyRaw, scope + "-original.txt", "text/plain");
    backupStarted = true;
    renderPage();
  }

  async function migrate() {
    if (!migration || !backupStarted || saving) return;
    if (!confirm("Confirm that you saved the original backup and closed older Project THOR tabs. Migrate this profile?")) return;
    const updateView = retainView();
    saving = true;
    setStatus("Migrating locally…");
    try {
      const reviewed = legacyRaw;
      if (localStorage.getItem(scope) !== reviewed) {
        staleLegacySource = true;
        throw new Error("Legacy data changed. Reload and back up the latest copy.");
      }
      await storage.importLegacy(migration, exercises);
      await afterImport(reviewed, "Legacy history migrated locally. Original browser data is available for rollback.", updateView);
    } catch (error) {
      setStatus("Migration could not complete. " + error.message);
    } finally {
      saving = false;
    }
  }

  async function afterImport(reviewed, success, updateView) {
    try {
      await refresh();
      const latest = localStorage.getItem(scope);
      await assessLegacy(latest);
      staleLegacySource = localStorage.getItem(scope) !== latest;
      const changed = staleLegacySource || (latest !== reviewed && legacyRaw !== null);
      const issues = legacyIssues().length;
      setStatus(changed ? "Reviewed snapshot committed. Legacy data changed during import. Back up and review the latest snapshot." :
        success + (issues ? " Review legacy overlaps in Settings. Original records were archived." : ""));
      notifySaved();
      updateView();
    } catch (error) {
      refreshNeeded = true;
      setStatus("Import committed. Could not refresh this view. Reload to verify the saved history. " + error.message);
    }
  }

  async function backup() {
    if (!storage) return;
    try {
      const snapshot = await storage.snapshot();
      download(JSON.stringify(snapshot, null, 2), scope + "-backup-v" + snapshot.schemaVersion + ".json", "application/json");
    } catch (error) {
      setStatus("Could not export saved records. " + error.message);
    }
  }

  function exportArchived() {
    const archives = current?.records.archives || [];
    for (const archive of archives) download(archive.raw, scope + "-" + archive.id + ".txt", "text/plain");
  }

  function exportUnsaved() {
    download(JSON.stringify({
      format: "project-thor-unsaved-edits", scope,
      edits: [...rejected.values()].map(item => ({ ...item.details, reason: item.message })).concat(jobs.map(job => job.details))
    }, null, 2), scope + "-unsaved.json", "application/json");
  }

  async function restore(event) {
    const input = event.target;
    const file = input.files[0];
    if (!file) return;
    input.value = "";
    if (!storage || saving || jobs.length || !opened) {
      setStatus("Finish or recover pending edits before importing a backup.");
      return;
    }
    const reviewed = legacyRaw, updateView = retainView();
    saving = true;
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw);
      const legacy = parsed?.format === undefined
        ? await ThorStorage.prepareLegacy(raw, scope, exercises) : null;
      const snapshot = legacy ? legacy.backup : parsed;
      ThorStorage.validateBackup(snapshot, scope);
      const recover = migrationError && legacyRaw !== null && !legacy;
      const { sessions, entries } = snapshot.records;
      if (recover && !backupStarted) {
        throw new Error("Download the unreadable original legacy data before restoring.");
      }
      if (!confirm("Import into " + scope + "? Preview: " + sessions.length + " workouts and " +
        entries.length + " nutrition, measurement, cardio and check-in records. Existing saved records are preserved." +
        (recover ? " Confirm you saved the original legacy file. The unreadable snapshot will be archived locally." : ""))) return;
      if (recover) {
        if (localStorage.getItem(scope) !== legacyRaw) throw new Error("Legacy data changed. Reload and back up the latest copy.");
        const archive = await ThorStorage.recoveryArchive(legacyRaw, scope);
        if (!snapshot.records.archives.some(record => record.id === archive.id && record.raw === archive.raw)) {
          snapshot.records.archives.push(archive);
        }
      }
      await ThorCoach.validateBackup(snapshot.records.coaching);
      if (legacy) await storage.importLegacy(legacy, exercises);
      else await storage.importBackup(snapshot);
      await afterImport(reviewed, "Backup restored locally. Existing records were preserved.", updateView);
    } catch (error) {
      setStatus("Backup import could not complete. " + error.message);
    } finally {
      saving = false;
      if (jobs.length) void drain();
    }
  }

  function recoveryPanel() {
    const edits = [...rejected.values()].map(item => {
      const { details } = item;
      const label = details.run?.date ? details.run.date + " · " + details.run.name : details.kind;
      const attempt = details.patch ? " Attempted " + details.patch.field + " = " + JSON.stringify(details.patch.value) + "." : "";
      return '<li><strong>' + escaped(label) + '</strong> · ' + escaped(item.message + attempt) +
        ' <button onclick="ThorLocal.dismissConflict(\'' + escaped(item.id) + '\')">Keep saved record</button></li>';
    });
    const issues = legacyIssues();
    return (edits.length ? '<section><h2>Unresolved edits</h2><p>These edits are held separately from saved records. Export them before dismissing an edit you want to re-enter.</p><ul>' +
      edits.join("") + '</ul></section>' : "") +
      (issues.length ? '<section><h2>Legacy overlaps to review</h2><p>Saved history was kept. Download the archived sources from backup settings to review differing records.</p><ul>' +
        issues.map(issue => '<li>' + escaped(issue.label + " · " + issue.reason) + '</li>').join("") + '</ul></section>' : "");
  }

  const panel = () => migrationPanel() + recoveryPanel() + '<section><h2>Privacy &amp; backup</h2>' +
    '<p>Records are stored on this device. Export backups before clearing browser data or switching profiles.</p>' +
    '<button class="gold" onclick="ThorLocal.backup()">Export JSON backup</button> ' +
    '<button onclick="csv()">Export workout CSV</button>' +
    (current?.records.archives.length ? ' <button onclick="ThorLocal.exportArchived()">Download archived legacy data</button>' : '') +
    '<p><label>Import JSON backup <input type="file" accept=".json,.txt" onchange="ThorLocal.restore(event)"></label></p></section>';

  return { init, panel, editor, edit, coachingEdit, finish, append, updateSettings, retry, reload, dismissConflict, downloadLegacy,
    migrate, backup, exportArchived, exportUnsaved, restore, status: showStatus, canWrite, coachingSaved: notifySaved };
})();
