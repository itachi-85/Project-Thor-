"use strict";

const ThorStorage = (() => {
  const VERSION = 1;
  const DATABASE_VERSION = 5;
  const DATABASE = "project-thor-records";
  const stores = ["sessions", "entries", "preferences", "archives", "coaching"];
  const collections = ["meals", "walks", "measurements", "checkins"];
  const keys = ["thor-app-v1", "thor-phase1-v1"];
  const fields = ["w", "r", "rir", "done", "rpe", "skipped"];
  const uuid = () => crypto.randomUUID();
  const isoDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  const identifier = value => typeof value === "string" && /^[a-z0-9-]{1,120}$/.test(value);
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const numeric = value => typeof value === "number" && Number.isFinite(value);
  const numberOrNull = value => value === "" || value == null ? null : Number(value);
  const booleanField = field => field === "done" || field === "skipped";
  const populated = row => fields.some(field => booleanField(field) ? row[field] === true : row[field] != null);
  const blank = field => booleanField(field) ? false : null;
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
    const opening = indexedDB.open(DATABASE, DATABASE_VERSION);
    opening.onupgradeneeded = event => {
      if (event.oldVersion < 2) opening.result.createObjectStore("recovery", { keyPath: ["scope", "id"] }).createIndex("scope", "scope");
      if (event.oldVersion < 3) {
        const cloud = opening.result.createObjectStore("cloud", { keyPath: ["scope", "key"] });
        cloud.createIndex("scope", "scope");
        cloud.createIndex("work", ["scope", "ready", "priority"]);
        cloud.createIndex("pending", ["scope", "ready"]);
        cloud.createIndex("conflicts", ["scope", "hasConflict"]);
        cloud.createIndex("deferred", ["scope", "waiting"]);
        opening.result.createObjectStore("cloudMeta", { keyPath: "id" });
      }
      if (event.oldVersion > 0 && event.oldVersion < 4) {
        opening.result.createObjectStore("coaching", { keyPath: ["scope", "id"] }).createIndex("scope", "scope");
      }
      if (event.oldVersion !== 0) return;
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

    const cloud = ThorSyncStorage.create(scope, {
      transact, request, equivalent, assert, validateSession, validateEntry, validatePreference
    });

    function local(names, mode, action) {
      const extra = mode === "readwrite" ? ["cloudMeta", "cloud"] : ["cloudMeta"];
      return transact([...names, ...extra], mode, async tables => {
        const binding = await request(tables.cloudMeta.get("account"));
        assert(!binding?.locked, "Sign in to unlock the records on this device.");
        return action(tables);
      });
    }

    async function saveLocal(tables, name, record, rows) {
      await put(tables[name], record);
      await cloud.capture(tables, name, record, rows);
    }

    return {
      cloud,
      async pendingConflicts() {
        return local(["recovery"], "readonly", ({ recovery }) => list(recovery));
      },

      async keepConflict(item) {
        return local(["recovery"], "readwrite", ({ recovery }) => put(recovery, item));
      },

      async dismissConflicts(ids) {
        return local(["recovery"], "readwrite", ({ recovery }) =>
          Promise.all(ids.map(id => request(recovery.delete([scope, id])))));
      },

      async snapshot({ includeArchives = true } = {}) {
        const names = includeArchives ? stores : stores.filter(name => name !== "archives");
        const records = await local(names, "readonly", tables => Promise.all(
          names.map(async name => [name, (await list(tables[name])).map(({ scope, ...record }) => record)])
        ));
        return { format: "project-thor-backup", schemaVersion: VERSION, scope, records: Object.fromEntries(records.filter(([name, values]) => name !== "coaching" || values.length)) };
      },

      async coach(action) {
        return local(["coaching"], "readwrite", async tables => {
          await cloud.requireCoachingReady(tables);
          const records = await list(tables.coaching);
          const changes = ThorCoachingData.apply(records, action);
          for (const change of changes) await put(tables.coaching, change);
          await cloud.captureCoaching(tables, changes);
        });
      },

      async set(run, edit) {
        return local(["sessions", "coaching"], "readwrite", async tables => {
          const { sessions } = tables;
          const saved = run.id
            ? await get(sessions, run.id)
            : await request(sessions.index("slot").get([scope, run.slot]));
          if (run.id && !saved) throw conflict("This workout is no longer available.");
          if (!saved) {
            const schedule = await get(tables.coaching, "schedule-" + ThorCoachingData.monday(run.date));
            if ((schedule?.proposalId ?? null) !== (run.prescriptionId ?? null)) {
              throw conflict("The prescription changed. Reload and open this workout again.");
            }
          }
          const session = saved || {
            id: run.proposedId, slot: run.slot, date: run.date, day: run.day,
            name: run.name, phase: run.phase, plan: run.plan, rows: [],
            status: "in-progress", createdAt: new Date().toISOString(),
            ...(run.prescriptionId ? { prescriptionId: run.prescriptionId } : {})
          };
          if (!equivalent(session.plan, run.plan)) {
            throw conflict("Another tab started this workout with a different prescription. Reopen the saved workout.");
          }
          const group = session.plan[edit.group];
          assert(group?.numbers.includes(edit.set) && fields.includes(edit.field), "Unknown workout set.");
          const row = session.rows.find(row => row.group === edit.group && row.set === edit.set) || {
            id: uuid(), group: edit.group, set: edit.set, w: null, r: null, rir: null, done: false
          };
          if (edit.field === "rpe") assert(edit.value === null || numeric(edit.value) && edit.value >= 1 && edit.value <= 10, "RPE must be between 1 and 10.");
          if (edit.field === "skipped" && edit.value && row.done) throw conflict("A completed set must be unchecked before marking it skipped.");
          const recorded = row[edit.field] ?? blank(edit.field);
          if (recorded !== edit.expected && recorded !== edit.value) {
            throw conflict("Another tab changed this set field. Reload saved records before editing it again.");
          }
          const previousRevision = session.revision ?? 0;
          if (saved && recorded === edit.value) return { previousRevision, revision: previousRevision };
          if (edit.field === "done" && edit.value && (row.w === null || !(row.r > 0))) {
            throw new Error("Enter a weight and at least one rep before checking off this set.");
          }
          if (edit.field === "done" && edit.value && (row.w !== edit.context.w || row.r !== edit.context.r)) {
            throw conflict("Another tab changed the weight or reps for this set. Reload before checking it off.");
          }
          if ((edit.field === "w" && edit.value === null || edit.field === "r" && !(edit.value > 0)) &&
            row.done && !edit.context.done) {
            throw conflict("Another tab checked off this set. Reload before clearing it.");
          }
          row[edit.field] = edit.value;
          if (edit.field === "done" && edit.value && row.skipped) row.skipped = false;
          if (row.w === null || !(row.r > 0)) row.done = false;
          if (!session.rows.includes(row)) session.rows.push(row);
          if (!session.rows.some(row => row.done)) session.status = "in-progress";
          session.updatedAt = new Date().toISOString();
          session.revision = previousRevision + 1;
          await saveLocal(tables, "sessions", session, [row]);
          return { previousRevision, revision: session.revision };
        });
      },

      async finish(run) {
        return local(["sessions"], "readwrite", async tables => {
          const { sessions } = tables;
          const saved = run.id
            ? await get(sessions, run.id)
            : await request(sessions.index("slot").get([scope, run.slot]));
          if (!saved || (saved.revision ?? 0) !== run.reviewRevision || !equivalent(saved.plan, run.plan)) {
            throw conflict("Another tab changed this workout. Reload and review its sets before marking it complete.");
          }
          assert(saved.rows.some(row => row.done), "Check at least one finished set.");
          saved.revision = (saved.revision ?? 0) + 1;
          saved.status = "complete";
          saved.updatedAt = new Date().toISOString();
          await saveLocal(tables, "sessions", saved, []);
          return saved;
        });
      },

      async append(collection, record) {
        validateEntry({ ...record, collection });
        return local(["entries"], "readwrite", async tables => {
          if (!await get(tables.entries, record.id)) await saveLocal(tables, "entries", { ...record, collection });
        });
      },

      async settings(changes) {
        return local(["preferences"], "readwrite", async tables => {
          const { preferences } = tables;
          for (const { id, expected, value } of changes) {
            validatePreference({ id, value });
            const record = await get(preferences, id);
            if (record && record.value !== expected && record.value !== value) {
              throw conflict("Another tab changed these settings. Reload saved records before editing.");
            }
            await saveLocal(tables, "preferences", { id, value });
          }
        });
      },

      async importBackup(backup) {
        validateBackup(backup, scope);
        return local(stores, "readwrite", tables => writeBackup(tables, backup.records));
      },

      async importLegacy(migration, exercises) {
        return local(stores, "readwrite", async tables => {
          const prior = await get(tables.archives, migration.id);
          if (prior) return prior;
          const known = legacyOccurrences(await list(tables.archives), exercises);
          const incoming = countOccurrences(migration.identities);
          const accepted = [];
          const issues = [];
          const records = { sessions: [], entries: [], preferences: [], archives: [] };
          for (const identity of migration.identities) {
            const previous = known.get(identity.key);
            if (identity.occurrence <= (previous?.get(identity.fingerprint) ?? 0)) {
              accepted.push(identity);
              continue;
            }
            // Appending to an otherwise intact group is safe. When old occurrences
            // disappeared, a new value could be an edit or a different session.
            if (previous && [...previous].some(([value, count]) =>
              (incoming.get(identity.key)?.get(value) ?? 0) < count)) {
              issues.push({ store: identity.store, label: identity.label,
                reason: "Changed legacy record could overlap with saved history." });
              continue;
            }
            accepted.push(identity);
            records[identity.store].push(migration.backup.records[identity.store][identity.index]);
          }
          for (const setting of migration.backup.records.preferences) {
            const previous = await get(tables.preferences, setting.id);
            if (previous && previous.value !== setting.value) {
              issues.push({ store: "preferences", label: setting.id, reason: "Saved preference differs from legacy data." });
            } else {
              records.preferences.push(setting);
            }
          }
          const archive = { ...migration.backup.records.archives[0],
            accepted: accepted.map(({ index, store }) => ({ index, store })), issues };
          records.archives.push(archive);
          await writeBackup(tables, records);
          return archive;
        });
      }
    };

    async function writeBackup(tables, records) {
      if (records.sessions.length) {
        const owners = new Map();
        for (const existing of await list(tables.sessions)) {
          for (const row of existing.rows) {
            if (!owners.has(row.id)) owners.set(row.id, new Set());
            owners.get(row.id).add(existing.id);
          }
        }
        for (const session of records.sessions) {
          for (const row of session.rows) {
            const owner = owners.get(row.id);
            if (owner && (owner.size !== 1 || !owner.has(session.id))) {
              throw conflict("A set ID is already assigned to a different workout. Keep the original backup for review.");
            }
            owners.set(row.id, new Set([session.id]));
          }
        }
      }
      for (const name of stores) {
        for (const record of records[name] ?? []) {
          const old = await get(tables[name], record.id);
          if (old) {
            const { scope, ...existing } = old;
            const sameRecord = name === "sessions"
              ? equivalent(workoutContent(existing), workoutContent(record, !existing.slot))
              : equivalent(existing, record);
            if (!sameRecord) {
              throw conflict("Backup contains an ID with different saved data. Restore it in an empty browser profile to review both copies.");
            }
            continue;
          }
          if (name === "sessions" && record.slot &&
            await request(tables.sessions.index("slot").get([scope, record.slot]))) {
            const { slot, ...additional } = record;
            await saveLocal(tables, name, additional);
          } else {
            await saveLocal(tables, name, record);
          }
        }
      }
      await cloud.captureCoaching(tables, records.coaching ?? []);
    }
  }

  function workoutContent(record, detached = false) {
    // Cloud hydration rebuilds local revisions and can deliver sets in a different order.
    const { revision, updatedAt, rows, slot, ...content } = record;
    return { ...content, ...(slot && !detached ? { slot } : {}),
      rows: [...rows].sort((a, b) => a.group - b.group || a.set - b.set) };
  }

  function countOccurrences(identities) {
    const counts = new Map();
    for (const item of identities) {
      if (!counts.has(item.key)) counts.set(item.key, new Map());
      const group = counts.get(item.key);
      group.set(item.fingerprint, Math.max(group.get(item.fingerprint) ?? 0, item.occurrence));
    }
    return counts;
  }

  function legacyOccurrences(archives, exercises) {
    const identities = [];
    for (const archive of archives) {
      if (archive.id.startsWith("unreadable-")) continue;
      try {
        const legacy = convertLegacy(JSON.parse(archive.raw), exercises);
        const accepted = archive.accepted && new Set(archive.accepted.map(item => item.store + ":" + item.index));
        for (const item of legacy.identities) {
          if (!accepted || accepted.has(item.store + ":" + item.index)) identities.push(item);
        }
      } catch {
        // An unreadable archive still remains available for manual recovery.
      }
    }
    return countOccurrences(identities);
  }

  function serializedValue(value) {
    return value === null || typeof value === "string" || typeof value === "boolean" || numeric(value);
  }

  function validateBackup(backup, scope) {
    assert(backup?.format === "project-thor-backup" && backup.schemaVersion === VERSION &&
      backup.scope === scope && object(backup.records), "Unsupported backup version or Project THOR profile.");
    const setIds = new Set();
    for (const store of stores) {
      const records = store === "coaching" ? backup.records.coaching ?? [] : backup.records[store];
      assert(Array.isArray(records), "Backup is missing " + store + ".");
      const ids = new Set();
      for (const record of records) {
        assert(object(record) && identifier(record.id) && !ids.has(record.id), "Invalid or repeated record ID.");
        ids.add(record.id);
        if (store === "sessions") {
          validateSession(record);
          for (const row of record.rows) {
            assert(!setIds.has(row.id), "A set ID appears in more than one workout.");
            setIds.add(row.id);
          }
        }
        if (store === "coaching") ThorCoach.assertBackupRecord(record);
        if (store === "entries") validateEntry(record);
        if (store === "preferences") validatePreference(record);
        if (store === "archives") {
          assert(typeof record.raw === "string" && record.source === scope &&
            (record.accepted === undefined || Array.isArray(record.accepted) && record.accepted.every(item =>
              object(item) && ["sessions", "entries"].includes(item.store) && Number.isSafeInteger(item.index) && item.index >= 0)) &&
            (record.issues === undefined || Array.isArray(record.issues) && record.issues.every(item =>
              object(item) && typeof item.label === "string" && typeof item.reason === "string")),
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
      (session.revision === undefined || Number.isSafeInteger(session.revision) && session.revision >= 0 && session.revision < Number.MAX_SAFE_INTEGER) &&
      ["in-progress", "complete"].includes(session.status) &&
      (session.prescriptionId === undefined || identifier(session.prescriptionId)) &&
      (session.slot === undefined || session.slot === session.date + "-" + session.day) &&
      Array.isArray(session.plan) && Array.isArray(session.rows), "Invalid workout session.");
    for (const group of session.plan) {
      assert(object(group) && typeof group.exercise === "string" && typeof group.range === "string" &&
        Array.isArray(group.numbers) && group.numbers.length && new Set(group.numbers).size === group.numbers.length &&
        group.numbers.every(n => Number.isSafeInteger(n) && n > 0), "Invalid workout prescription.");
      if (group.targets !== undefined) {
        assert(typeof group.exerciseId === "string" && Array.isArray(group.targets) &&
          group.targets.length === group.numbers.length && group.targets.every((target, index) =>
            object(target) && target.ordinal === group.numbers[index] && object(target.reps) &&
            Number.isSafeInteger(target.reps.min) && Number.isSafeInteger(target.reps.max) &&
            target.reps.min > 0 && target.reps.max >= target.reps.min &&
            (target.load === null || object(target.load) && numeric(target.load.value) &&
              target.load.unit === "lb" && typeof target.load.convention === "string")),
        "Invalid saved coaching targets.");
      }
    }
    const ids = new Set();
    const positions = new Set();
    for (const row of session.rows) {
      const pos = row?.group + "-" + row?.set;
      assert(object(row) && identifier(row.id) && !ids.has(row.id) && !positions.has(pos) &&
        Number.isInteger(row.group) && session.plan[row.group]?.numbers.includes(row.set) &&
        ["w", "r", "rir"].every(field => row[field] === null || numeric(row[field])) &&
        typeof row.done === "boolean" && (row.skipped === undefined || typeof row.skipped === "boolean" && !(row.skipped && row.done)) &&
        (row.rpe == null || numeric(row.rpe) && row.rpe >= 1 && row.rpe <= 10), "Invalid workout set.");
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
    const { records, counts, identities } = convertLegacy(original, exercises);
    const id = await digest(canonical(original));
    records.archives.push({ id, source: scope, raw });
    const backup = { format: "project-thor-backup", schemaVersion: VERSION, scope, records };
    validateBackup(backup, scope);
    return { id, backup, counts, identities };
  }

  function convertLegacy(original, exercises) {
    assert(object(original) && ["workouts", "meals", "measurements"].every(name =>
      Array.isArray(original[name])), "Unrecognized legacy backup. Preserve the original for recovery.");
    const records = Object.fromEntries(stores.map(name => [name, []]));
    const identities = [];
    const seen = new Map();
    function add(store, key, label, data, fingerprint) {
      const signature = canonical([key, fingerprint]);
      const occurrence = (seen.get(signature) ?? 0) + 1;
      seen.set(signature, occurrence);
      identities.push({ store, key, label, index: records[store].length, fingerprint, occurrence });
      records[store].push(data);
    }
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
        const fingerprint = canonical(values);
        const identity = data.id != null ? canonical(data.id) : collection === "measurements" ? values.date : fingerprint;
        const key = collection + ":" + identity;
        add("entries", key, collection + " · " + values.date, {
          id: uuid(), collection, data: values,
          createdAt: (isoDate(data.date) ? data.date : "1970-01-01") + "T00:00:00.000Z",
          // Keeps the original order when multiple legacy records share a date.
          order: index
        }, fingerprint);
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
      const legacyId = ["string", "number"].includes(typeof workout.id) ? String(workout.id) : slot;
      add("sessions", "workout:" + legacyId, session.date + " · " + session.name,
        session, legacyWorkoutFingerprint(session));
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
        add("sessions", "draft:" + key, recovered.date + " · " + recovered.name,
          recovered, legacyWorkoutFingerprint(recovered));
        counts.recoveredDrafts++;
      }
    }

    return { records, counts, identities };
  }

  function legacyWorkoutFingerprint(session) {
    return canonical({
      date: session.date, day: session.day, name: session.name, phase: session.phase,
      status: session.status, plan: session.plan, rows: session.rows.map(({ id, ...row }) => row)
    });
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
