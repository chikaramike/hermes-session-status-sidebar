// Faster new-chat rows: event-driven single-agent list refreshes, coalesced per
// agent, patched into the cached list, and safe on failure.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import plugin, {
  buildLive,
  collectOwnerLive,
  createListRefresher,
  hasNewVisibleRows,
  heldSocketCount,
  LIST_REFRESH_MS,
  listHolds,
  listOwnerFor,
  mayRefreshOwnerList,
  mergeOwnerLive,
  patchOwnerRows,
  refreshOwnerList,
  releaseRemoteSockets,
  scopedKey,
  statusBucket
} from '../desktop/plugin.js'

const SESSIONS_KEY = ['session-status-sidebar', 'sessions']
const LIVE_KEY = ['session-status-sidebar', 'live']
const owner = (connectionId, profile, kind, extra = {}) => ({
  key: `agent:${connectionId}:${profile}`,
  connectionId,
  profile,
  backendProfile: profile,
  kind,
  listed: true,
  route: { connectionId, profile, mode: kind === 'local' ? 'local' : 'remote', targetProfile: profile },
  liveRoute: { connectionId, profile, mode: kind === 'local' ? 'local' : 'remote', targetProfile: profile },
  ...extra
})
const ATLAS = owner('local', 'atlas', 'local')
const FERN = owner('local', 'fern', 'local')
const HARBOR = owner('harbor', 'wren', 'remote')
const SSH = owner('box', 'lark', 'ssh')
const OWNERS = { [ATLAS.key]: ATLAS, [FERN.key]: FERN, [HARBOR.key]: HARBOR, [SSH.key]: SSH }
const row = (id, o, extra = {}) => ({ id, message_count: 2, source: 'desktop', connection_id: o.connectionId, profile: o.profile, backend_profile: o.backendProfile, ...extra })

function cacheClient(data) {
  const cache = new Map([[JSON.stringify(SESSIONS_KEY), data]])
  return {
    getQueryData: key => cache.get(JSON.stringify(key)),
    setQueryData: (key, value) => cache.set(JSON.stringify(key), value),
    sets: 0
  }
}

function fakeTimers() {
  const queue = []
  return {
    schedule(fn, ms) {
      const item = { fn, ms, cancelled: false }
      queue.push(item)
      return () => (item.cancelled = true)
    },
    async flush() {
      while (queue.length) {
        const item = queue.shift()
        if (!item.cancelled) await item.fn()
        await new Promise(resolve => setImmediate(resolve))
      }
    },
    queue
  }
}

describe('list triggers', () => {
  test('the list debounce is on the live scale (about 250 ms)', () => {
    assert.ok(LIST_REFRESH_MS >= 200 && LIST_REFRESH_MS <= 300)
  })

  test('an event names its agent: tagged profile and connection, else the open agent', () => {
    assert.equal(listOwnerFor({ type: 'message.start' }, OWNERS, ATLAS), ATLAS)
    assert.equal(listOwnerFor({ type: 'message.start', profile: 'fern' }, OWNERS, ATLAS), FERN)
    assert.equal(listOwnerFor({ type: 'message.start', profile: 'wren', connectionId: 'harbor' }, OWNERS, ATLAS), HARBOR)
    assert.equal(listOwnerFor({ type: 'message.start', profile: 'nobody' }, OWNERS, ATLAS), null)
    assert.equal(listOwnerFor({ type: 'message.start', connectionId: 'harbor' }, OWNERS, ATLAS), null)
    assert.equal(listOwnerFor({ type: 'message.start' }, OWNERS, null), null)
  })

  test('single-agent refresh only where the sweep already reads; ssh/cloud never; local others only with readLocal', () => {
    assert.equal(mayRefreshOwnerList(ATLAS, ATLAS, false), true, 'the open agent')
    assert.equal(mayRefreshOwnerList(HARBOR, ATLAS, false), true, 'a remote (URL) agent')
    assert.equal(mayRefreshOwnerList(FERN, ATLAS, false), false, 'another local agent without readLocal')
    assert.equal(mayRefreshOwnerList(FERN, ATLAS, true), true)
    assert.equal(mayRefreshOwnerList(SSH, ATLAS, true), false)
    assert.equal(mayRefreshOwnerList(owner('c', 'x', 'cloud'), ATLAS, true), false)
    assert.equal(mayRefreshOwnerList({ ...HARBOR, listed: false }, ATLAS, true), false, 'an agent the sweep could not list')
    assert.equal(mayRefreshOwnerList(owner('m', 'y', 'unknown'), ATLAS, true), false)
  })

  test('a focused chat id the cached list does not hold is detected (own id or lineage alias)', () => {
    const data = { rows: [row('a', ATLAS, { _lineage_root_id: 'root' })], agents: OWNERS }
    assert.equal(listHolds(data, 'a'), true)
    assert.equal(listHolds(data, 'root'), true)
    assert.equal(listHolds(data, 'brand-new'), false)
  })
})

describe('targeted cache patching', () => {
  test('replaces only that agent\'s listed rows and keeps its main chat and every other agent', () => {
    const data = {
      rows: [row('a1', ATLAS), row('main', ATLAS, { hidden: true }), row('w1', HARBOR)],
      agents: OWNERS,
      unavailable: []
    }
    const next = patchOwnerRows(data, ATLAS, [{ id: 'a1', message_count: 3 }, { id: 'a2', message_count: 1 }])
    assert.deepEqual(next.rows.map(r => `${r.profile}:${r.id}`).sort(), ['atlas:a1', 'atlas:a2', 'atlas:main', 'wren:w1'])
    assert.equal(next.rows.find(r => r.id === 'a2').connection_id, 'local')
    assert.equal(next.agents, OWNERS)
  })

  test('refreshOwnerList uses the sweep\'s own route and request, then patches the cache', async () => {
    const client = cacheClient({ rows: [row('w1', HARBOR)], agents: OWNERS, unavailable: [] })
    const asked = []
    const api = {
      listPersistedSessions: async (route, options) => {
        asked.push([route, options])
        return { sessions: [{ id: 'w1', message_count: 2 }, { id: 'w-new', message_count: 1 }] }
      },
      requestProfile: () => assert.fail('no live route may be used for listing')
    }
    assert.equal(await refreshOwnerList(api, client, HARBOR.key), true)
    assert.deepEqual(asked, [[HARBOR.route, { profile: 'wren', limit: 500 }]])
    assert.deepEqual(client.getQueryData(SESSIONS_KEY).rows.map(r => r.id).sort(), ['w-new', 'w1'])
  })

  test('refreshOwnerList hands only freshly fetched owner rows and pre-fetch sequence to reconcileRead', async () => {
    const atlasRow = { ...row('a1', ATLAS), last_active: 100, last_read_at: 120, unread: false }
    const harborMain = { ...row('m1', HARBOR), title: 'Bot Chat', hidden: true, last_active: 100, last_read_at: 120, unread: false }
    const client = cacheClient({ rows: [atlasRow, row('w1', HARBOR), harborMain], agents: OWNERS, unavailable: [] })
    const reconciled = []
    let seq = 0
    let resolveList
    const api = {
      listPersistedSessions: () =>
        new Promise(resolve => {
          resolveList = resolve
        })
    }

    const pending = refreshOwnerList(api, client, HARBOR.key, {
      beginFetch: () => ++seq,
      reconcileRead: (rows, fetchSeq) => reconciled.push({ rows, fetchSeq })
    })

    // Simulate a completion observed while the list fetch is in flight.
    const completionSeq = ++seq
    assert.equal(completionSeq, 2)

    resolveList({ sessions: [{ id: 'w1', message_count: 2, last_active: 100, last_read_at: 150, unread: false }] })
    assert.equal(await pending, true)
    assert.equal(reconciled.length, 1)
    assert.equal(reconciled[0].fetchSeq, 1, 'fetchSeq was captured before listPersistedSessions resolved')
    assert.deepEqual(
      reconciled[0].rows.map(r => `${r.connection_id}:${r.profile}:${r.id}`),
      ['harbor:wren:w1'],
      'other owners cached rows and cached main chats are excluded from reconciliation'
    )
  })

  test('a failing, malformed or degraded targeted fetch leaves rows intact and creates no Idle or Unread', async () => {
    const before = { rows: [row('a1', ATLAS), row('w1', HARBOR)], agents: OWNERS, unavailable: [] }
    const failures = [
      async () => {
        throw new Error('unreachable')
      },
      async () => ({ sessions: null }),
      async () => ({ sessions: [], errors: ['store read failed'] })
    ]
    for (const listPersistedSessions of failures) {
      const client = cacheClient(before)
      assert.equal(await refreshOwnerList({ listPersistedSessions }, client, ATLAS.key), false)
      assert.equal(client.getQueryData(SESSIONS_KEY), before, 'cache object untouched')
    }
    // Status for an untouched row is still whatever live says (here: waiting), never Idle or Unread from the failure.
    const live = buildLive({ byRuntime: {}, waiting: new Set(['local\natlas\na1']), working: new Set(), covered: new Set([ATLAS.key]), failed: new Map(), ambiguous: new Set() }, new Set(), {}, new Set())
    assert.equal(statusBucket(before.rows[0], live), 'needs-input')
  })

  test('an agent missing from the cache, or a cache that went away, is a no-op', async () => {
    const client = cacheClient({ rows: [], agents: {}, unavailable: [] })
    assert.equal(await refreshOwnerList({ listPersistedSessions: async () => assert.fail('not asked') }, client, ATLAS.key), false)
  })
})

