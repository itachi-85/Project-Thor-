// Test-only HTTP facade over the real migration running in PostgreSQL/PGlite.
// Auth and PostgREST HTTP behavior are simulated. No project URL is accepted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const modulePath = process.env.THOR_PGLITE_MODULE;
if (!modulePath) throw new Error("Set THOR_PGLITE_MODULE to a local @electric-sql/pglite dist/index.js.");
const { PGlite } = await import(pathToFileURL(modulePath));
const db = new PGlite();
const ownerA = "11111111-1111-4111-8111-111111111111";
const ownerB = "22222222-2222-4222-8222-222222222222";
const scope = "thor-phase1-v1";

await db.exec(`
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE anon NOLOGIN;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users(id uuid PRIMARY KEY);
  INSERT INTO auth.users VALUES ('${ownerA}'), ('${ownerB}');
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
    $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
`);
await db.exec(await readFile(new URL("../supabase/migrations/202612010001_thor_record_sync.sql", import.meta.url), "utf8"));

async function asOwner(owner, callback, role = owner ? "authenticated" : "anon") {
  return db.transaction(async transaction => {
    await transaction.exec(role === "anon" ? "SET LOCAL ROLE anon" : "SET LOCAL ROLE authenticated");
    await transaction.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [owner || ""]);
    return callback(transaction);
  });
}

function push(owner, mutations) {
  return asOwner(owner, async tx => (await tx.query("SELECT public.thor_sync_push_v1($1::jsonb) AS result",
    [JSON.stringify(mutations)])).rows[0].result);
}
function pull(owner, profile = scope, after = 0, coaching = false) {
  return asOwner(owner, async tx => (await tx.query(`SELECT public.thor_sync_pull_${coaching ? "v2" : "v1"}($1, $2) AS result`,
    [profile, after])).rows[0].result);
}

