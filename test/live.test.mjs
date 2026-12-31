import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  buildLive,
  buildView,
  collectLive,
  focusKey,
  invalidationFor,
  isReadOnBackend,
  listableRows,
  nextErrored,
  nextNeedsYou,
  nextUnseen,
  openGatewayOwner,
  openGatewayOwnerForState,
  ownerOfKey,
  parseActiveList,
  pollInterval,
  reconcileUnseenWithRows,
  rowKey,
  scopedKey,
  sortRows,
  statusBucket
} from '../desktop/plugin.js'

// Made-up owners: one local device with two agents, and a second machine that
// also has an agent named "atlas" (same profile name on another connection).
const owner = (connectionId, profile, backendProfile = profile) => ({
  key: `agent:${connectionId}:${profile}`,
  connectionId,
  profile,
  backendProfile
})
const ATLAS = owner('local', 'atlas')
const WREN = owner('local', 'wren')
const STUDIO_ATLAS = owner('studio', 'atlas', 'default')
const OWNERS = Object.fromEntries([ATLAS, WREN, STUDIO_ATLAS].map(item => [item.key, item]))

const row = (id, profile = 'atlas', connectionId = 'local', over = {}) => ({
  id,
  profile,
  connection_id: connectionId,
  message_count: 4,
  last_active: 10,
  source: 'desktop',
  ...over
})
const K = (id, profile = 'atlas', connectionId = 'local') => scopedKey(connectionId, profile, id)

// Every listed stored id is held, among collected rows, by the owner alone.
const ownRows = (result, owner_) =>
  (Array.isArray(result?.sessions) ? result.sessions : [])
    .filter(item => item && typeof item.id === 'string')
    .map(item => ({ id: item.session_key || item.id, profile: owner_.profile, connection_id: owner_.connectionId }))
const own = (result, owner_) => ({ owners: { [owner_.key]: owner_ }, rows: ownRows(result, owner_) })
const P = (result, owner_ = ATLAS) => parseActiveList(result, owner_, owner_ ? own(result, owner_) : undefined)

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
  test('maps runtime ids to owner-scoped keys and splits waiting from working', () => {
    const active = P(ACTIVE, ATLAS)
    assert.deepEqual(active.byRuntime, {
      'rt-1': K('stored-1'),
      'rt-2': K('stored-2'),
      'rt-3': K('stored-3'),
      'rt-4': K('stored-4'),
      'rt-5': K('rt-5')
    })
    assert.deepEqual([...active.waiting], [K('stored-1')])
    assert.deepEqual([...active.working].sort(), [K('stored-2'), K('stored-3')])
    assert.deepEqual([...active.covered], ['agent:local:atlas'])
  })

  test('tolerates empty or malformed results; no owner means nothing is covered', () => {
    for (const bad of [undefined, null, {}, { sessions: null }, { sessions: [null, { status: 'working' }] }]) {
      const active = P(bad, ATLAS)
      assert.equal(active.waiting.size + active.working.size, 0)
    }

    assert.equal(parseActiveList(ACTIVE).covered.size, 0)
    assert.equal(parseActiveList(ACTIVE).working.size, 0)
  })

  test('a shared gateway item that names another profile is not attributed to this owner', () => {
    const active = P({ sessions: [{ id: 'rt-w', session_key: 'w', status: 'waiting', profile: 'wren' }] }, ATLAS)
    assert.equal(active.waiting.size, 0)
    assert.equal(active.byRuntime['rt-w'], undefined)
  })
})

