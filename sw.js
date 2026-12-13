/* Spur service worker.
 * - Offline start: the app shell (index.html) and its hashed assets are cached.
 * - Confirmed updates: a changed index.html from the network is only stored as
 *   "pending". The app keeps running the cached version until the user taps
 *   "Aktualisieren". Limit: the browser updates this sw.js file on its own, so
 *   whoever can push to the hosting repository can still replace the app. The
 *   protection against that is the GitHub account itself (two-factor login).
 * - Only same-origin GET requests inside the scope are touched. Nothing else is
 *   cached, in particular no API traffic.
 */
const CACHE = 'spur-v1'
const SCOPE = self.registration.scope
const INDEX = new URL('index.html', SCOPE).href
const PENDING = new URL('index.html?pending', SCOPE).href

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin || !url.href.startsWith(SCOPE)) return
  const path = url.origin + url.pathname
  if (req.mode === 'navigate' && (path === SCOPE || path === INDEX)) {
    event.respondWith(serveShell(event))
    return
  }
  if (url.pathname.includes('/assets/') || /\.(png|webmanifest)$/.test(url.pathname)) {
    event.respondWith(cacheFirst(req))
  }
})

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type
  if (type === 'spur-has-update' || type === 'spur-check-update') {
    // The page asks itself, on start and when it comes back to the front. A broadcast
    // from the navigation check can reach the page before it listens, and a resumed
    // app on iOS makes no navigation at all: the update then showed only on the second
    // start (feedback Martin 11.12.2026).
    event.waitUntil(
      (type === 'spur-check-update' ? checkNow() : Promise.resolve())
        .catch(() => undefined)
        .then(() => caches.open(CACHE))
        .then((c) => c.match(PENDING))
        .then((p) => {
          if (p && event.source) event.source.postMessage({ type: 'spur-update' })
        }),
    )
  } else if (type === 'spur-apply-update') {
    event.waitUntil(
      applyUpdate().then(() => {
        if (event.source) event.source.postMessage({ type: 'spur-updated' })
      }),
    )
  }
})

function assetUrls(html) {
  const urls = []
  for (const m of html.matchAll(/(?:src|href)="(\.\/[^"#?]+)"/g)) urls.push(new URL(m[1], INDEX).href)
  return urls
}

async function cacheAssets(cache, html) {
  await Promise.all(
    assetUrls(html).map(async (u) => {
      if (await cache.match(u, { ignoreVary: true })) return
      const r = await fetch(u, { cache: 'no-store' })
      if (r.ok && r.type === 'basic') await cache.put(u, r)
    }),
  )
}

async function precacheShell() {
  const cache = await caches.open(CACHE)
  if (await cache.match(INDEX)) return
  const res = await fetch(INDEX, { cache: 'no-store' })
  if (!res.ok || res.type !== 'basic') return
  const html = await res.clone().text()
  await cacheAssets(cache, html)
  await cache.put(INDEX, res)
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE)
  // ignoreVary: a server sending «Vary: Origin» (vite preview) would otherwise miss
  // module scripts, whose requests carry an Origin header. Assets are hashed, so safe.
  const hit = await cache.match(req, { ignoreSearch: true, ignoreVary: true })
  if (hit) return hit
  const res = await fetch(req)
  if (res.ok && res.type === 'basic') await cache.put(req, res.clone())
  return res
}

async function serveShell(event) {
  const cache = await caches.open(CACHE)
  const current = await cache.match(INDEX)
  if (current) {
    event.waitUntil(checkNow().catch(() => undefined))
    return current
  }
  const res = await fetch(INDEX, { cache: 'no-store' })
  if (res.ok && res.type === 'basic') await cache.put(INDEX, res.clone())
  return res
}

/** One check at a time: the navigation and the page's own question share it. */
let checking = null
function checkNow() {
  if (!checking) {
    checking = caches
      .open(CACHE)
      .then((cache) => cache.match(INDEX).then((current) => (current ? checkForUpdate(cache, current) : undefined)))
      .finally(() => {
        checking = null
      })
  }
  return checking
}

async function checkForUpdate(cache, current) {
  const res = await fetch(INDEX, { cache: 'no-store' })
  if (!res.ok || res.type !== 'basic') return
  const [oldHtml, newHtml] = await Promise.all([current.text(), res.clone().text()])
  if (oldHtml === newHtml) {
    await cache.delete(PENDING)
    return
  }
  // Load the new version's assets first, so it also starts offline once applied.
  await cacheAssets(cache, newHtml)
  await cache.put(PENDING, res)
  const clients = await self.clients.matchAll({ type: 'window' })
  for (const c of clients) c.postMessage({ type: 'spur-update' })
}

async function applyUpdate() {
  const cache = await caches.open(CACHE)
  const pending = await cache.match(PENDING)
  if (!pending) return
  const html = await pending.clone().text()
  await cache.put(INDEX, pending)
  await cache.delete(PENDING)
  // Drop assets the new version no longer references.
  const keep = new Set([INDEX, ...assetUrls(html)])
  for (const req of await cache.keys()) {
    if (req.url.includes('/assets/') && !keep.has(req.url)) await cache.delete(req)
  }
}
