import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { readFileSync } from 'node:fs'

import {
  compareEntries,
  filterBySearch,
  filterRows,
  groupRows,
  isMainChat,
  isMessagingRow,
  listableRows,
  NEEDS_YOU,
  RANK,
  scopedKey,
  searchTokens,
  STATUS_ORDER,
  sortRows,
  statusBucket
} from '../desktop/plugin.js'

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/sessions.json', import.meta.url), 'utf8'))

// Test owners. Live sets hold owner-scoped keys; ids in these fixtures are
// unique, so a bare test id is expanded to every test owner. Cross-owner
// isolation has its own tests in live.test.mjs.
const OWNERS = [
  ...[['local', 'atlas'], ['local', 'juniper'], ['local', 'wren'], ['laptop', 'wren'], ['local', 'heron'], ['local', 'lark']],
  ...FIXTURE.map(r => [r.connection_id || 'local', r.profile])
]
const scoped = ids => new Set([...ids].flatMap(id => OWNERS.map(([c, p]) => scopedKey(c, p, id))))
const live = (over = {}) => ({
  covered: new Set(OWNERS.map(([c, p]) => `agent:${c}:${p}`)),
  needsInput: scoped(over.needsInput ?? []),
  errored: scoped(over.errored ?? []),
  busy: scoped(over.busy ?? []),
  unseen: scoped(over.unseen ?? [])
})

const row = (over = {}) => ({
  id: 's1',
  profile: 'atlas',
  unread: false,
  is_active: false,
  message_count: 4,
  last_active: 1000,
  source: 'desktop',
  ...over
})

describe('statusBucket and RANK', () => {
  test('RANK follows the issue order, Unread above Working', () => {
    assert.deepEqual(STATUS_ORDER, ['needs-input', 'errored', 'unread', 'working', 'draft', 'idle', 'unknown'])
    assert.deepEqual(
      Object.keys(RANK).sort((a, b) => RANK[a] - RANK[b]),
      STATUS_ORDER
    )
    assert.ok(RANK.unread < RANK.working)
  })

  test('needs input beats everything', () => {
    const r = row({ unread: true, is_active: true })
    const l = live({ needsInput: new Set(['s1']), errored: new Set(['s1']), busy: new Set(['s1']) })
    assert.equal(statusBucket(r, l), 'needs-input')
  })

  test('errored beats unread and working', () => {
    const r = row({ unread: true, is_active: true })
    assert.equal(statusBucket(r, live({ errored: new Set(['s1']), busy: new Set(['s1']) })), 'errored')
  })

  test('working beats stored unread on the same row, while unread rows stay unread when not busy', () => {
    assert.equal(statusBucket(row({ unread: true }), live({ busy: new Set(['s1']) })), 'working')
    assert.equal(statusBucket(row({ unread: true, is_active: true }), live()), 'unread')
  })

  test('working from the live busy set or the row flag', () => {
    assert.equal(statusBucket(row(), live({ busy: new Set(['s1']) })), 'working')
    // The stored is_active flag is recency, not live evidence: alone it is not Working.
    assert.equal(statusBucket(row({ is_active: true }), live()), 'idle')
  })

  test('draft when there are no messages, otherwise idle', () => {
    assert.equal(statusBucket(row({ message_count: 0 }), live()), 'draft')
    assert.equal(statusBucket(row({ message_count: undefined }), live()), 'draft')
    assert.equal(statusBucket(row(), live()), 'idle')
  })

  test('no live coverage for the owner means unknown, never idle', () => {
    assert.equal(statusBucket(row(), {}), 'unknown')
    assert.equal(statusBucket(row(), undefined), 'unknown')
    assert.equal(statusBucket(row({ is_active: true }), undefined), 'unknown')
    // Stored facts still apply without coverage.
    assert.equal(statusBucket(row({ unread: true }), undefined), 'unread')
    assert.equal(statusBucket(row({ message_count: 0 }), undefined), 'draft')
  })
})

describe('sortRows', () => {
  const ids = entries => entries.map(entry => entry.row.id)

  test('global status sort: Needs input in project Y before Working in project X', () => {
    const rows = [
      row({ id: 'working-x', project_id: 'x', is_active: true, last_active: 9000 }),
      row({ id: 'asks-y', project_id: 'y', last_active: 10 })
    ]
    const sorted = sortRows(rows, live({ needsInput: new Set(['asks-y']), busy: new Set(['working-x']) }))
    assert.deepEqual(ids(sorted), ['asks-y', 'working-x'])
    assert.deepEqual(sorted.map(entry => entry.bucket), ['needs-input', 'working'])
    assert.deepEqual(sorted.map(entry => entry.rank), [RANK['needs-input'], RANK.working])
  })

  test('ties break by last_active, newest first, then started_at, then id', () => {
    const rows = [
      row({ id: 'old', last_active: 100 }),
      row({ id: 'new', last_active: 300 }),
      row({ id: 'mid', last_active: 200 }),
      row({ id: 'b', last_active: undefined, started_at: 50 }),
      row({ id: 'a', last_active: undefined, started_at: 50 })
    ]
    assert.deepEqual(ids(sortRows(rows, live())), ['new', 'mid', 'old', 'a', 'b'])
  })

  test('does not mutate the input', () => {
    const rows = [row({ id: 'one', last_active: 1 }), row({ id: 'two', last_active: 2 })]
    sortRows(rows, live())
    assert.deepEqual(rows.map(r => r.id), ['one', 'two'])
  })
})