async function runSqlTests() {
  const version = (await db.query("SELECT version()")).rows[0].version;
  console.log("SQL engine", version);
  const mutation = (type, id, payload, baseRevision = 0) => ({ opId: randomUUID(), scope, type, id, payload, baseRevision });
  const data = { id: "workout-a", date: "2026-11-24", day: 0, slot: "2026-11-24-0", name: "Synthetic",
    phase: "Original plan", status: "in-progress", createdAt: "2026-11-24T12:00:00Z",
    prescriptionId: "3fca1300-c15e-4e7a-8011-0ccde21e431d",
    plan: [{ exercise: "Bench", range: "6–8", numbers: [1, 2] }] };
  const workout = mutation("workout", data.id, data);
  const setPayload = { id: "set-a", sessionId: data.id, group: 0, set: 1, w: 80, r: 8, rir: 2, done: true };
  const firstSet = mutation("set", data.id + "/0/1", setPayload);
  const receipts = await push(ownerA, [workout, firstSet]);
  assert.deepEqual(receipts.map(item => item.status), ["applied", "applied"]);
  assert.deepEqual(await push(ownerA, [workout, firstSet]), receipts);
  await assert.rejects(() => push(ownerA, [{ ...workout, payload: { ...data, name: "Different operation" } }]), /Mutation ID/);
  console.log("PASS SQL atomic workout and set, exact replay, mutation ID payload protection");

  const newer = mutation("set", firstSet.id, { ...setPayload, w: 85 }, 1);
  assert.equal((await push(ownerA, [newer]))[0].record.revision, 2);
  const stale = mutation("set", firstSet.id, { ...setPayload, w: 100 }, 1);
  const conflict = (await push(ownerA, [stale]))[0];
  assert.equal(conflict.reason, "revision");
  assert.equal(conflict.record.payload.w, 85);
  assert.deepEqual((await push(ownerA, [stale]))[0], conflict);
  const repeatSlot = { ...data, id: "workout-b" };
  assert.equal((await push(ownerA, [mutation("workout", repeatSlot.id, repeatSlot)]))[0].reason, "slot");
  const revisedPlan = { ...data, plan: [{ exercise: "Different exercise", range: "6–8", numbers: [1] }] };
  assert.equal((await push(ownerA, [mutation("workout", data.id, revisedPlan, 1)]))[0].reason, "identity");
  const relinked = { ...data, prescriptionId: "9fca1300-c15e-4e7a-8011-0ccde21e431d" };
  assert.equal((await push(ownerA, [mutation("workout", data.id, relinked, 1)]))[0].reason, "identity");
  assert.equal((await push(ownerA, [mutation("set", data.id + "/0/2", { ...setPayload, set: 2 })]))[0].reason, "identity");
  const missingParent = { ...setPayload, id: "set-other", sessionId: "absent" };
  assert.equal((await push(ownerA, [mutation("set", "absent/0/1", missingParent)]))[0].reason, "parent");
  const beyondPlan = { ...setPayload, id: "set-outside", set: 3 };
  assert.equal((await push(ownerA, [mutation("set", data.id + "/0/3", beyondPlan)]))[0].reason, "invalid");
  assert.deepEqual((await pull(ownerA, scope, 2)).map(item => item.revision), [2]);
  console.log("PASS SQL stale update, conflict replay, cursor, slots, set ownership and immutable plan");

  const entry = mutation("entry", "meal-one", { id: "meal-one", collection: "meals",
    createdAt: "2026-11-24", data: { date: "2026-11-24", cal: 500, p: 20, c: 50, f: 10 } });
  await assert.rejects(() => push(ownerA, [entry, { ...entry, opId: "invalid" }]), /Invalid mutation envelope/);
  assert.equal((await pull(ownerA)).some(row => row.id === "meal-one"), false);
  assert.equal((await push(ownerA, [entry]))[0].record.revision, 1);
  console.log("PASS SQL rejected batch rollback leaves no committed entry or receipt");

  assert.deepEqual(await pull(ownerB), []);
  const other = await push(ownerB, [{ ...workout, baseRevision: 1 }]);
  assert.equal(other[0].reason, "revision");
  assert.equal(other[0].record, null);
  await assert.rejects(() => pull(null), /permission denied/);
  await assert.rejects(() => push(null, [entry]), /permission denied/);
  await assert.rejects(() => asOwner(null, tx => tx.query("SELECT public.thor_sync_pull_v1('thor-phase1-v1',0)"),
    "authenticated"), /Authentication required/);
  await assert.rejects(() => asOwner(ownerA, tx => tx.query("SELECT * FROM thor_private.records")), /permission denied/);
  await assert.rejects(() => asOwner(ownerA, tx => tx.query("SELECT * FROM thor_private.receipts")), /permission denied/);
  await assert.rejects(() => asOwner(ownerA, tx => tx.query("UPDATE thor_private.records SET revision=9")), /permission denied/);
  console.log("PASS SQL owner partition, unauthenticated RPC denial and no direct table access");

  const id = "review-2026-11-23";
  const proposalId = "9fca1300-c15e-4e7a-8011-0ccde21e431f";
  const review = { id, weekStart: "2026-11-23", state: "approved", reviewedAt: "2026-11-30",
    targetPeriod: { startDate: "2026-11-30", endDateExclusive: "2026-12-07" },
    basis: { packetId: randomUUID(), subjectRef: randomUUID() }, evidence: [] };
  const decision = { id: proposalId, weekStart: review.weekStart, state: "approved", reviewedAt: review.reviewedAt,
    reason: "Synthetic approval", version: 1, proposal: { proposalId, period: { startDate: "2026-11-30" } } };
  const schedule = { id: "schedule-2026-11-30", proposalId };
  const week = { id, records: [review, decision, schedule] };
  const write = mutation("coaching", id, week);
  const written = await push(ownerA, [write]);
  assert.equal(written[0].status, "applied");
  assert.deepEqual((await pull(ownerA, scope, 0, true)).find(row => row.id === id).payload, week);
  assert.equal((await pull(ownerA)).some(row => row.id === id), false);
  assert.deepEqual(await pull(ownerB, scope, 0, true), []);
  await assert.rejects(() => pull(null, scope, 0, true), /permission denied/);
  assert.deepEqual(await push(ownerA, [write]), written);
  assert.equal((await push(ownerA, [mutation("coaching", id, { id, records: [review, schedule] }, 1)]))[0].reason, "invalid");
  assert.equal((await push(ownerA, [mutation("coaching", id, { id, records: [review] }, 1)]))[0].reason, "identity");
  assert.equal((await push(ownerA, [mutation("coaching", id, week)]))[0].reason, "revision");
  console.log("PASS SQL atomic weekly coaching, stale and immutable history protection, reader compatibility and owner isolation");
}