describe('dedupe and coalescing', () => {
  test('a burst of events for one agent gives one fetch; agents are independent', async () => {
    const timers = fakeTimers()
    const runs = []
    const lists = createListRefresher(async key => runs.push(key), timers.schedule)
    for (let i = 0; i < 20; i++) {
      lists.request(ATLAS.key)
      lists.request(HARBOR.key)
    }
    assert.equal(timers.queue.length, 2)
    await timers.flush()
    assert.deepEqual(runs.sort(), [ATLAS.key, HARBOR.key].sort())
    assert.equal(lists.pending(), 0)
  })

  test('events during a running fetch schedule exactly one follow-up', async () => {
    const timers = fakeTimers()
    let release
    const runs = []
    const lists = createListRefresher(
      key =>
        new Promise(resolve => {
          runs.push(key)
          release = resolve
        }),
      timers.schedule
    )
    lists.request(ATLAS.key)
    const first = timers.queue.shift()
    const running = first.fn()
    for (let i = 0; i < 5; i++) lists.request(ATLAS.key)
    release()
    await running
    assert.equal(timers.queue.length, 1, 'one follow-up')
    const second = timers.queue.shift()
    const done = second.fn()
    release()
    await done
    assert.deepEqual(runs, [ATLAS.key, ATLAS.key])
    assert.equal(lists.pending(), 0)
  })

  test('an immediate request (focused chat missing) pulls a waiting refresh forward', async () => {
    const timers = fakeTimers()
    const lists = createListRefresher(async () => undefined, timers.schedule)
    lists.request(ATLAS.key)
    lists.request(ATLAS.key, 0)
    const live = timers.queue.filter(item => !item.cancelled)
    assert.deepEqual(live.map(item => item.ms), [0])
  })

  test('a throwing refresh is contained and the key can be requested again', async () => {
    const timers = fakeTimers()
    let calls = 0
    const lists = createListRefresher(async () => {
      calls++
      throw new Error('boom')
    }, timers.schedule)
    lists.request(ATLAS.key)
    await timers.flush()
    lists.request(ATLAS.key)
    await timers.flush()
    assert.equal(calls, 2)
    assert.equal(lists.pending(), 0)
  })
})

describe('wiring in register()', () => {
  test('a burst of message.start on the open agent becomes one targeted list fetch, and no optimistic row', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const saved = { ...host }
    const savedData = queryClient.getQueryData(SESSIONS_KEY)
    const timers = []
    const listed = []
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: (_type, listener) => (ctx.listener = listener),
      register: () => undefined,
      setTimeout: (fn, ms) => {
        const item = { fn, ms, cancelled: false }
        timers.push(item)
        return () => (item.cancelled = true)
      }
    }
    Object.assign(host, {
      state: { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      listPersistedSessions: async route => {
        listed.push(route.profile)
        return { sessions: [{ id: 'new-chat', message_count: 1, source: 'desktop' }] }
      }
    })
    queryClient.setQueryData(SESSIONS_KEY, { rows: [], agents: { [ATLAS.key]: { ...ATLAS, route: { ...ATLAS.route } } }, unavailable: [] })

    try {
      plugin.register(ctx)
      for (let i = 0; i < 10; i++) ctx.listener({ type: 'message.start', session_id: 'rt-1' })
      // No row is added before the fetch: no optimistic Working row.
      assert.equal(queryClient.getQueryData(SESSIONS_KEY).rows.length, 0)
      const listTimers = timers.filter(item => !item.cancelled && item.ms === LIST_REFRESH_MS)
      assert.equal(listTimers.length, 1)
      await listTimers[0].fn()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(listed, ['atlas'])
      assert.deepEqual(queryClient.getQueryData(SESSIONS_KEY).rows.map(r => r.id), ['new-chat'])
    } finally {
      Object.assign(host, saved)
      queryClient.setQueryData(SESSIONS_KEY, savedData)
    }
  })

  test('a new chat gets live Working status before the row lands, and tool events do not starve live refreshes', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const saved = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const timers = []
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: (_type, listener) => (ctx.listener = listener),
      register: () => undefined,
      setTimeout: (fn, ms) => {
        const item = { fn, ms, cancelled: false }
        timers.push(item)
        return () => (item.cancelled = true)
      }
    }
    Object.assign(host, {
      state: { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      listPersistedSessions: async () => ({ sessions: [{ id: 'new-chat', message_count: 1, source: 'desktop' }] }),
      request: async method => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-new', session_key: 'new-chat', status: 'working' }] }
        }
        return {}
      }
    })
    queryClient.setQueryData(SESSIONS_KEY, { rows: [], agents: { [ATLAS.key]: { ...ATLAS } }, unavailable: [] })
    queryClient.setQueryData(LIVE_KEY, {
      byRuntime: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    })

    try {
      plugin.register(ctx)
      ctx.listener({ type: 'message.start', session_id: 'rt-new' })
      // Burst of tool events must coalesce into the first live timer without cancelling it.
      for (let i = 0; i < 5; i++) ctx.listener({ type: 'tool.start', session_id: 'rt-new' })
      const liveTimers = timers.filter(item => item.ms === 300)
      assert.equal(liveTimers.length, 1, 'live timer is not cancelled and rescheduled on every event')
      assert.equal(liveTimers[0].cancelled, false)

      const listTimer = timers.find(item => !item.cancelled && item.ms === LIST_REFRESH_MS)
      await listTimer.fn()
      await new Promise(resolve => setImmediate(resolve))

      const sessions = queryClient.getQueryData(SESSIONS_KEY)
      const active = queryClient.getQueryData(LIVE_KEY)
      const newRow = sessions.rows.find(r => r.id === 'new-chat')
      assert.ok(newRow, 'new row is in the list')
      assert.equal(statusBucket(newRow, buildLive(active, new Set(), {}, new Set())), 'working')
    } finally {
      Object.assign(host, saved)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })
})

