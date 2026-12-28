import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { DEFAULT_PREFS, GROUP_MODES, groupLabel, nextNeedsYou, normalizePrefs, STATUS_ORDER, toggleBucket } from '../desktop/plugin.js'

describe('normalizePrefs', () => {
  test('defaults: Sessions first, all statuses, not Needs you only, local reads off', () => {
    assert.deepEqual(GROUP_MODES, ['sessions', 'pinned', 'projects', 'agents'])
    assert.deepEqual(DEFAULT_PREFS, { mode: 'sessions', buckets: null, needsYouOnly: false, readLocal: false })
    assert.deepEqual(normalizePrefs(undefined), DEFAULT_PREFS)
    assert.deepEqual(normalizePrefs('junk'), DEFAULT_PREFS)
  })

  test('keeps valid values (including saved Pinned, Agents or Projects) and drops unknown ones', () => {
    assert.deepEqual(normalizePrefs({ mode: 'projects', buckets: ['unread', 'nope', 'working', 'unread'], needsYouOnly: true, extra: 1 }), {
      mode: 'projects',
      buckets: ['unread', 'working'],
      needsYouOnly: true,
      readLocal: false
    })
    assert.equal(normalizePrefs({ mode: 'pinned' }).mode, 'pinned')
    assert.equal(normalizePrefs({ mode: 'agents' }).mode, 'agents')
    assert.equal(normalizePrefs({ readLocal: true }).readLocal, true)
    assert.equal(normalizePrefs({ readLocal: 'yes' }).readLocal, false)
    assert.deepEqual(normalizePrefs({ mode: 'tree', buckets: 'unread', needsYouOnly: 'yes' }), DEFAULT_PREFS)
  })
})

describe('toggleBucket', () => {
  test('from all statuses, turning one off leaves the other five', () => {
    assert.deepEqual(toggleBucket(null, 'idle'), STATUS_ORDER.filter(b => b !== 'idle'))
  })

  test('turning the last missing one back on returns to all (null)', () => {
    assert.equal(toggleBucket(STATUS_ORDER.filter(b => b !== 'idle'), 'idle'), null)
  })

  test('keeps status order and allows an empty selection', () => {
    assert.deepEqual(toggleBucket(['working'], 'needs-input'), ['needs-input', 'working'])
    assert.deepEqual(toggleBucket(['working'], 'working'), [])
  })
})

describe('groupLabel', () => {
  const t = (key, ...args) => (args.length ? `${key}(${args.join(',')})` : key)
  const owners = {
    'agent:local:atlas': { label: 'Atlas', connectionId: 'local', connectionLabel: 'This device' },
    'agent:studio:wren': { label: 'Wren', connectionId: 'studio', connectionLabel: 'Studio laptop' }
  }

  test('agents: display label, plus the machine for remote connections', () => {
    assert.equal(groupLabel({ kind: 'agent', key: 'agent:local:atlas', profile: 'atlas' }, owners, {}, t), 'Atlas')
    assert.equal(groupLabel({ kind: 'agent', key: 'agent:studio:wren', profile: 'wren' }, owners, {}, t), 'Wren (Studio laptop)')
    assert.equal(groupLabel({ kind: 'agent', key: 'agent:local:ghost', profile: 'ghost' }, owners, {}, t), 'ghost')
  })

  test('projects: name, else id, else No project; pinned, messaging and all', () => {
    assert.equal(groupLabel({ kind: 'project', projectId: 'p1' }, owners, { p1: 'Garden app' }, t), 'Garden app')
    assert.equal(groupLabel({ kind: 'project', projectId: 'p2' }, owners, {}, t), 'p2')
    assert.equal(groupLabel({ kind: 'project', projectId: null }, owners, {}, t), 'group.noProject')
    assert.equal(groupLabel({ kind: 'pinned' }, owners, {}, t), 'group.pinned')
    assert.equal(groupLabel({ kind: 'messaging' }, owners, {}, t), 'group.messaging')
    assert.equal(groupLabel({ kind: 'all' }, owners, {}, t), 'group.all')
  })
})

describe('nextNeedsYou', () => {
  const entry = (id, bucket) => ({ row: { id, profile: 'atlas', connection_id: 'local' }, bucket })
  const key = id => `local\natlas\n${id}`
  const sorted = [entry('a', 'needs-input'), entry('b', 'errored'), entry('c', 'unread'), entry('d', 'working')]

  test('picks the most urgent chat that needs you', () => {
    assert.equal(nextNeedsYou(sorted, null).row.id, 'a')
  })

  test('from a chat that needs you, moves to the next one and wraps', () => {
    assert.equal(nextNeedsYou(sorted, key('a')).row.id, 'b')
    assert.equal(nextNeedsYou(sorted, key('c')).row.id, 'a')
    // A same-id chat of another owner is not the current chat.
    assert.equal(nextNeedsYou(sorted, `local\nwren\na`).row.id, 'a')
  })

  test('the only one that needs you is open: stay on it; none: null', () => {
    assert.equal(nextNeedsYou([entry('a', 'unread'), entry('d', 'working')], key('a')).row.id, 'a')
    assert.equal(nextNeedsYou([entry('d', 'working')], null), null)
    assert.equal(nextNeedsYou([], 'x'), null)
  })
})
