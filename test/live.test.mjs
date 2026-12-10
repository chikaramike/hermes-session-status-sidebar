import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  buildLive,
  collectLive,
  liveRoutes,
  nextUnseen,
  invalidationFor,
  nextErrored,
  parseActiveList,
  pollInterval,
  sortRows,
  statusBucket
} from '../desktop/plugin.js'

const ACTIVE = {
  sessions: [
    { id: 'rt-1', session_key: 'stored-1', status: 'waiting' },
    { id: 'rt-2', session_key: 'stored-2', status: 'working' },
    { id: 'rt-3', session_key: 'stored-3', status: 'starting' },
    { id: 'rt-4', session_key: 'stored-4', status: 'idle' },
    { id: 'rt-5', status: 'idle' }
  ]
}

describe('parseActiveList', () => {
  test('maps runtime ids to stored ids and splits waiting from working', () => {
    const active = parseActiveList(ACTIVE)
    assert.deepEqual(active.byRuntime, { 'rt-1': 'stored-1', 'rt-2': 'stored-2', 'rt-3': 'stored-3', 'rt-4': 'stored-4', 'rt-5': 'rt-5' })
    assert.deepEqual([...active.waiting], ['stored-1'])
    assert.deepEqual([...active.working].sort(), ['stored-2', 'stored-3'])
  })

  test('tolerates empty or malformed results', () => {
    for (const bad of [undefined, null, {}, { sessions: null }, { sessions: [null, { status: 'working' }] }]) {
      const active = parseActiveList(bad)
      assert.equal(active.waiting.size, 0)
      assert.equal(active.working.size, 0)
    }
  })
})

describe('nextErrored', () => {
  test('an error event marks the session; its next turn clears it', () => {
    let errored = new Set()
    errored = nextErrored(errored, { type: 'error', session_id: 'rt-2' })
    assert.deepEqual([...errored], ['rt-2'])
    errored = nextErrored(errored, { type: 'message.delta', session_id: 'rt-2' })
    assert.deepEqual([...errored], ['rt-2'])
    errored = nextErrored(errored, { type: 'message.start', session_id: 'rt-2' })
    assert.deepEqual([...errored], [])
  })

  test('returns the same set when nothing changes, and ignores session-less errors', () => {
    const errored = new Set(['rt-9'])
    assert.equal(nextErrored(errored, { type: 'error' }), errored)
    assert.equal(nextErrored(errored, { type: 'error', session_id: 'rt-9' }), errored)
    assert.equal(nextErrored(errored, { type: 'message.start', session_id: 'other' }), errored)
    assert.equal(nextErrored(errored, null), errored)
  })
})

describe('buildLive', () => {
  test('combines the active list, error events and the busy map into stored-id sets', () => {
    const live = buildLive(parseActiveList(ACTIVE), new Set(['rt-4', 'unknown-rt']), { 'rt-4': true, 'rt-5': false, 'rt-x': true })
    assert.deepEqual([...live.needsInput], ['stored-1'])
    assert.deepEqual([...live.errored].sort(), ['stored-4', 'unknown-rt'])
    assert.deepEqual([...live.busy].sort(), ['rt-x', 'stored-2', 'stored-3', 'stored-4'])
  })

  test('feeds statusBucket and the sort', () => {
    const live = buildLive(parseActiveList(ACTIVE), new Set(), {})
    const rows = [
      { id: 'stored-2', message_count: 3, last_active: 9 },
      { id: 'stored-1', message_count: 3, last_active: 1 },
      { id: 'stored-4', message_count: 3, last_active: 5 }
    ]
    assert.equal(statusBucket(rows[1], live), 'needs-input')
    assert.deepEqual(sortRows(rows, live).map(e => e.row.id), ['stored-1', 'stored-2', 'stored-4'])
  })

  test('works before the first poll', () => {
    const live = buildLive(undefined, undefined, undefined)
    assert.equal(live.needsInput.size + live.errored.size + live.busy.size, 0)
  })
})

