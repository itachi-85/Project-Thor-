"use strict";

const ThorStorage = (() => {
  const VERSION = 1;
  const DATABASE = "project-thor-records";
  const stores = ["sessions", "entries", "preferences", "archives"];
  const collections = ["meals", "walks", "measurements", "checkins"];
  const keys = ["thor-app-v1", "thor-phase1-v1"];
  const fields = ["w", "r", "rir", "done"];
  const uuid = () => crypto.randomUUID();
  const isoDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  const identifier = value => typeof value === "string" && /^[a-z0-9-]{1,120}$/.test(value);
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const numeric = value => typeof value === "number" && Number.isFinite(value);
  const numberOrNull = value => value === "" || value == null ? null : Number(value);
  const populated = row => fields.some(field => field === "done" ? row[field] === true : row[field] != null);
  const blank = field => field === "done" ? false : null;
  const equivalent = (a, b) => canonical(a) === canonical(b);

  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (object(value)) return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
    return JSON.stringify(value);
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  const conflict = message => Object.assign(new Error(message), { name: "ConflictError" });

  function request(result) {
    return new Promise((resolve, reject) => {
      result.onsuccess = () => resolve(result.result);
      result.onerror = () => reject(result.error);
    });
  }

  async function open(scope) {
    assert(keys.includes(scope), "Unknown Project THOR profile.");
    const opening = indexedDB.open(DATABASE, VERSION);
    opening.onupgradeneeded = () => {
      for (const name of stores) {
        const store = opening.result.createObjectStore(name, { keyPath: ["scope", "id"] });
        store.createIndex("scope", "scope");
        if (name === "sessions") store.createIndex("slot", ["scope", "slot"], { unique: true });
      }
    };
    // Leave existing clients free to close their connection during a schema upgrade.
    const database = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
      opening.onblocked = () => reject(new Error("Close other Project THOR tabs and reload to open storage."));
    });
    database.onversionchange = () => database.close();

    function transact(names, mode, action) {
      const tx = mode === "readwrite"
        ? database.transaction(names, mode, { durability: "strict" })
        : database.transaction(names, mode);
      const completed = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error || new Error("Storage transaction interrupted."));
      });
      // Register both sides immediately, including when a request fails before commit.
      return Promise.all([completed, (async () => {
        try {
          return await action(Object.fromEntries(names.map(name => [name, tx.objectStore(name)])));
        } catch (error) {
          try { tx.abort(); } catch { /* Transaction already finished. */ }
          throw error;
        }
      })()]).then(([, value]) => value);
    }

    const get = (store, id) => request(store.get([scope, id]));
    const put = (store, data) => request(store.put({ ...data, scope }));
    const list = store => request(store.index("scope").getAll(scope));

    return {
      async snapshot({ includeArchives = true } = {}) {
        const names = includeArchives ? stores : stores.filter(name => name !== "archives");
        const records = await transact(names, "readonly", tables => Promise.all(
          names.map(async name => [name, (await list(tables[name])).map(({ scope, ...record }) => record)])
        ));
        return { format: "project-thor-backup", schemaVersion: VERSION, scope, records: Object.fromEntries(records) };
      },

      async set(run, edit) {
        return transact(["sessions"], "readwrite", async ({ sessions }) => {
          const saved = run.id
            ? await get(sessions, run.id)
            : await request(sessions.index("slot").get([scope, run.slot]));
          if (run.id && !saved) throw conflict("This workout is no longer available.");
          const session = saved || {
            id: run.proposedId, slot: run.slot, date: run.date, day: run.day,
            name: run.name, phase: run.phase, plan: run.plan, rows: [],
            status: "in-progress", createdAt: new Date().toISOString()
          };
          if (!equivalent(session.plan, run.plan)) {
            throw conflict("Another tab started this workout with a different prescription. Reopen the saved workout.");
          }
          const group = session.plan[edit.group];
          assert(group?.numbers.includes(edit.set) && fields.includes(edit.field), "Unknown workout set.");
          const row = session.rows.find(row => row.group === edit.group && row.set === edit.set) || {
            id: uuid(), group: edit.group, set: edit.set, w: null, r: null, rir: null, done: false
          };
          if (row[edit.field] !== edit.expected && row[edit.field] !== edit.value) {
            throw conflict("Another tab changed this set field. Reload saved records before editing it again.");
          }
          if (saved && row[edit.field] === edit.value) return saved;
          if (edit.field === "done" && edit.value && (row.w === null || !(row.r > 0))) {
            throw new Error("Enter a weight and at least one rep before checking off this set.");
          }
          if (edit.field === "done" && edit.value && (row.w !== edit.context.w || row.r !== edit.context.r)) {
            throw conflict("Another tab changed the weight or reps for this set. Reload before checking it off.");
          }
          if (row.done && !edit.context.done &&
            (edit.field === "w" && edit.value === null || edit.field === "r" && !(edit.value > 0))) {
            throw conflict("Another tab checked off this set. Reload before clearing it.");
          }
          row[edit.field] = edit.value;
          if (row.w === null || !(row.r > 0)) row.done = false;
          if (!session.rows.includes(row)) session.rows.push(row);
          if (!session.rows.some(row => row.done)) session.status = "in-progress";
          session.updatedAt = new Date().toISOString();
          await put(sessions, session);
          return session;
        });
      },

      async finish(run) {
        return transact(["sessions"], "readwrite", async ({ sessions }) => {
          const saved = run.id
            ? await get(sessions, run.id)
            : await request(sessions.index("slot").get([scope, run.slot]));
          assert(saved?.rows.some(row => row.done), "Check at least one finished set.");
          saved.status = "complete";
          saved.updatedAt = new Date().toISOString();
          await put(sessions, saved);
          return saved;
        });
      },

      async append(collection, record) {
        validateEntry({ ...record, collection });
        return transact(["entries"], "readwrite", async ({ entries }) => {
          if (!await get(entries, record.id)) await put(entries, { ...record, collection });
        });
      },

      async settings(changes) {
        return transact(["preferences"], "readwrite", async ({ preferences }) => {
          for (const { id, expected, value } of changes) {
            validatePreference({ id, value });
            const record = await get(preferences, id);
            if (record && record.value !== expected && record.value !== value) {
              throw conflict("Another tab changed these settings. Reload saved records before editing.");
            }
            await put(preferences, { id, value });
          }
        });
      },

      async importBackup(backup, migrationId) {
        validateBackup(backup, scope);
        return transact(stores, "readwrite", async tables => {
          if (migrationId && await get(tables.archives, migrationId)) return false;
          for (const name of stores) {
            for (const record of backup.records[name]) {
              const old = await get(tables[name], record.id);
              if (old) {
                const { scope, ...existing } = old;
                const { slot, ...withoutSlot } = record;
                const sameDetachedSession = name === "sessions" && slot &&
                  !existing.slot && equivalent(existing, withoutSlot);
                if (!sameDetachedSession && !equivalent(existing, record)) {
                  throw conflict("Backup contains an ID with different saved data. Restore it in an empty browser profile to review both copies.");
                }
                continue;
              }
              if (name === "sessions" && record.slot &&
                await request(tables.sessions.index("slot").get([scope, record.slot]))) {
                // Keep distinct histories. Only one workout owns the default date/template slot.
                const { slot, ...additional } = record;
                await put(tables[name], additional);
              } else {
                await put(tables[name], record);
              }
            }
          }
          return true;
        });
      }
    };
  }

  function serializedValue(value) {
    return value === null || typeof value === "string" || typeof value === "boolean" || numeric(value);
  }

  function validateBackup(backup, scope) {
    assert(backup?.format === "project-thor-backup" && backup.schemaVersion === VERSION &&
      backup.scope === scope && object(backup.records), "Unsupported backup version or Project THOR profile.");
    for (const store of stores) {
      const records = backup.records[store];
      assert(Array.isArray(records), "Backup is missing " + store + ".");
      const ids = new Set();
      for (const record of records) {
        assert(object(record) && identifier(record.id) && !ids.has(record.id), "Invalid or repeated record ID.");
        ids.add(record.id);
        if (store === "sessions") validateSession(record);
        if (store === "entries") validateEntry(record);
        if (store === "preferences") validatePreference(record);
        if (store === "archives") {
          assert(typeof record.raw === "string" && record.source === scope,
            "Invalid or mismatched legacy archive.");
        }
      }
    }
  }

  function validateEntry(record) {
    assert(collections.includes(record.collection) && object(record.data) && isoDate(record.data.date) &&
      typeof record.createdAt === "string" && Object.values(record.data).every(serializedValue) &&
      (record.order === undefined || Number.isSafeInteger(record.order)), "Invalid log entry.");
    if (record.collection === "meals") {
      assert(["cal", "p", "c", "f"].every(key => numeric(record.data[key])), "Invalid meal totals.");
    }
  }

  function validatePreference(record) {
    const numericKeys = ["cal", "p", "c", "f", "weight", "waist", "neck"];
    assert(record.id === "start" ? isoDate(record.value) :
      numericKeys.includes(record.id) && numeric(record.value), "Invalid training preference.");
  }

  function validateSession(session) {
    assert(isoDate(session.date) && Number.isInteger(session.day) && session.day >= 0 && session.day <= 6 &&
      typeof session.name === "string" && typeof session.phase === "string" &&
      typeof session.createdAt === "string" && typeof session.updatedAt === "string" &&
      ["in-progress", "complete"].includes(session.status) &&
      (session.slot === undefined || session.slot === session.date + "-" + session.day) &&
      Array.isArray(session.plan) && Array.isArray(session.rows), "Invalid workout session.");
    for (const group of session.plan) {
      assert(object(group) && typeof group.exercise === "string" && typeof group.range === "string" &&
        Array.isArray(group.numbers) && group.numbers.length && new Set(group.numbers).size === group.numbers.length &&
        group.numbers.every(n => Number.isSafeInteger(n) && n > 0), "Invalid workout prescription.");
    }
    const ids = new Set();
    const positions = new Set();
    for (const row of session.rows) {
      const pos = row?.group + "-" + row?.set;
      assert(object(row) && identifier(row.id) && !ids.has(row.id) && !positions.has(pos) &&
        Number.isInteger(row.group) && session.plan[row.group]?.numbers.includes(row.set) &&
        ["w", "r", "rir"].every(field => row[field] === null || numeric(row[field])) &&
        typeof row.done === "boolean", "Invalid workout set.");
      ids.add(row.id);
      positions.add(pos);
    }
  }

  async function digest(value) {
    const checksum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(checksum), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function recoveryArchive(raw, scope) {
    return { id: "unreadable-" + await digest(raw), source: scope, raw };
  }

  async function prepareLegacy(raw, scope, exercises) {
    let original;
    try { original = JSON.parse(raw); }
    catch { throw new Error("Legacy JSON cannot be read. Download the original for recovery."); }
    assert(object(original) && ["workouts", "meals", "measurements"].every(name =>
      Array.isArray(original[name])), "Unrecognized legacy backup. Preserve the original for recovery.");
    const id = await digest(canonical(original));
    const records = Object.fromEntries(stores.map(name => [name, []]));
    records.archives.push({ id, source: scope, raw });
    const counts = { workouts: original.workouts.length, meals: original.meals.length, recoveredDrafts: 0, duplicateSlots: 0 };
    for (const collection of collections) {
      const items = original[collection] ?? [];
      assert(Array.isArray(items), "Invalid legacy " + collection + ".");
      items.forEach((data, index) => {
        assert(object(data), "Invalid legacy " + collection + " entry.");
        // Keep the exact source in the archive. The app consumes scalar form values.
        const values = Object.fromEntries(Object.entries(data).filter(([, value]) => serializedValue(value)));
        if (collection === "meals") {
          for (const field of ["cal", "p", "c", "f"]) values[field] = numberOrNull(values[field]) ?? 0;
        }
        records.entries.push({
          id: uuid(), collection, data: values,
          createdAt: (isoDate(data.date) ? data.date : "1970-01-01") + "T00:00:00.000Z",
          // Keeps the original order when multiple legacy records share a date.
          order: index
        });
      });
    }
    for (const [name, value] of [
      ["start", original.start],
      ...["cal", "p", "c", "f"].map(field => [field, original.targets?.[field]]),
      ...["weight", "waist", "neck"].map(field => [field, original.baseline?.[field]])
    ]) {
      if (value != null && value !== "") records.preferences.push({ id: name, value: name === "start" ? value : Number(value) });
    }

    const claimedSlots = new Set();
    for (const workout of original.workouts) {
      assert(object(workout) && isoDate(workout.date) && Array.isArray(workout.sets), "Invalid legacy workout.");
      const guessedDay = exercises.findIndex(group => group[0] === workout.name);
      const day = workout.day == null ? Math.max(0, guessedDay) : Number(workout.day);
      const slot = workout.date + "-" + day;
      const session = legacySession(workout.date, day, workout.name ?? "Legacy workout", workout.phase, workout.updatedAt);
      if (!claimedSlots.has(slot)) session.slot = slot;
      else counts.duplicateSlots++;
      claimedSlots.add(slot);
      const inferredNumbers = new Map();
      for (const source of workout.sets) {
        assert(object(source) && typeof source.exercise === "string", "Invalid legacy workout set.");
        const set = Number(source.set ?? (inferredNumbers.get(source.exercise) || 0) + 1);
        inferredNumbers.set(source.exercise, Math.max(set, inferredNumbers.get(source.exercise) || 0));
        addLegacyRow(session, source.exercise, set, {
          w: numberOrNull(source.weight), r: numberOrNull(source.reps),
          rir: numberOrNull(source.rir), done: source.done === true || source.done === undefined && workout.status == null
        });
      }
      session.status = workout.status === "complete" || (workout.status == null && session.rows.some(row => row.done))
        ? "complete" : "in-progress";
      records.sessions.push(session);
    }

    const drafts = original.drafts ?? {};
    assert(object(drafts), "Invalid legacy draft collection.");
    for (const [key, draft] of Object.entries(drafts)) {
      const slot = /^(\d{4}-\d{2}-\d{2})-([0-6])$/.exec(key);
      assert(slot && isoDate(slot[1]) && object(draft), "Invalid legacy draft date or template.");
      const day = Number(slot[2]);
      const recovered = legacySession(slot[1], day, exercises[day][0] + " (recovered draft)", "", "");
      const candidates = records.sessions.filter(session => session.date === slot[1] && session.day === day);
      for (const [position, item] of Object.entries(draft)) {
        const indices = /^(\d+)_(\d+)$/.exec(position);
        assert(indices && object(item), "Invalid legacy draft set position.");
        const exercise = Number(indices[1]);
        const set = Number(indices[2]) + 1;
        const name = exercises[day][1][exercise]?.[0];
        const row = { w: numberOrNull(item.w), r: numberOrNull(item.r), rir: numberOrNull(item.rir), done: item.done === true };
        if (!populated(row)) continue;
        // Old drafts stored positions only. Treat a projection as duplicate only when
        // all recorded fields match a known session at the corresponding position.
        const matches = name && candidates.some(session => session.rows.some(saved =>
          session.plan[saved.group].exercise === name && saved.set === set &&
          saved.w === (row.w ?? 0) && saved.r === (row.r ?? 0) && saved.rir === row.rir && saved.done === row.done));
        if (!matches) addLegacyRow(recovered, "Legacy exercise " + (exercise + 1) + (name ? " · " + name : ""), set, row);
      }
      if (recovered.rows.length) {
        if (!claimedSlots.has(key)) recovered.slot = key;
        claimedSlots.add(key);
        records.sessions.push(recovered);
        counts.recoveredDrafts++;
      }
    }

    const backup = { format: "project-thor-backup", schemaVersion: VERSION, scope, records };
    validateBackup(backup, scope);
    return { id, backup, counts };
  }

  function legacySession(date, day, name, phase, timestamp) {
    const time = typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
      ? new Date(timestamp).toISOString() : date + "T00:00:00.000Z";
    return {
      id: uuid(), date, day, name: String(name), phase: typeof phase === "string" ? phase : "",
      status: "in-progress", createdAt: time, updatedAt: time, plan: [], rows: []
    };
  }

  function addLegacyRow(session, exercise, set, values) {
    let group = session.plan.findIndex(group => group.exercise === exercise && !group.numbers.includes(set));
    if (group === -1) {
      group = session.plan.length;
      session.plan.push({ exercise, range: "", numbers: [] });
    }
    session.plan[group].numbers.push(set);
    session.rows.push({ id: uuid(), group, set, ...values });
  }

  function workout(session) {
    return {
      id: session.id, date: session.date, day: session.day, name: session.name,
      phase: session.phase, status: session.status, updatedAt: session.updatedAt,
      sets: session.rows.filter(populated).map(row => ({
        id: row.id, exercise: session.plan[row.group].exercise, set: row.set,
        weight: row.w, reps: row.r, rir: row.rir, done: row.done
      }))
    };
  }

  return { open, uuid, isoDate, populated, blank, validateBackup, prepareLegacy, recoveryArchive, workout };
})();
