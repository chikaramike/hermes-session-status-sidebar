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
    // that machine's same-named profile as "this device" (Mike's Mac smoke test).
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
