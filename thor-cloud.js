"use strict";

const ThorCloud = (() => {
  let store, changed, onUnlocked, onLocked, canLock, scope, endpoint, publicKey, binding, authChannel;
  let timer, running = false, repeat = false, lockedView = false, delay = 1500;
  let localGeneration = 0;
  let message = "Cloud backup is off.";
  let conflicts = [];
  const enabled = () => Boolean(endpoint && publicKey);

  function status(text) {
    message = text;
    paint();
  }

  async function request(path, body, access) {
    const headers = { apikey: publicKey, "Content-Type": "application/json" };
    if (access) headers.Authorization = "Bearer " + access;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(endpoint + path, { method: "POST", headers, body: JSON.stringify(body),
        cache: "no-store", credentials: "omit", redirect: "error", signal: controller.signal });
      if (!response.ok) throw Object.assign(new Error("Cloud request failed (HTTP " + response.status + ")."), { status: response.status });
      return response.status === 204 ? null : await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  function session(response) {
    const owner = response?.user?.id;
    if (typeof owner !== "string" || typeof response.access_token !== "string" || typeof response.refresh_token !== "string") {
      throw new Error("The authentication response did not include an account and session.");
    }
    const expires = response.expires_at ?? Math.floor(Date.now() / 1000) + Number(response.expires_in);
    if (!Number.isFinite(expires)) throw new Error("The authentication response did not include token expiry.");
    return { owner, access: response.access_token, refresh: response.refresh_token, expires };
  }

  async function authenticated(owner, rejectedToken) {
    const renew = async () => {
      const current = await store.cloud.binding();
      if (current?.owner !== owner || current.locked || current.endpoint !== endpoint || !current.session) {
        throw new Error("Sign in to resume cloud backup.");
      }
      const active = current.session;
      if (active.access !== rejectedToken && active.expires > Date.now() / 1000 + 45) return active;
      try {
        const updated = session(await request("/auth/v1/token?grant_type=refresh_token", { refresh_token: active.refresh }));
        if (updated.owner !== owner) throw new Error("Cloud account changed during refresh.");
        await store.cloud.refreshToken(active.refresh, updated);
      } catch (error) {
        const newer = await store.cloud.binding();
        if (newer?.owner === owner && !newer.locked && newer.session && newer.session.refresh !== active.refresh) {
          return newer.session;
        }
        throw error;
      }
      const saved = await store.cloud.binding();
      if (saved?.owner !== owner || saved.locked || !saved.session) throw new Error("Cloud account was locked.");
      return saved.session;
    };
    return navigator.locks ? navigator.locks.request("thor-auth-refresh", renew) : renew();
  }

  async function rpc(owner, functionName, body) {
    const active = await authenticated(owner);
    try {
      return await request("/rest/v1/rpc/" + functionName, body, active.access);
    } catch (error) {
      if (error.status !== 401) throw error;
      return request("/rest/v1/rpc/" + functionName, body, (await authenticated(owner, active.access)).access);
    }
  }

  function verifyReceipts(operations, results) {
    const expected = new Map(operations.map(operation => [operation.opId, operation]));
    if (!Array.isArray(results) || results.length !== operations.length) throw new Error("Incomplete cloud receipts; changes are still pending.");
    for (const result of results) {
      const operation = expected.get(result.opId);
      const record = result.record;
      const sameRecord = record?.id === operation?.id && record?.type === operation?.type &&
        Number.isSafeInteger(record?.revision) && record.revision > 0 && Number.isSafeInteger(record?.cursor) && record.cursor > 0;
      if (!operation || operation.id !== result.id || operation.type !== result.type ||
          !(result.status === "applied" && sameRecord ||
            result.status === "conflict" && ["revision", "slot", "parent", "identity", "invalid"].includes(result.reason))) {
        throw new Error("Unrecognized cloud receipt; changes are still pending.");
      }
      expected.delete(result.opId);
    }
  }

  async function synchronize() {
    if (running) {
      repeat = true;
      return;
    }
    running = true;
    const checkedGeneration = localGeneration;
    clearTimeout(timer);
    try {
      binding = await store.cloud.binding();
      if (binding?.locked && !lockedView) showLock();
      if (!enabled() || !binding || binding.locked || binding.endpoint !== endpoint) return;
      const owner = binding.owner;
      status(navigator.onLine ? "Checking cloud backup…" : "Offline. Committed edits stay on this device until sync.");
      const profiles = await Promise.all(ThorSyncStorage.profiles.map(profile =>
        profile === scope ? store : (stores[profile] ??= ThorStorage.open(profile))));
      let received = false;
      let workRemains = false;
      let downloading = false;
      if (navigator.onLine) {
        for (const [index, profile] of profiles.entries()) {
          const profileScope = ThorSyncStorage.profiles[index];
          const operations = await profile.cloud.batch(owner);
          if (operations.length) {
            const results = await rpc(owner, "thor_sync_push_v1", { p_mutations: operations });
            verifyReceipts(operations, results);
            await profile.cloud.acknowledge(owner, results);
            // Another batch may contain sets that were waiting for a committed parent.
            workRemains = results.some(result => result.status === "applied") || workRemains;
          }
          const { cursor } = await profile.cloud.status(owner);
          const includeCoaching = binding.coaching === true;
          const records = await rpc(owner, includeCoaching ? "thor_sync_pull_v2" : "thor_sync_pull_v1",
            { p_scope: profileScope, p_after: cursor });
          if (!Array.isArray(records)) throw new Error("Cloud pull did not return a record list.");
          await profile.cloud.receive(owner, records, includeCoaching);
          if (records.length && profileScope === scope) received = true;
          if (records.length && (includeCoaching || records.length >= 100)) {
            workRemains = true;
            downloading = true;
          }
        }
      }
      if (received) await changed();
      const states = await Promise.all(profiles.map(profile => profile.cloud.status(owner)));
      const pending = states.reduce((n, state) => n + state.pending, 0);
      const deferred = states.reduce((n, state) => n + state.deferred, 0);
      const count = states.reduce((n, state) => n + state.conflicts.length, 0);
      conflicts = states[ThorSyncStorage.profiles.indexOf(scope)].conflicts;
      const note = count ? " " + count + " cloud conflicts need review across both programs." : "";
      const changedDuringSync = checkedGeneration !== localGeneration;
      status(!navigator.onLine ? "Offline. " + pending + " pending uploads." + note :
        changedDuringSync ? "Saved on device. Checking pending cloud edits." + note :
        pending || deferred || count ? "Saved on device. " + pending + " pending uploads. " +
          (deferred ? deferred + " remote records waiting for a parent or slot." : "") + note :
        downloading ? "Restoring more cloud records…" :
          "Cloud backup confirmed." + (binding.coaching ? "" : " Coaching stays on this device."));
      delay = 1500;
      schedule(workRemains || changedDuringSync ? 150 : 60000);
    } catch (error) {
      if (!binding?.locked) status("Cloud backup pending. " + error.message);
      delay = Math.min(delay * 2, 60000);
      schedule(delay);
    } finally {
      running = false;
      if (repeat) {
        repeat = false;
        schedule(0);
      }
    }
  }

  const stores = Object.create(null);
  function schedule(wait = 200) {
    if (!enabled() || !binding || binding.locked || binding.endpoint !== endpoint) return;
    clearTimeout(timer);
    timer = setTimeout(() => void synchronize(), wait);
  }

  async function mount(localStore, options) {
    store = localStore;
    ({ scope, changed, onUnlocked, onLocked, canLock } = options);
    const config = typeof THOR_SYNC_CONFIG === "undefined" ? {} : THOR_SYNC_CONFIG;
    if (config.url && /^sb_publishable_[A-Za-z0-9_-]+$/.test(config.publishableKey ?? "")) {
      let url;
      try { url = new URL(config.url); } catch { /* An invalid configuration leaves local logging available. */ }
      if (url) {
        const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
        if ((url.protocol === "https:" || url.protocol === "http:" && loopback) && !url.username && !url.password &&
            url.pathname === "/" && !url.search && !url.hash) {
          endpoint = url.origin;
          publicKey = config.publishableKey;
        }
      }
    }
    binding = await store.cloud.binding();
    lockedView = binding?.locked === true;
    status(binding?.locked ? "Cloud account locked on this device." : binding ?
      enabled() && binding.endpoint === endpoint ? "Checking cloud backup…" :
        "Cloud backup is unavailable on this deployment. Saved records remain on this device." :
      enabled() ? "Cloud backup is off. Sign in to enable it." : "Cloud backup is off.");
    if (typeof BroadcastChannel !== "undefined") {
      authChannel = new BroadcastChannel("thor-cloud-auth");
      authChannel.onmessage = () => void checkBinding();
    }
    window.addEventListener("online", () => schedule(0));
    window.addEventListener("offline", () => schedule(0));
    window.addEventListener("focus", () => void checkBinding());
    window.addEventListener("storage", event => {
      if (event.key === "thor-cloud-account-state") void checkBinding();
    });
    schedule();
    return binding?.locked === true;
  }

  async function checkBinding() {
    if (!store) return;
    const next = await store.cloud.binding();
    binding = next;
    if (next?.locked && !lockedView) showLock();
    else if (lockedView && !next?.locked) {
      lockedView = false;
      await onUnlocked();
    }
    schedule(0);
  }

  function showLock() {
    lockedView = true;
    conflicts = [];
    clearTimeout(timer);
    onLocked();
    status("Cloud account locked on this device.");
  }

  function announceBinding() {
    try { authChannel?.postMessage("account changed"); } catch { /* The storage notification is also sent. */ }
    try { localStorage.setItem("thor-cloud-account-state", crypto.randomUUID()); }
    catch { /* Each tab also checks the binding on focus and before requests. */ }
  }

  async function signIn(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector("button");
    button.disabled = true;
    const data = new FormData(form);
    form.elements.password.value = "";
    try {
      if (!enabled()) throw new Error("Cloud backup is not configured for this deployment.");
      const loggedIn = session(await request("/auth/v1/token?grant_type=password",
        { email: String(data.get("email")).trim(), password: String(data.get("password")) }));
      await store.cloud.bind(loggedIn, endpoint, data.has("claim"));
      binding = await store.cloud.binding();
      announceBinding();
      await onUnlocked();
      status("Signed in. Checking cloud backup…");
      schedule(0);
    } catch (error) {
      status(error.message);
    } finally {
      button.disabled = false;
    }
  }

  async function signOut() {
    if (!canLock()) {
      status("Finish or export the edits still being saved before locking this device.");
      return;
    }
    if (!confirm("Lock this account’s records on this device? Committed pending edits remain here for the same account.")) return;
    const active = await store.cloud.binding();
    await store.cloud.lock();
    binding = await store.cloud.binding();
    announceBinding();
    showLock();
    if (active?.endpoint === endpoint && active.session?.access) {
      try { await request("/auth/v1/logout?scope=local", {}, active.session.access); }
      catch { /* Local credentials were already removed. */ }
    }
  }

  function panel() {
    if (!enabled() && !binding) return "";
    return '<section><h2>Cloud backup</h2><p id="cloud-status" role="status"></p><div id="cloud-controls"></div><div id="cloud-conflicts"></div></section>';
  }

  function paint() {
    const summary = document.getElementById("cloud-summary");
    if (summary) {
      summary.hidden = !enabled() && !binding;
      summary.textContent = message;
    }
    const label = document.getElementById("cloud-status");
    if (!label) return;
    label.textContent = message;
    const controls = document.getElementById("cloud-controls");
    const panelMode = binding && !binding.locked ?
      enabled() && binding.endpoint === endpoint ? "connected" : "local" : enabled() ? "signin" : "unavailable";
    const mode = panelMode + (binding?.coaching ? "-coaching" : "");
    if (controls.dataset.mode !== mode) {
      controls.dataset.mode = mode;
      controls.innerHTML = panelMode === "connected" ?
        '<button type="button" onclick="ThorCloud.syncNow()">Sync now</button> <button type="button" onclick="ThorCloud.signOut()">Lock and sign out</button>' +
        (binding.coaching ? '<p>Coaching cloud backup is enabled.</p>' :
          '<p>Coaching records are currently stored on this device.</p><button type="button" onclick="ThorCloud.enableCoaching()">Enable coaching cloud backup</button>') +
        '<details><summary>Reauthenticate</summary>' + signInForm(false) + '</details>' :
        panelMode === "local" ? '<button type="button" onclick="ThorCloud.signOut()">Lock and sign out</button>' :
          panelMode === "signin" ? signInForm(!binding) : '<p>This account needs its configured cloud deployment to unlock.</p>';
    }
    const list = document.getElementById("cloud-conflicts");
    const visible = binding && !binding.locked ? conflicts : [];
    const presentation = JSON.stringify(visible);
    if (list.dataset.presentation === presentation) return;
    list.dataset.presentation = presentation;
    list.replaceChildren();
    for (const item of visible) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Review " + item.type + " conflict (" + item.reason + ")";
      const values = document.createElement("pre");
      values.textContent = JSON.stringify({ device: item.local, cloud: item.cloud }, null, 2);
      details.append(summary, values);
      const choices = item.reason === "slot" ? [["separate", "Keep as a separate workout"]] :
        item.reason === "revision" && item.cloud ? [["remote", "Use cloud version"], ["local", "Upload reviewed device version"]] : [];
      for (const [choice, title] of choices) {
        const button = document.createElement("button");
        button.textContent = title;
        button.onclick = async () => {
          if (!confirm(title + "?")) return;
          try {
            await store.cloud.resolve(binding.owner, item.key, choice, item);
            conflicts = conflicts.filter(value => value.key !== item.key);
            await changed();
            status("Resolution saved on this device. Checking cloud backup…");
            schedule(0);
          } catch (error) { status(error.message); }
        };
        details.append(button);
      }
      list.append(details);
    }
  }

  function signInForm(claim) {
    return '<form onsubmit="ThorCloud.signIn(event)"><label>Email <input name="email" type="email" autocomplete="username" required></label>' +
      '<label>Password <input name="password" type="password" autocomplete="current-password" required></label>' +
      (claim ? '<label><input name="claim" type="checkbox"> I authorize linking existing local records from both programs to this account.</label>' : "") +
      '<p>Use a private browser profile. Committed records remain on this device for offline use.</p><button>Sign in</button></form>';
  }

  function syncNow() {
    status("Checking cloud backup…");
    schedule(0);
  }

  async function enableCoaching() {
    if (!confirm("Back up both programs’ coaching profiles, reviews, prescriptions and decisions to this account? This includes restrictions and coaching notes.")) return;
    try {
      await store.cloud.enableCoaching(binding.owner);
      binding = await store.cloud.binding();
      announceBinding();
      syncNow();
    } catch (error) { status(error.message); }
  }

  function localChanged() {
    if (!enabled() || !binding || binding.locked || binding.endpoint !== endpoint) return;
    localGeneration++;
    status("Saved on device. Cloud backup pending.");
    schedule();
  }

  return { mount, panel, paint, signIn, signOut, localChanged, syncNow, enableCoaching };
})();
