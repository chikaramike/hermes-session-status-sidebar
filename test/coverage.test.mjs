import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { buildLive, collectSessions, liveSourceNote, nextUnseen, parseActiveList, scopedKey, servedOwners, statusBucket } from '../desktop/plugin.js'

// Made-up setup: a shared gateway "harbor" (launch profile "default") serving
// three agents, plus a second machine "studio" with its own agent.
const owner = (connectionId, profile, backendProfile = profile, extra = {}) => ({
  key: `agent:${connectionId}:${profile}`,
  connectionId,
  profile,
  backendProfile,
  connectionLabel: connectionId === 'harbor' ? 'Harbor box' : 'Studio laptop',
  label: profile,
  ...extra
})
const MAIN = owner('harbor', 'default')
const ATLAS = owner('harbor', 'atlas')
const WREN = owner('harbor', 'wren')
const LOST = owner('harbor', 'lost') // on the roster but not served by the gateway
const STUDIO = owner('studio', 'default')
const OWNERS = Object.fromEntries([MAIN, ATLAS, WREN, LOST, STUDIO].map(item => [item.key, item]))
const GATEWAY = { connectionId: 'harbor', profiles: ['default', 'atlas', 'wren'], defaultProfile: 'default' }

const row = (id, profile, connectionId = 'harbor', over = {}) => ({ id, profile, connection_id: connectionId, message_count: 4, ...over })
const K = (id, profile, connectionId = 'harbor') => scopedKey(connectionId, profile, id)
const ROWS = [row('m1', 'default'), row('a1', 'atlas'), row('w1', 'wren'), row('l1', 'lost'), row('s1', 'default', 'studio')]
const parse = (result, open, gateway = GATEWAY) => parseActiveList(result, open, { owners: OWNERS, rows: ROWS, gateway })

describe('servedOwners: which agents the open gateway lists live chats for', () => {
  test('window on the launch profile: every served agent on that connection', () => {
    assert.deepEqual(servedOwners(MAIN, OWNERS, GATEWAY).map(item => item.key).sort(), [ATLAS.key, MAIN.key, WREN.key])
  })

  test('window on another profile: only that agent (core lists only its chats)', () => {
    assert.deepEqual(servedOwners(ATLAS, OWNERS, GATEWAY), [ATLAS])
  })

  test('unknown gateway, no default profile, or another connection: only the open agent', () => {
    assert.deepEqual(servedOwners(MAIN, OWNERS, null), [MAIN])
    assert.deepEqual(servedOwners(MAIN, OWNERS, { ...GATEWAY, defaultProfile: null }), [MAIN])
    assert.deepEqual(servedOwners(MAIN, OWNERS, { ...GATEWAY, connectionId: 'studio' }), [MAIN])
  })

  test('no open agent: nothing', () => {
    assert.deepEqual(servedOwners(null, OWNERS, GATEWAY), [])
  })

  test('the open agent stays covered even if the list misses it', () => {
    const keys = servedOwners(MAIN, OWNERS, { ...GATEWAY, profiles: ['atlas'] }).map(item => item.key)
    assert.deepEqual(keys.sort(), [ATLAS.key, MAIN.key])
  })
})

