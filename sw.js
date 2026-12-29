const CACHE_NAME = 'ec-dispatch-v2';
const PAGE = 'index.html';

self.addEventListener('install', function(event) {
    self.skipWaiting();
    // Save the page now, so the next open already comes from the saved copy
    event.waitUntil(caches.open(CACHE_NAME).then(function(cache) {
        return cache.add(new Request(PAGE, { cache: 'no-cache' }));
    }).catch(function() {}));
});

self.addEventListener('activate', function(event) {
    const done = (async function() {
        // The page now comes from the saved copy, so the navigation preload request (used before) is not needed
        if (self.registration.navigationPreload) {
            try { await self.registration.navigationPreload.disable(); } catch (e) {}
        }
        const keys = await caches.keys();
        await Promise.all(keys.filter(function(key) { return key !== CACHE_NAME; }).map(function(key) { return caches.delete(key); }));
        await self.clients.claim();
    })();
    event.waitUntil(done);
    // Not inside waitUntil: the pages' answers (and a reload) only get through once this worker is active
    done.then(function() { setTimeout(reloadOldPages, 0); }, function() {});
});

// Once, when this worker takes over: a window still running a page from before the pages could update
// themselves (before 2026-12-28) gets reloaded so it picks up the newest version. Pages on newer code answer
// "ec-hello" and are left alone (they load new versions by themselves at a quiet moment), so this never
// reloads them; an old page can't answer, so it is reloaded once and is on the newer code from then on.
const helloBack = new Set();
async function reloadOldPages() {
    try {
        const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
        if (!list.length) return;
        list.forEach(function(c) { c.postMessage({ type: 'ec-hello' }); });
        await new Promise(function(r) { setTimeout(r, 8000); });
        const scope = self.registration.scope;
        const now = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
        for (const c of now) {
            if (helloBack.has(c.id) || !list.some(function(o) { return o.id === c.id; })) continue;
            if (c.url.indexOf(scope) !== 0) continue;
            try { await c.navigate(c.url); } catch (e) {}
        }
    } catch (e) {}
}

// Only this site's own files (the page, icons, manifest) go through here. Map tiles, Firebase, the Cloud
// Functions and fonts go straight to the network without a detour through this worker.
//
// Fast open: the saved copy is used at once (no waiting for the network, also with weak or no signal), and a
// fresh copy is downloaded in the background for next time. When the page itself has changed (a new
// version was put live), the open pages are told, and they load the new version by themselves.
// With nothing saved yet, it waits for the network as before.
self.addEventListener('fetch', function(event) {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    const isPage = request.mode === 'navigate';
    // "/", "/index.html" and "/index.html?voice=1" (the app icon's "Ask" shortcut) are the same page: one saved copy
    const key = isPage ? new URL(url.pathname.endsWith('/') ? url.pathname + PAGE : url.pathname, url.origin).href : request;
    event.respondWith((async function() {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(key, { ignoreVary: true });
        if (!cached) {
            const response = await fetch(request);
            if (response && response.ok && response.type === 'basic' && !response.redirected) {
                const copy = response.clone();
                event.waitUntil(cache.put(key, copy).catch(function() {}));
            }
            return response;
        }
        const before = isPage ? cached.clone().text() : null; // read now: the page uses up the copy it gets
        // In the background: "no-cache" asks the server whether the file changed (a short "not modified"
        // answer when it didn't)
        event.waitUntil((async function() {
            const response = await fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' });
            if (!response || !response.ok || response.type !== 'basic' || response.redirected) return;
            if (!isPage) { await cache.put(key, response); return; }
            const after = await response.clone().text();
            if ((await before) === after) return;
            await cache.put(key, response);
            await tellUpdated(event);
        })().catch(function() {}));
        return cached;
    })());
});

// Tell the open pages that a newer version is ready (they all came from the old saved copy). The window that
// is just opening may not exist yet when the download finishes, so this tries for a few seconds for that one.
async function tellUpdated(event) {
    await tellAll(event && (event.resultingClientId || event.clientId));
    for (let i = 0; i < 20; i++) {
        const id = event && (event.resultingClientId || event.clientId);
        const client = id ? await self.clients.get(id) : null;
        if (client) { client.postMessage({ type: 'ec-update-ready' }); return; }
        if (!id) return;
        await new Promise(function(r) { setTimeout(r, 500); });
    }
}
async function tellAll(exceptId) {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
    list.forEach(function(c) { if (c.id !== exceptId) c.postMessage({ type: 'ec-update-ready' }); });
}

// A page that has been open for a while asks "is there a new version?" when someone comes back to it (wakes it
// from sleep, or switches back to it). Same check as on opening: a short "not modified" answer when nothing
// changed. The answer goes back to the page that asked; a new version also goes to every other open page.
self.addEventListener('message', function(event) {
    const d = event.data;
    if (d && d.type === 'ec-hello-back' && event.source) { helloBack.add(event.source.id); return; }
    if (!d || d.type !== 'ec-check-update') return;
    event.waitUntil((async function() {
        let ready = false;
        try {
            const cache = await caches.open(CACHE_NAME);
            const key = new URL(PAGE, self.registration.scope).href;
            const cached = await cache.match(key, { ignoreVary: true });
            const response = await fetch(key, { cache: 'no-cache', credentials: 'same-origin' });
            if (cached && response && response.ok && response.type === 'basic' && !response.redirected) {
                const after = await response.clone().text();
                if ((await cached.text()) !== after) {
                    await cache.put(key, response);
                    ready = true;
                    await tellAll(event.source && event.source.id);
                }
            }
        } catch (e) {}
        if (event.source) event.source.postMessage({ type: 'ec-update-check', id: d.id, ready: ready });
    })());
});
