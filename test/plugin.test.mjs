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

const SESSIONS_KEY = ['session-status-sidebar', 'sessions']
const OPEN_ATLAS = { agents: { 'agent:local:atlas': { key: 'agent:local:atlas', connectionId: 'local', profile: 'atlas', backendProfile: 'atlas', route: null } }, rows: [] }

async function withOpenAtlas(fn) {
  const { host, queryClient } = await import('@hermes/plugin-sdk')
  const savedState = host.state
  const savedData = queryClient.getQueryData(SESSIONS_KEY)
  host.state = { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } }
  queryClient.setQueryData(SESSIONS_KEY, OPEN_ATLAS)

  try {
    return await fn()
  } finally {
    host.state = savedState
    queryClient.setQueryData(SESSIONS_KEY, savedData)
  }
}

test('an error event from the open gateway marks the session errored, scoped to its owner', () =>
  withOpenAtlas(() => {
    const { ctx, calls } = fakeCtx()
    const store = plugin.register(ctx)
    const listener = calls.onEvent[0].listener

    // Untagged: kept by runtime id and attributed through the live list, like core.
    listener({ type: 'error', session_id: 'rt-1' })
    assert.deepEqual([...store.errored.get()], ['rt-1'])
    listener({ type: 'message.start', session_id: 'rt-1' })
    assert.deepEqual([...store.errored.get()], [])

    // Tagged for a roster owner: qualified with it. Another source or an unknown profile: ignored.
    listener({ type: 'error', session_id: 'rt-2', connectionId: 'local', profile: 'atlas' })
    listener({ type: 'error', session_id: 'rt-3', connectionId: 'studio', profile: 'default' })
    listener({ type: 'error', session_id: 'rt-4', profile: 'nobody' })
    assert.deepEqual([...store.errored.get()], ['agent:local:atlas\nrt-2'])

    for (const dispose of calls.dispose) dispose()
  }))

test('a tagged event for another local agent is qualified with that agent', async () => {
  const { host, queryClient } = await import('@hermes/plugin-sdk')
  const savedState = host.state
  const savedData = queryClient.getQueryData(SESSIONS_KEY)
  const wren = { key: 'agent:local:wren', connectionId: 'local', profile: 'wren', backendProfile: 'wren', route: null }
  host.state = { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } }
  queryClient.setQueryData(SESSIONS_KEY, { ...OPEN_ATLAS, agents: { ...OPEN_ATLAS.agents, [wren.key]: wren } })

  try {
    const { ctx, calls } = fakeCtx()
    const store = plugin.register(ctx)
    calls.onEvent[0].listener({ type: 'error', session_id: 'rt-1', connectionId: 'local', profile: 'wren' })
    assert.deepEqual([...store.errored.get()], ['agent:local:wren\nrt-1'])
    for (const dispose of calls.dispose) dispose()
  } finally {
    host.state = savedState
    queryClient.setQueryData(SESSIONS_KEY, savedData)
  }
})

test('with no open owner, events change nothing', () => {
  const { ctx, calls } = fakeCtx()
  const store = plugin.register(ctx)
  calls.onEvent[0].listener({ type: 'error', session_id: 'rt-1' })
  assert.equal(store.errored.get().size, 0)
  for (const dispose of calls.dispose) dispose()
})

test('preferences persist through ctx.storage', () => {
  const { ctx, calls, storage } = fakeCtx()
  storage.set('prefs.v1', { mode: 'sessions', buckets: ['unread'], needsYouOnly: true })
  const store = plugin.register(ctx)

  assert.deepEqual(store.prefs.get(), { mode: 'sessions', buckets: ['unread'], needsYouOnly: true, readLocal: false })
  store.setPrefs({ mode: 'projects' })
  assert.deepEqual(storage.get('prefs.v1'), { mode: 'projects', buckets: ['unread'], needsYouOnly: true, readLocal: false })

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
    // Live status comes from the open gateway (host.request); requestProfile must never be used.
    request: async method => (method === 'session.active_list' ? { sessions: [{ id: 'rt-w', session_key: 'waiting', status: 'waiting' }] } : {}),
    requestProfile: async () => {
      throw new Error('requestProfile may wake a stopped backend')
    },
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
    assert.deepEqual(opened, [['waiting', { intent: 'in-place', profile: 'atlas', route: { connectionId: 'local', mode: 'local', profile: 'atlas', targetProfile: 'atlas' } }]])

    // The cache now holds the first answer. The command must refetch, not reuse it (review S1).
    rows = [{ id: 'idle', message_count: 3, last_active: 50, source: 'desktop' }]
    host.request = async method => (method === 'session.active_list' ? { sessions: [] } : {})
    run()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(opened.length, 1)
    assert.deepEqual(notes.map(n => n.kind), ['info'])

    for (const dispose of calls.dispose) dispose()
  } finally {
    Object.assign(host, saved)
  }
})