describe('openGatewayOwner (B1: only the open gateway is read)', () => {
  test('matches the active connection and socket profile, by roster or backend profile', () => {
    assert.equal(openGatewayOwner(OWNERS, null, 'atlas'), ATLAS)
    assert.equal(openGatewayOwner(OWNERS, 'local', 'wren'), WREN)
    assert.equal(openGatewayOwner(OWNERS, 'studio', 'default'), STUDIO_ATLAS)
    assert.equal(openGatewayOwner(OWNERS, 'studio', 'atlas'), STUDIO_ATLAS)
    assert.equal(openGatewayOwner(OWNERS, 'local', 'missing'), null)
    assert.equal(openGatewayOwner({}, 'local', 'atlas'), null)
  })

  test('openGatewayOwnerForState prefers gatewayProfile over focused profile, falling back when absent', () => {
    // Focused on a remote agent whose profile does not exist locally: socket home stays local:atlas.
    const focusedElsewhere = {
      connectionId: { get: () => 'local' },
      gatewayProfile: { get: () => 'atlas' },
      profile: { get: () => 'remote-only' }
    }
    assert.equal(openGatewayOwnerForState(OWNERS, focusedElsewhere), ATLAS)

    // Older Desktop builds without gatewayProfile fall back to profile.
    const legacyState = {
      connectionId: { get: () => 'local' },
      profile: { get: () => 'wren' }
    }
    assert.equal(openGatewayOwnerForState(OWNERS, legacyState), WREN)

    // Empty gatewayProfile also falls back to profile.
    const emptyGatewayProfile = {
      connectionId: { get: () => 'local' },
      gatewayProfile: { get: () => '' },
      profile: { get: () => 'atlas' }
    }
    assert.equal(openGatewayOwnerForState(OWNERS, emptyGatewayProfile), ATLAS)
  })
})

describe('collectLive (B1: never dials another backend)', () => {
  const api = (answer, calls = []) => ({
    calls,
    request: async (method, params) => {
      calls.push([method, params])
      return answer()
    },
    requestProfile: async () => {
      throw new Error('requestProfile may cold-spawn a stopped backend')
    }
  })

  test('asks only the open gateway, through host.request', async () => {
    const fake = api(() => ACTIVE)
    const live = await collectLive(fake, ATLAS, own(ACTIVE, ATLAS))
    assert.deepEqual(fake.calls, [['session.active_list', { profile: 'atlas' }]])
    assert.deepEqual([...live.covered], ['agent:local:atlas'])
    assert.deepEqual([...live.waiting], [K('stored-1')])
  })

  test('passes { profile: owner.backendProfile } so a non-launch open profile on a shared-primary gateway reports Working instead of Idle', async () => {
    const HARBOR_WREN = owner('harbor', 'alias-wren', 'wren')
    const byProfile = {
      default: { sessions: [] },
      wren: { sessions: [{ id: 'rt-w1', session_key: 'w1', status: 'working' }] }
    }
    const calls = []
    const fake = {
      request: async (method, params) => {
        calls.push([method, params])
        assert.equal(method, 'session.active_list')
        return byProfile[params?.profile || 'default'] ?? { sessions: [] }
      }
    }
    const rows = [row('w1', 'alias-wren', 'harbor')]
    const active = await collectLive(fake, HARBOR_WREN, { owners: { [HARBOR_WREN.key]: HARBOR_WREN }, rows })
    const live = buildLive(active, new Set(), {})
    assert.equal(statusBucket(rows[0], live), 'working')
    assert.deepEqual(calls, [['session.active_list', { profile: 'wren' }]])
  })

  test('a recently touched chat on a stopped agent never causes a request (review B1 probe)', async () => {
    // Stored recency is not evidence of a running backend. Nothing in the
    // plugin turns a row into a request; only the open owner is ever asked.
    const fake = api(() => ({ sessions: [] }))
    await collectLive(fake, openGatewayOwner(OWNERS, 'local', 'atlas'))
    assert.equal(fake.calls.length, 1)
  })

  test('no open owner: nothing is asked and nothing is covered', async () => {
    const fake = api(() => ACTIVE)
    const live = await collectLive(fake, null)
    assert.equal(fake.calls.length, 0)
    assert.equal(live.covered.size, 0)
  })

  test('a failed read covers nothing and is recorded, never thrown', async () => {
    const live = await collectLive(api(() => Promise.reject(new Error('socket closed'))), ATLAS)
    assert.equal(live.covered.size, 0)
    assert.equal(live.failed.get('agent:local:atlas'), 'socket closed')
  })
})