describe('groupRows', () => {
  const ids = entries => entries.map(entry => entry.row.id)

  test('Sessions mode is one flat group in sort order', () => {
    const sorted = sortRows(FIXTURE, live())
    const groups = groupRows(sorted, 'sessions')
    assert.equal(groups.length, 1)
    assert.equal(groups[0].kind, 'all')
    assert.deepEqual(ids(groups[0].entries), ids(sorted))
  })

  test('an agent with one Needs input chat outranks an agent with five Working chats', () => {
    const rows = [
      ...[1, 2, 3, 4, 5].map(n => row({ id: `busy-${n}`, profile: 'juniper', is_active: true, last_active: 9000 + n })),
      row({ id: 'asks', profile: 'atlas', last_active: 1 })
    ]
    const busy = new Set([1, 2, 3, 4, 5].map(n => `busy-${n}`))
    const groups = groupRows(sortRows(rows, live({ needsInput: new Set(['asks']), busy })), 'agents')
    assert.deepEqual(groups.map(group => group.key), ['agent:local:atlas', 'agent:local:juniper'])
    assert.equal(groups[0].rank, RANK['needs-input'])
    assert.deepEqual(groups[1].counts, { working: 5 })
  })

  test('agents on different connections stay separate', () => {
    const rows = [row({ id: 'a', profile: 'wren', connection_id: 'local' }), row({ id: 'b', profile: 'wren', connection_id: 'laptop' })]
    const keys = groupRows(sortRows(rows, live()), 'agents').map(group => group.key).sort()
    assert.deepEqual(keys, ['agent:laptop:wren', 'agent:local:wren'])
  })

  test('No project ranks like any other group', () => {
    const rows = [
      row({ id: 'p', project_id: 'garden-app', is_active: true }),
      row({ id: 'none', project_id: null, unread: true })
    ]
    const groups = groupRows(sortRows(rows, live()), 'projects')
    assert.deepEqual(groups.map(group => [group.key, group.projectId]), [['project:none', null], ['project:garden-app', 'garden-app']])
  })

  test('messaging sources go to one Messaging group in Agents and Projects modes', () => {
    assert.equal(isMessagingRow(row({ source: 'telegram' })), true)
    assert.equal(isMessagingRow(row({ source: 'Discord' })), true)
    assert.equal(isMessagingRow(row({ source: 'desktop' })), false)
    assert.equal(isMessagingRow(row({ source: null })), false)

    const rows = [row({ id: 'tg', source: 'telegram', profile: 'atlas' }), row({ id: 'app', profile: 'atlas' })]
    for (const mode of ['agents', 'projects']) {
      const groups = groupRows(sortRows(rows, live()), mode)
      const messaging = groups.find(group => group.kind === 'messaging')
      assert.deepEqual(ids(messaging.entries), ['tg'], mode)
    }
  })

  test('unknown mode falls back to Sessions', () => {
    const sorted = sortRows(FIXTURE, live())
    assert.deepEqual(groupRows(sorted, 'nope'), groupRows(sorted, 'sessions'))
  })

  test('fixture invariants hold in every mode and live state', () => {
    const lives = [
      live(),
      live({ needsInput: new Set(['fixture-29', 'fixture-03']), errored: new Set(['fixture-17']) }),
      live({ busy: new Set(FIXTURE.slice(0, 15).map(r => r.id)), needsInput: new Set(['fixture-30']) })
    ]

    for (const state of lives) {
      const sorted = sortRows(FIXTURE, state)
      for (const mode of ['sessions', 'projects', 'agents']) {
        const groups = groupRows(sorted, mode)
        const seen = groups.flatMap(group => ids(group.entries))
        assert.equal(seen.length, FIXTURE.length, `${mode}: every row exactly once`)
        assert.equal(new Set(seen).size, FIXTURE.length, `${mode}: no duplicates`)

        for (const group of groups) {
          for (let i = 1; i < group.entries.length; i++) {
            assert.ok(compareEntries(group.entries[i - 1], group.entries[i]) <= 0, `${mode}/${group.key}: sorted`)
          }
          assert.equal(group.rank, Math.min(...group.entries.map(entry => entry.rank)), `${mode}/${group.key}: rank is most urgent chat`)
          assert.equal(Object.values(group.counts).reduce((a, b) => a + b, 0), group.entries.length)
        }

        for (let i = 1; i < groups.length; i++) {
          assert.ok(groups[i - 1].rank <= groups[i].rank, `${mode}: groups ordered by rank`)
        }
      }
    }
  })

  test('pinned mode keeps only pinned rows in one flat status-sorted group', () => {
    const rows = [
      row({ id: 'idle-pinned', pinned: true, last_active: 300 }),
      row({ id: 'working-unpinned', pinned: false, last_active: 400 }),
      row({ id: 'unread-pinned', pinned: true, unread: true, last_active: 100 }),
      row({ id: 'tg-pinned', pinned: true, source: 'telegram', last_active: 200 }),
      row({ id: 'needs-pinned', pinned: true, last_active: 50 })
    ]
    const sorted = sortRows(rows, live({ needsInput: new Set(['needs-pinned']), busy: new Set(['working-unpinned']) }))
    const groups = groupRows(sorted, 'pinned')

    assert.equal(groups.length, 1)
    assert.equal(groups[0].key, 'pinned')
    assert.equal(groups[0].kind, 'pinned')
    assert.deepEqual(ids(groups[0].entries), ['needs-pinned', 'unread-pinned', 'idle-pinned', 'tg-pinned'])
    assert.deepEqual(groupRows(sortRows([row({ id: 'plain' })], live()), 'pinned'), [])
  })
})