test('unseen chats persist, come from live edges and finished turns, and clear on focus', () => withOpenAtlas(async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const { ctx, calls, storage } = fakeCtx()
  const k = (id, profile = 'atlas') => `local\n${profile}\n${id}`
  // v2 keys are owner-scoped; bare ids (v1 shape) and non-strings are dropped.
  storage.set('unseen.v2', [k('old'), 'bare-id', 42])
  const store = plugin.register(ctx)
  assert.deepEqual([...store.unseen.get()], [k('old')])

  const live = (working, map = {}) => ({
    byRuntime: map,
    waiting: new Set(),
    working: new Set(working),
    covered: new Set(['agent:local:atlas']),
    failed: new Map()
  })
  const map = { 'rt-a': k('a'), 'rt-b': k('b') }
  store.observeLive(live([k('a')], map), 'other')
  store.observeLive(live([], map), 'other')
  assert.deepEqual([...store.unseen.get()].sort(), [k('a'), k('old')])

  calls.onEvent[0].listener({ type: 'message.complete', session_id: 'rt-b' })
  assert.deepEqual([...store.unseen.get()].sort(), [k('a'), k('b'), k('old')])
  assert.deepEqual([...storage.get('unseen.v2')].sort(), [k('a'), k('b'), k('old')])

  // Focus with an unknown owner clears a bare id only when one owner holds it.
  host.state.focusedStoredSessionId.set('a')
  assert.deepEqual([...store.unseen.get()].sort(), [k('b'), k('old')])
  host.state.focusedStoredSessionId.set(null)

  store.observeLive(live([k('b', 'wren')], { 'rt-wb': k('b', 'wren') }), 'other')
  store.observeLive({ ...live([], {}), covered: new Set(['agent:local:wren']) }, 'other')
  assert.equal(store.unseen.get().has(k('b', 'wren')), true)
  host.state.focusedStoredSessionId.set('b')
  assert.equal(store.unseen.get().has(k('b')), true, 'ambiguous bare id clears nothing')
  assert.equal(store.unseen.get().has(k('b', 'wren')), true, 'ambiguous bare id clears nothing')
  host.state.focusedStoredSessionId.set(null)
  // With the scoped key, only that owner's chat clears.
  store.clearSeen(k('b', 'wren'), 'b')
  assert.equal(store.unseen.get().has(k('b', 'wren')), false)
  assert.equal(store.unseen.get().has(k('b')), true)

  // A completion tagged for another source never marks the open owner's chat (review R2).
  store.observeLive(live([k('c')], { 'rt-c': k('c') }), 'other')
  calls.onEvent[0].listener({ type: 'message.complete', session_id: 'rt-c', connectionId: 'studio', profile: 'default' })
  assert.equal(store.unseen.get().has(k('c')), false)

  // Reconciling against backend read watermarks drops read chats and persists the change.
  store.reconcileRead([
    { id: 'b', profile: 'atlas', connection_id: 'local', last_active: 100, last_read_at: 120, unread: false },
    { id: 'old', profile: 'atlas', connection_id: 'local', last_active: 100, last_read_at: null, unread: false }
  ])
  assert.deepEqual([...store.unseen.get()], [k('old')])
  assert.deepEqual(storage.get('unseen.v2'), [k('old')])

  // Clear all locally tracked unseen marks persists an empty list.
  store.clearAllSeen()
  assert.equal(store.unseen.get().size, 0)
  assert.deepEqual(storage.get('unseen.v2'), [])

  for (const dispose of calls.dispose) dispose()
}))