describe('per-owner coverage (B2)', () => {
  test('zero coverage: nothing is known; chats are unknown, not idle', () => {
    const live = buildLive(undefined, new Set(), {})
    assert.equal(live.known, false)
    assert.equal(statusBucket(row('a'), live), 'unknown')
  })

  test('partial coverage: the read owner is idle, the unread owner is unknown', () => {
    const live = buildLive(P({ sessions: [] }, ATLAS), new Set(), {})
    assert.equal(statusBucket(row('a', 'atlas'), live), 'idle')
    assert.equal(statusBucket(row('w', 'wren'), live), 'unknown')
    assert.equal(statusBucket(row('s', 'atlas', 'studio'), live), 'unknown')
  })

  test('a failed read: the owner is unknown, not idle (review B2 probe)', async () => {
    const failing = await collectLive({ request: async () => Promise.reject(new Error('offline')) }, WREN)
    const live = buildLive(failing, new Set(), {})
    assert.equal(statusBucket(row('chat-wren', 'wren', 'local', { is_active: true }), live), 'unknown')
  })

  test('a waiting chat on another agent is unknown, not idle, however old its timestamp', () => {
    const live = buildLive(P({ sessions: [] }, ATLAS), new Set(), {})
    assert.equal(statusBucket(row('old-wait', 'wren', 'local', { is_active: false, last_active: 1 }), live), 'unknown')
  })

  test('the stored is_active flag alone is never Working', () => {
    const live = buildLive(P({ sessions: [] }, ATLAS), new Set(), {})
    assert.equal(statusBucket(row('recent', 'atlas', 'local', { is_active: true }), live), 'idle')
  })

  test('unknown ranks last, below Draft and Idle', () => {
    const live = buildLive(P({ sessions: [{ id: 'rt', session_key: 'busy', status: 'working' }] }, ATLAS), new Set(), {})
    const sorted = sortRows([row('idle-a'), row('w', 'wren'), row('busy'), row('draft', 'atlas', 'local', { message_count: 0 })], live)
    assert.deepEqual(sorted.map(entry => entry.bucket), ['working', 'draft', 'idle', 'unknown'])
  })
})

describe('nextUnseen (B2: only a read owner can finish a chat)', () => {
  const active = (owner_, working = [], waiting = []) => ({
    byRuntime: {},
    working: new Set(working),
    waiting: new Set(waiting),
    covered: new Set(owner_ ? [owner_.key] : []),
    failed: new Map()
  })

  test('a chat that stopped working on a read owner while you were elsewhere becomes unseen', () => {
    const next = nextUnseen(new Set(), active(ATLAS, [K('a'), K('b')]), active(ATLAS, [K('b')]), 'other')
    assert.deepEqual([...next], [K('a')])
  })

  test('a failed poll never creates Unread (review B2 probe)', async () => {
    const previous = P({ sessions: [{ id: 'rt-wren', session_key: 'chat-wren', status: 'working' }] }, WREN)
    const failed = await collectLive({ request: async () => Promise.reject(new Error('offline')) }, WREN)
    assert.equal(nextUnseen(new Set(), previous, failed, null).size, 0)
  })

  test('switching the open gateway to another agent never finishes the old one', () => {
    const previous = active(WREN, [K('w', 'wren')])
    assert.equal(nextUnseen(new Set(), previous, active(ATLAS), null).size, 0)
    assert.equal(nextUnseen(new Set(), previous, active(null), null).size, 0)
  })

  test('the focused chat, a waiting chat, or no previous poll: nothing new', () => {
    assert.equal(nextUnseen(new Set(), active(ATLAS, [K('a')]), active(ATLAS), K('a')).size, 0)
    assert.equal(nextUnseen(new Set(), undefined, active(ATLAS), null).size, 0)
    assert.equal(nextUnseen(new Set(), active(ATLAS, [], [K('a')]), active(ATLAS), 'other').size, 0)
  })

  test('working again clears it; unchanged returns the same set', () => {
    const unseen = new Set([K('a')])
    assert.deepEqual([...nextUnseen(unseen, active(ATLAS), active(ATLAS, [K('a')]), 'b')], [])
    assert.equal(nextUnseen(unseen, active(ATLAS), active(ATLAS), 'other'), unseen)
  })

  test('ownerOfKey recovers the agent of a scoped key', () => {
    assert.equal(ownerOfKey(K('x', 'wren')), 'agent:local:wren')
    assert.equal(ownerOfKey(K('x', 'atlas', 'studio')), 'agent:studio:atlas')
  })
})

