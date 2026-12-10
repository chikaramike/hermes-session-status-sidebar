import assert from 'node:assert/strict'
import { test } from 'node:test'

import plugin from '../desktop/plugin.js'

test('default export has the catalog id and ships disabled', () => {
  assert.equal(plugin.id, 'session-status-sidebar')
  assert.equal(plugin.name, 'Session Status Sidebar')
  assert.equal(plugin.defaultEnabled, false)
  assert.equal(typeof plugin.register, 'function')
})

test('register adds nothing yet', () => {
  const calls = []
  const ctx = new Proxy({}, { get: (_target, key) => (...args) => calls.push([key, args]) })

  plugin.register(ctx)
  assert.deepEqual(calls, [])
})
