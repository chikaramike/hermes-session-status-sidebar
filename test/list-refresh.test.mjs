// Faster new-chat rows: event-driven single-agent list refreshes, coalesced per
// agent, patched into the cached list, and safe on failure.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import plugin, {
  buildLive,
  createListRefresher,
  LIST_REFRESH_MS,
  listHolds,
  listOwnerFor,
  mayRefreshOwnerList,
  patchOwnerRows,
  refreshOwnerList,
  statusBucket
} from '../desktop/plugin.js'

const SESSIONS_KEY = ['session-status-sidebar', 'sessions']
const owner = (connectionId, profile, kind, extra = {}) => ({
  key: `agent:${connectionId}:${profile}`,
  connectionId,
  profile,
  backendProfile: profile,
  kind,
  listed: true,
  route: { connectionId, profile, mode: kind === 'local' ? 'local' : 'remote', targetProfile: profile },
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
})
