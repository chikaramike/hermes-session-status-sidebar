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
  assert.deepEqual(panes[0].data.dock, { pane: 'portal-overview', pos: 'center' })
  assert.equal(panes[0].data.collapsible, true)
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

test('register adds the next-chat palette command and an unbound keybind action', () => {
  const { ctx, calls } = fakeCtx()
  plugin.register(ctx)

  const palette = calls.register.filter(c => c.area === 'palette')
  const keybinds = calls.register.filter(c => c.area === 'keybinds')
  assert.equal(palette.length, 1)
  assert.equal(keybinds.length, 1)
  assert.equal(typeof palette[0].data.run, 'function')
  assert.equal(palette[0].data.action, keybinds[0].data.id)
  assert.deepEqual(keybinds[0].data.defaults, [])
  assert.equal(typeof keybinds[0].data.run, 'function')

  for (const dispose of calls.dispose) dispose()
})

test('the next-chat command opens the most urgent chat, or says nothing needs you', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const saved = { ...host }
  const opened = []
  const notes = []
  let rows = [
    { id: 'idle', message_count: 3, last_active: 50, source: 'desktop' },
    { id: 'unread', unread: true, message_count: 3, last_active: 10, source: 'desktop' },
    { id: 'waiting', message_count: 3, last_active: 5, source: 'desktop' }
  ]

  Object.assign(host, {
    agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }] }),
    listPersistedSessions: async () => ({ sessions: rows }),
    requestProfile: async (_profile, method) => (method === 'session.active_list' ? { sessions: [{ id: 'rt-w', session_key: 'waiting', status: 'waiting' }] } : {}),
    state: { ...host.state, profile: { get: () => 'atlas' } },
    openSession: async (id, options) => opened.push([id, options]),
    notify: note => notes.push(note)
  })

  try {
    const { ctx, calls } = fakeCtx()
    plugin.register(ctx)
    const run = calls.register.find(c => c.area === 'palette').data.run

    run()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(opened, [['waiting', { intent: 'in-place', profile: 'atlas' }]])

    rows = [{ id: 'idle', message_count: 3, last_active: 50, source: 'desktop' }]
    host.requestProfile = async () => ({ sessions: [] })
    run()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(opened.length, 1)
    assert.deepEqual(notes.map(n => n.kind), ['info'])

    for (const dispose of calls.dispose) dispose()
  } finally {
    Object.assign(host, saved)
  }
})

test('unseen chats persist, come from live edges and finished turns, and clear on focus', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const { ctx, calls, storage } = fakeCtx()
  storage.set('unseen.v1', ['old', 42])
  const store = plugin.register(ctx)
  assert.deepEqual([...store.unseen.get()], ['old'])

  const live = (working, map = {}) => ({ byRuntime: map, waiting: new Set(), working: new Set(working) })
  store.observeLive(live(['a'], { 'rt-a': 'a', 'rt-b': 'b' }), 'other')
  store.observeLive(live([], { 'rt-a': 'a', 'rt-b': 'b' }), 'other')
  assert.deepEqual([...store.unseen.get()].sort(), ['a', 'old'])

  calls.onEvent[0].listener({ type: 'message.complete', session_id: 'rt-b' })
  assert.deepEqual([...store.unseen.get()].sort(), ['a', 'b', 'old'])
  assert.deepEqual([...storage.get('unseen.v1')].sort(), ['a', 'b', 'old'])

  host.state.focusedStoredSessionId.set('a')
  assert.deepEqual([...store.unseen.get()].sort(), ['b', 'old'])
  host.state.focusedStoredSessionId.set(null)

  for (const dispose of calls.dispose) dispose()
})

test('the pane tab shows an inbox icon like core tabs', async () => {
  const { Codicon } = await import('@hermes/plugin-sdk')
  const { ctx, calls } = fakeCtx()
  plugin.register(ctx)
  const pane = calls.register.find(c => c.area === 'panes')
  assert.equal(typeof pane.data.tabLead, 'function')
  const lead = pane.data.tabLead()
  assert.equal(lead.type, Codicon)
  assert.equal(lead.props.name, 'inbox')
  for (const dispose of calls.dispose) dispose()
})