describe('owner-scoped identity (B3)', () => {
  test('the same stored id on two connections lists both (review B3 probe)', () => {
    const rows = [row('same-id', 'atlas', 'local'), row('same-id', 'atlas', 'studio')]
    assert.equal(listableRows(rows).length, 2)
  })

  test('the same stored id on two profiles of one device lists both; a true duplicate is dropped', () => {
    const copied = [row('copied', 'atlas'), row('copied', 'wren'), row('copied', 'atlas')]
    assert.deepEqual(listableRows(copied).map(rowKey), [K('copied', 'atlas'), K('copied', 'wren')])
  })

  test('working on one owner does not mark a same-id chat of another owner (review B3 probe)', () => {
    const live = buildLive(P({ sessions: [{ id: 'rt-a', session_key: 'same-id', status: 'working' }] }, ATLAS), new Set(), {})
    assert.equal(statusBucket(row('same-id', 'atlas'), live), 'working')
    assert.equal(statusBucket(row('same-id', 'wren'), live), 'unknown')
    assert.equal(statusBucket(row('same-id', 'atlas', 'studio'), live), 'unknown')
  })

  test('needs input, errors and unseen stay with their owner', () => {
    const active = P({ sessions: [{ id: 'rt-w', session_key: 'same-id', status: 'waiting' }] }, ATLAS)
    const live = buildLive(active, new Set(['rt-w']), {}, new Set([K('other', 'wren')]))
    assert.equal(statusBucket(row('same-id', 'atlas'), live), 'needs-input')
    assert.equal(statusBucket(row('same-id', 'wren'), live), 'unknown')
    assert.equal(live.errored.has(K('same-id')), true)
    assert.equal(statusBucket(row('other', 'wren'), live), 'unread')
    assert.equal(statusBucket(row('other', 'atlas'), live), 'idle')
  })

  test('runtime ids the open gateway did not map are dropped, never guessed', () => {
    const live = buildLive(P(ACTIVE, ATLAS), new Set(['rt-4', 'unknown-rt']), { 'rt-4': true, 'other-rt': true })
    assert.deepEqual([...live.errored], [K('stored-4')])
    assert.equal(live.busy.has(K('stored-4')), true)
    assert.equal([...live.busy].some(key => key.endsWith('other-rt')), false)
  })

  test('focusKey scopes the focused chat by its connection-qualified owner', () => {
    assert.equal(focusKey(OWNERS, { connectionId: 'local', profile: 'wren' }, 'x'), K('x', 'wren'))
    assert.equal(focusKey(OWNERS, { connectionId: 'studio', profile: 'default' }, 'x'), K('x', 'atlas', 'studio'))
    assert.equal(focusKey(OWNERS, null, 'x'), null)
    assert.equal(focusKey(OWNERS, { connectionId: 'local', profile: 'atlas' }, null), null)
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

describe('unread versus busy', () => {
  test('plugin-tracked unseen shows Unread above Working only after busy clears', () => {
    const active = P({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'idle' }] }, ATLAS)
    const busy = buildLive(active, new Set(), { 'rt-x': true }, new Set([K('x')]))
    assert.equal(statusBucket(row('x'), busy), 'working')
    const settled = buildLive(active, new Set(), { 'rt-x': false }, new Set([K('x')]))
    assert.equal(statusBucket(row('x'), settled), 'unread')
  })

  test('stored unread also yields to Working while busy and returns to Unread once busy clears', () => {
    const active = P({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'idle' }] }, ATLAS)
    const unreadRow = row('x', 'atlas', 'local', { unread: true })
    const busy = buildLive(active, new Set(), { 'rt-x': true }, new Set())
    assert.equal(statusBucket(unreadRow, busy), 'working')
    const settled = buildLive(active, new Set(), { 'rt-x': false }, new Set())
    assert.equal(statusBucket(unreadRow, settled), 'unread')
  })

  test('busy + stored unread: recovers to Unread on lost live coverage, yields to Needs input, and leaves/returns to Needs you counts and nextNeedsYou', async () => {
    const unreadRow = row('x', 'atlas', 'local', { unread: true, message_count: 3 })
    const active = P({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'working' }] }, ATLAS)
    const busyLive = buildLive(active, new Set(), { 'rt-x': true }, new Set())

    // While busy: bucket is Working, so it leaves Needs you count and nextNeedsYou.
    const busyView = buildView([unreadRow], busyLive, { mode: 'sessions', buckets: null, needsYouOnly: false, readLocal: false })
    assert.equal(busyView.needsYou, 0)
    assert.equal(nextNeedsYou(busyView.sorted, null), null)
    assert.equal(busyView.groups[0].entries[0].bucket, 'working')

    // Needs input + busy + stored unread still shows Needs input.
    const waitingActive = P({ sessions: [{ id: 'rt-x', session_key: 'x', status: 'waiting' }] }, ATLAS)
    const waitingBusyLive = buildLive(waitingActive, new Set(), { 'rt-x': true }, new Set())
    assert.equal(statusBucket(unreadRow, waitingBusyLive), 'needs-input')

    // If polling fails / live coverage drops mid-turn, collectLive returns emptyLive() with
    // no working or byRuntime entries, so even a stale busyBySession entry clears and stored
    // row.unread surfaces immediately (never stuck on Working).
    const failedActive = await collectLive({ request: async () => { throw new Error('socket closed') } }, ATLAS)
    const lostLive = buildLive(failedActive, new Set(), { 'rt-x': true }, new Set())
    assert.equal(statusBucket(unreadRow, lostLive), 'unread')

    const lostView = buildView([unreadRow], lostLive, { mode: 'sessions', buckets: null, needsYouOnly: false, readLocal: false })
    assert.equal(lostView.needsYou, 1)
    assert.equal(nextNeedsYou(lostView.sorted, null)?.row.id, 'x')
  })

  test('stored unread still wins over unknown when a row is both busy and ambiguous', () => {
    const unreadRow = row('x', 'wren', 'harbor', { unread: true, message_count: 3 })
    const key = scopedKey('harbor', 'wren', 'x')
    const liveState = {
      covered: new Set(['agent:harbor:wren']),
      needsInput: new Set(),
      errored: new Set(),
      busy: new Set([key]),
      unseen: new Set(),
      ambiguous: new Set([key])
    }

    assert.equal(statusBucket(unreadRow, liveState), 'unread')
    const view = buildView([unreadRow], liveState, { mode: 'sessions', buckets: null, needsYouOnly: false, readLocal: false })
    assert.equal(view.needsYou, 1)
    assert.equal(nextNeedsYou(view.sorted, null)?.row.id, 'x')
  })

  test('the stored unread flag is a stored fact and holds without coverage', () => {
    assert.equal(statusBucket(row('x', 'wren', 'local', { unread: true }), buildLive(undefined, new Set(), {})), 'unread')
  })

  test('isReadOnBackend honors positive last_read_at at or after activity and ignores null/0/unread', () => {
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: 120, unread: false })), true)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: 100, unread: false })), true)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: undefined, started_at: 80, last_read_at: 90 })), true)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: 99, unread: false })), false)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: null, unread: false })), false)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: 0, unread: false })), false)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100, last_read_at: 200, unread: true })), false)
    assert.equal(isReadOnBackend(row('a', 'atlas', 'local', { last_active: 100 })), false)
  })

  test('reconcileUnseenWithRows clears backend-read marks with freshness checks, while statusBucket keeps unseen visible until reconciled', () => {
    const active = P({ sessions: [] }, ATLAS)
    const unseen = new Set([K('read-chat'), K('untracked-chat'), K('tip', 'atlas'), K('root', 'atlas'), K('read-chat', 'wren')])
    const readRow = row('read-chat', 'atlas', 'local', { last_active: 100, last_read_at: 120, unread: false })
    const untrackedRow = row('untracked-chat', 'atlas', 'local', { last_active: 100, last_read_at: null, unread: false })
    const compressedReadRow = row('tip', 'atlas', 'local', {
      last_active: 100,
      last_read_at: 120,
      unread: false,
      _lineage_root_id: 'root',
      _lineage_ids: ['root', 'tip']
    })

    // A stale cached row's old read watermark must not hide a newly observed unseen mark in statusBucket.
    const live = buildLive(active, new Set(), {}, unseen)
    assert.equal(statusBucket(readRow, live), 'unread')
    assert.equal(statusBucket(untrackedRow, live), 'unread')

    // Reconcile drops read-chat and both lineage alias keys for atlas, keeping untracked and wren's same-id chat.
    const pruned = reconcileUnseenWithRows(unseen, [readRow, untrackedRow, compressedReadRow])
    assert.deepEqual([...pruned].sort(), [K('untracked-chat'), K('read-chat', 'wren')])
    assert.equal(statusBucket(readRow, buildLive(active, new Set(), {}, pruned)), 'idle')

    // Freshness guard: a stale baseline (same last_read_at) or pre-completion fetchSeq cannot clear a newer unseen mark.
    const meta = new Map([[K('read-chat'), { seq: 5, baseline: 120 }]])
    assert.equal(reconcileUnseenWithRows(new Set([K('read-chat')]), [readRow], { fetchSeq: 6, meta }).has(K('read-chat')), true)
    const newerReadRow = row('read-chat', 'atlas', 'local', { last_active: 150, last_read_at: 160, unread: false })
    assert.equal(reconcileUnseenWithRows(new Set([K('read-chat')]), [newerReadRow], { fetchSeq: 4, meta }).has(K('read-chat')), true)
    assert.equal(reconcileUnseenWithRows(new Set([K('read-chat')]), [newerReadRow], { fetchSeq: 6, meta }).has(K('read-chat')), false)

    // Unchanged returns the same Set reference.
    assert.equal(reconcileUnseenWithRows(pruned, [untrackedRow]), pruned)
  })
})

describe('pollInterval', () => {
  test('5 s while anything is working or waiting, else 15 s', () => {
    assert.equal(pollInterval(P(ACTIVE, ATLAS)), 5000)
    assert.equal(pollInterval(P({ sessions: [{ id: 'a', status: 'idle' }] }, ATLAS)), 15000)
    assert.equal(pollInterval(undefined), 15000)
  })
})

describe('invalidationFor', () => {
  test('turn and prompt events refresh live status; new, started and finished turns also refresh the list', () => {
    assert.deepEqual(invalidationFor('message.start'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('session.info'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('clarify.request'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('approval.settled'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('connection.request'), { live: true, sessions: false })
    assert.deepEqual(invalidationFor('error'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('message.complete'), { live: true, sessions: true })
    assert.deepEqual(invalidationFor('sessions.changed'), { live: false, sessions: true })
    assert.deepEqual(invalidationFor('message.delta'), { live: false, sessions: false })
    assert.deepEqual(invalidationFor(undefined), { live: false, sessions: false })
    for (const type of ['tool.start', 'tool.complete', 'request.cancel']) {
      assert.deepEqual(invalidationFor(type), { live: true, sessions: false }, type)
    }
  })
})
