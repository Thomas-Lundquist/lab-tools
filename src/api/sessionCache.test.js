import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cached, invalidateCache } from './sessionCache.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))

test('a second call within the TTL reuses the first fetch, not a new one', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; return calls }
  assert.equal(await cached('k1', fetcher), 1)
  assert.equal(await cached('k1', fetcher), 1)
  assert.equal(calls, 1)
})

test('concurrent calls before the fetch resolves share one in-flight promise', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; await sleep(10); return calls }
  const [a, b] = await Promise.all([cached('k2', fetcher), cached('k2', fetcher)])
  assert.equal(a, 1)
  assert.equal(b, 1)
  assert.equal(calls, 1)
})

test('a call re-fetches once the TTL expires', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; return calls }
  assert.equal(await cached('k3', fetcher, 10), 1)
  await sleep(20)
  assert.equal(await cached('k3', fetcher, 10), 2)
})

test('a failed fetch is not cached, so the next call retries', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; if (calls === 1) throw new Error('boom'); return calls }
  await assert.rejects(cached('k4', fetcher))
  assert.equal(await cached('k4', fetcher), 2)
})

test('invalidateCache drops only keys matching the given prefix', async () => {
  let calls1 = 0, calls2 = 0
  const fetcher1 = async () => { calls1 += 1; return calls1 }
  const fetcher2 = async () => { calls2 += 1; return calls2 }
  assert.equal(await cached('course1:a', fetcher1), 1)
  assert.equal(await cached('course2:a', fetcher2), 1)
  invalidateCache('course1:')
  assert.equal(await cached('course1:a', fetcher1), 2) // re-fetched
  assert.equal(await cached('course2:a', fetcher2), 1) // untouched
})

test('invalidateCache with no argument drops everything', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; return calls }
  assert.equal(await cached('any:key', fetcher), 1)
  invalidateCache()
  assert.equal(await cached('any:key', fetcher), 2)
})
