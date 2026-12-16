import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { agentKey, collectProjects, collectSessions, routeFor, unavailableReason } from '../desktop/plugin.js'

const LOCAL = { connectionId: 'local', connectionKind: 'local', connectionLabel: 'This device', profile: 'atlas', handle: 'atlas' }
const LOCAL_2 = { ...LOCAL, profile: 'juniper', handle: 'juniper', profileMetadata: { display_name: 'Juniper' } }
const REMOTE = { connectionId: 'studio', connectionKind: 'remote', connectionLabel: 'Studio laptop', profile: 'wren', targetProfile: 'default', handle: 'wren' }
const ASLEEP = { connectionId: 'cloud', connectionKind: 'remote', connectionLabel: 'Old cloud box', profile: 'kestrel', handle: 'kestrel' }

function fakeApi({ agents, routes = [], pages = {}, failures = {} }) {
  const calls = []
  const api = {
    calls,
    agents: async () => ({ agents, sources: [], primaryConnectionId: 'local' }),
    profileRoutes: async () => routes,
    // Like the real SDK: a null route is answered by the ACTIVE connection.
    listPersistedSessions: async (route, options) => {
      const key = `${route ? route.connectionId : api.state?.connectionId?.get?.() || 'local'}:${options.profile}`
      calls.push({ key, route, options })

      if (failures[key]) {
        throw new Error(failures[key])
      }

      return { sessions: pages[key] ?? [], total: (pages[key] ?? []).length }
    }
  }

  return api
}

describe('routeFor', () => {
  test('local agents are pinned to the local connection, never the null (active) route', () => {
    // A null route goes to the active connection: with a remote primary it read
    // that machine's same-named profile as "this device" (a live smoke test).
    assert.deepEqual(routeFor(LOCAL, []), { connectionId: 'local', mode: 'local', profile: 'atlas', targetProfile: 'atlas' })
    const registered = { connectionId: 'local', mode: 'local', profile: 'atlas', targetProfile: 'atlas', primary: true }
    assert.equal(routeFor(LOCAL, [registered]), registered)
    assert.equal(routeFor(null, []), null)
  })

  test('with a remote primary, the local agent list is read from this device', async () => {
    const api = fakeApi({
      agents: [LOCAL, { ...REMOTE, targetProfile: 'atlas', profile: 'atlas' }],
      pages: { 'local:atlas': [{ id: 'mine' }], 'studio:atlas': [{ id: 'theirs' }] }
    })
    api.state = { connectionId: { get: () => 'studio' } }
    const { rows } = await collectSessions(api)
    assert.deepEqual(rows.filter(r => r.connection_id === 'local').map(r => r.id), ['mine'])
    assert.deepEqual(rows.filter(r => r.connection_id === 'studio').map(r => r.id), ['theirs'])
    assert.equal(api.calls.find(call => call.key === 'local:atlas').route.connectionId, 'local')
  })

  test('remote agents prefer the registry route, else build one', () => {
    const registered = { connectionId: 'studio', mode: 'remote', profile: 'wren', targetProfile: 'default', extra: 1 }
    assert.equal(routeFor(REMOTE, [registered]), registered)
    assert.deepEqual(routeFor(REMOTE, []), { connectionId: 'studio', mode: 'remote', profile: 'wren', targetProfile: 'default' })
  })
})

describe('unavailableReason', () => {
  test('recognizes a sleeping machine', () => {
    assert.equal(unavailableReason(new Error('409: {"error":"machine_asleep"}')), 'asleep')
    assert.equal(unavailableReason(new Error('connect ECONNREFUSED')), 'unreachable')
    assert.equal(unavailableReason('weird'), 'unreachable')
  })
})

