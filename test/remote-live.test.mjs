import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { buildLive, collectAllLive, collectSessions, nextUnseen, remoteLiveOwners, scopedKey, statusBucket } from '../desktop/plugin.js'

// Made-up setup: the window is on "harbor" (a remote URL host) as agent "atlas".
// "wren" and "lark" are other agents on the same host; "fern" is on this
// device, "moss" on an SSH host and "kelp" on a cloud machine.
const owner = (connectionId, profile, kind, extra = {}) => ({
  key: `agent:${connectionId}:${profile}`,
  connectionId,
  profile,
  backendProfile: profile,
  kind,
  listed: true,
  liveRoute: { connectionId, mode: kind === 'local' ? 'local' : 'remote', profile, targetProfile: profile },
  ...extra
})
const ATLAS = owner('harbor', 'atlas', 'remote')
const WREN = owner('harbor', 'wren', 'remote')
const LARK = owner('harbor', 'lark', 'remote')
const FERN = owner('local', 'fern', 'local')
const MOSS = owner('tunnel', 'moss', 'ssh')
const KELP = owner('cloudbox', 'kelp', 'cloud')
const GONE = owner('harbor', 'gone', 'remote', { listed: false })
const OWNERS = Object.fromEntries([ATLAS, WREN, LARK, FERN, MOSS, KELP, GONE].map(item => [item.key, item]))

const row = (id, o, over = {}) => ({ id, profile: o.profile, connection_id: o.connectionId, message_count: 4, ...over })
const ROWS = [row('a1', ATLAS), row('w1', WREN), row('w2', WREN), row('l1', LARK), row('f1', FERN), row('m1', MOSS), row('k1', KELP)]
const K = (id, o) => scopedKey(o.connectionId, o.profile, id)

/** A fake SDK: host.request answers for the open agent; requestProfile throws for any non-remote route. */
function fakeApi(answers, { failing = [] } = {}) {
  const asked = []

  return {
    asked,
    request: async method => (method === 'session.active_list' ? answers.atlas ?? { sessions: [] } : {}),
    requestProfile: async (route, method, params, timeoutMs) => {
      const target = Object.values(OWNERS).find(item => item.connectionId === route.connectionId && item.profile === route.profile)
      asked.push(route.profile)
      assert.equal(typeof route, 'object', 'a route descriptor, never a bare profile')
      assert.equal(method, 'session.active_list')
      assert.ok(timeoutMs > 0, 'bounded timeout')

      if (!target || target.kind !== 'remote') {
        throw new Error(`requestProfile may start or wake ${route.profile}`)
      }

      if (failing.includes(route.profile)) {
        throw new Error('profile_mismatch')
      }

      return answers[route.profile] ?? { sessions: [] }
    }
  }
}

describe('remoteLiveOwners: who may be asked directly', () => {
  test('only listed agents on remote URL connections, never the open agent', () => {
    assert.deepEqual(remoteLiveOwners(OWNERS, ATLAS).map(item => item.profile).sort(), ['lark', 'wren'])
  })

  test('no open agent: every listed remote agent', () => {
    assert.deepEqual(remoteLiveOwners(OWNERS, null).map(item => item.profile).sort(), ['atlas', 'lark', 'wren'])
  })
})

