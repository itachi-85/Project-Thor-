"use strict";

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register(new URL("thor-sw.js", document.baseURI), { updateViaCache: "none" })
    .catch(() => { /* The open app still supports local logging. */ });
}