describe('new-chat live sync', () => {
  test('hasNewVisibleRows detects brand-new chats and drafts gaining their first message', () => {
    const empty = { rows: [] }
    const draft = { rows: [row('c1', ATLAS, { message_count: 0 })] }
    const visible = { rows: [row('c1', ATLAS, { message_count: 1 })] }
    const updated = { rows: [row('c1', ATLAS, { message_count: 2 })] }
    const withNewDraft = { rows: [row('c1', ATLAS, { message_count: 1 }), row('c2', ATLAS, { message_count: 0 })] }

    assert.equal(hasNewVisibleRows(empty, visible), true, 'brand-new visible row')
    assert.equal(hasNewVisibleRows(draft, visible), true, 'draft became visible')
    assert.equal(hasNewVisibleRows(visible, updated), false, 'existing row updated')
    assert.equal(hasNewVisibleRows(visible, withNewDraft), false, 'empty draft stays hidden')
  })

  test('collectOwnerLive respects transport and eligibility rules without socket holds', async () => {
    const asked = []
    const api = {
      request: async (method, params) => {
        asked.push(['open', method, params])
        return { sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] }
      },
      requestProfile: async (route, method, params) => {
        asked.push(['profile', route.profile, method, params])
        return { sessions: [{ id: 'rt-w', session_key: 'w1', status: 'working' }] }
      },
      retainProfileSocket: () => assert.fail('one-shot read must not retain a socket')
    }
    const rows = [row('a1', ATLAS), row('w1', HARBOR), row('f1', FERN), row('s1', SSH)]

    const openLive = await collectOwnerLive(api, ATLAS, ATLAS, { owners: OWNERS, rows })
    assert.equal(openLive.working.has(scopedKey('local', 'atlas', 'a1')), true)

    const remoteLive = await collectOwnerLive(api, HARBOR, ATLAS, { owners: OWNERS, rows })
    assert.equal(remoteLive.working.has(scopedKey('harbor', 'wren', 'w1')), true)

    assert.equal(await collectOwnerLive(api, FERN, ATLAS, { owners: OWNERS, rows, readLocal: false }), null, 'local other off by default')
    assert.equal(await collectOwnerLive(api, SSH, ATLAS, { owners: OWNERS, rows, readLocal: true }), null, 'ssh never asked')
    assert.equal(await collectOwnerLive(api, owner('c', 'x', 'cloud'), ATLAS, { owners: OWNERS, rows, readLocal: true }), null, 'cloud never asked')

    const localOptIn = await collectOwnerLive(api, FERN, ATLAS, { owners: OWNERS, rows, readLocal: true })
    assert.equal(localOptIn.covered.has(FERN.key), true)

    assert.deepEqual(asked, [
      ['open', 'session.active_list', { profile: 'atlas' }],
      ['profile', 'wren', 'session.active_list', { profile: 'wren' }],
      ['profile', 'fern', 'session.active_list', { profile: 'fern' }]
    ])
  })

  test('mergeOwnerLive replaces only the refreshed owner and keeps every other owner intact', () => {
    const existing = {
      byRuntime: { 'rt-a': scopedKey('local', 'atlas', 'a1'), 'rt-w': scopedKey('harbor', 'wren', 'w1') },
      waiting: new Set([scopedKey('harbor', 'wren', 'w1')]),
      working: new Set([scopedKey('local', 'atlas', 'a1')]),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    const ownerLive = {
      byRuntime: { 'rt-a2': scopedKey('local', 'atlas', 'a2') },
      waiting: new Set(),
      working: new Set([scopedKey('local', 'atlas', 'a2')]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }

    const merged = mergeOwnerLive(existing, ATLAS.key, ownerLive)
    assert.deepEqual([...merged.working], [scopedKey('local', 'atlas', 'a2')])
    assert.deepEqual([...merged.waiting], [scopedKey('harbor', 'wren', 'w1')])
    assert.deepEqual([...merged.covered].sort(), [ATLAS.key, HARBOR.key].sort())
    assert.deepEqual(merged.byRuntime, { 'rt-w': scopedKey('harbor', 'wren', 'w1'), 'rt-a2': scopedKey('local', 'atlas', 'a2') })

    // A failed read drops only that owner from covered and records the failure.
    const failedRead = {
      byRuntime: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set(),
      failed: new Map([[ATLAS.key, 'timeout']]),
      ambiguous: new Set()
    }
    const afterFailure = mergeOwnerLive(merged, ATLAS.key, failedRead)
    assert.equal(afterFailure.covered.has(ATLAS.key), false)
    assert.equal(afterFailure.covered.has(HARBOR.key), true)
    assert.equal(afterFailure.failed.get(ATLAS.key), 'timeout')
    assert.equal(afterFailure.working.size, 0)
  })

  test('refreshOwnerList with syncLive updates LIVE_KEY before SESSIONS_KEY and preserves concurrent patches', async () => {
    const order = []
    const cache = new Map([
      [JSON.stringify(SESSIONS_KEY), { rows: [row('a1', ATLAS)], agents: OWNERS, unavailable: [] }],
      [
        JSON.stringify(LIVE_KEY),
        { byRuntime: {}, waiting: new Set(), working: new Set(), covered: new Set([ATLAS.key]), failed: new Map(), ambiguous: new Set() }
      ]
    ])
    const client = {
      getQueryData: key => cache.get(JSON.stringify(key)),
      setQueryData: (key, value) => {
        order.push(key[1])
        cache.set(JSON.stringify(key), value)
      }
    }
    let concurrentAdded = false
    const api = {
      listPersistedSessions: async () => ({ sessions: [{ id: 'a1', message_count: 2 }, { id: 'a-new', message_count: 1 }] }),
      request: async () => {
        // Simulate another agent patching SESSIONS_KEY once while the live read is in flight.
        if (!concurrentAdded) {
          concurrentAdded = true
          const current = cache.get(JSON.stringify(SESSIONS_KEY))
          cache.set(JSON.stringify(SESSIONS_KEY), { ...current, rows: [...current.rows, row('w-concurrent', HARBOR)] })
        }
        return { sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] }
      }
    }

    const ok = await refreshOwnerList(api, client, ATLAS.key, { syncLive: true, openOwner: () => ATLAS })
    assert.equal(ok, true)
    assert.deepEqual(order, ['live', 'sessions'], 'live cache updates before the new row is published')

    const sessions = client.getQueryData(SESSIONS_KEY)
    const active = client.getQueryData(LIVE_KEY)
    assert.deepEqual(sessions.rows.map(r => r.id).sort(), ['a-new', 'a1', 'w-concurrent'])
    assert.equal(statusBucket(sessions.rows.find(r => r.id === 'a-new'), buildLive(active, new Set(), {}, new Set())), 'working')
  })

  test('refreshOwnerList with syncLive skips live read when no new visible row appeared', async () => {
    let requestCalls = 0
    let requestProfileCalls = 0
    const client = cacheClient({ rows: [row('a1', ATLAS, { message_count: 1 })], agents: OWNERS, unavailable: [] })
    const api = {
      listPersistedSessions: async () => ({ sessions: [{ id: 'a1', message_count: 2 }] }),
      request: async () => {
        requestCalls += 1
        return { sessions: [] }
      },
      requestProfile: async () => {
        requestProfileCalls += 1
        return { sessions: [] }
      }
    }
    assert.equal(await refreshOwnerList(api, client, ATLAS.key, { syncLive: true, openOwner: () => ATLAS }), true)
    assert.equal(requestCalls, 0, 'open live request is not called when no new visible row appeared')
    assert.equal(requestProfileCalls, 0, 'profile live request is not called when no new visible row appeared')
  })

  test('mergeOwnerLive replaces contradictory cross-owner status instead of keeping both buckets', () => {
    const fernKey = scopedKey('local', 'fern', 'x')
    const harborKey = scopedKey('harbor', 'wren', 'w1')
    const existing = {
      byRuntime: { 'rt-f': fernKey, 'rt-h': harborKey },
      models: {},
      waiting: new Set([fernKey, harborKey]),
      working: new Set(),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    const ownerLive = {
      byRuntime: { 'rt-f': fernKey },
      models: {},
      waiting: new Set(),
      working: new Set([fernKey]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }

    const merged = mergeOwnerLive(existing, ATLAS.key, ownerLive)
    assert.equal(merged.waiting.has(fernKey), false, 'stale waiting status cleared for cross-owner key')
    assert.equal(merged.working.has(fernKey), true, 'new working status applied for cross-owner key')
    assert.equal(merged.waiting.has(harborKey), true, 'unrelated owner status preserved')
    assert.equal(statusBucket(row('x', FERN), buildLive(merged, new Set(), {}, new Set())), 'working')
  })

  test('mergeOwnerLive removes runtime mappings for newly ambiguous keys so errors/completions cannot misattribute', () => {
    const atlasKey = scopedKey('local', 'atlas', 'shared')
    const fernKey = scopedKey('local', 'fern', 'shared')
    const harborKey = scopedKey('harbor', 'wren', 'w1')
    const existing = {
      byRuntime: { 'rt-fern': fernKey, 'rt-harbor': harborKey },
      models: { [fernKey]: 'gemini-4-neon', [harborKey]: 'gpt-5.4' },
      waiting: new Set(),
      working: new Set([fernKey]),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    const ownerLive = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set([atlasKey, fernKey])
    }

    const merged = mergeOwnerLive(existing, ATLAS.key, ownerLive)
    assert.equal('rt-fern' in merged.byRuntime, false, 'runtime mapping to ambiguous key is removed')
    assert.equal(merged.byRuntime['rt-harbor'], harborKey, 'unambiguous runtime mapping is preserved')
    assert.equal(fernKey in merged.models, false, 'ambiguous model is cleared')
    assert.equal(merged.working.has(fernKey), false)

    // A later untagged error on rt-fern must not mark FERN/shared as Errored.
    const live = buildLive(merged, new Set(['rt-fern']), {}, new Set())
    assert.equal(statusBucket(row('shared', FERN), live), 'unknown')
  })

  test('refreshOwnerList evaluates readLocal getter immediately before live dispatch, respecting mid-flight opt-out', async () => {
    let readLocalEnabled = true
    let requestCalls = 0
    let requestProfileCalls = 0
    const client = cacheClient({ rows: [], agents: OWNERS, unavailable: [] })
    const api = {
      listPersistedSessions: async () => {
        // User turns off readLocal while the list read is in flight.
        readLocalEnabled = false
        return { sessions: [{ id: 'f-new', message_count: 1 }] }
      },
      request: async () => {
        requestCalls += 1
        return { sessions: [] }
      },
      requestProfile: async () => {
        requestProfileCalls += 1
        return { sessions: [] }
      }
    }

    const ok = await refreshOwnerList(api, client, FERN.key, {
      syncLive: true,
      openOwner: () => ATLAS,
      readLocal: () => readLocalEnabled
    })
    assert.equal(ok, true)
    assert.equal(requestCalls, 0, 'must not call open request for a non-open local agent')
    assert.equal(requestProfileCalls, 0, 'must not call requestProfile after readLocal opt-out')
    assert.deepEqual(client.getQueryData(SESSIONS_KEY).rows.map(r => r.id), ['f-new'])
  })

  test('refreshOwnerList retries live attribution once when another owner adds a shared id mid-flight', async () => {
    let liveReads = 0
    const cache = new Map([
      [JSON.stringify(SESSIONS_KEY), { rows: [], agents: OWNERS, unavailable: [] }],
      [
        JSON.stringify(LIVE_KEY),
        { byRuntime: {}, models: {}, waiting: new Set(), working: new Set(), covered: new Set([ATLAS.key]), failed: new Map(), ambiguous: new Set() }
      ]
    ])
    const client = {
      getQueryData: key => cache.get(JSON.stringify(key)),
      setQueryData: (key, value) => cache.set(JSON.stringify(key), value)
    }
    const api = {
      listPersistedSessions: async () => ({ sessions: [{ id: 'shared-id', message_count: 1 }] }),
      request: async () => {
        liveReads += 1
        if (liveReads === 1) {
          // Concurrent refresh of FERN publishes the same id while ATLAS awaits its live read.
          const current = cache.get(JSON.stringify(SESSIONS_KEY))
          cache.set(JSON.stringify(SESSIONS_KEY), { ...current, rows: [...current.rows, row('shared-id', FERN)] })
        }
        return { sessions: [{ id: 'rt-shared', session_key: 'shared-id', status: 'working' }] }
      }
    }

    const ok = await refreshOwnerList(api, client, ATLAS.key, { syncLive: true, openOwner: () => ATLAS })
    assert.equal(ok, true)
    assert.equal(liveReads, 2, 'retries once when SESSIONS_KEY changed during the live read')

    const sessions = client.getQueryData(SESSIONS_KEY)
    const active = client.getQueryData(LIVE_KEY)
    const live = buildLive(active, new Set(), {}, new Set())
    assert.equal(statusBucket(sessions.rows.find(r => r.profile === 'atlas'), live), 'unknown')
    assert.equal(statusBucket(sessions.rows.find(r => r.profile === 'fern'), live), 'unknown')
  })

  test('scheduleLive passes cancelRefetch: false so bursts do not cancel in-flight live reads', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedInvalidate = queryClient.invalidateQueries
    const invalidations = []
    const timers = []
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: (_type, listener) => (ctx.listener = listener),
      register: () => undefined,
      setTimeout: (fn, ms) => {
        const item = { fn, ms, cancelled: false }
        timers.push(item)
        return () => (item.cancelled = true)
      }
    }
    queryClient.invalidateQueries = async (filters, options) => {
      invalidations.push({ filters, options })
    }

    try {
      plugin.register(ctx)
      ctx.listener({ type: 'tool.start', session_id: 'rt-1' })
      const liveTimer = timers.find(item => !item.cancelled && item.ms === 300)
      assert.ok(liveTimer)
      liveTimer.fn()
      assert.deepEqual(invalidations, [{ filters: { queryKey: LIVE_KEY }, options: { cancelRefetch: false } }])
    } finally {
      Object.assign(host, savedHost)
      queryClient.invalidateQueries = savedInvalidate
    }
  })

  test('useSessions continuation refreshes live status with retain=false and takes no socket holds', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    let sessionsQueryFn = null
    let retainCalls = 0
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    releaseRemoteSockets()
    Object.assign(host, {
      state: { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({
        agents: [
          { connectionId: 'local', connectionLabel: 'This device', connectionKind: 'local', profile: 'atlas' },
          { connectionId: 'harbor', connectionLabel: 'Harbor', connectionKind: 'remote', profile: 'wren' }
        ],
        primaryConnectionId: 'local'
      }),
      profileRoutes: async () => [],
      listPersistedSessions: async route =>
        route?.connectionId === 'harbor'
          ? { sessions: [{ id: 'w-new', message_count: 1, source: 'desktop' }] }
          : { sessions: [{ id: 'a1', message_count: 1, source: 'desktop' }] },
      request: async () => ({ sessions: [] }),
      requestProfile: async () => ({ sessions: [{ id: 'rt-w', session_key: 'w-new', status: 'working' }] }),
      retainProfileSocket: () => {
        retainCalls += 1
        return () => undefined
      }
    })
    queryClient.setQueryData(SESSIONS_KEY, { rows: [row('a1', ATLAS)], agents: { [ATLAS.key]: ATLAS, [HARBOR.key]: HARBOR }, unavailable: [] })
    queryClient.setQueryData(LIVE_KEY, {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    })
    globalThis.__sssUseQuery = options => {
      if (options?.queryKey?.[1] === 'sessions') sessionsQueryFn = options.queryFn
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      plugin.register(ctx)
      const root = pane.render()
      root.type(root.props)
      assert.equal(typeof sessionsQueryFn, 'function', 'captured useSessions queryFn')

      const next = await sessionsQueryFn()
      const active = queryClient.getQueryData(LIVE_KEY)
      const remoteRow = next.rows.find(r => r.id === 'w-new')
      assert.ok(remoteRow, 'sweep returned the new remote row')
      assert.equal(statusBucket(remoteRow, buildLive(active, new Set(), {}, new Set())), 'working')
      assert.equal(retainCalls, 0, 'one-shot continuation must not call retainProfileSocket')
      assert.equal(heldSocketCount(), 0, 'one-shot continuation must leave zero socket holds')
    } finally {
      releaseRemoteSockets()
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('B1: pre-completion sweep snapshot never erases a completion observed by its live continuation', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    let sessionsQueryFn = null
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const baseRow = { ...row('a1', ATLAS), last_active: 80, last_read_at: 100, unread: false }
    const key = 'local\natlas\na1'
    let listResponse = { sessions: [{ ...baseRow, last_active: 120, last_read_at: 150 }, row('a-new', ATLAS)] }

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => listResponse,
      request: async method => (method === 'profiles.list' ? { profiles: [] } : { sessions: [] })
    })

    const initial = { rows: [baseRow], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, working)
    globalThis.__sssUseQuery = options => {
      if (options?.queryKey?.[1] === 'sessions') sessionsQueryFn = options.queryFn
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(working, null)
      const root = pane.render()
      root.type(root.props)

      // Sweep #1: snapshot reports last_read_at=150 while turn was still working,
      // then its live continuation observes completion. The earlier snapshot must
      // not erase the just-created unseen mark.
      const next1 = await sessionsQueryFn()
      queryClient.setQueryData(SESSIONS_KEY, next1)
      assert.equal(store.unseen.get().has(key), true, 'pre-completion snapshot must keep completion unseen')

      // Sweep #2: after the turn finished, core advances last_active past the
      // mid-turn read watermark (160 > 150, unread=true) -> must stay unseen.
      listResponse = { sessions: [{ ...baseRow, last_active: 160, last_read_at: 150, unread: true }, row('a-new', ATLAS)] }
      const next2 = await sessionsQueryFn()
      queryClient.setQueryData(SESSIONS_KEY, next2)
      assert.equal(store.unseen.get().has(key), true, 'unfinished-read watermark must not clear unseen')

      // Sweep #3: backend watermark advances to 180 after completion -> now clears.
      listResponse = { sessions: [{ ...baseRow, last_active: 160, last_read_at: 180, unread: false }, row('a-new', ATLAS)] }
      await sessionsQueryFn()
      assert.equal(store.unseen.get().has(key), false, 'genuinely later advanced watermark clears unseen')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('B1: targeted refreshOwnerList pre-completion snapshot never erases a completion observed by its live read', async () => {
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: () => undefined,
      setTimeout: () => () => undefined
    }
    const store = plugin.register(ctx)
    const key = 'local\natlas\na1'
    const baseRow = { ...row('a1', ATLAS), last_active: 80, last_read_at: 100, unread: false }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    store.observeLive(working, null)
    const client = cacheClient({ rows: [baseRow], agents: { [ATLAS.key]: ATLAS }, unavailable: [] })
    client.setQueryData(LIVE_KEY, working)

    let sessions = [{ ...baseRow, last_active: 120, last_read_at: 150, unread: false }, row('a-new', ATLAS)]
    const api = {
      listPersistedSessions: async () => ({ sessions }),
      request: async () => ({ sessions: [] })
    }
    const opts = {
      syncLive: true,
      openOwner: () => ATLAS,
      readLocal: () => false,
      beginFetch: () => store.beginFetch(),
      beginLive: () => store.beginLive(),
      observeLive: (active, data, options) => store.observeLive(active, null, options),
      reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
    }

    assert.equal(await refreshOwnerList(api, client, ATLAS.key, opts), true)
    assert.equal(store.unseen.get().has(key), true, 'targeted pre-completion snapshot must keep completion unseen')

    // Subsequent fetch after completion advances last_active past the mid-turn read (160 > 150) -> stays unseen.
    sessions = [{ ...baseRow, last_active: 160, last_read_at: 150, unread: true }, row('a-new', ATLAS)]
    assert.equal(await refreshOwnerList(api, client, ATLAS.key, opts), true)
    assert.equal(store.unseen.get().has(key), true)

    sessions = [{ ...baseRow, last_active: 160, last_read_at: 190, unread: false }, row('a-new', ATLAS)]
    assert.equal(await refreshOwnerList(api, client, ATLAS.key, opts), true)
    assert.equal(store.unseen.get().has(key), false)
  })

  test('B2 (issue #5): a late working sweep cannot overwrite fresher idle status or resurrect cleared Unread', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const r = row('a1', ATLAS)
    const key = 'local\natlas\na1'
    const initial = { rows: [r], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }

    let finishOldSweep
    let sweepLiveStarted
    const sweepInFlight = new Promise(resolve => {
      sweepLiveStarted = resolve
    })
    let activeListCalls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [r, row('a-new', ATLAS)] }),
      request: async method => {
        if (method === 'profiles.list') return { profiles: [] }
        activeListCalls += 1
        if (activeListCalls === 1) {
          sweepLiveStarted()
          return new Promise(resolve => {
            finishOldSweep = () => resolve({ sessions: [{ id: 'rt-a1', session_key: 'a1', status: 'working' }] })
          })
        }
        return { sessions: [] }
      }
    })

    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, working)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(working, null)
      const root = pane.render()
      root.type(root.props)

      // Start the 30 s sweep; pause its live continuation while it holds old working status.
      const sweepPromise = queries.sessions.queryFn()
      await sweepInFlight

      // A newer live poll sees idle, creates Unread, and the user clears it manually.
      const newerIdle = await queries.live.queryFn()
      queryClient.setQueryData(LIVE_KEY, newerIdle)
      assert.equal(store.unseen.get().has(key), true)
      store.clearSeen(key, 'a1')
      assert.equal(store.unseen.get().size, 0)

      // Release the older sweep's working response: LIVE_KEY must stay idle.
      finishOldSweep()
      const swept = await sweepPromise
      queryClient.setQueryData(SESSIONS_KEY, swept)
      assert.equal(queryClient.getQueryData(LIVE_KEY).working.has(key), false, 'stale sweep must not overwrite fresher idle live status')

      // Two subsequent fresh idle polls must keep the cleared mark clear.
      for (let i = 0; i < 2; i += 1) {
        const fresh = await queries.live.queryFn()
        queryClient.setQueryData(LIVE_KEY, fresh)
        assert.equal(fresh.working.size, 0)
        assert.equal(store.unseen.get().has(key), false, 'cleared mark must not resurrect after fresh idle polls')
      }
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('B2: stale useLive and stale targeted refreshOwnerList are discarded, while concurrent independent owners both apply', async () => {
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: () => undefined,
      setTimeout: () => () => undefined
    }
    const store = plugin.register(ctx)
    const atlasKey = 'local\natlas\na1'
    const harborKey = 'harbor\nwren\nw1'
    const client = cacheClient({ rows: [row('a1', ATLAS), row('w1', HARBOR)], agents: OWNERS, unavailable: [] })
    client.setQueryData(LIVE_KEY, {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    })

    // 1. Concurrent targeted refreshes for two different owners resolving out of order both apply.
    let resolveAtlasLive
    let resolveHarborLive
    let atlasLiveCalls = 0
    const api = {
      listPersistedSessions: async route =>
        route?.connectionId === 'harbor'
          ? { sessions: [row('w1', HARBOR), row('w-new', HARBOR)] }
          : { sessions: [row('a1', ATLAS), row('a-new', ATLAS)] },
      request: () =>
        ++atlasLiveCalls === 1
          ? new Promise(resolve => {
              resolveAtlasLive = resolve
            })
          : Promise.resolve({ sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] }),
      requestProfile: () =>
        new Promise(resolve => {
          resolveHarborLive = resolve
        })
    }
    const opts = {
      syncLive: true,
      openOwner: () => ATLAS,
      readLocal: () => false,
      beginFetch: () => store.beginFetch(),
      beginLive: () => store.beginLive(),
      observeLive: (active, data, options) => store.observeLive(active, null, options),
      reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
    }

    const pAtlas = refreshOwnerList(api, client, ATLAS.key, opts)
    const pHarbor = refreshOwnerList(api, client, HARBOR.key, opts)
    await new Promise(resolve => setTimeout(resolve, 10))

    // Harbor started second and finishes first; Atlas started first and finishes second.
    resolveHarborLive({ sessions: [{ id: 'rt-w', session_key: 'w1', status: 'working' }] })
    assert.equal(await pHarbor, true)
    resolveAtlasLive({ sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] })
    assert.equal(await pAtlas, true)

    assert.equal(client.getQueryData(LIVE_KEY).working.has(harborKey), true)
    assert.equal(client.getQueryData(LIVE_KEY).working.has(atlasKey), true)

    // 2. A newer full live poll makes an older targeted refresh stale and ignored.
    const oldTargetedSeq = store.beginLive()
    const newerFullSeq = store.beginLive()
    const idleFull = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    assert.ok(store.observeLive(idleFull, null, { liveSeq: newerFullSeq }))
    assert.equal(
      store.observeLive(
        { ...idleFull, working: new Set([atlasKey]) },
        null,
        { liveSeq: oldTargetedSeq, ownerKey: ATLAS.key }
      ),
      false,
      'older targeted live read must be rejected after newer full live read'
    )

    // 3. An in-flight live read started before markFinished + clearSeen cannot resurrect Unread.
    store.clearAllSeen()
    const startWorking = {
      byRuntime: { 'rt-a2': atlasKey },
      models: {},
      waiting: new Set(),
      working: new Set([atlasKey]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    assert.ok(store.observeLive(startWorking, null, { liveSeq: store.beginLive() }))
    const inFlightPollSeq = store.beginLive()
    store.markFinished('rt-a2', null, ATLAS.key, [row('a1', ATLAS)])
    assert.equal(store.unseen.get().has(atlasKey), true)
    store.clearSeen(atlasKey, 'a1')
    assert.equal(store.unseen.get().size, 0)

    // In-flight poll resolves with old working state -> atlasKey is stripped from working.
    const applied = store.observeLive(startWorking, null, { liveSeq: inFlightPollSeq })
    assert.ok(applied && typeof applied === 'object')
    assert.equal(applied.working.has(atlasKey), false, 'key cleared after poll started must be stripped from working')

    // Next fresh idle poll must not resurrect Unread.
    assert.ok(store.observeLive(idleFull, null, { liveSeq: store.beginLive() }))
    assert.equal(store.unseen.get().has(atlasKey), false)

    // A genuinely new later turn still becomes Unread when it finishes.
    assert.ok(store.observeLive(startWorking, null, { liveSeq: store.beginLive() }))
    assert.ok(store.observeLive(idleFull, null, { liveSeq: store.beginLive() }))
    assert.equal(store.unseen.get().has(atlasKey), true)
  })

  test('B2: a stale useLive poll resolving after a newer useSessions continuation returns the fresher cached live state', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const r = row('a1', ATLAS)
    const key = 'local\natlas\na1'
    const initial = { rows: [r], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }

    let finishOldPoll
    let oldPollStarted
    const pollInFlight = new Promise(resolve => {
      oldPollStarted = resolve
    })
    let calls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [r, row('a-new', ATLAS)] }),
      request: async method => {
        if (method === 'profiles.list') return { profiles: [] }
        calls += 1
        if (calls === 1) {
          oldPollStarted()
          return new Promise(resolve => {
            finishOldPoll = () => resolve({ sessions: [{ id: 'rt-a1', session_key: 'a1', status: 'working' }] })
          })
        }
        return { sessions: [] }
      }
    })

    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, working)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(working, null)
      const root = pane.render()
      root.type(root.props)

      // Start an older useLive poll and hold its working response.
      const oldPoll = queries.live.queryFn()
      await pollInFlight

      // A newer useSessions continuation observes idle, marks Unread, and user clears it.
      const swept = await queries.sessions.queryFn()
      queryClient.setQueryData(SESSIONS_KEY, swept)
      assert.equal(store.unseen.get().has(key), true)
      store.clearSeen(key, 'a1')
      assert.equal(store.unseen.get().size, 0)

      // Release the older useLive poll: it must return the fresher idle cache, not stale working.
      finishOldPoll()
      const staleResult = await oldPoll
      queryClient.setQueryData(LIVE_KEY, staleResult)
      assert.equal(staleResult.working.has(key), false, 'stale useLive must return fresher cached live snapshot')

      const fresh = await queries.live.queryFn()
      queryClient.setQueryData(LIVE_KEY, fresh)
      assert.equal(store.unseen.get().has(key), false)
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('review probe 1: targeted read of another agent never resurrects a manually cleared Unread copied from LIVE_KEY', async () => {
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: () => undefined,
      setTimeout: () => () => undefined
    }
    const store = plugin.register(ctx)
    const harborKey = 'harbor\nwren\nw1'
    const client = cacheClient({ rows: [row('a1', ATLAS), row('w1', HARBOR)], agents: OWNERS, unavailable: [] })
    const initialLive = {
      byRuntime: { 'rt-w1': harborKey },
      models: {},
      waiting: new Set(),
      working: new Set([harborKey]),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    client.setQueryData(LIVE_KEY, initialLive)
    store.observeLive(initialLive, null, { liveSeq: store.beginLive() })

    // B (harbor/wren) finishes via event and user clears Unread while LIVE_KEY still holds B working.
    store.markFinished('rt-w1', null, HARBOR.key, [row('w1', HARBOR)])
    assert.equal(store.unseen.get().has(harborKey), true)
    store.clearSeen(harborKey, 'w1')
    assert.equal(store.unseen.get().size, 0)

    // Targeted read of A (local/atlas) starts with a newer liveSeq and merges B's cached LIVE_KEY slice.
    const api = {
      listPersistedSessions: async () => ({ sessions: [row('a1', ATLAS), row('a-new', ATLAS)] }),
      request: async () => ({ sessions: [] })
    }
    assert.equal(
      await refreshOwnerList(api, client, ATLAS.key, {
        syncLive: true,
        openOwner: () => ATLAS,
        readLocal: () => false,
        beginFetch: () => store.beginFetch(),
        beginLive: () => store.beginLive(),
        observeLive: (active, data, options) => store.observeLive(active, null, options),
        reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
      }),
      true
    )

    assert.equal(client.getQueryData(LIVE_KEY).working.has(harborKey), false, 'cleared foreign working key must not persist through mergeOwnerLive')

    // Next fresh idle poll must not resurrect Unread for B.
    const idle = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    store.observeLive(idle, null, { liveSeq: store.beginLive(), cachedLive: client.getQueryData(LIVE_KEY) })
    assert.equal(store.unseen.get().has(harborKey), false)
  })

  test('review probe 2: a full poll overtaken by a targeted read of A still applies Needs input for remote B', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const atlasKey = 'local\natlas\na1'
    const harborKey = 'harbor\nwren\nw1'
    let resolveRemotePoll
    let remotePollStarted
    const remoteInFlight = new Promise(resolve => {
      remotePollStarted = resolve
    })
    let atlasCalls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({
        agents: [
          { connectionId: 'local', connectionKind: 'local', profile: 'atlas' },
          { connectionId: 'harbor', connectionKind: 'remote', profile: 'wren' }
        ],
        primaryConnectionId: 'local'
      }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [row('a1', ATLAS), row('a-new', ATLAS)] }),
      request: async () => {
        atlasCalls += 1
        // Call 1 (full poll): old working on A; Call 2 (targeted A): A is now idle.
        return atlasCalls === 1
          ? { sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] }
          : { sessions: [] }
      },
      requestProfile: () => {
        remotePollStarted()
        return new Promise(resolve => {
          resolveRemotePoll = resolve
        })
      }
    })

    const initial = { rows: [row('a1', ATLAS), row('w1', HARBOR)], agents: OWNERS, unavailable: [] }
    const initialLive = {
      byRuntime: { 'rt-a': atlasKey },
      models: {},
      waiting: new Set(),
      working: new Set([atlasKey]),
      covered: new Set([ATLAS.key, HARBOR.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, initialLive)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(initialLive, null, { liveSeq: store.beginLive() })
      const root = pane.render()
      root.type(root.props)

      // Start full poll (waiting on slow remote B).
      const fullPoll = queries.live.queryFn()
      await remoteInFlight

      // Targeted read of A starts later and finishes first (A becomes idle).
      const targetSeq = store.beginLive()
      const mergedA = mergeOwnerLive(queryClient.getQueryData(LIVE_KEY), ATLAS.key, {
        byRuntime: {},
        models: {},
        waiting: new Set(),
        working: new Set(),
        covered: new Set([ATLAS.key]),
        failed: new Map(),
        ambiguous: new Set()
      })
      const appliedA = store.observeLive(mergedA, null, { liveSeq: targetSeq, ownerKey: ATLAS.key })
      queryClient.setQueryData(LIVE_KEY, appliedA)

      // Now slow remote B answers Needs input on the earlier full poll.
      resolveRemotePoll({ sessions: [{ id: 'rt-w', session_key: 'w1', status: 'waiting' }] })
      const result = await fullPoll
      queryClient.setQueryData(LIVE_KEY, result)

      assert.equal(result.waiting.has(harborKey), true, 'slow remote B Needs input must not be discarded')
      assert.equal(result.working.has(atlasKey), false, 'newer targeted idle status for A must be preserved')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('review probe 3: targeted refresh overtaken by a full poll on old rows re-reads so a new working chat never shows Idle', async () => {
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: () => undefined,
      setTimeout: () => () => undefined
    }
    const store = plugin.register(ctx)
    const newKey = 'local\natlas\na-new'
    const client = cacheClient({ rows: [row('a1', ATLAS)], agents: { [ATLAS.key]: ATLAS }, unavailable: [] })
    const empty = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    client.setQueryData(LIVE_KEY, empty)
    store.observeLive(empty, null, { liveSeq: store.beginLive() })

    let resolveFirstLive
    let liveStarted
    const firstInFlight = new Promise(resolve => {
      liveStarted = resolve
    })
    let liveCalls = 0
    const api = {
      listPersistedSessions: async () => ({ sessions: [row('a1', ATLAS), row('a-new', ATLAS)] }),
      request: () => {
        liveCalls += 1
        if (liveCalls === 1) {
          liveStarted()
          return new Promise(resolve => {
            resolveFirstLive = resolve
          })
        }
        return Promise.resolve({ sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] })
      }
    }

    const pending = refreshOwnerList(api, client, ATLAS.key, {
      syncLive: true,
      openOwner: () => ATLAS,
      readLocal: () => false,
      beginFetch: () => store.beginFetch(),
      beginLive: () => store.beginLive(),
      observeLive: (active, data, options) => store.observeLive(active, null, options),
      reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
    })
    await firstInFlight

    // Full poll starts later on the OLD rows (without a-new) and finishes first.
    const fullPollSeq = store.beginLive()
    const appliedFull = store.observeLive(empty, null, { liveSeq: fullPollSeq })
    client.setQueryData(LIVE_KEY, appliedFull)

    // Release the overtaken targeted read: refreshOwnerList must re-read before publishing.
    resolveFirstLive({ sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] })
    assert.equal(await pending, true)
    assert.equal(liveCalls, 2)

    const liveState = buildLive(client.getQueryData(LIVE_KEY), new Set(), {}, store.unseen.get())
    const published = client.getQueryData(SESSIONS_KEY).rows.find(r => r.id === 'a-new')
    assert.equal(statusBucket(published, liveState), 'working', 'new working chat must render Working, never Idle')
  })

  test('review probe 4: a chat already finished and read elsewhere before a sweep clears on the next refresh', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    let sessionsQueryFn = null
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const baseRow = { ...row('a1', ATLAS), last_active: 80, last_read_at: 100, unread: false }
    const readRow = { ...baseRow, last_active: 160, last_read_at: 170, unread: false }
    const key = 'local\natlas\na1'

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [readRow, row('a-new', ATLAS)] }),
      request: async method => (method === 'profiles.list' ? { profiles: [] } : { sessions: [] })
    })

    const initial = { rows: [baseRow], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, working)
    globalThis.__sssUseQuery = options => {
      if (options?.queryKey?.[1] === 'sessions') sessionsQueryFn = options.queryFn
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(working, null, { liveSeq: store.beginLive() })
      const root = pane.render()
      root.type(root.props)

      // Sweep #1 observes completion via live continuation; baseline comes from pre-fetch (100), not post-fetch (170).
      const next1 = await sessionsQueryFn()
      queryClient.setQueryData(SESSIONS_KEY, next1)
      assert.equal(store.unseen.get().has(key), true)

      // Sweep #2 starts strictly after completion and sees last_read_at=170 > baseline 100 -> clears cleanly.
      const next2 = await sessionsQueryFn()
      queryClient.setQueryData(SESSIONS_KEY, next2)
      assert.equal(store.unseen.get().has(key), false, 'chat already read elsewhere must clear on the next refresh')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('review probe 5: a full poll started on old rows re-reads when SESSIONS_KEY gains a new working chat mid-flight', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const newKey = 'local\natlas\na-new'
    let resolveOldFullPoll
    let oldFullStarted
    const fullInFlight = new Promise(resolve => {
      oldFullStarted = resolve
    })
    let calls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [row('a1', ATLAS), row('a-new', ATLAS)] }),
      request: async () => {
        calls += 1
        if (calls === 1) {
          oldFullStarted()
          return new Promise(resolve => {
            resolveOldFullPoll = resolve
          })
        }
        return { sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] }
      }
    })

    const initial = { rows: [row('a1', ATLAS)], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const empty = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, empty)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(empty, null, { liveSeq: store.beginLive() })
      const root = pane.render()
      root.type(root.props)

      // Full poll starts on old rows (without a-new) and pauses.
      const fullPoll = queries.live.queryFn()
      await fullInFlight

      // Targeted refresh adds a-new as Working to LIVE_KEY and SESSIONS_KEY.
      assert.equal(
        await refreshOwnerList(host, queryClient, ATLAS.key, {
          syncLive: true,
          openOwner: () => ATLAS,
          readLocal: () => false,
          beginFetch: () => store.beginFetch(),
          beginLive: () => store.beginLive(),
          observeLive: (active, data, options) => store.observeLive(active, null, options),
          reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
        }),
        true
      )
      assert.equal(queryClient.getQueryData(LIVE_KEY).working.has(newKey), true)

      // Now the full poll started on old rows finishes: it must re-read against latest rows, not mark a-new Unread.
      resolveOldFullPoll({ sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] })
      const finalLive = await fullPoll
      queryClient.setQueryData(LIVE_KEY, finalLive)

      assert.equal(finalLive.working.has(newKey), true, 'new working chat must remain Working')
      assert.equal(store.unseen.get().has(newKey), false, 'new working chat must never be marked Unread')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('review schedule A: sweep landing mid-poll with another device read does not lock baseline at that read', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const baseRow = { ...row('a1', ATLAS), last_active: 80, last_read_at: 100, unread: false }
    const readRow = { ...baseRow, last_active: 160, last_read_at: 170, unread: false }
    const key = 'local\natlas\na1'
    let releaseFirstPoll
    let firstPollStarted
    const pollInFlight = new Promise(resolve => {
      firstPollStarted = resolve
    })
    let calls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [readRow] }),
      request: async method => {
        if (method === 'profiles.list') return { profiles: [] }
        calls += 1
        if (calls === 1) {
          firstPollStarted()
          return new Promise(resolve => {
            releaseFirstPoll = resolve
          })
        }
        return { sessions: [] }
      }
    })

    const initial = { rows: [baseRow], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    const working = {
      byRuntime: { 'rt-a1': key },
      models: {},
      waiting: new Set(),
      working: new Set([key]),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    queryClient.setQueryData(LIVE_KEY, working)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(working, null, { liveSeq: store.beginLive() })
      const root = pane.render()
      root.type(root.props)

      // Live poll starts while SESSIONS_KEY still holds last_read_at=100.
      const pollPromise = queries.live.queryFn()
      await pollInFlight

      // Mid-poll, a sweep lands carrying the other device's read (last_read_at=170).
      const swept = await queries.sessions.queryFn()
      queryClient.setQueryData(SESSIONS_KEY, swept)

      // Live poll completes (re-reading against latest rows) and sees idle.
      releaseFirstPoll({ sessions: [] })
      const liveAfter = await pollPromise
      queryClient.setQueryData(LIVE_KEY, liveAfter)
      assert.equal(store.unseen.get().has(key), true)

      // Next sweep sees last_read_at=170 > start baseline 100 -> clears Unread cleanly.
      await queries.sessions.queryFn()
      assert.equal(store.unseen.get().has(key), false, 'chat read elsewhere must clear on the next refresh after mid-poll sweep')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  test('review schedule B: chat seen working at 100, then finished, read at 170 and swept before next live poll clears on next refresh', async () => {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const baseRow = { ...row('a1', ATLAS), last_active: 80, last_read_at: 100, unread: false }
    const readRow = { ...baseRow, last_active: 160, last_read_at: 170, unread: false }
    const key = 'local\natlas\na1'
    let liveSessions = [{ id: 'rt-a1', session_key: 'a1', status: 'working' }]

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [readRow] }),
      request: async method => (method === 'profiles.list' ? { profiles: [] } : { sessions: liveSessions })
    })

    const initial = { rows: [baseRow], agents: { [ATLAS.key]: ATLAS }, unavailable: [] }
    queryClient.setQueryData(SESSIONS_KEY, initial)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      const root = pane.render()
      root.type(root.props)

      // Poll #1 sees chat working while cached row has last_read_at=100 (records working baseline 100).
      const live1 = await queries.live.queryFn()
      queryClient.setQueryData(LIVE_KEY, live1)
      assert.equal(live1.working.has(key), true)

      // Between live polls, chat finishes, is read on another device (170), and a sweep updates SESSIONS_KEY.
      liveSessions = []
      const swept1 = await queries.sessions.queryFn()
      queryClient.setQueryData(SESSIONS_KEY, swept1)

      // Poll #2 observes working -> idle (even though SESSIONS_KEY already holds 170, baseline stays 100).
      const live2 = await queries.live.queryFn()
      queryClient.setQueryData(LIVE_KEY, live2)
      assert.equal(store.unseen.get().has(key), true)

      // Next sweep reconciles 170 > 100 -> clears cleanly.
      await queries.sessions.queryFn()
      assert.equal(store.unseen.get().has(key), false, 'chat read elsewhere and swept between polls must clear on the next refresh')
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  })

  // A targeted read finds a-new, which is Working throughout. A full poll on the
  // unpatched rows finishes during the first targeted live read, and another one
  // during the retry, so both targeted results are rejected. Then runs `check`.
  async function withRefreshOvertakenTwice(check) {
    const { host, queryClient } = await import('@hermes/plugin-sdk')
    const savedHost = { ...host }
    const savedSessions = queryClient.getQueryData(SESSIONS_KEY)
    const savedLive = queryClient.getQueryData(LIVE_KEY)
    const savedUseQuery = globalThis.__sssUseQuery
    const queries = {}
    let pane = null
    const storage = new Map()
    const ctx = {
      i18n: { register: () => undefined, t: key => key },
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      register: entry => {
        if (entry.id === 'panel') pane = entry
      },
      setTimeout: () => () => undefined
    }

    const answer = { sessions: [{ id: 'rt-new', session_key: 'a-new', status: 'working' }] }
    const gate = () => {
      const g = {}
      g.started = new Promise(resolve => (g.start = resolve))
      g.answered = new Promise(resolve => (g.release = () => resolve(answer)))
      return g
    }
    // Live reads 1 and 3 are the targeted read and its retry; 2 and 4 are the full polls.
    const gates = { 1: gate(), 3: gate() }
    let liveCalls = 0

    Object.assign(host, {
      state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
      agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }], primaryConnectionId: 'local' }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [row('a1', ATLAS), row('a-new', ATLAS)] }),
      request: async method => {
        if (method === 'profiles.list') return { profiles: [] }
        liveCalls += 1
        const held = gates[liveCalls]
        if (!held) return answer
        held.start()
        return held.answered
      }
    })

    const empty = {
      byRuntime: {},
      models: {},
      waiting: new Set(),
      working: new Set(),
      covered: new Set([ATLAS.key]),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryClient.setQueryData(SESSIONS_KEY, { rows: [row('a1', ATLAS)], agents: { [ATLAS.key]: ATLAS }, unavailable: [] })
    queryClient.setQueryData(LIVE_KEY, empty)
    globalThis.__sssUseQuery = options => {
      queries[options.queryKey[1]] = options
      return { data: queryClient.getQueryData(options.queryKey), isPending: false, isError: false, refetch: () => undefined }
    }

    try {
      const store = plugin.register(ctx)
      store.observeLive(empty, null, { liveSeq: store.beginLive() })
      const root = pane.render()
      root.type(root.props)

      const refresh = () =>
        refreshOwnerList(host, queryClient, ATLAS.key, {
          syncLive: true,
          openOwner: () => ATLAS,
          readLocal: () => false,
          beginFetch: () => store.beginFetch(),
          beginLive: () => store.beginLive(),
          observeLive: (active, data, options) => store.observeLive(active, null, options),
          reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
        })
      // The new chat's visible status, or null while its row is not listed.
      const status = () => {
        const found = queryClient.getQueryData(SESSIONS_KEY).rows.find(r => r.id === 'a-new')
        return found ? statusBucket(found, buildLive(queryClient.getQueryData(LIVE_KEY), new Set(), {}, store.unseen.get())) : null
      }
      const unseen = () => store.unseen.get().has('local\natlas\na-new')

      const pending = refresh()
      for (const held of [gates[1], gates[3]]) {
        await held.started
        queryClient.setQueryData(LIVE_KEY, await queries.live.queryFn())
        held.release()
      }
      const result = await pending
      assert.equal(liveCalls, 4, 'one retry only: two targeted reads and two full polls')

      await check({ queries, queryClient, refresh, result, status, unseen })
    } finally {
      globalThis.__sssUseQuery = savedUseQuery
      Object.assign(host, savedHost)
      queryClient.setQueryData(SESSIONS_KEY, savedSessions)
      queryClient.setQueryData(LIVE_KEY, savedLive)
    }
  }

  test('a targeted refresh overtaken twice never shows a new working chat as Idle, and the next refresh lists it', () =>
    withRefreshOvertakenTwice(async ({ refresh, result, status, unseen }) => {
      assert.ok([null, 'working'].includes(status()), `row must be absent or Working, got ${status()}`)
      assert.equal(result, status() !== null, 'the return value says whether the row was published')
      assert.equal(unseen(), false)

      assert.equal(await refresh(), true)
      assert.equal(status(), 'working')
      assert.equal(unseen(), false)
    }))

  test('a full sweep after a targeted refresh overtaken twice lists the new chat as Working', () =>
    withRefreshOvertakenTwice(async ({ queries, queryClient, status, unseen }) => {
      queryClient.setQueryData(SESSIONS_KEY, await queries.sessions.queryFn())
      assert.equal(status(), 'working')
      assert.equal(unseen(), false)
    }))
})
