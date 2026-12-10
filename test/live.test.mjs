import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  buildLive,
  collectLive,
  liveProfiles,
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

describe('liveProfiles and collectLive', () => {
  test('asks only local agents with a recently active chat, plus the focused profile', () => {
    const rows = [
      { id: 'a', backend_profile: 'study-buddy', connection_id: 'local', is_active: true },
      { id: 'b', backend_profile: 'atlas', connection_id: 'local', is_active: false },
      { id: 'c', backend_profile: 'wren', connection_id: 'studio', is_active: true },
      { id: 'd', backend_profile: 'study-buddy', connection_id: 'local', is_active: true }
    ]
    assert.deepEqual(liveProfiles(rows, 'builder'), ['builder', 'study-buddy'])
    assert.deepEqual(liveProfiles([], null), [])
  })

  test('merges every profile\'s active list and skips failures', async () => {
    const asked = []
    const api = {
      requestProfile: async (profile, method) => {
        asked.push([profile, method])
        if (profile === 'broken') throw new Error('down')
        return { sessions: [{ id: `rt-${profile}`, session_key: `stored-${profile}`, status: profile === 'study-buddy' ? 'waiting' : 'working' }] }
      }
    }
    const active = await collectLive(api, ['builder', 'study-buddy', 'broken'])
    assert.deepEqual(asked.map(a => a[1]), ['session.active_list', 'session.active_list', 'session.active_list'])
    assert.deepEqual([...active.waiting], ['stored-study-buddy'])
    assert.deepEqual([...active.working], ['stored-builder'])
    assert.equal(active.byRuntime['rt-study-buddy'], 'stored-study-buddy')
  })

  test('falls back to the active gateway when requestProfile is missing', async () => {
    const api = { request: async () => ({ sessions: [{ id: 'x', status: 'waiting' }] }) }
    assert.deepEqual([...(await collectLive(api, ['atlas'])).waiting], ['x'])
  })

  test('throws only when every profile fails, so the panel can say live status is unavailable', async () => {
    const api = { requestProfile: async () => { throw new Error('down') } }
    await assert.rejects(collectLive(api, ['a', 'b']))
    assert.equal((await collectLive(api, [])).waiting.size, 0)
  })
})