describe('collectAllLive', () => {
  test('a working chat of another agent on the same host shows Working; its quiet chat is Idle', async () => {
    const api = fakeApi({ wren: { sessions: [{ id: 'w1', session_key: 'w1', status: 'working' }] } })
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS }), new Set(), {})
    assert.equal(statusBucket(row('w1', WREN), live), 'working')
    assert.equal(statusBucket(row('w2', WREN), live), 'idle')
    assert.equal(statusBucket(row('l1', LARK), live), 'idle')
    assert.equal(statusBucket(row('a1', ATLAS), live), 'idle')
    assert.deepEqual(api.asked.sort(), ['lark', 'wren'])
  })

  test('needs input on another agent shows Needs input', async () => {
    const api = fakeApi({ lark: { sessions: [{ id: 'l1', session_key: 'l1', status: 'waiting' }] } })
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS }), new Set(), {})
    assert.equal(statusBucket(row('l1', LARK), live), 'needs-input')
  })

  test('local, ssh and cloud agents are never asked and show Status unavailable', async () => {
    const api = fakeApi({})
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS }), new Set(), {})
    assert.ok(!api.asked.some(name => ['fern', 'moss', 'kelp', 'gone'].includes(name)))
    for (const [id, o] of [['f1', FERN], ['m1', MOSS], ['k1', KELP]]) {
      assert.equal(statusBucket(row(id, o), live), 'unknown', o.profile)
    }
  })

  test('one agent failing leaves only that agent unavailable and is recorded', async () => {
    const api = fakeApi({ wren: { sessions: [{ id: 'w1', session_key: 'w1', status: 'working' }] } }, { failing: ['lark'] })
    const active = await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS })
    const live = buildLive(active, new Set(), {})
    assert.equal(statusBucket(row('l1', LARK), live), 'unknown')
    assert.equal(statusBucket(row('w1', WREN), live), 'working')
    assert.equal(active.failed.get(LARK.key), 'profile_mismatch')
    assert.equal(active.failed.has(ATLAS.key), false)
  })

  test('a chat on another agent that stops working while you are elsewhere becomes Unread', async () => {
    const before = await collectAllLive(fakeApi({ wren: { sessions: [{ id: 'w1', session_key: 'w1', status: 'working' }] } }), ATLAS, { owners: OWNERS, rows: ROWS })
    const after = await collectAllLive(fakeApi({}), ATLAS, { owners: OWNERS, rows: ROWS })
    assert.deepEqual([...nextUnseen(new Set(), before, after, K('a1', ATLAS))], [K('w1', WREN)])
  })

  test('a failed poll of that agent never creates Unread', async () => {
    const before = await collectAllLive(fakeApi({ wren: { sessions: [{ id: 'w1', session_key: 'w1', status: 'working' }] } }), ATLAS, { owners: OWNERS, rows: ROWS })
    const after = await collectAllLive(fakeApi({}, { failing: ['wren'] }), ATLAS, { owners: OWNERS, rows: ROWS })
    assert.equal(nextUnseen(new Set(), before, after, null).size, 0)
  })

  test('an item in one agent answer is that agent alone, even if another agent holds the same id', async () => {
    const rows = [...ROWS, row('copy', WREN), row('copy', LARK)]
    const api = fakeApi({ wren: { sessions: [{ id: 'copy', session_key: 'copy', status: 'working' }] } })
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows }), new Set(), {})
    assert.equal(statusBucket(row('copy', WREN), live), 'working')
    assert.equal(statusBucket(row('copy', LARK), live), 'idle')
  })

  test('without requestProfile only the open agent is read', async () => {
    const api = fakeApi({})
    delete api.requestProfile
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS }), new Set(), {})
    assert.equal(statusBucket(row('w1', WREN), live), 'unknown')
    assert.equal(statusBucket(row('a1', ATLAS), live), 'idle')
  })

  test('passes { profile: owner.backendProfile } on secondary remote session.active_list calls', async () => {
    // Simulates a secondary sharedRemote gateway that defaults unscoped RPCs to "default"
    // and routes to a sibling authority only when params.profile is supplied.
    const ALIASED = owner('harbor', 'alias-wren', 'remote', { backendProfile: 'wren' })
    const owners = { [FERN.key]: FERN, [ATLAS.key]: ATLAS, [ALIASED.key]: ALIASED, [LARK.key]: LARK }
    const rows = [row('f1', FERN), row('a1', ATLAS), row('w1', ALIASED), row('l1', LARK)]
    const calls = []
    const byProfile = {
      default: { sessions: [] },
      atlas: { sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] },
      wren: { sessions: [{ id: 'rt-w', session_key: 'w1', status: 'waiting' }] }
    }
    const api = {
      request: async () => ({ sessions: [] }),
      requestProfile: async (route, method, params, timeoutMs) => {
        calls.push({ route, method, params, timeoutMs })
        if (params?.profile === 'lark') throw new Error('profile_mismatch')
        return byProfile[params?.profile || 'default'] ?? { sessions: [] }
      }
    }

    const active = await collectAllLive(api, FERN, { owners, rows, activeConnectionId: 'local', retain: false })
    const live = buildLive(active, new Set(), {})
    assert.deepEqual(
      calls.map(c => [c.route.profile, c.method, c.params]),
      [
        ['atlas', 'session.active_list', { profile: 'atlas' }],
        ['alias-wren', 'session.active_list', { profile: 'wren' }],
        ['lark', 'session.active_list', { profile: 'lark' }]
      ]
    )
    assert.equal(statusBucket(row('a1', ATLAS), live), 'working')
    assert.equal(statusBucket(row('w1', ALIASED), live), 'needs-input')
    assert.equal(statusBucket(row('l1', LARK), live), 'unknown', 'failed remote read stays unknown, never idle')
  })

  test('passes { profile: openOwner.backendProfile } on the open gateway call when a non-launch remote profile is open', async () => {
    const owners = { [ATLAS.key]: ATLAS, [WREN.key]: WREN }
    const rows = [row('a1', ATLAS), row('w1', WREN)]
    const byProfile = {
      default: { sessions: [] },
      atlas: { sessions: [] },
      wren: { sessions: [{ id: 'rt-w1', session_key: 'w1', status: 'working' }] }
    }
    const openCalls = []
    const api = {
      request: async (method, params) => {
        openCalls.push([method, params])
        return byProfile[params?.profile || 'default'] ?? { sessions: [] }
      },
      requestProfile: async (_route, _method, params) => byProfile[params?.profile || 'default'] ?? { sessions: [] }
    }

    const active = await collectAllLive(api, WREN, { owners, rows, activeConnectionId: 'harbor', retain: false })
    const live = buildLive(active, new Set(), {})
    assert.deepEqual(openCalls, [['session.active_list', { profile: 'wren' }]])
    assert.equal(statusBucket(row('w1', WREN), live), 'working')
    assert.equal(statusBucket(row('a1', ATLAS), live), 'idle')
  })
})

