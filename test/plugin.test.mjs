import assert from 'node:assert/strict'
import { test } from 'node:test'

import plugin from '../desktop/plugin.js'

function fakeCtx() {
  const calls = { register: [], onEvent: [], i18n: [], dispose: [] }
  const storage = new Map()

  return {
    calls,
    storage,
    ctx: {
      register: contribution => {
        calls.register.push(contribution)
        return () => undefined
      },
      onEvent: (type, listener) => {
        calls.onEvent.push({ type, listener })
        return () => undefined
      },
      onDispose: fn => calls.dispose.push(fn),
      setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      },
      storage: {
        get: (key, fallback) => (storage.has(key) ? storage.get(key) : fallback),
        set: (key, value) => storage.set(key, value),
        remove: key => storage.delete(key)
      },
      i18n: {
        register: bundles => calls.i18n.push(bundles),
        t: key => key
      }
    }
  }
}

test('default export has the catalog id and ships disabled', () => {
  assert.equal(plugin.id, 'session-status-sidebar')
  assert.equal(plugin.name, 'Session Status Sidebar')
  assert.equal(plugin.defaultEnabled, false)
  assert.equal(typeof plugin.register, 'function')
})

test('register adds one right-sidebar pane, one event listener and English strings', () => {
  const { ctx, calls } = fakeCtx()
  plugin.register(ctx)

  const panes = calls.register.filter(c => c.area === 'panes')
  assert.equal(panes.length, 1)
  assert.equal(panes[0].id, 'panel')
  assert.equal(panes[0].data.placement, 'right')
  assert.equal(panes[0].data.dock, undefined)
  assert.equal(typeof panes[0].render, 'function')

  assert.deepEqual(calls.onEvent.map(c => c.type), ['*'])
  assert.ok(calls.i18n.length >= 1)
  assert.equal(typeof calls.i18n[0].en.title, 'string')

  for (const dispose of calls.dispose) dispose()
})

test('an error event marks the session as errored in plugin state', () => {
  const { ctx, calls } = fakeCtx()
  const store = plugin.register(ctx)
  const listener = calls.onEvent[0].listener

  listener({ type: 'error', session_id: 'rt-1' })
  assert.deepEqual([...store.errored.get()], ['rt-1'])
  listener({ type: 'message.start', session_id: 'rt-1' })
  assert.deepEqual([...store.errored.get()], [])

  for (const dispose of calls.dispose) dispose()
})

test('preferences persist through ctx.storage', () => {
  const { ctx, calls, storage } = fakeCtx()
  storage.set('prefs.v1', { mode: 'sessions', buckets: ['unread'], needsYouOnly: true })
  const store = plugin.register(ctx)

  assert.deepEqual(store.prefs.get(), { mode: 'sessions', buckets: ['unread'], needsYouOnly: true })
  store.setPrefs({ mode: 'projects' })
  assert.deepEqual(storage.get('prefs.v1'), { mode: 'projects', buckets: ['unread'], needsYouOnly: true })

  store.toggleCollapsed('agent:local:atlas')
  assert.deepEqual(storage.get('collapsed.v1'), { 'agent:local:atlas': true })
  store.toggleCollapsed('agent:local:atlas')
  assert.deepEqual(storage.get('collapsed.v1'), {})

  for (const dispose of calls.dispose) dispose()
})