describe('collectSessions', () => {
  test('lists every agent, stamps owner fields and keeps backend profile', async () => {
    const api = fakeApi({
      agents: [LOCAL, LOCAL_2, REMOTE],
      pages: {
        'local:atlas': [{ id: 'a1', profile: 'atlas', connection_id: null }],
        'local:juniper': [{ id: 'j1', profile: 'juniper' }],
        'studio:default': [{ id: 'w1', profile: 'default' }]
      }
    })
    const result = await collectSessions(api)

    assert.deepEqual(result.rows.map(r => [r.id, r.connection_id, r.profile, r.backend_profile]), [
      ['a1', 'local', 'atlas', 'atlas'],
      ['j1', 'local', 'juniper', 'juniper'],
      ['w1', 'studio', 'wren', 'default']
    ])
    assert.deepEqual(result.unavailable, [])
    assert.equal(result.agents[agentKey('local', 'juniper')].label, 'Juniper')
    assert.equal(result.agents[agentKey('studio', 'wren')].connectionLabel, 'Studio laptop')
    assert.deepEqual(api.calls.map(c => [c.key, c.options.limit]), [
      ['local:atlas', 500],
      ['local:juniper', 500],
      ['studio:default', 500]
    ])
  })

  test('an offline connection is reported once and never retried on the local route', async () => {
    const api = fakeApi({
      agents: [LOCAL, ASLEEP, { ...ASLEEP, profile: 'robin', handle: 'robin' }],
      pages: { 'local:atlas': [{ id: 'a1' }] },
      failures: {
        'cloud:kestrel': '409: {"error":"machine_asleep"}',
        'cloud:robin': '409: {"error":"machine_asleep"}'
      }
    })
    const result = await collectSessions(api)

    assert.deepEqual(result.rows.map(r => r.id), ['a1'])
    assert.deepEqual(result.unavailable, [{ connectionId: 'cloud', label: 'Old cloud box', reason: 'asleep' }])
    assert.equal(api.calls.filter(c => c.key === 'local:kestrel' || c.key === 'local:robin').length, 0)
  })

  test('a failing local profile is reported without hiding the others', async () => {
    const api = fakeApi({
      agents: [LOCAL, LOCAL_2],
      pages: { 'local:juniper': [{ id: 'j1' }] },
      failures: { 'local:atlas': 'disk error' }
    })
    const result = await collectSessions(api)

    assert.deepEqual(result.rows.map(r => r.id), ['j1'])
    assert.deepEqual(result.unavailable, [{ connectionId: 'local', label: 'This device / atlas', reason: 'unreachable' }])
  })

  test('accepts a bare array roster and a missing profileRoutes', async () => {
    const api = {
      agents: async () => [LOCAL],
      listPersistedSessions: async () => ({ sessions: [{ id: 'x' }] })
    }
    const result = await collectSessions(api)
    assert.deepEqual(result.rows.map(r => r.id), ['x'])
  })
})

describe('collectProjects', () => {
  test('maps project ids to names per profile and ignores failures', async () => {
    const seen = []
    const api = {
      request: async (method, params) => {
        seen.push([method, params.profile])
        if (params.profile === 'broken') {
          throw new Error('no db')
        }
        return { projects: [{ id: `p-${params.profile}`, name: `Garden ${params.profile}`, slug: 'g' }, { id: 'nameless', slug: 'tide-tables' }] }
      }
    }
    const names = await collectProjects(api, ['atlas', 'broken', 'atlas'])
    assert.deepEqual(seen, [['projects.list', 'atlas'], ['projects.list', 'broken']])
    assert.deepEqual(names, { 'p-atlas': 'Garden atlas', nameless: 'tide-tables' })
  })

  test('no request function means no names', async () => {
    assert.deepEqual(await collectProjects({}, ['atlas']), {})
  })
})

describe('collectSessions live routes', () => {
  test('every agent gets a route descriptor for live status, from the registry when it has one', async () => {
    const registered = { connectionId: 'local', mode: 'local', profile: 'atlas', targetProfile: 'atlas', primary: true }
    const api = fakeApi({ agents: [LOCAL, LOCAL_2, REMOTE], routes: [registered] })
    const { agents } = await collectSessions(api)
    assert.equal(agents[agentKey('local', 'atlas')].liveRoute, registered)
    assert.deepEqual(agents[agentKey('local', 'juniper')].liveRoute, { connectionId: 'local', mode: 'local', profile: 'juniper', targetProfile: 'juniper' })
    assert.deepEqual(agents[agentKey('studio', 'wren')].liveRoute, { connectionId: 'studio', mode: 'remote', profile: 'wren', targetProfile: 'default' })
    assert.equal(agents[agentKey('local', 'atlas')].route, registered, 'chat listing is pinned to this device')
  })
})

