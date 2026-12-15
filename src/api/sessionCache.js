// In-memory, per-launch cache for read-mostly Canvas roster/structure data —
// course list, sections, modules, plain enrollments. Never put grade,
// submission, or attendance data through this: that state must always be
// read live from Canvas (see CLAUDE.md's storage model). Living only in
// memory, it never survives a relaunch, and each entry expires on its own
// after ttlMs so a rare mid-session Canvas change (a dropped student, a new
// section) still surfaces without a full page reload.

const store = new Map() // key -> { promise, expires }
const DEFAULT_TTL_MS = 5 * 60 * 1000

export function cached(key, fetcher, ttlMs = DEFAULT_TTL_MS) {
  const hit = store.get(key)
  if (hit && hit.expires > Date.now()) return hit.promise
  const promise = fetcher().catch(err => { store.delete(key); throw err })
  store.set(key, { promise, expires: Date.now() + ttlMs })
  return promise
}

// Drops cached entries whose key starts with `prefix` (e.g. a courseId), or
// everything with no argument — for the rare case a teacher needs this
// session to see a just-made Canvas change sooner than the TTL.
export function invalidateCache(prefix = '') {
  for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key)
}