describe('searchTokens and filterBySearch', () => {
  test('tokenizes queries with NFKC normalization and ignores blanks', () => {
    assert.deepEqual(searchTokens(''), [])
    assert.deepEqual(searchTokens('   \t '), [])
    assert.deepEqual(searchTokens(null), [])
    assert.deepEqual(searchTokens('  Atlas   Sonnet 4.6 '), ['atlas', 'sonnet', '4.6'])
    assert.deepEqual(searchTokens('ＡＰＩ　ｶﾚｰ'), ['api', 'カレー'])
  })

  test('matches multi-word NFKC queries against visible row fields only (no raw project_id or hidden Bot Chat)', () => {
    const owners = {
      'agent:local:atlas': { label: 'Atlas', connectionId: 'local', connectionLabel: 'This device', model: 'anthropic/claude-sonnet-4-6' },
      'agent:harbor:wren': { label: 'Wren', connectionId: 'harbor', connectionLabel: 'Harbor server', model: 'openai/gpt-5.4' }
    }
    const projectNames = { p_7f3a9c21: 'Orbit Docs' }
    const t = (key, arg) => {
      if (key === 'mainChat') return `${arg} (main chat)`
      if (key === 'untitled') return 'Untitled chat'
      if (key === 'status.unread') return 'Unread'
      return key
    }
    const rows = [
      row({ id: 'r1', title: 'Approve API release checklist', preview: 'Hidden preview text', profile: 'atlas', project_id: 'p_7f3a9c21', unread: true, last_active: 300 }),
      row({ id: 'r2', title: '', preview: 'カレー recipe backup', profile: 'wren', connection_id: 'harbor', model: null, last_active: 200 }),
      row({ id: 'r3', title: 'Bot Chat', hidden: true, profile: 'atlas', last_active: 100 }),
      row({ id: 'r4', title: '', preview: '', source: 'telegram', profile: 'atlas', last_active: 50 }),
      row({ id: 'r5', title: 'ＡＰＩ ｶﾞｲﾄﾞ', profile: 'atlas', last_active: 40 })
    ]
    const sorted = sortRows(rows, live({ covered: new Set(['agent:local:atlas', 'agent:harbor:wren']) }))
    const liveModels = { 'harbor\nwren\nr2': 'google/gemini-4-neon' }
    const ctx = { owners, projectNames, liveModels, t }
    const entryIds = entries => entries.map(entry => entry.row.id)

    assert.deepEqual(entryIds(filterBySearch(sorted, '', ctx)), entryIds(sorted))
    // Matches visible project name, NOT opaque raw project_id.
    assert.deepEqual(entryIds(filterBySearch(sorted, 'release orbit', ctx)), ['r1'])
    assert.deepEqual(entryIds(filterBySearch(sorted, '7f3a9c21', ctx)), [])
    // Matches NFKC full-width / half-width on BOTH query and row text.
    assert.deepEqual(entryIds(filterBySearch(sorted, 'ＡＰＩ', ctx)), ['r1', 'r5'])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'api ガイド', ctx)), ['r5'])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'ｶﾚｰ', ctx)), ['r2'])
    // Matches liveModels-only model name and remote connection label.
    assert.deepEqual(entryIds(filterBySearch(sorted, 'harbor gemini', ctx)), ['r2'])
    // Matches localized status, main chat label (NOT hidden "Bot Chat"), untitled fallback, and messaging source.
    assert.deepEqual(entryIds(filterBySearch(sorted, 'unread checklist', ctx)), ['r1'])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'main chat', ctx)), ['r3'])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'bot chat', ctx)), [])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'untitled', ctx)), ['r4'])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'telegram', ctx)), ['r4'])
    // Does not match hidden preview on a titled chat.
    assert.deepEqual(entryIds(filterBySearch(sorted, 'hidden preview', ctx)), [])
    assert.deepEqual(entryIds(filterBySearch(sorted, 'release harbor', ctx)), [])
  })
})