test('clearAllSeen and clearSeen prevent a pending idle poll from restoring marks, and stale reads never erase newer completions', () =>
  withOpenAtlas(async () => {
    const { ctx, calls } = fakeCtx()
    const k = (id, profile = 'atlas') => `local\n${profile}\n${id}`
    const live = (working, map = {}) => ({
      byRuntime: map,
      waiting: new Set(),
      working: new Set(working),
      covered: new Set(['agent:local:atlas']),
      failed: new Map()
    })
    const store = plugin.register(ctx)
    const map2 = { 'rt-a': k('a'), 'rt-b': k('b') }

    // message.complete -> clearAllSeen -> idle poll must not restore the cleared mark,
    // while keeping other still-working chats and future turns tracked.
    store.observeLive(live([k('a'), k('b')], map2), 'other')
    calls.onEvent[0].listener({ type: 'message.complete', session_id: 'rt-a' })
    assert.deepEqual([...store.unseen.get()], [k('a')])
    store.clearAllSeen()
    assert.equal(store.unseen.get().size, 0)
    // Next poll: 'a' is now idle and 'b' is still working -> 'a' must NOT reappear.
    store.observeLive(live([k('b')], map2), 'other')
    assert.equal(store.unseen.get().size, 0)
    // Next poll: 'b' finishes -> 'b' becomes unseen.
    store.observeLive(live([], map2), 'other')
    assert.deepEqual([...store.unseen.get()], [k('b')])
    // Later turn on 'a' still tracks normally.
    store.observeLive(live([k('a')], map2), 'other')
    store.observeLive(live([], map2), 'other')
    assert.deepEqual([...store.unseen.get()].sort(), [k('a'), k('b')])

    // In-flight / stale-watermark fetches cannot erase a newer completion; only a
    // newer fetch with an advanced last_read_at watermark clears it.
    const oldRow = { id: 'a', profile: 'atlas', connection_id: 'local', last_active: 100, last_read_at: 120, unread: false }
    store.clearAllSeen()
    store.observeLive(live([k('a')], map2), 'other')
    const preCompletionFetch = store.beginFetch()
    store.markFinished('rt-a', 'other', 'agent:local:atlas', [oldRow])
    assert.deepEqual([...store.unseen.get()], [k('a')])
    // Stale fetch from before completion with newer watermark still cannot clear it.
    const newerReadRow = { id: 'a', profile: 'atlas', connection_id: 'local', last_active: 150, last_read_at: 160, unread: false }
    store.reconcileRead([newerReadRow], preCompletionFetch)
    assert.deepEqual([...store.unseen.get()], [k('a')])
    // Newer fetch whose last_read_at did not advance past baseline (120) cannot clear it.
    const sameWatermarkFetch = store.beginFetch()
    store.reconcileRead([oldRow], sameWatermarkFetch)
    assert.deepEqual([...store.unseen.get()], [k('a')])
    // Newer fetch with advanced last_read_at (160 > 120) clears it.
    const readFetch = store.beginFetch()
    store.reconcileRead([newerReadRow], readFetch)
    assert.equal(store.unseen.get().size, 0)

    for (const dispose of calls.dispose) dispose()
  }))

test('the next-chat command reconciles after live observation and even when live read fails', async () => {
  const { host, queryClient } = await import('@hermes/plugin-sdk')
  const saved = { ...host }
  const opened = []
  const notes = []
  let rows = [
    { id: 'read-on-mobile', message_count: 3, last_active: 150, last_read_at: 160, unread: false, source: 'desktop' },
    { id: 'still-unseen', message_count: 3, last_active: 80, last_read_at: null, unread: false, source: 'desktop' }
  ]
  let activeAnswer = async method => (method === 'session.active_list' ? { sessions: [] } : {})

  Object.assign(host, {
    agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }] }),
    listPersistedSessions: async () => ({ sessions: rows }),
    request: (method, params) => activeAnswer(method, params),
    state: { ...host.state, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
    openSession: async (id, options) => opened.push([id, options]),
    notify: note => notes.push(note)
  })

  try {
    queryClient.clear()
    const { ctx, calls, storage } = fakeCtx()
    storage.set('unseen.v2', ['local\natlas\nstill-unseen'])
    const store = plugin.register(ctx)
    const run = calls.register.find(c => c.area === 'palette').data.run

    // Previous poll saw read-on-mobile working (when its cached last_read_at was 120).
    queryClient.setQueryData(SESSIONS_KEY, {
      agents: { 'agent:local:atlas': { key: 'agent:local:atlas', connectionId: 'local', profile: 'atlas', backendProfile: 'atlas', route: null } },
      rows: [{ id: 'read-on-mobile', profile: 'atlas', connection_id: 'local', message_count: 2, last_active: 100, last_read_at: 120, unread: false }]
    })
    store.observeLive(
      { byRuntime: { 'rt-m': 'local\natlas\nread-on-mobile' }, waiting: new Set(), working: new Set(['local\natlas\nread-on-mobile']), covered: new Set(['agent:local:atlas']), failed: new Map() },
      'other'
    )

    // Next-chat refreshes rows (last_read_at advanced to 160) and live (now idle).
    // Reconciling after fetchLive clears the transition mark instead of leaving it persisted.
    run()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(opened.map(([id]) => id), ['still-unseen'])
    assert.deepEqual([...store.unseen.get()], ['local\natlas\nstill-unseen'])
    assert.deepEqual(notes, [])

    // Even if live read fails, reconciliation still clears a chat now read on the backend.
    rows = [
      { id: 'read-on-mobile', message_count: 3, last_active: 150, last_read_at: 160, unread: false, source: 'desktop' },
      { id: 'still-unseen', message_count: 3, last_active: 80, last_read_at: 200, unread: false, source: 'desktop' }
    ]
    activeAnswer = async () => {
      throw new Error('live offline')
    }
    run()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(store.unseen.get().size, 0)
    assert.deepEqual(notes.map(n => n.kind), ['info'])

    for (const dispose of calls.dispose) dispose()
  } finally {
    Object.assign(host, saved)
  }
})

