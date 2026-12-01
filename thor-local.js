"use strict";

// Shared browser UI for the transactional store. Page-specific training rules stay
// in the existing pages so both programs retain their current behavior.
const ThorLocal = (() => {
  const { uuid, isoDate, blank, populated, workout } = ThorStorage;
  let scope, defaults, exercises, renderPage, items, preferences, storage, channel, current, legacyRaw;
  let phaseMeasurements, migration, migrationError, backupStarted, legacyReadError, opened = false;
  let jobs = [], saving = false, failure, message = "Opening local storage…";
  let remote = false, lastEditSaved = false;
  let renderedWorkout;
  const escaped = text => String(text ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const statusElement = () => document.getElementById("storage-alert");
  const canWrite = () => opened && legacyRaw === null && !legacyReadError;

  function showStatus() {
    const banner = statusElement();
    banner.textContent = message;
    const retry = document.getElementById("retry-local");
    const reload = document.getElementById("reload-local");
    const exportDraft = document.getElementById("export-draft");
    retry.hidden = !failure || failure.name === "ConflictError";
    reload.hidden = !failure && !remote;
    exportDraft.hidden = !jobs.length;
  }

  function setStatus(text) {
    message = text;
    showStatus();
  }

  async function refresh(includeArchives = true) {
    const next = await storage.snapshot({ includeArchives });
    if (!includeArchives) next.records.archives = current.records.archives;
    current = next;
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
      '<button id="export-draft" onclick="ThorLocal.exportUnsaved()" hidden>Export unsaved edits</button></div>');
    statusElement().setAttribute("aria-live", "polite");
    try { legacyRaw = localStorage.getItem(scope); }
    catch (error) { legacyReadError = error; }
    try {
      storage = await ThorStorage.open(scope);
      await refresh();
      if (legacyRaw !== null && !legacyReadError) {
        try {
          migration = await ThorStorage.prepareLegacy(legacyRaw, scope, exercises);
          if (current.records.archives.some(archive => archive.id === migration.id)) {
            legacyRaw = null;
            migration = null;
          }
        } catch (error) {
          const recovery = await ThorStorage.recoveryArchive(legacyRaw, scope);
          if (current.records.archives.some(archive => archive.id === recovery.id && archive.raw === legacyRaw)) {
            legacyRaw = null;
          } else {
            migrationError = error.message;
          }
        }
      }
      opened = true;
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel("project-thor-records-" + scope);
        channel.onmessage = () => {
          remote = true;
          if (canWrite() && !jobs.length && !saving) {
            setStatus((lastEditSaved ? "Saved on this device. " : "") +
              "Another tab updated records. Reload to see them here.");
          }
        };
      }
      window.addEventListener("beforeunload", event => {
        if (jobs.length) {
          event.preventDefault();
          event.returnValue = "";
        }
      });
      if (canWrite()) setStatus("Local storage ready.");
      else if (legacyReadError) setStatus("Legacy storage could not be checked. Logging is paused to protect your history.");
      else setStatus(migrationError || "Legacy history found. Open Settings to back it up and review migration.");
      renderPage();
    } catch (error) {
      setStatus("Storage could not open. Reload to try again or open Settings for recovery. " + error.message);
      renderPage();
    }
  }

  function enqueue(action, details, after) {
    if (!canWrite()) {
      setStatus("Logging is paused. Open Settings for storage recovery.");
      return;
    }
    jobs.push({ action, details, after });
    showStatus();
    if (!failure) void drain();
  }

  async function drain() {
    if (saving || !jobs.length) return;
    saving = true;
    failure = null;
    setStatus("Saving on this device…");
    const completed = [];
    while (jobs.length) {
      const job = jobs[0];
      try {
        await job.action();
        jobs.shift();
        lastEditSaved = true;
        if (job.after) completed.push(job.after);
        channel?.postMessage("committed");
      } catch (error) {
        failure = error;
        break;
      }
    }
    try {
      await refresh(false);
      if (!failure) for (const after of completed) after();
      if (failure) {
        setStatus("Pending changes not saved. " + failure.message);
      } else if (!jobs.length) {
        setStatus(remote ? "Saved on this device. Another tab also updated records. Reload to see them here." :
          "Saved on this device.");
      }
    } catch (error) {
      setStatus(failure ? "Pending changes not saved. " + failure.message :
        "Saved on this device. Reload to refresh the view. " + error.message);
    } finally {
      saving = false;
      if (!failure && jobs.length) void drain();
    }
  }

  function retry() {
    if (failure?.name !== "ConflictError") void drain();
  }

  async function reload() {
    if (saving) return;
    if (jobs.length && !confirm("Discard the unsaved edits in this tab and load saved records? Export unsaved edits first if needed.")) return;
    jobs = [];
    failure = null;
    remote = false;
    if (!storage || !opened || legacyRaw !== null || legacyReadError) {
      location.reload();
      return;
    }
    saving = true;
    try {
      await refresh();
      setStatus("Loaded saved records on this device.");
      renderPage();
    } catch (error) {
      setStatus("Could not reload saved records. " + error.message);
    } finally {
      saving = false;
      if (jobs.length) void drain();
    }
  }

  function activeSession(id, slot) {
    const sessions = current?.records.sessions || [];
    return id ? sessions.find(item => item.id === id) : sessions.find(item => item.slot === slot);
  }

  function editor({ date, day, id, name, phase, template, suggestion, placeholder }) {
    const slot = date + "-" + day;
    const session = activeSession(id, slot);
    const plan = session?.plan ?? template.map(([exercise, count, range]) => ({
      exercise, range, numbers: Array.from({ length: count }, (_, i) => i + 1)
    }));
    renderedWorkout = {
      id: session?.id, proposedId: uuid(), slot, date, day,
      name: session?.name ?? name, phase: session?.phase ?? phase, plan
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
    const html = plan.map(({ exercise, range, numbers }, group) =>
      '<div class="item"><strong>' + escaped(exercise) + '</strong>' +
      (range ? ' <small>' + numbers.length + ' × ' + escaped(range) + '</small>' : '') +
      (range ? suggestion(exercise, range, numbers.length) : '') +
      numbers.map(set => {
        const row = session?.rows.find(candidate => candidate.group === group && candidate.set === set);
        return '<div class="set"><small>' + set + '</small>' +
          inputs(row, group, set, range ? placeholder(exercise, range, numbers.length) : "") + '</div>';
      }).join("") + '</div>'
    ).join("");
    return {
      name: renderedWorkout.name,
      phase: renderedWorkout.phase,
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
    enqueue(() => storage.set(run, patch), { kind: "set", run, patch });
  }

  function finish() {
    const run = renderedWorkout;
    if (!document.querySelector("#root .set input[type=checkbox]:checked")) {
      setStatus("Check at least one finished set before completing a workout.");
      return;
    }
    enqueue(() => storage.finish(run), { kind: "finish", run }, () => {
      renderPage();
      if (confirm("Workout saved on this device. Download a backup now?")) void backup();
    });
  }

  function append(collection, data) {
    const record = { id: uuid(), data, createdAt: new Date().toISOString() };
    enqueue(() => storage.append(collection, record), { kind: collection, record }, renderPage);
  }

  function updateSettings(data) {
    const changes = Object.entries(data).map(([id, change]) => ({ id, ...change }));
    enqueue(() => storage.settings(changes), { kind: "settings", changes }, renderPage);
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
    saving = true;
    setStatus("Migrating locally…");
    try {
      if (localStorage.getItem(scope) !== legacyRaw) throw new Error("Legacy data changed. Reload and back up the latest copy.");
      await storage.importBackup(migration.backup, migration.id);
      await refresh();
      legacyRaw = null;
      migration = null;
      channel?.postMessage("committed");
      setStatus("Legacy history migrated locally. Original browser data is available for rollback.");
      renderPage();
    } catch (error) {
      setStatus("Migration could not complete. " + error.message);
    } finally {
      saving = false;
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
      edits: jobs.map(job => job.details)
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
      await storage.importBackup(snapshot, legacy?.id);
      await refresh();
      if (recover) {
        legacyRaw = null;
        migrationError = null;
      }
      if (migration && current.records.archives.some(archive => archive.id === migration.id)) {
        legacyRaw = null;
        migration = null;
      }
      channel?.postMessage("committed");
      setStatus("Backup restored locally. Existing records were preserved.");
      renderPage();
    } catch (error) {
      setStatus("Backup import could not complete. " + error.message);
    } finally {
      saving = false;
      if (jobs.length) void drain();
    }
  }

  const panel = () => migrationPanel() + '<section><h2>Privacy &amp; backup</h2>' +
    '<p>Records are stored on this device. Export backups before clearing browser data or switching profiles.</p>' +
    '<button class="gold" onclick="ThorLocal.backup()">Export JSON backup</button> ' +
    '<button onclick="csv()">Export workout CSV</button>' +
    (current?.records.archives.length ? ' <button onclick="ThorLocal.exportArchived()">Download archived legacy data</button>' : '') +
    '<p><label>Import JSON backup <input type="file" accept=".json,.txt" onchange="ThorLocal.restore(event)"></label></p></section>';

  return { init, panel, editor, edit, finish, append, updateSettings, retry, reload, downloadLegacy,
    migrate, backup, exportArchived, exportUnsaved, restore, status: showStatus, canWrite };
})();
