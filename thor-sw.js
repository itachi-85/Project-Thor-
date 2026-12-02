"use strict";

// Change this version with every shell or public deployment configuration change.
const CACHE = "thor-shell-v006-2-" + self.registration.scope;
const paths = [
  "index.html", "phase1.html", "thor-config.js", "thor-sync-storage.js",
  "thor-storage.js", "thor-cloud.js", "thor-local.js", "thor-offline.js", "thor-coaching-data.js", "thor-coach.js",
  "coaching/coaching-exchange-v1.schema.json", "coaching/prescription-proposal-v1.schema.json"
];
const assets = new Set(paths.map(path => new URL(path, self.registration.scope).href));

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache =>
    cache.addAll([...assets].map(url => new Request(url, { cache: "reload" })))));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name !== CACHE && name.startsWith("thor-shell-") && name.endsWith("-" + self.registration.scope)) {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const file = url.origin + url.pathname;
  const target = file === self.registration.scope && event.request.mode === "navigate" ?
    new URL("index.html", self.registration.scope).href : file;
  if (!assets.has(target)) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(target)) || fetch(event.request)));
});