describe('collectSessions marks kind and whether the list loaded', () => {
  test('kind from the roster; a failed list is not listed', async () => {
    const agents = [
      { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'atlas' },
      { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'gone' },
      { connectionId: 'local', connectionKind: 'local', connectionLabel: 'This device', profile: 'fern' }
    ]
    const api = {
      agents: async () => ({ agents }),
      profileRoutes: async () => [],
      listPersistedSessions: async (route, options) => {
        if (options.profile === 'gone') throw new Error('unreachable')
        return { sessions: [] }
      }
    }
    const { agents: owners } = await collectSessions(api)
    assert.equal(owners['agent:harbor:atlas'].kind, 'remote')
    assert.equal(owners['agent:harbor:atlas'].listed, true)
    assert.equal(owners['agent:harbor:gone'].listed, false)
    assert.equal(owners['agent:local:fern'].kind, 'local')
  })
})

describe('socket holds for polled remote agents', () => {
  test('held once per polled agent, released when no longer polled or on dispose', async () => {
    const { releaseRemoteSockets } = await import('../desktop/plugin.js')
    const held = new Map()
    const api = fakeApi({})
    api.retainProfileSocket = route => {
      held.set(route.profile, (held.get(route.profile) ?? 0) + 1)
      return () => held.set(route.profile, held.get(route.profile) - 1)
    }
    // Window on the same host: requests ride its socket, so nothing is held.
    await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS, activeConnectionId: 'harbor' })
    assert.deepEqual(Object.fromEntries(held), {})
    // Window on this device: each polled remote agent is held once, across polls.
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    assert.deepEqual(Object.fromEntries(held), { atlas: 1, wren: 1, lark: 1 })
    // Back on the host: holds are released.
    await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS, activeConnectionId: 'harbor' })
    assert.deepEqual(Object.fromEntries(held), { atlas: 0, wren: 0, lark: 0 })
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    releaseRemoteSockets()
    assert.deepEqual(Object.fromEntries(held), { atlas: 0, wren: 0, lark: 0 })
  })
})

