// Store read errors in a successful list response (review B4), and the
// next-chat command's freshness against a cache that behaves like the shipped
// React Query client (review S1).
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { collectSessions, fetchFresh, openNextNeedsYou, pageProblems } from '../desktop/plugin.js'

const WREN = { connectionId: 'local', connectionKind: 'local', connectionLabel: 'This device', profile: 'wren', handle: 'wren' }
const ATLAS = { ...WREN, profile: 'atlas', handle: 'atlas' }

const api = pages => ({
  agents: async () => ({ agents: [ATLAS, WREN] }),
  profileRoutes: async () => [],
  listPersistedSessions: async (_route, options) => pages[options.profile]
})

describe('pageProblems', () => {
  test('recognizes store read errors and corrupt-store status', () => {
    assert.equal(pageProblems({ sessions: [], errors: [{ profile: 'wren', error: 'store unavailable' }] }), true)
    assert.equal(pageProblems({ sessions: [], storage: [{ profile: 'wren', status: 'corrupt' }] }), true)
    assert.equal(pageProblems({ sessions: [], storage: { wren: 'corrupt' } }), true)
    assert.equal(pageProblems({ sessions: [], errors: [], storage: [] }), false)
    assert.equal(pageProblems({ sessions: [], storage: {} }), false)
    assert.equal(pageProblems({ sessions: [] }), false)
    assert.equal(pageProblems(undefined), false)
  })
})

describe('collectSessions with a degraded page (B4)', () => {
  test('an HTTP success that reports a profile read error is degraded, not an empty success (review probe)', async () => {
    const result = await collectSessions(
      api({
        atlas: { sessions: [{ id: 'a1', message_count: 2 }] },
        wren: { sessions: [], errors: [{ profile: 'wren', error: 'store unavailable' }], total: 0 }
      })
    )
    assert.deepEqual(result.unavailable, [{ connectionId: 'local', label: 'This device / wren', reason: 'degraded' }])
    assert.deepEqual(result.rows.map(r => r.id), ['a1'])
  })

  test('a degraded page still lists the chats it could read', async () => {
    const result = await collectSessions(
      api({
        atlas: { sessions: [{ id: 'a1', message_count: 2 }], storage: [{ profile: 'atlas', status: 'corrupt' }] },
        wren: { sessions: [] }
      })
    )
    assert.deepEqual(result.rows.map(r => r.id), ['a1'])
    assert.deepEqual(result.unavailable.map(item => item.reason), ['degraded'])
  })

  test('a clean page reports nothing', async () => {
    const result = await collectSessions(api({ atlas: { sessions: [], errors: [] }, wren: { sessions: [] } }))
    assert.deepEqual(result.unavailable, [])
  })
})

describe('next-chat freshness (S1)', () => {
  // The exact contract of the shipped QueryClient methods the plugin relies on
  // (dist-webapp profile asset, see the review's shipped-ensureQueryData.txt):
  // ensureQueryData returns cached data without fetching; fetchQuery fetches
  // when the cached value is stale by `staleTime`.
  function shippedLikeClient() {
    const cache = new Map()
    let fetches = 0

    return {
      get fetches() {
        return fetches
      },
      seed: (queryKey, data, updatedAt) => cache.set(JSON.stringify(queryKey), { data, updatedAt }),
      ensureQueryData(options) {
        const hit = cache.get(JSON.stringify(options.queryKey))
        return hit === undefined ? this.fetchQuery(options) : Promise.resolve(hit.data)
      },
      async fetchQuery({ queryKey, queryFn, staleTime = 0 }) {
        const hit = cache.get(JSON.stringify(queryKey))
        const stale = hit === undefined || Date.now() - hit.updatedAt >= staleTime

        if (!stale) {
          return hit.data
        }

        fetches += 1
        const data = await queryFn()
        cache.set(JSON.stringify(queryKey), { data, updatedAt: Date.now() })

        return data
      },
      getQueryData: queryKey => cache.get(JSON.stringify(queryKey))?.data
    }
  }

  test('fetchFresh refetches over a just-cached value; ensureQueryData would not', async () => {
    const client = shippedLikeClient()
    client.seed(['k'], 'old', Date.now())
    assert.equal(await client.ensureQueryData({ queryKey: ['k'], queryFn: async () => 'new' }), 'old')
    assert.equal(await fetchFresh(client, ['k'], async () => 'new'), 'new')
    assert.equal(client.fetches, 1)
  })

  test('the command ignores a cached Needs input chat that is no longer waiting (review cache probe)', async () => {
    const { host } = await import('@hermes/plugin-sdk')
    const saved = { ...host }
    const opened = []
    const notes = []
    const client = shippedLikeClient()
    const atlasKey = 'local\natlas\nold-waiting'
    // A cache from when the pane was open: old-waiting was waiting.
    client.seed(['session-status-sidebar', 'sessions'], {
      rows: [{ id: 'old-waiting', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop' }],
      agents: { 'agent:local:atlas': { key: 'agent:local:atlas', connectionId: 'local', profile: 'atlas', backendProfile: 'atlas', route: null } },
      unavailable: []
    }, Date.now())
    client.seed(['session-status-sidebar', 'live'], {
      byRuntime: {},
      waiting: new Set([atlasKey]),
      working: new Set(),
      covered: new Set(['agent:local:atlas']),
      failed: new Map()
    }, Date.now())

    Object.assign(host, {
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }] }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [{ id: 'old-waiting', message_count: 3, source: 'desktop' }] }),
      request: async method => (method === 'session.active_list' ? { sessions: [] } : {}),
      state: { ...host.state, profile: { get: () => 'atlas' } },
      openSession: async (id, options) => opened.push([id, options]),
      notify: note => notes.push(note)
    })

    try {
      const observed = []
      const store = {
        prefs: { get: () => ({ mode: 'agents', buckets: null, needsYouOnly: false, readLocal: false }) },
        errored: { get: () => new Set() },
        unseen: { get: () => new Set() },
        observeLive: active => observed.push(active)
      }
      await openNextNeedsYou(store, key => key, client)
      assert.deepEqual(opened, [], 'opened a chat from stale cached status')
      assert.deepEqual(notes.map(note => note.kind), ['info'])
      assert.equal(client.fetches, 2, 'both the list and live status were refetched')
      // The live read really ran (no swallowed TypeError): it covered atlas and found nothing waiting.
      assert.equal(observed.length, 1)
      assert.deepEqual([...observed[0].covered], ['agent:local:atlas'])
      assert.equal(observed[0].waiting.size, 0)
    } finally {
      Object.assign(host, saved)
    }
  })
})