async function runFixture() {
  const fileNames = ["index.html", "phase1.html", "thor-local.js", "thor-storage.js", "thor-sync-storage.js",
    "thor-cloud.js", "thor-offline.js", "thor-sw.js", "thor-coaching-data.js", "thor-coach.js", "coaching/coaching-exchange-v1.schema.json", "coaching/prescription-proposal-v1.schema.json"];
  const assets = new Map(await Promise.all(fileNames.map(async file =>
    ["/" + file, await readFile(new URL("../" + file, import.meta.url))])));
  assets.set("/", assets.get("/index.html"));
  const tokenOwners = new Map();
  const refreshOwners = new Map();
  const state = { armed: false, hold: false, dropped: [], pushed: [], refreshes: 0, rejectToken: false,
    cloudDisabled: false };

  function login(owner) {
    const access = randomUUID();
    const refresh = randomUUID();
    tokenOwners.set(access, owner);
    refreshOwners.set(refresh, owner);
    return { user: { id: owner }, access_token: access, refresh_token: refresh, expires_in: 3600 };
  }

  const server = createServer(async (req, res) => {
    const uri = new URL(req.url, "http://127.0.0.1");
    const reply = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && uri.pathname === "/thor-config.js") {
        res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" });
        res.end('const THOR_SYNC_CONFIG = ' + JSON.stringify(state.cloudDisabled ? { url: "", publishableKey: "" } :
          { url: "http://127.0.0.1:" + server.address().port, publishableKey: "sb_publishable_synthetic" }));
      } else if (req.method === "GET" && assets.has(uri.pathname)) {
        res.writeHead(200, { "Content-Type": uri.pathname.endsWith(".js") ? "text/javascript" : "text/html",
          "Cache-Control": "no-store" });
        res.end(assets.get(uri.pathname));
      } else if (req.method === "GET" && uri.pathname.startsWith("/fixture/")) {
        const action = uri.pathname.slice("/fixture/".length);
        if (action === "arm") state.armed = true;
        if (action === "release") state.hold = false;
        if (action === "reject-token") state.rejectToken = true;
        if (action === "disable-cloud") state.cloudDisabled = true;
        const records = action === "records" ? await pull(ownerA, uri.searchParams.get("scope") ?? scope) : undefined;
        reply(200, { ...state, records });
      } else if (req.method === "POST" && req.headers.apikey === "sb_publishable_synthetic") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        const owner = tokenOwners.get(req.headers.authorization?.slice(7));
        if (uri.pathname === "/auth/v1/token") {
          if (uri.searchParams.get("grant_type") === "refresh_token") {
            const refreshOwner = refreshOwners.get(body.refresh_token);
            if (!refreshOwner) return reply(400, { error: "synthetic expired refresh" });
            refreshOwners.delete(body.refresh_token);
            state.refreshes++;
            return reply(200, login(refreshOwner));
          }
          const loginOwner = body.email === "a@example.invalid" ? ownerA : body.email === "b@example.invalid" ? ownerB : null;
          return loginOwner && body.password === "synthetic-password" ? reply(200, login(loginOwner)) : reply(400, {});
        }
        if (!owner) return reply(401, {});
        if (uri.pathname === "/auth/v1/logout") {
          tokenOwners.delete(req.headers.authorization.slice(7));
          return reply(204, null);
        }
        if (state.rejectToken) {
          state.rejectToken = false;
          return reply(401, {});
        }
        if (uri.pathname === "/rest/v1/rpc/thor_sync_push_v1") {
          if (state.hold) return reply(503, { error: "synthetic disconnected retry" });
          const results = await push(owner, body.p_mutations);
          state.pushed.push(...body.p_mutations.map(operation => operation.opId));
          if (state.armed) {
            state.armed = false;
            state.hold = true;
            state.dropped = results;
            req.socket.destroy();
            return;
          }
          return reply(200, results);
        }
        if (["/rest/v1/rpc/thor_sync_pull_v1", "/rest/v1/rpc/thor_sync_pull_v2"].includes(uri.pathname)) {
          return reply(200, await pull(owner, body.p_scope, body.p_after, uri.pathname.endsWith("_v2")));
        }
        reply(404, {});
      } else {
        reply(404, {});
      }
    } catch (error) {
      console.error("Synthetic SQL fixture error", error.message);
      reply(500, { error: "synthetic SQL fixture failure" });
    }
  });
  server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(async () => {
    await db.close();
    process.exit(0);
  }));
}

if (process.argv.includes("--serve")) await runFixture();
else {
  try { await runSqlTests(); }
  finally { await db.close(); }
}
