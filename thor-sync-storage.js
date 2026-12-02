"use strict";

// Device persistence for the sync protocol. The local record and its queued
// version are committed by the same IndexedDB transaction.
const ThorSyncStorage = (() => {
  const profiles = ["thor-app-v1", "thor-phase1-v1"];
  const priorities = { workout: 0, preference: 1, entry: 2, set: 3, coaching: 4 };
  const localStores = ["sessions", "entries", "preferences"];
  const key = (type, id) => type + ":" + id;
  const position = (sessionId, row) => sessionId + "/" + row.group + "/" + row.set;
  const coachingLimit = 3500000;

  function payloads(name, record, rows = record.rows) {
    const { scope, ...value } = record;
    if (name === "sessions") {
      const { rows: ignored, revision, updatedAt, ...workout } = value;
      return [
        { type: "workout", id: workout.id, payload: workout },
        ...rows.map(row => ({ type: "set", id: position(workout.id, row), payload: { ...row, sessionId: workout.id } }))
      ];
    }
    return [{ type: name === "entries" ? "entry" : "preference", id: value.id, payload: value }];
  }

  function create(scope, { transact, request, equivalent, assert, validateSession, validateEntry, validatePreference }) {
    const txStores = [...localStores, "coaching", "cloud", "cloudMeta"];
    const account = tables => request(tables.cloudMeta.get("account"));
    const get = (store, recordKey) => request(store.get([scope, recordKey]));
    const put = (store, value) => request(store.put({ ...value, scope }));
    const list = (store, profile = scope) => request(store.index("scope").getAll(profile));
    const revised = session => {
      session.revision = (session.revision ?? 0) + 1;
      session.updatedAt = new Date().toISOString();
      return session;
    };

    function saveState(table, state, profile = scope) {
      return request(table.put({ ...state, scope: profile, ready: state.desired && !state.conflict ? 1 : 0,
        priority: priorities[state.type], hasConflict: state.conflict ? 1 : 0, waiting: state.deferred ? 1 : 0 }));
    }

    async function queue(tables, change, profile) {
      const recordKey = key(change.type, change.id);
      const existing = await request(tables.cloud.get([profile, recordKey]));
      const state = existing || { key: recordKey, type: change.type, id: change.id };
      if (equivalent(state.desired ?? state.remote?.payload, change.payload)) return;
      state.desired = change.payload;
      if (!state.flight && !state.conflict && equivalent(state.remote?.payload, state.desired)) delete state.desired;
      await saveState(tables.cloud, state, profile);
    }

    async function queueCoaching(tables, profile, changes) {
      const { syncKey, syncRecord } = ThorCoachingData;
      const records = await list(tables.coaching, profile);
      for (const id of new Set((changes ?? records).map(syncKey))) {
        await queue(tables, { type: "coaching", id, payload: syncRecord(id, records) }, profile);
      }
    }

    async function projectCoaching(tables, id, payload) {
      const { syncKey, offset } = ThorCoachingData;
      const records = payload.records;
      assert(payload.id === id && Array.isArray(records) && records.length &&
        new Set(records.map(record => record.id)).size === records.length, "Invalid cloud coaching record.");
      const review = records.find(record => record.id === id);
      assert(review && (id === "profile" ? records.length === 1 : id.startsWith("review-")) &&
        (id === "profile" || review.targetPeriod?.startDate === offset(review.weekStart, 7) &&
          review.targetPeriod?.endDateExclusive === offset(review.weekStart, 14)), "Invalid cloud coaching week.");
      for (const record of records) {
        ThorCoach.assertBackupRecord(record);
        assert(syncKey(record) === id, "Coaching record belongs to a different week.");
        const old = await get(tables.coaching, record.id);
        assert(!old || syncKey(old) === id, "Coaching record ID is already used by another week.");
        if (record.proposal) assert(record.proposal.period.startDate === review.targetPeriod.startDate,
          "Prescription belongs to a different week.");
        if (record.id.startsWith("schedule-") && record.proposalId) {
          assert(records.some(other => other.id === record.proposalId && other.state === "approved" && other.proposal),
            "The cloud schedule references a missing or inactive prescription.");
        }
      }
      if (id !== "profile") {
        const scheduleId = "schedule-" + review.targetPeriod.startDate;
        if (!records.some(record => record.id === scheduleId)) {
          await request(tables.coaching.delete([scope, scheduleId]));
        }
      }
      for (const record of records) await put(tables.coaching, record);
      return true;
    }

    async function project(tables, record) {
      const { type, id, payload } = record;
      assert(Object.hasOwn(priorities, type) && payload && typeof payload === "object", "Invalid cloud record.");
      if (type === "coaching") return projectCoaching(tables, id, payload);
      if (type === "entry" || type === "preference") {
        assert(payload.id === id && /^[a-z0-9-]{1,120}$/.test(id), "Invalid cloud record ID.");
        (type === "entry" ? validateEntry : validatePreference)(payload);
        await put(tables[type === "entry" ? "entries" : "preferences"], payload);
        return true;
      }
      if (type === "workout") {
        assert(payload.id === id, "Invalid cloud workout ID.");
        const previous = await get(tables.sessions, id);
        const occupied = payload.slot && await request(tables.sessions.index("slot").get([scope, payload.slot]));
        if (occupied && occupied.id !== id) return false;
        const workout = revised({ ...payload, rows: previous?.rows ?? [], revision: previous?.revision });
        validateSession(workout);
        await put(tables.sessions, workout);
        return true;
      }
      const { sessionId, ...row } = payload;
      const session = await get(tables.sessions, sessionId);
      if (!session) return false;
      assert(position(sessionId, row) === id, "Invalid cloud set position.");
      const index = session.rows.findIndex(value => value.group === row.group && value.set === row.set);
      if (index === -1) session.rows.push(row);
      else session.rows[index] = row;
      validateSession(session);
      await put(tables.sessions, revised(session));
      return true;
    }

    async function replayDeferred(tables) {
      const records = (await request(tables.cloud.index("deferred").getAll([scope, 1]))).filter(state => !state.desired);
      records.sort((a, b) => a.priority - b.priority);
      for (const state of records) {
        if (await project(tables, state.remote)) {
          delete state.deferred;
          await saveState(tables.cloud, state);
        }
      }
    }

    async function authorized(tables, owner) {
      const binding = await account(tables);
      assert(binding?.owner === owner && !binding.locked, "Cloud account is locked or changed.");
    }

    function retainVersion(tables, recordKey, record, message) {
      return put(tables.recovery, { id: crypto.randomUUID(), lane: "cloud:" + recordKey, queuedAt: Date.now(),
        sequence: 0, message, details: { kind: "cloud", record } });
    }

    return {
      capture: async (tables, name, record, rows) => {
        if (!localStores.includes(name) || !await account(tables)) return;
        for (const change of payloads(name, record, rows)) await queue(tables, change, scope);
      },

      captureCoaching: async (tables, changes) => {
        if (changes.length && (await account(tables))?.coaching) await queueCoaching(tables, scope, changes);
      },

      requireCoachingReady: async tables => {
        if ((await account(tables))?.coaching) {
          const cursor = await request(tables.cloudMeta.get("cursor:" + scope));
          assert(cursor?.coachingReady, "Finish the initial coaching download before changing coaching records.");
        }
      },

      binding: () => transact(["cloudMeta"], "readonly", account),

      bind: (session, endpoint, claim) => transact(txStores, "readwrite", async tables => {
        const previous = await account(tables);
        assert(!previous || previous.owner === session.owner && previous.endpoint === endpoint,
          "This browser contains a different account’s records. Use a separate browser profile.");
        if (!previous) {
          const pending = [];
          for (const profile of profiles) {
            for (const name of localStores) {
              for (const record of await list(tables[name], profile)) {
                pending.push({ profile, name, record });
              }
            }
          }
          assert(claim || !pending.length, "Confirm that both programs’ records belong to this account before linking.");
          for (const { profile, name, record } of pending) {
            for (const change of payloads(name, record)) await queue(tables, change, profile);
          }
        }
        await request(tables.cloudMeta.put({ id: "account", owner: session.owner, endpoint, session, locked: false,
          coaching: previous?.coaching === true }));
      }),

      enableCoaching: owner => transact(txStores, "readwrite", async tables => {
        await authorized(tables, owner);
        const binding = await account(tables);
        if (binding.coaching) return;
        for (const profile of profiles) {
          await queueCoaching(tables, profile);
          // Replay from the beginning so coaching updates before the old cursor are included.
          await request(tables.cloudMeta.delete("cursor:" + profile));
        }
        await request(tables.cloudMeta.put({ ...binding, coaching: true }));
      }),

      refreshToken: (previous, session) => transact(["cloudMeta"], "readwrite", async tables => {
        const binding = await account(tables);
        if (binding?.locked || binding?.owner !== session.owner || binding.session?.refresh !== previous) return;
        await request(tables.cloudMeta.put({ ...binding, session }));
      }),

      lock: () => transact(["cloudMeta"], "readwrite", async tables => {
        const binding = await account(tables);
        if (binding) await request(tables.cloudMeta.put({ ...binding, session: null, locked: true }));
      }),

      status: owner => transact(["cloud", "cloudMeta"], "readonly", async tables => {
        await authorized(tables, owner);
        const [pending, held, cursor] = await Promise.all([
          request(tables.cloud.index("pending").count([scope, 1])),
          request(tables.cloud.index("conflicts").getAll([scope, 1])),
          request(tables.cloudMeta.get("cursor:" + scope))
        ]);
        const conflicts = held.map(state => ({ key: state.key, type: state.type, reason: state.conflict,
          local: state.desired, cloud: state.remote?.payload ?? state.related, revision: state.remote?.revision }));
        return { pending, conflicts, deferred: cursor?.deferred ?? 0, cursor: cursor?.value ?? 0 };
      }),

      batch: owner => transact(["cloud", "cloudMeta"], "readwrite", async tables => {
        await authorized(tables, owner);
        const range = IDBKeyRange.bound([scope, 1, 0], [scope, 1, priorities.coaching]);
        const states = await request(tables.cloud.index("work").getAll(range));
        const result = [];
        let bytes = 0;
        for (const state of states) {
          if (result.length >= 32) break;
          if (state.type === "set") {
            const parent = await get(tables.cloud, key("workout", state.desired.sessionId));
            if (!parent?.remote) continue;
          }
          const operation = state.flight || { opId: crypto.randomUUID(), scope, type: state.type, id: state.id,
            baseRevision: state.remote?.revision ?? 0, payload: state.desired };
          const size = new TextEncoder().encode(JSON.stringify(operation)).length;
          if (!state.flight && size > (state.type === "coaching" ? coachingLimit : 120000)) {
            state.conflict = "invalid";
            await saveState(tables.cloud, state);
            continue;
          }
          if (result.length && bytes + size > 800000) break;
          if (!state.flight) {
            state.flight = operation;
            await saveState(tables.cloud, state);
          }
          bytes += size;
          result.push(operation);
        }
        return result;
      }),

      acknowledge: (owner, results) => transact(txStores, "readwrite", async tables => {
        await authorized(tables, owner);
        for (const result of results) {
          const state = await get(tables.cloud, key(result.type, result.id));
          if (!state?.flight || state.flight.opId !== result.opId) continue;
          const attempted = state.flight.payload;
          if (result.status === "applied") {
            assert(equivalent(result.record?.payload, attempted), "The cloud receipt did not match the pending change.");
          }
          delete state.flight;
          if (result.reason === "slot" && result.related?.type === "workout") state.related = result.related.payload;
          else delete state.related;
          if (result.record?.id === state.id && result.record.type === state.type &&
            result.record.revision >= (state.remote?.revision ?? 0)) state.remote = result.record;
          if (result.status === "applied" && state.remote?.revision === result.record?.revision) {
            if (equivalent(state.desired, attempted)) delete state.desired;
            delete state.conflict;
          } else if (result.status === "conflict" && result.reason === "revision" &&
              equivalent(state.desired, state.remote?.payload)) {
            delete state.desired;
            delete state.conflict;
          } else {
            state.conflict = result.status === "applied" ? "revision" : result.reason;
          }
          await saveState(tables.cloud, state);
        }
      }),

      async receive(owner, records, includeCoaching = false) {
        const weeks = records.filter(record => record.type === "coaching");
        const invalid = new Set();
        if (weeks.length) {
          const contracts = await ThorCoachingData.contracts();
          for (const record of weeks) {
            try {
              assert(Array.isArray(record.payload?.records) && record.payload.records.length, "Invalid cloud coaching record.");
              ThorCoach.validateBackupRecords(record.payload.records, contracts);
            } catch { invalid.add(record); }
          }
        }
        return transact(txStores, "readwrite", async tables => {
          await authorized(tables, owner);
          // An older pull can finish after another tab has enabled coaching and reset the cursor.
          if (includeCoaching !== !!(await account(tables)).coaching) return;
          const cursorId = "cursor:" + scope;
          const stored = await request(tables.cloudMeta.get(cursorId));
          let cursor = stored?.value ?? 0;
          for (const record of records) {
            assert(Number.isSafeInteger(record.cursor) && Number.isSafeInteger(record.revision) && record.revision > 0,
              "Invalid cloud cursor or revision.");
            if (record.cursor <= cursor) continue;
            cursor = record.cursor;
            const recordKey = key(record.type, record.id);
            const state = await get(tables.cloud, recordKey) || { key: recordKey, type: record.type, id: record.id };
            if ((state.remote?.revision ?? 0) >= record.revision) continue;
            state.remote = record;
            if (invalid.has(record)) {
              state.conflict = "invalid";
              delete state.deferred;
              await saveState(tables.cloud, state);
              continue;
            }
            if (state.conflict === "invalid" && !state.desired) delete state.conflict;
            if (state.desired) {
              if (!state.flight && equivalent(state.desired, record.payload)) {
                delete state.desired;
                delete state.conflict;
              } else if (!state.flight || !equivalent(state.flight.payload, record.payload)) {
                // If a request is in flight, replay it first to retrieve the durable receipt.
                if (!state.flight) state.conflict = "revision";
              }
            }
            if (!state.desired) state.deferred = !await project(tables, record);
            await saveState(tables.cloud, state);
          }
          if (records.length || stored?.deferred) await replayDeferred(tables);
          const deferred = await request(tables.cloud.index("deferred").count([scope, 1]));
          await request(tables.cloudMeta.put({ id: cursorId, value: cursor, deferred,
            coachingReady: includeCoaching && (stored?.coachingReady || records.length === 0) }));
        });
      },

      resolve: (owner, recordKey, choice, reviewed) => transact([...txStores, "recovery"], "readwrite", async tables => {
        await authorized(tables, owner);
        const state = await get(tables.cloud, recordKey);
        assert(state?.conflict && !state.flight && state.remote?.revision === reviewed.revision && equivalent(state.desired, reviewed.local) &&
          equivalent(state.remote?.payload ?? state.related, reviewed.cloud) && state.conflict === reviewed.reason,
        "Conflict changed. Review its latest versions before resolving.");
        if (state.type === "coaching" && state.conflict === "revision" && state.remote && ["local", "remote"].includes(choice)) {
          const device = state.desired;
          const remote = state.remote.payload;
          const selected = choice === "local" ? device : remote;
          const other = choice === "local" ? remote : device;
          const ids = new Set(selected.records.map(record => record.id));
          const retained = other.records.filter(record => record.proposal && !ids.has(record.id));
          const merged = ThorCoachingData.syncRecord(state.id, [...selected.records, ...retained]);
          await project(tables, { ...state.remote, payload: merged });
          await retainVersion(tables, recordKey, other, "Other coaching version retained after conflict review.");
          if (equivalent(merged, remote)) delete state.desired;
          else state.desired = merged;
        } else if (choice === "remote") {
          assert(state.conflict === "revision" && state.remote, "No cloud version can be applied to this record.");
          assert(await project(tables, state.remote), "The cloud record’s parent or slot is unavailable.");
          await retainVersion(tables, recordKey, state.desired, "Previous local version retained after choosing the cloud version.");
          delete state.desired;
        } else if (choice === "separate") {
          assert(state.type === "workout" && state.conflict === "slot", "Only a conflicting workout can be detached.");
          const local = await get(tables.sessions, state.id);
          assert(local, "Local workout is unavailable.");
          delete local.slot;
          delete state.desired.slot;
          await put(tables.sessions, revised(local));
        } else {
          assert(choice === "local" && state.conflict === "revision" && state.remote, "This conflict requires review.");
          await retainVersion(tables, recordKey, state.remote.payload, "Previous cloud version retained after choosing the device version.");
          if (state.type === "set" && state.desired.id !== state.remote.payload.id) {
            await retainVersion(tables, recordKey, state.desired, "Original device set ID retained after resolving a shared set position.");
            state.desired.id = state.remote.payload.id;
            assert(await project(tables, { ...state.remote, payload: state.desired }), "Set parent unavailable.");
          }
        }
        delete state.conflict;
        delete state.related;
        await saveState(tables.cloud, state);
        await replayDeferred(tables);
      })
    };
  }

  return { create, profiles };
})();