describe('agents main chats from profiles.list', () => {
  // The real /api/profiles/sessions never returns hidden rows (s.hidden = 0),
  // so main chats come only from profiles.list canonical_session.
  const NOW = 1765400000
  const profilesList = {
    profiles: [
      { name: 'atlas', canonical_session: { id: 'bc-root', resolved_id: 'bc-tip', title: 'Bot Chat', preview: 'hi', started_at: NOW - 900, last_active: NOW - 30, message_count: 12 } },
      { name: 'juniper', canonical_session: null },
      { name: 'ghost', canonical_session: { id: 'g', resolved_id: 'g', title: 'Bot Chat', last_active: NOW - 30, message_count: 2 } }
    ]
  }

  test('adds one hidden Bot Chat row per local agent, keyed by the live tip id', async () => {
    const api = fakeApi({ agents: [LOCAL, LOCAL_2, REMOTE], pages: { 'local:atlas': [{ id: 'a1' }] } })
    api.state = { connectionId: { get: () => 'local' } }
    const asked = []
    api.request = async (method, params) => (asked.push([method, params]), method === 'profiles.list' ? profilesList : {})
    const { rows } = await collectSessions(api, NOW)
    const main = rows.find(r => r.id === 'bc-tip')
    assert.deepEqual(asked, [['profiles.list', { include_sessions: true }]])
    assert.equal(main.title, 'Bot Chat')
    assert.equal(main.hidden, true)
    assert.equal(main.profile, 'atlas')
    assert.equal(main.connection_id, 'local')
    assert.equal(main.backend_profile, 'atlas')
    assert.equal(main.message_count, 12)
    assert.equal(main.is_active, true)
    assert.equal(rows.some(r => r.profile === 'ghost'), false, 'profiles not on the roster are skipped')
  })

  test('profiles.list failing leaves the normal list intact', async () => {
    const api = fakeApi({ agents: [LOCAL], pages: { 'local:atlas': [{ id: 'a1' }] } })
    api.request = async () => { throw new Error('nope') }
    assert.deepEqual((await collectSessions(api, NOW)).rows.map(r => r.id), ['a1'])
  })

  test('secondary remote URL connections also contribute canonical main chats once per connection', async () => {
    const harborDefault = { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'default', targetProfile: 'default' }
    const harborWren = { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'wren', targetProfile: 'wren' }
    const api = fakeApi({
      agents: [LOCAL, harborDefault, harborWren],
      pages: { 'local:atlas': [{ id: 'a1', message_count: 2 }], 'harbor:default': [{ id: 'h1', message_count: 2 }], 'harbor:wren': [] }
    })
    api.state = { connectionId: { get: () => 'local' } }
    const openCalls = []
    const profileCalls = []
    api.request = async (method, params) => {
      openCalls.push([method, params])
      return method === 'profiles.list' ? profilesList : {}
    }
    api.requestProfile = async (route, method, params, timeoutMs) => {
      profileCalls.push({ route, method, params, timeoutMs })
      assert.equal(route.connectionId, 'harbor')
      assert.equal(method, 'profiles.list')
      assert.deepEqual(params, { include_sessions: true })
      assert.ok(timeoutMs > 0)
      return {
        profiles: [
          { name: 'default', model: 'google/gemini-4-neon', canonical_session: { id: 'hb-root', resolved_id: 'hb-tip', title: 'Bot Chat', preview: 'hello', started_at: NOW - 600, last_active: NOW - 10, message_count: 8 } },
          { name: 'wren', canonical_session: { id: 'hw-1', resolved_id: 'hw-1', title: 'Bot Chat', preview: 'ready', started_at: NOW - 300, last_active: NOW - 20, message_count: 3 } }
        ]
      }
    }

    const { rows } = await collectSessions(api, NOW)
    assert.deepEqual(openCalls, [['profiles.list', { include_sessions: true }]])
    assert.equal(profileCalls.length, 1, 'one profiles.list call per remote connection')
    assert.equal(profileCalls[0].route.profile, 'default', 'prefers the default route on that connection')

    const localMain = rows.find(r => r.connection_id === 'local' && r.id === 'bc-tip')
    const remoteMain = rows.find(r => r.connection_id === 'harbor' && r.id === 'hb-tip')
    const remoteWrenMain = rows.find(r => r.connection_id === 'harbor' && r.id === 'hw-1')
    assert.ok(localMain)
    assert.equal(remoteMain.profile, 'default')
    assert.equal(remoteMain.backend_profile, 'default')
    assert.equal(remoteMain.hidden, true)
    assert.equal(remoteMain.title, 'Bot Chat')
    assert.equal(remoteMain._lineage_root_id, 'hb-root')
    assert.equal(remoteMain.model, 'google/gemini-4-neon')
    assert.equal(remoteWrenMain.profile, 'wren')
  })

  test('collectMainChats never dials ssh, cloud, unknown, non-active local or unlisted remote connections', async () => {
    const harbor = { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'atlas', targetProfile: 'atlas' }
    const offline = { connectionId: 'offline', connectionKind: 'remote', connectionLabel: 'Offline', profile: 'atlas', targetProfile: 'atlas' }
    const sshAgent = { connectionId: 'tunnel', connectionKind: 'ssh', connectionLabel: 'Tunnel', profile: 'moss' }
    const cloudAgent = { connectionId: 'cloudbox', connectionKind: 'cloud', connectionLabel: 'Cloud', profile: 'kelp' }
    const unknownAgent = { connectionId: 'mystery', connectionLabel: 'Mystery', profile: 'echo' }
    const api = fakeApi({
      agents: [LOCAL, harbor, offline, sshAgent, cloudAgent, unknownAgent],
      pages: {
        'local:atlas': [{ id: 'l1' }],
        'harbor:atlas': [{ id: 'h1' }],
        'tunnel:moss': [{ id: 's1' }],
        'cloudbox:kelp': [{ id: 'c1' }],
        'mystery:echo': [{ id: 'u1' }]
      },
      failures: { 'offline:atlas': 'unreachable' }
    })
    // Make harbor active so local is non-active and must not be dialed via requestProfile.
    api.state = { connectionId: { get: () => 'harbor' } }
    const requested = []
    api.request = async method =>
      method === 'profiles.list'
        ? { profiles: [{ name: 'atlas', canonical_session: { id: 'h-main', resolved_id: 'h-main', message_count: 5 } }] }
        : {}
    api.requestProfile = async route => {
      requested.push(route.connectionId)
      throw new Error(`must not dial ${route.connectionId}`)
    }

    const { rows } = await collectSessions(api, NOW)
    assert.deepEqual(requested, [])
    assert.equal(rows.some(r => r.connection_id === 'harbor' && r.id === 'h-main'), true)
  })

  test('a failing remote profiles.list leaves active and other remote main chats intact', async () => {
    const harbor = { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor', profile: 'atlas', targetProfile: 'atlas' }
    const studio = { connectionId: 'studio', connectionKind: 'remote', connectionLabel: 'Studio', profile: 'wren', targetProfile: 'wren' }
    const api = fakeApi({
      agents: [LOCAL, harbor, studio],
      pages: { 'local:atlas': [{ id: 'l1' }], 'harbor:atlas': [{ id: 'h1' }], 'studio:wren': [{ id: 's1' }] }
    })
    api.state = { connectionId: { get: () => 'local' } }
    api.request = async method => (method === 'profiles.list' ? profilesList : {})
    api.requestProfile = async route => {
      if (route.connectionId === 'harbor') throw new Error('timed out')
      return { profiles: [{ name: 'wren', canonical_session: { id: 'st-main', resolved_id: 'st-main', message_count: 4 } }] }
    }

    const { rows } = await collectSessions(api, NOW)
    assert.equal(rows.some(r => r.connection_id === 'local' && r.id === 'bc-tip'), true)
    assert.equal(rows.some(r => r.connection_id === 'studio' && r.id === 'st-main'), true)
    assert.equal(rows.some(r => r.connection_id === 'harbor' && r.id === 'h1'), true)
  })

  test('active source keeps canonical main chat from profiles.list when its persisted listing fails', async () => {
    const api = fakeApi({
      agents: [LOCAL],
      failures: { 'local:atlas': 'store unavailable' }
    })
    api.state = { connectionId: { get: () => 'local' } }
    api.request = async method =>
      method === 'profiles.list'
        ? { profiles: [{ name: 'atlas', canonical_session: { id: 'active-main', resolved_id: 'active-main', title: 'Bot Chat', message_count: 4, last_active: NOW - 10 } }] }
        : {}

    const { rows, unavailable } = await collectSessions(api, NOW)
    const main = rows.find(r => r.id === 'active-main')
    assert.ok(main, 'canonical main chat is kept even when listPersistedSessions threw')
    assert.equal(main.connection_id, 'local')
    assert.equal(main.profile, 'atlas')
    assert.equal(main.title, 'Bot Chat')
    assert.equal(main.hidden, true)
    assert.equal(unavailable.length, 1, 'listing warning is still reported')
    assert.equal(unavailable[0].connectionId, 'local')
    assert.equal(unavailable[0].reason, 'unreachable')
  })
})

describe('projectProfiles', () => {
  test('only agents on the active connection: host.request answers from the active gateway', async () => {
    const { projectProfiles } = await import('../desktop/plugin.js')
    const owners = {
      a: { connectionId: 'local', backendProfile: 'atlas' },
      b: { connectionId: 'studio', backendProfile: 'default' },
      c: { connectionId: 'studio', backendProfile: 'wren' }
    }
    assert.deepEqual(projectProfiles(owners, 'studio'), ['default', 'wren'])
    assert.deepEqual(projectProfiles(owners, null), ['atlas'])
  })
})