describe('opt-in: also read agents on this device', () => {
  test('off by default: local agents are never asked', async () => {
    assert.ok(!remoteLiveOwners(OWNERS, ATLAS).some(item => item.kind === 'local'))
  })

  test('on: local agents are asked too; ssh and cloud still never', async () => {
    assert.deepEqual(remoteLiveOwners(OWNERS, ATLAS, { readLocal: true }).map(item => item.profile).sort(), ['fern', 'lark', 'wren'])
    const asked = []
    const api = {
      request: async () => ({ sessions: [] }),
      requestProfile: async route => {
        asked.push(route.profile)
        assert.ok(['remote', 'local'].includes(OWNERS[`agent:${route.connectionId}:${route.profile}`].kind))
        return route.profile === 'fern' ? { sessions: [{ id: 'f1', session_key: 'f1', status: 'working' }] } : { sessions: [] }
      }
    }
    const live = buildLive(await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS, readLocal: true }), new Set(), {})
    assert.equal(statusBucket(row('f1', FERN), live), 'working')
    assert.equal(statusBucket(row('m1', MOSS), live), 'unknown')
    assert.equal(statusBucket(row('k1', KELP), live), 'unknown')
    assert.ok(!asked.includes('moss') && !asked.includes('kelp'))
  })
})

describe('socket holds end when polling stops', () => {
  const holdApi = () => {
    const held = new Map()
    const api = fakeApi({})
    api.retainProfileSocket = route => {
      held.set(route.profile, (held.get(route.profile) ?? 0) + 1)
      return () => held.set(route.profile, held.get(route.profile) - 1)
    }
    return { api, held }
  }

  test('a one-shot read (next-chat command) takes no holds and keeps existing ones', async () => {
    const { releaseRemoteSockets, heldSocketCount } = await import('../desktop/plugin.js')
    releaseRemoteSockets()
    const { api, held } = holdApi()
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local', retain: false })
    assert.equal(heldSocketCount(), 0)
    assert.deepEqual(Object.fromEntries(held), {})
    // A polling pane holds; a one-shot afterwards leaves those holds alone.
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    await collectAllLive(api, ATLAS, { owners: OWNERS, rows: ROWS, activeConnectionId: 'harbor', retain: false })
    assert.deepEqual(Object.fromEntries(held), { atlas: 1, wren: 1, lark: 1 })
    releaseRemoteSockets()
    assert.equal(heldSocketCount(), 0)
  })

  test('holds are a lease: released when no poll renews them', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { releaseRemoteSockets, heldSocketCount, SOCKET_LEASE_MS } = await import('../desktop/plugin.js')
    releaseRemoteSockets()
    const { api, held } = holdApi()
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    assert.equal(heldSocketCount(), 3)
    // A poll inside the lease renews it.
    t.mock.timers.tick(SOCKET_LEASE_MS - 1000)
    await collectAllLive(api, FERN, { owners: OWNERS, rows: ROWS, activeConnectionId: 'local' })
    t.mock.timers.tick(SOCKET_LEASE_MS - 1000)
    assert.equal(heldSocketCount(), 3)
    // Polling stops (pane hidden or collapsed, window in the background): the lease runs out.
    t.mock.timers.tick(2000)
    assert.equal(heldSocketCount(), 0)
    assert.deepEqual(Object.fromEntries(held), { atlas: 0, wren: 0, lark: 0 })
    assert.ok(SOCKET_LEASE_MS > 15000 + 8000, 'longer than the slowest poll plus its timeout')
  })

  test('the pane releases its holds when it unmounts', async () => {
    const source = (await import('node:fs')).readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    assert.match(source, /useEffect\(\(\) => releaseRemoteSockets, \[\]\)/)
  })

  test('a roster entry without connectionKind is unknown and never polled', async () => {
    const api = {
      agents: async () => ({ agents: [{ connectionId: 'mystery', connectionLabel: 'Mystery', profile: 'atlas' }] }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [{ id: 'm1', message_count: 2, source: 'desktop' }] })
    }
    const { agents: owners } = await collectSessions(api)
    const owner = Object.values(owners).find(item => item.connectionId === 'mystery')
    assert.equal(owner.kind, 'unknown')
    assert.ok(!remoteLiveOwners(owners, null, { readLocal: true }).some(item => item.connectionId === 'mystery'))
  })
})
