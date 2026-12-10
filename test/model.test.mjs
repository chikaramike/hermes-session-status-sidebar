import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { RANK, STATUS_ORDER, statusBucket } from '../desktop/plugin.js'

const live = (over = {}) => ({
  needsInput: new Set(),
  errored: new Set(),
  busy: new Set(),
  ...over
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
    assert.deepEqual(STATUS_ORDER, ['needs-input', 'errored', 'unread', 'working', 'draft', 'idle'])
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

  test('unread beats working', () => {
    assert.equal(statusBucket(row({ unread: true }), live({ busy: new Set(['s1']) })), 'unread')
    assert.equal(statusBucket(row({ unread: true, is_active: true }), live()), 'unread')
  })

  test('working from the live busy set or the row flag', () => {
    assert.equal(statusBucket(row(), live({ busy: new Set(['s1']) })), 'working')
    assert.equal(statusBucket(row({ is_active: true }), live()), 'working')
  })

  test('draft when there are no messages, otherwise idle', () => {
    assert.equal(statusBucket(row({ message_count: 0 }), live()), 'draft')
    assert.equal(statusBucket(row({ message_count: undefined }), live()), 'draft')
    assert.equal(statusBucket(row(), live()), 'idle')
  })

  test('missing live sets are treated as empty', () => {
    assert.equal(statusBucket(row(), {}), 'idle')
    assert.equal(statusBucket(row(), undefined), 'idle')
  })
})