test('B1: openNextNeedsYou never erases a completion observed after a pre-completion list snapshot', async () => {
  const { host, queryClient } = await import('@hermes/plugin-sdk')
  const saved = { ...host }
  const opened = []
  const notes = []
  let activeCalls = 0

  Object.assign(host, {
    agents: async () => ({ agents: [{ connectionId: 'local', connectionKind: 'local', profile: 'atlas' }] }),
    listPersistedSessions: async () => ({
      sessions: [
        { id: 'mid-turn-read', message_count: 3, last_active: 120, last_read_at: 150, unread: false, source: 'desktop' },
        { id: 'brand-new', message_count: 1, last_active: 125, last_read_at: null, unread: false, source: 'desktop' }
      ]
    }),
    request: async method => {
      if (method === 'profiles.list') return { profiles: [] }
      activeCalls += 1
      // First live check (before loadSessions): still working.
      // Second live check (after loadSessions saw brand-new): now finished!
      return activeCalls === 1
        ? { sessions: [{ id: 'rt-m', session_key: 'mid-turn-read', status: 'working' }] }
        : { sessions: [] }
    },
    state: { ...host.state, gatewayProfile: { get: () => 'atlas' }, profile: { get: () => 'atlas' }, connectionId: { get: () => 'local' } },
    openSession: async (id, options) => opened.push([id, options]),
    notify: note => notes.push(note)
  })

  try {
    queryClient.clear()
    const { ctx, calls } = fakeCtx()
    const store = plugin.register(ctx)
    const run = calls.register.find(c => c.area === 'palette').data.run

    queryClient.setQueryData(SESSIONS_KEY, {
      agents: { 'agent:local:atlas': { key: 'agent:local:atlas', connectionId: 'local', profile: 'atlas', backendProfile: 'atlas', route: null } },
      rows: [{ id: 'mid-turn-read', profile: 'atlas', connection_id: 'local', message_count: 2, last_active: 80, last_read_at: 100, unread: false }]
    })
    store.observeLive(
      { byRuntime: { 'rt-m': 'local\natlas\nmid-turn-read' }, waiting: new Set(), working: new Set(['local\natlas\nmid-turn-read']), covered: new Set(['agent:local:atlas']), failed: new Map() },
      'other'
    )

    run()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual([...store.unseen.get()], ['local\natlas\nmid-turn-read'])
    assert.deepEqual(opened.map(([id]) => id), ['mid-turn-read'])
    assert.deepEqual(notes, [])

    for (const dispose of calls.dispose) dispose()
  } finally {
    Object.assign(host, saved)
  }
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

test('openOwnerFor keeps the socket owner from gatewayProfile when focus moves to a remote-only profile', async () => {
  const { host, queryClient } = await import('@hermes/plugin-sdk')
  const savedState = host.state
  const savedData = queryClient.getQueryData(SESSIONS_KEY)
  host.state = {
    ...host.state,
    connectionId: { get: () => 'local' },
    gatewayProfile: { get: () => 'atlas' },
    profile: { get: () => 'remote-only' }
  }
  queryClient.setQueryData(SESSIONS_KEY, OPEN_ATLAS)

  try {
    const { ctx, calls } = fakeCtx()
    const store = plugin.register(ctx)
    calls.onEvent[0].listener({ type: 'error', session_id: 'rt-open', connectionId: 'local', profile: 'atlas' })
    assert.deepEqual([...store.errored.get()], ['agent:local:atlas\nrt-open'])
    for (const dispose of calls.dispose) dispose()
  } finally {
    host.state = savedState
    queryClient.setQueryData(SESSIONS_KEY, savedData)
  }
})