describe('listableRows', () => {
  test('drops non-chat sources, archived and hidden rows, like core Chats plus cron', () => {
    const rows = [
      row({ id: 'chat' }),
      row({ id: 'tg', source: 'telegram' }),
      ...['acp', 'cron', 'kanban', 'oneshot', 'subagent', 'tool', 'CRON'].map(source => row({ id: `x-${source}`, source })),
      row({ id: 'arch', archived: true }),
      row({ id: 'hid', hidden: true })
    ]
    assert.deepEqual(listableRows(rows).map(r => r.id), ['chat', 'tg'])
  })

  test('keeps the first copy of a duplicated id', () => {
    const rows = [row({ id: 'dup', title: 'first' }), row({ id: 'dup', title: 'second' }), row({ id: 'other' })]
    assert.deepEqual(listableRows(rows).map(r => r.title ?? r.id), ['first', 'other'])
  })

  test('hides empty drafts like the core Chats list', () => {
    assert.deepEqual(listableRows([row({ id: 'empty', message_count: 0 }), row({ id: 'none', message_count: undefined }), row({ id: 'used' })]).map(r => r.id), ['none', 'used'])
  })

  test('the fixture minus its empty drafts is listable', () => {
    assert.equal(listableRows(FIXTURE).length, FIXTURE.filter(r => r.message_count !== 0).length)
  })
})

describe('filterRows', () => {
  const state = live({
    needsInput: new Set(['fixture-01']),
    errored: new Set(['fixture-02']),
    busy: new Set(FIXTURE.filter(r => r.is_active).map(r => r.id))
  })
  const sorted = sortRows(FIXTURE, state)

  test('Needs you means needs input, errored and unread', () => {
    assert.deepEqual([...NEEDS_YOU].sort(), ['errored', 'needs-input', 'unread'])
  })

  test('no filter keeps everything in order', () => {
    assert.deepEqual(filterRows(sorted, null, false), sorted)
    assert.deepEqual(filterRows(sorted, undefined, false), sorted)
  })

  test('bucket filter accepts a Set or an array', () => {
    const working = filterRows(sorted, new Set(['working']), false)
    assert.ok(working.length > 0)
    assert.ok(working.every(entry => entry.bucket === 'working'))
    assert.deepEqual(filterRows(sorted, ['working'], false), working)
  })

  test('needsYouOnly keeps needs input, errored and unread, in order', () => {
    const needsYou = filterRows(sorted, null, true)
    assert.ok(needsYou.length > 0)
    assert.ok(needsYou.every(entry => NEEDS_YOU.has(entry.bucket)))
    assert.equal(needsYou[0].bucket, 'needs-input')
    assert.deepEqual(needsYou, sorted.filter(entry => NEEDS_YOU.has(entry.bucket)))
  })

  test('bucket filter and needsYouOnly combine', () => {
    assert.deepEqual(filterRows(sorted, ['working', 'unread'], true).map(entry => entry.bucket).filter(b => b !== 'unread'), [])
  })

  test('an empty bucket filter shows nothing', () => {
    assert.deepEqual(filterRows(sorted, [], false), [])
  })
})

describe('agent main chats (Bot Chat)', () => {
  test('a hidden chat titled exactly "Bot Chat" is listed; other hidden chats are not', () => {
    const rows = [
      row({ id: 'main', hidden: true, title: 'Bot Chat' }),
      row({ id: 'user-hidden', hidden: true, title: 'Old notes' }),
      row({ id: 'lookalike', hidden: true, title: 'Bot Chat 2' })
    ]
    assert.deepEqual(listableRows(rows).map(r => r.id), ['main'])
    assert.equal(isMainChat(rows[0]), true)
    assert.equal(isMainChat(rows[1]), false)
    assert.equal(isMainChat(row({ title: 'Bot Chat', hidden: false })), true)
  })

  test('an empty main chat is still hidden like any empty draft', () => {
    assert.deepEqual(listableRows([row({ id: 'main', hidden: true, title: 'Bot Chat', message_count: 0 })]), [])
  })
})