describe('pollInterval', () => {
  test('5 s while anything is working or waiting, else 15 s', () => {
    assert.equal(pollInterval(parseActiveList(ACTIVE)), 5000)
    assert.equal(pollInterval(parseActiveList({ sessions: [{ id: 'a', status: 'idle' }] })), 15000)
    assert.equal(pollInterval(undefined), 15000)
  })
})

describe('invalidationFor', () => {
  test('turn and prompt events refresh live status; finished turns also refresh the list', () => {
    assert.deepEqual(invalidationFor('message.start'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('clarify.request'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('approval.settled'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('connection.request'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('error'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('message.complete'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('sessions.changed'), { live: false, sessions: true })
    assert.deepEqual(invalidationFor('message.delta'), { live: false, sessions: false })
    assert.deepEqual(invalidationFor(undefined), { live: false, sessions: false })
  })
})

describe('liveRoutes and collectLive', () => {
  const LOCAL_ROUTE = name => ({ connectionId: 'local', mode: 'local', profile: name, targetProfile: name })
  const owners = {
    'agent:local:builder': { key: 'agent:local:builder', connectionId: 'local', profile: 'builder', liveRoute: LOCAL_ROUTE('builder') },
    'agent:local:study-buddy': { key: 'agent:local:study-buddy', connectionId: 'local', profile: 'study-buddy', liveRoute: LOCAL_ROUTE('study-buddy') },
    'agent:local:atlas': { key: 'agent:local:atlas', connectionId: 'local', profile: 'atlas', liveRoute: LOCAL_ROUTE('atlas') },
    'agent:studio:wren': { key: 'agent:studio:wren', connectionId: 'studio', profile: 'wren', liveRoute: { connectionId: 'studio', mode: 'remote', profile: 'wren', targetProfile: 'wren' } }
  }

  test('routes for local agents with a recently active chat, plus the focused agent; never remote ones', () => {
    const rows = [
      { id: 'a', profile: 'study-buddy', connection_id: 'local', is_active: true },
      { id: 'b', profile: 'atlas', connection_id: 'local', is_active: false },
      { id: 'c', profile: 'wren', connection_id: 'studio', is_active: true },
      { id: 'd', profile: 'study-buddy', connection_id: 'local', is_active: true }
    ]
    assert.deepEqual(liveRoutes(rows, owners, 'builder').map(r => r.profile), ['builder', 'study-buddy'])
    assert.deepEqual(liveRoutes([], owners, null), [])
    assert.deepEqual(liveRoutes(rows, {}, 'builder'), [])
  })

  // The real SDK refuses a bare profile name once a second connection exists
  // (sdk/profile-request.ts): only route descriptors are accepted.
  const strictApi = (answer, asked = []) => ({
    asked,
    requestProfile: async (route, method) => {
      if (typeof route === 'string') {
        throw new Error(`Profile "${route}" requires a route descriptor from host.profileRoutes()`)
      }
      asked.push([route.profile, method])
      return answer(route.profile)
    }
  })

  test('asks each route with a descriptor and merges the lists, skipping failures', async () => {
    const api = strictApi(profile => {
      if (profile === 'atlas') throw new Error('down')
      return { sessions: [{ id: `rt-${profile}`, session_key: `stored-${profile}`, status: profile === 'study-buddy' ? 'waiting' : 'working' }] }
    })
    const routes = ['builder', 'study-buddy', 'atlas'].map(name => owners[`agent:local:${name}`].liveRoute)
    const active = await collectLive(api, routes)
    assert.deepEqual(api.asked.map(a => a[1]), ['session.active_list', 'session.active_list', 'session.active_list'])
    assert.deepEqual([...active.waiting], ['stored-study-buddy'])
    assert.deepEqual([...active.working], ['stored-builder'])
    assert.equal(active.byRuntime['rt-study-buddy'], 'stored-study-buddy')
  })

  test('falls back to the active gateway when requestProfile is missing', async () => {
    const api = { request: async () => ({ sessions: [{ id: 'x', status: 'waiting' }] }) }
    assert.deepEqual([...(await collectLive(api, [LOCAL_ROUTE('atlas')])).waiting], ['x'])
  })

  test('throws only when every route fails, with each error, so the panel can say why', async () => {
    const api = { requestProfile: async route => { throw new Error(`down ${route.profile}`) } }
    await assert.rejects(collectLive(api, [LOCAL_ROUTE('a'), LOCAL_ROUTE('b')]), /a: down a \| b: down b/)
    assert.equal((await collectLive(api, [])).waiting.size, 0)
  })
})

describe('question and tool events refresh live status', () => {
  test('tool.start, tool.complete and request.cancel refresh the live list', () => {
    for (const type of ['tool.start', 'tool.complete', 'request.cancel', 'session.info']) {
      assert.deepEqual(invalidationFor(type), { live: true, sessions: false }, type)
    }
  })
})

describe('stored activity flag vs live status', () => {
  const row = { id: 'done', message_count: 4, is_active: true, last_active: 9 }

  test('with live status known, a recently finished chat is not Working', () => {
    const live = buildLive(parseActiveList({ sessions: [] }), new Set(), {})
    assert.equal(live.known, true)
    assert.equal(statusBucket(row, live), 'idle')
  })

  test('without live status, the stored flag is the fallback', () => {
    assert.equal(statusBucket(row, buildLive(undefined, new Set(), {})), 'working')
  })
})

describe('nextUnseen (plugin-tracked finished, unseen)', () => {
  const active = (working = [], waiting = []) => parseActiveList({
    sessions: [...working.map(id => ({ id: `rt-${id}`, session_key: id, status: 'working' })), ...waiting.map(id => ({ id: `rt-${id}`, session_key: id, status: 'waiting' }))]
  })

  test('a chat that stops working while you are elsewhere becomes unseen', () => {
    const next = nextUnseen(new Set(), active(['a', 'b']), active(['b']), 'other')
    assert.deepEqual([...next], ['a'])
  })

  test('not when it is the chat you are in, and not on the first poll', () => {
    assert.equal(nextUnseen(new Set(), active(['a']), active([]), 'a').size, 0)
    assert.equal(nextUnseen(new Set(), undefined, active([]), null).size, 0)
  })

  test('a waiting chat that resumes is not unseen (you answered it)', () => {
    assert.equal(nextUnseen(new Set(), active([], ['a']), active([]), 'other').size, 0)
  })

  test('working again or focused clears it; unchanged returns the same set', () => {
    const unseen = new Set(['a', 'b'])
    assert.deepEqual([...nextUnseen(unseen, active([]), active(['a']), 'b')], [])
    assert.equal(nextUnseen(unseen, active([]), active([]), 'other'), unseen)
  })

  test('statusBucket reads unseen as Unread, above Working', () => {
    const live = buildLive(active([]), new Set(), {}, new Set(['x']))
    assert.equal(statusBucket({ id: 'x', message_count: 3 }, live), 'unread')
    assert.equal(statusBucket({ id: 'y', message_count: 3 }, live), 'idle')
  })
})

describe('unseen waits for core busy flag', () => {
  test('a finished-but-still-busy chat stays Working until busy clears', () => {
    const active = parseActiveList({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'idle' }] })
    const busy = buildLive(active, new Set(), { 'rt-x': true }, new Set(['x']))
    assert.equal(statusBucket({ id: 'x', message_count: 3 }, busy), 'working')
    const settled = buildLive(active, new Set(), { 'rt-x': false }, new Set(['x']))
    assert.equal(statusBucket({ id: 'x', message_count: 3 }, settled), 'unread')
  })

  test('the stored server unread flag is not gated', () => {
    const active = parseActiveList({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'working' }] })
    assert.equal(statusBucket({ id: 'x', unread: true, message_count: 3 }, buildLive(active, new Set(), {}, new Set())), 'unread')
  })
})
