// Retire the previous wallet's registration when the browser checks for an update.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.registration.unregister()));