describe('coverage parity with the core Chats sidebar', () => {
  test('quiet chats of every served agent are Idle, not Status unavailable', () => {
    const live = buildLive(parse({ sessions: [] }, MAIN), new Set(), {})
    assert.equal(statusBucket(row('a1', 'atlas'), live), 'idle')
    assert.equal(statusBucket(row('w1', 'wren'), live), 'idle')
    assert.equal(statusBucket(row('m1', 'default'), live), 'idle')
  })

  test('agents the gateway does not serve, and other machines, stay unavailable', () => {
    const live = buildLive(parse({ sessions: [] }, MAIN), new Set(), {})
    assert.equal(statusBucket(row('l1', 'lost'), live), 'unknown')
    assert.equal(statusBucket(row('s1', 'default', 'studio'), live), 'unknown')
  })

  test('working and waiting chats of other served agents show their status', () => {
    const active = parse({ sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }, { id: 'rt-w', session_key: 'w1', status: 'waiting' }] }, MAIN)
    const live = buildLive(active, new Set(), {})
    assert.equal(statusBucket(row('a1', 'atlas'), live), 'working')
    assert.equal(statusBucket(row('w1', 'wren'), live), 'needs-input')
  })

  test('window on a non-launch profile: other agents are never guessed Idle', () => {
    // The gateway lists only atlas's chats here, so a working wren chat would be missing.
    const live = buildLive(parse({ sessions: [] }, ATLAS), new Set(), {})
    assert.equal(statusBucket(row('a1', 'atlas'), live), 'idle')
    assert.equal(statusBucket(row('w1', 'wren'), live), 'unknown')
    assert.equal(statusBucket(row('m1', 'default'), live), 'unknown')
  })

  test('a served agent finishing while you are elsewhere becomes Unread', () => {
    const before = parse({ sessions: [{ id: 'rt-a', session_key: 'a1', status: 'working' }] }, MAIN)
    const after = parse({ sessions: [] }, MAIN)
    assert.deepEqual([...nextUnseen(new Set(), before, after, null)], [K('a1', 'atlas')])
  })

  test('a shared id across served agents is still unavailable and never Unread', () => {
    const rows = [...ROWS, row('dup', 'atlas'), row('dup', 'wren')]
    const options = { owners: OWNERS, rows, gateway: GATEWAY }
    const before = parseActiveList({ sessions: [{ id: 'rt-d', session_key: 'dup', status: 'working' }] }, MAIN, options)
    const after = parseActiveList({ sessions: [] }, MAIN, options)
    const live = buildLive(before, new Set(), {})
    assert.equal(statusBucket(row('dup', 'atlas'), live), 'unknown')
    assert.equal(statusBucket(row('dup', 'wren'), live), 'unknown')
    assert.equal(nextUnseen(new Set(), before, after, null).size, 0)
  })

  test('a malformed live list still covers nobody', () => {
    assert.equal(parse({}, MAIN).covered.size, 0)
  })
})

describe('collectSessions reports what the open gateway serves', () => {
  const agents = [
    { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor box', profile: 'default', handle: 'default' },
    { connectionId: 'harbor', connectionKind: 'remote', connectionLabel: 'Harbor box', profile: 'atlas', handle: 'atlas' }
  ]
  const api = request => ({
    agents: async () => ({ agents }),
    profileRoutes: async () => [],
    listPersistedSessions: async () => ({ sessions: [] }),
    state: { connectionId: { get: () => 'harbor' } },
    request
  })

  test('profiles and the default profile from profiles.list', async () => {
    const data = await collectSessions(api(async () => ({ profiles: [{ name: 'default', is_default: true }, { name: 'atlas', is_default: false }] })))
    assert.deepEqual(data.gateway, { connectionId: 'harbor', profiles: ['default', 'atlas'], defaultProfile: 'default' })
  })

  test('a failed or empty profiles.list gives no gateway', async () => {
    assert.equal((await collectSessions(api(async () => Promise.reject(new Error('nope'))))).gateway, null)
    assert.equal((await collectSessions(api(async () => ({ profiles: [] })))).gateway, null)
  })
})

describe('liveSourceNote', () => {
  const t = (key, ...args) => `${key}(${args.join('|')})`

  test('names the source and how many other agents it covers', () => {
    assert.equal(liveSourceNote(MAIN, new Set([MAIN.key, ATLAS.key, WREN.key]), t), 'liveFrom(Harbor box / default|2)')
    assert.equal(liveSourceNote(ATLAS, new Set([ATLAS.key]), t), 'liveFrom(Harbor box / atlas|0)')
  })

  test('says so when no agent matched the window, or nothing was read', () => {
    assert.equal(liveSourceNote(null, new Set(), t), 'liveNoOwner()')
    assert.equal(liveSourceNote(MAIN, new Set(), t), 'liveOthers()')
  })
})
