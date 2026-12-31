// Walks the panel's element tree with the stub SDK, calling every plugin
// component. This catches identifiers used but not imported, missing
// translation keys and crashes in each state. It does not check layout.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, describe, test } from 'node:test'

import plugin, { buildLive, buildView, collectSessions, formatModelName, idleAge, openOptions, sortRows } from '../desktop/plugin.js'

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/sessions.json', import.meta.url), 'utf8'))
const LISTED = FIXTURE.filter(r => r.message_count !== 0)
const OWNERS = {
  'agent:local:atlas': { key: 'agent:local:atlas', label: 'Atlas', connectionId: 'local', connectionLabel: 'This device', route: null, backendProfile: 'atlas' },
  'agent:studio-laptop:wren': {
    key: 'agent:studio-laptop:wren',
    label: 'Wren',
    connectionId: 'studio-laptop',
    connectionLabel: 'Studio laptop',
    route: { connectionId: 'studio-laptop', mode: 'remote', profile: 'wren', targetProfile: 'wren' },
    backendProfile: 'wren'
  }
}

function setup(initialStorage = {}) {
  const calls = { register: [], dispose: [] }
  const storage = new Map(Object.entries(initialStorage))
  const ctx = {
    register: c => (calls.register.push(c), () => undefined),
    onEvent: () => () => undefined,
    onDispose: fn => calls.dispose.push(fn),
    setTimeout: () => () => undefined,
    storage: { get: (k, f) => (storage.has(k) ? storage.get(k) : f), set: (k, v) => storage.set(k, v), remove: k => storage.delete(k) },
    i18n: { register: () => undefined, t: k => k }
  }
  const store = plugin.register(ctx)
  const pane = calls.register.find(c => c.area === 'panes')

  return { store, pane, storage, dispose: () => calls.dispose.forEach(fn => fn()) }
}

/** Find the first rendered element matching a stub component name. */
function findComponent(node, name) {
  if (node == null || typeof node !== 'object') {
    return null
  }

  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findComponent(child, name)
      if (found) return found
    }
    return null
  }

  const { type, props = {} } = node

  if (typeof type === 'function' && type.name === name) {
    return node
  }

  if (typeof type === 'function' && /^[A-Z]/.test(type.name) && !type.name.startsWith('Stub')) {
    const rendered = type(props)
    if (rendered !== null) {
      return findComponent(rendered, name)
    }
  }

  return findComponent(props.children, name)
}

/** Render to a flat list of text and element names; throws on any component error. */
function walk(node, out = []) {
  if (node == null || node === false || node === true) {
    return out
  }

  if (Array.isArray(node)) {
    node.forEach(child => walk(child, out))
    return out
  }

  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }

  const { type, props = {} } = node

  if (typeof type === 'function' && /^[A-Z]/.test(type.name) && !type.name.startsWith('Stub')) {
    const rendered = type(props)

    if (rendered === null) {
      out.push(`<${type.name}>`)
      walk(props.children, out)
      for (const [key, value] of Object.entries(props)) {
        if (key !== 'children' && value && typeof value === 'object' && 'type' in value) walk(value, out)
      }
    } else {
      walk(rendered, out)
    }

    return out
  }

  if (props.className === "sss-dot") {
    out.push(`dot:${props["data-bucket"]}`)
  }

  walk(props.children, out)
  return out
}

function queryState({ sessions, live = { data: undefined, isError: false }, projects = { data: {} } }) {
  globalThis.__sssUseQuery = options => {
    const kind = options.queryKey[1]
    const state = kind === 'sessions' ? sessions : kind === 'live' ? live : projects

    return { isPending: false, isError: false, refetch: () => undefined, ...state }
  }
}

afterEach(() => {
  delete globalThis.__sssUseQuery
})

describe('panel render', () => {
  test('loading state', () => {
    const { pane, dispose } = setup()
    const text = walk(pane.render())
    assert.ok(text.includes('loading'))
    assert.ok(text.includes('<SegmentedControl>'))
    dispose()
  })

  test('tab order is Sessions, Pinned, Projects, Agents with Sessions selected by default and saved prefs preserved', () => {
    const fresh = setup()
    const control = findComponent(fresh.pane.render(), 'SegmentedControl')
    assert.ok(control)
    assert.deepEqual(control.props.options.map(o => o.id), ['sessions', 'pinned', 'projects', 'agents'])
    assert.deepEqual(
      control.props.options.map(o => ({ className: o.label.props.className, title: o.label.props.title, text: o.label.props.children })),
      ['sessions', 'pinned', 'projects', 'agents'].map(mode => ({
        className: 'sss-tab-label',
        title: `group.${mode}`,
        text: `group.${mode}`
      }))
    )
    assert.equal(control.props.value, 'sessions')
    fresh.dispose()

    const saved = setup({ 'prefs.v1': { mode: 'agents', buckets: null, needsYouOnly: false, readLocal: false } })
    const savedControl = findComponent(saved.pane.render(), 'SegmentedControl')
    assert.deepEqual(savedControl.props.options.map(o => o.id), ['sessions', 'pinned', 'projects', 'agents'])
    assert.equal(savedControl.props.value, 'agents')
    saved.dispose()

    const savedPinned = setup({ 'prefs.v1': { mode: 'pinned', buckets: null, needsYouOnly: false, readLocal: false } })
    const pinnedControl = findComponent(savedPinned.pane.render(), 'SegmentedControl')
    assert.equal(pinnedControl.props.value, 'pinned')
    savedPinned.dispose()
  })

  test('error state offers a retry', () => {
    const { pane, dispose } = setup()
    queryState({ sessions: { isError: true } })
    const text = walk(pane.render())
    assert.ok(text.includes('loadError'))
    assert.ok(text.includes('retry'))
    dispose()
  })

  test('empty and filtered-empty states', () => {
    const { pane, store, dispose } = setup()
    queryState({ sessions: { data: { rows: [], agents: {}, unavailable: [] } } })
    assert.ok(walk(pane.render()).includes('empty'))

    queryState({ sessions: { data: { rows: FIXTURE, agents: OWNERS, unavailable: [] } } })
    store.setPrefs({ buckets: [] })
    assert.ok(walk(pane.render()).includes('emptyFiltered'))
    dispose()
  })

  test('every mode renders rows, group headers, status labels and notes', () => {
    const { pane, store, dispose } = setup()
    queryState({
      sessions: { data: { rows: FIXTURE, agents: OWNERS, unavailable: [{ connectionId: 'cloud', label: 'Old cloud box', reason: 'asleep' }] } },
      live: { data: undefined, isError: true },
      projects: { data: { 'garden-app': 'Garden app' } }
    })

    for (const mode of ['agents', 'sessions', 'projects']) {
      store.setPrefs({ mode })
      const text = walk(pane.render())
      const rows = text.filter(item => item === '<RowButton>').length
      assert.equal(rows, LISTED.length, `${mode}: one row per listed chat`)
      assert.ok(text.includes('unavailable.asleep'), `${mode}: asleep note`)
      assert.ok(text.includes('liveUnavailable'), `${mode}: live note`)
      assert.ok(!text.some(item => /undefined/.test(item)), `${mode}: no undefined text`)
      assert.equal(text.includes('<DisclosureCaret>'), mode !== 'sessions', `${mode}: group headers`)
    }

    store.toggleCollapsed('messaging')
    store.setPrefs({ mode: 'agents' })
    const collapsedRows = walk(pane.render()).filter(item => item === '<RowButton>').length
    assert.equal(collapsedRows, LISTED.length - LISTED.filter(r => ['telegram', 'discord'].includes(r.source)).length)
    dispose()
  })

  test('Pinned tab shows only pinned chats sorted by status with model in subtitle and distinct empty states', () => {
    const { pane, store, dispose } = setup()
    const rows = [
      { id: 'pin-idle', title: 'Pinned idle', pinned: true, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', model: 'anthropic/claude-sonnet-4-6', project_id: 'garden-app', last_active: 300 },
      { id: 'plain-wait', title: 'Unpinned waiting', pinned: false, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', model: 'openai/gpt-5.4', last_active: 400 },
      { id: 'pin-unread', title: 'Pinned unread', pinned: true, unread: true, message_count: 3, profile: 'wren', connection_id: 'harbor', source: 'desktop', model: 'google/gemini-4-neon', last_active: 200 }
    ]
    const live = {
      byRuntime: {},
      waiting: new Set(['local\natlas\nplain-wait']),
      working: new Set(),
      covered: new Set(['agent:local:atlas', 'agent:harbor:wren']),
      failed: new Map(),
      ambiguous: new Set()
    }

    // No pinned chats (including archived-pinned, which listableRows excludes) -> dedicated emptyPinned message.
    queryState({
      sessions: {
        data: {
          rows: [rows[1], { ...rows[0], id: 'pin-archived', archived: true }],
          agents: OWNERS,
          unavailable: []
        }
      },
      live: { data: live }
    })
    store.setPrefs({ mode: 'pinned' })
    const noPins = walk(pane.render())
    assert.ok(noPins.includes('emptyPinned'))
    assert.ok(!noPins.includes('emptyFiltered'))
    assert.ok(!noPins.includes('emptyPinnedFiltered'))

    // With pinned chats -> flat list sorted by status (Unread before Idle), model + agent + project in subtitle, pin icons kept inside Pinned tab too.
    queryState({
      sessions: { data: { rows, agents: OWNERS, unavailable: [] } },
      live: { data: live },
      projects: { data: { 'garden-app': 'Garden app' } }
    })
    const pinnedNodes = []
    const collectRows = node => {
      if (Array.isArray(node)) return node.forEach(collectRows)
      if (node == null || typeof node !== 'object') return
      if (node.type?.name === 'RowButton') {
        pinnedNodes.push(node)
        return
      }
      if (typeof node.type === 'function') collectRows(node.type(node.props))
      collectRows(node.props?.children)
    }
    collectRows(pane.render())
    assert.deepEqual(pinnedNodes.map(n => n.props.title), ['Pinned unread', 'Pinned idle'])
    assert.ok(!walk(pane.render()).includes('<DisclosureCaret>'), 'Pinned tab is flat')
    const metaTexts = pinnedNodes.map(n => walk(n).join(''))
    assert.ok(metaTexts[0].includes('Gemini 4 Neon'), 'Pinned tab shows model in subtitle')
    assert.ok(metaTexts[1].includes('Claude Sonnet 4.6') && metaTexts[1].includes('Garden app'))

    // Pin icons are also shown inside the Pinned tab.
    const countPinIcons = root => {
      let count = 0
      const scan = node => {
        if (Array.isArray(node)) return node.forEach(scan)
        if (node == null || typeof node !== 'object') return
        if (node.type?.name === 'Codicon' && node.props?.name === 'pinned') count += 1
        if (typeof node.type === 'function') scan(node.type(node.props))
        scan(node.props?.children)
      }
      scan(root)
      return count
    }
    assert.equal(countPinIcons(pane.render()), 2, 'Pinned tab keeps pin icons on pinned rows')

    // Filtering out all pinned chats shows emptyPinnedFiltered (not emptyFiltered or emptyPinned).
    store.setPrefs({ buckets: ['needs-input'] })
    const filteredPins = walk(pane.render())
    assert.ok(filteredPins.includes('emptyPinnedFiltered'))
    assert.ok(!filteredPins.includes('emptyFiltered'))
    assert.ok(!filteredPins.includes('emptyPinned'))

    // Global Needs you badge stays 1 for an unpinned waiting chat; clicking it on Pinned
    // when only an idle pinned chat exists toggles needsYouOnly and shows emptyPinnedFiltered.
    queryState({
      sessions: { data: { rows: [rows[0], rows[1]], agents: OWNERS, unavailable: [] } },
      live: { data: live }
    })
    store.setPrefs({ buckets: null, needsYouOnly: false })
    const beforeClick = findComponent(pane.render(), 'Badge')
    assert.ok(beforeClick)
    assert.equal(beforeClick.props.children.props.children, '1', 'Needs you badge remains global')
    beforeClick.props.children.props.onClick()
    const needsYouWalk = walk(pane.render())
    assert.ok(needsYouWalk.includes('emptyPinnedFiltered'))
    assert.ok(!needsYouWalk.includes('emptyFiltered'))

    // On all four tabs (Sessions, Pinned, Projects, Agents), pinned rows render the accessible 11px pin wrapper
    // right after the title and unpinned rows do not.
    queryState({
      sessions: { data: { rows, agents: OWNERS, unavailable: [] } },
      live: { data: live },
      projects: { data: { 'garden-app': 'Garden app' } }
    })
    store.setPrefs({ buckets: null, needsYouOnly: false })
    for (const mode of ['sessions', 'pinned', 'projects', 'agents']) {
      store.setPrefs({ mode })
      const byTitle = {}
      const scanRows = node => {
        if (Array.isArray(node)) return node.forEach(scanRows)
        if (node == null || typeof node !== 'object') return
        if (node.type?.name === 'RowButton') {
          const titleLine = node.props.children[1].props.children[0]
          const children = (titleLine.props.children || []).filter(Boolean)
          byTitle[node.props.title] = children
          return
        }
        if (typeof node.type === 'function') scanRows(node.type(node.props))
        scanRows(node.props?.children)
      }
      scanRows(pane.render())

      for (const pinnedTitle of ['Pinned unread', 'Pinned idle']) {
        const line = byTitle[pinnedTitle]
        assert.equal(line.length, 2, `${mode} ${pinnedTitle}: title + pin icon`)
        assert.equal(line[0].props.className, 'sss-row-title')
        assert.equal(line[1].type, 'span')
        assert.equal(line[1].props.className, 'sss-pin')
        assert.equal(line[1].props.role, 'img')
        assert.equal(line[1].props['aria-label'], 'pinned')
        assert.equal(line[1].props.title, 'pinned')
        const icon = line[1].props.children
        assert.equal(icon.type?.name, 'Codicon')
        assert.equal(icon.props.name, 'pinned')
        assert.equal(icon.props.size, '0.6875rem')
      }
      if (mode !== 'pinned') {
        assert.equal(byTitle['Unpinned waiting'].length, 1, `${mode}: unpinned row has no pin icon`)
      }
    }

    dispose()
  })

  test('instant search narrows rows as you type, keeps group headers non-toggling, guards IME Escape, and distinguishes combined empty states', () => {
    const { pane, store, storage, dispose } = setup()
    const rows = [
      { id: 's1', title: 'Deploy staging', pinned: true, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', model: 'anthropic/claude-sonnet-4-6', project_id: 'p_7f3a9c21', last_active: 300 },
      { id: 's2', title: 'Weekly metrics', pinned: false, message_count: 3, profile: 'wren', connection_id: 'harbor', source: 'desktop', model: 'google/gemini-4-neon', project_id: 'p_99aa11bb', last_active: 200 }
    ]
    const live = {
      byRuntime: {},
      waiting: new Set(['harbor\nwren\ns2']),
      working: new Set(),
      covered: new Set(['agent:local:atlas', 'agent:harbor:wren']),
      failed: new Map(),
      ambiguous: new Set()
    }
    queryState({
      sessions: { data: { rows, agents: OWNERS, unavailable: [] } },
      live: { data: live },
      projects: { data: { p_7f3a9c21: 'Orbit API', p_99aa11bb: 'Analytics' } }
    })

    const rowTitles = root => {
      const titles = []
      const scan = node => {
        if (Array.isArray(node)) return node.forEach(scan)
        if (node == null || typeof node !== 'object') return
        if (node.type?.name === 'RowButton') {
          titles.push(node.props.title)
          return
        }
        if (typeof node.type === 'function') scan(node.type(node.props))
        scan(node.props?.children)
      }
      scan(root)
      return titles
    }

    const groupHeaders = root => {
      const headers = []
      const scan = node => {
        if (Array.isArray(node)) return node.forEach(scan)
        if (node == null || typeof node !== 'object') return
        if (typeof node.props?.className === 'string' && node.props.className.includes('sss-group-header')) {
          headers.push(node)
          return
        }
        if (typeof node.type === 'function') scan(node.type(node.props))
        scan(node.props?.children)
      }
      scan(root)
      return headers
    }

    const field = findComponent(pane.render(), 'SearchField')
    assert.ok(field)
    assert.equal(field.props.variant, 'underline')
    assert.equal(field.props.escapeClears, true)
    assert.equal(field.props.placeholder, 'search.placeholder')
    assert.equal(field.props['aria-label'], 'search.label')
    assert.equal(field.props.containerClassName, 'sss-search')

    // IME Escape guard prevents SearchField from clearing during composition, but lets normal Escape pass through.
    let prevented = false
    field.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: true }, preventDefault: () => (prevented = true) })
    assert.equal(prevented, true, 'Escape during IME composition calls preventDefault')
    prevented = false
    field.props.onKeyDown({ key: 'Escape', keyCode: 229, preventDefault: () => (prevented = true) })
    assert.equal(prevented, true, 'Escape with IME keyCode 229 calls preventDefault')
    prevented = false
    field.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault: () => (prevented = true) })
    assert.equal(prevented, false, 'plain Escape is not prevented so SearchField clears')

    // Typing narrows immediately without writing to persisted storage (real Map snapshot), while Needs you badge stays global + warn tone.
    const storageBefore = JSON.stringify([...storage])
    field.props.onChange('deploy')
    const afterType = pane.render()
    assert.deepEqual(rowTitles(afterType), ['Deploy staging'])
    assert.equal(findComponent(afterType, 'SearchField').props.containerClassName, 'sss-search sss-search-active')
    const badge = findComponent(afterType, 'Badge')
    assert.equal(badge.props.variant, 'warn', 'urgent amber tone stays global while searching')
    assert.equal(badge.props.children.props.children, '1', 'Needs you badge stays global while searching')
    assert.equal(JSON.stringify([...storage]), storageBefore, 'search query is ephemeral and not persisted')

    // Group headers during search are static (no button, no onClick, no caret) so clicking never mutates collapsed.v1.
    store.setPrefs({ mode: 'agents' })
    store.toggleCollapsed('agent:local:atlas')
    const storageCollapsed = JSON.stringify([...storage])
    const searchingAgents = pane.render()
    assert.deepEqual(rowTitles(searchingAgents), ['Deploy staging'], 'collapsed group expands for search matches')
    const headers = groupHeaders(searchingAgents)
    assert.equal(headers.length, 1)
    assert.equal(headers[0].type, 'div', 'group header is non-interactive div during search')
    assert.equal(headers[0].props.onClick, undefined, 'group header has no onClick during search')
    assert.ok(!walk(searchingAgents).includes('<DisclosureCaret>'), 'caret hidden during search')
    assert.equal(JSON.stringify([...storage]), storageCollapsed)

    field.props.onChange('')
    assert.deepEqual(rowTitles(pane.render()), ['Weekly metrics'], 'clearing search restores saved collapsed state')

    // Dedicated empty states: search-only vs search+filter for Sessions and Pinned.
    store.setPrefs({ mode: 'sessions', needsYouOnly: false, buckets: null })
    field.props.onChange('nonexistent-xyz')
    assert.ok(walk(pane.render()).includes('emptySearch'))
    assert.ok(!walk(pane.render()).includes('emptySearchFiltered'))

    // Matches search ('deploy') when unfiltered, but hidden when Needs you only OR a status bucket filter is active -> emptySearchFiltered.
    field.props.onChange('deploy')
    store.setPrefs({ needsYouOnly: true })
    assert.ok(walk(pane.render()).includes('emptySearchFiltered'))
    assert.ok(!walk(pane.render()).includes('emptySearch'))

    store.setPrefs({ needsYouOnly: false, buckets: ['needs-input'] })
    assert.ok(walk(pane.render()).includes('emptySearchFiltered'))
    assert.ok(!walk(pane.render()).includes('emptySearch'))

    store.setPrefs({ mode: 'pinned', needsYouOnly: false, buckets: ['needs-input'] })
    assert.ok(walk(pane.render()).includes('emptyPinnedSearchFiltered'))
    assert.ok(!walk(pane.render()).includes('emptyPinnedSearch'))

    store.setPrefs({ mode: 'pinned', needsYouOnly: true, buckets: null })
    assert.ok(walk(pane.render()).includes('emptyPinnedSearchFiltered'))
    assert.ok(!walk(pane.render()).includes('emptyPinnedSearch'))

    store.setPrefs({ needsYouOnly: false, buckets: null })
    field.props.onChange('nonexistent-xyz')
    assert.ok(walk(pane.render()).includes('emptyPinnedSearch'))
    assert.ok(!walk(pane.render()).includes('emptyPinnedSearchFiltered'))
    assert.ok(!walk(pane.render()).includes('emptyPinned'))

    dispose()
  })
})

describe('buildView and openOptions', () => {
  test('buildView counts what needs you before filtering', () => {
    // No live coverage: chats with messages are Status unavailable, never Idle.
    const live = buildLive(undefined, new Set(['fixture-02']), {})
    const view = buildView(FIXTURE, live, { mode: 'sessions', buckets: ['unknown'], needsYouOnly: false })
    const needsYou = sortRows(LISTED, live).filter(e => ['needs-input', 'errored', 'unread'].includes(e.bucket)).length
    assert.equal(view.needsYou, needsYou)
    assert.ok(view.groups[0].entries.length > 0)
    assert.ok(view.groups[0].entries.every(e => e.bucket === 'unknown'))
    assert.equal(view.sorted.filter(e => e.bucket === 'idle').length, 0)
  })

  test('openOptions: in place by default, tab with Cmd or Ctrl, route for remote agents', () => {
    const row = { id: 's', profile: 'wren', backend_profile: 'default' }
    assert.deepEqual(openOptions(row, OWNERS['agent:local:atlas'], {}), { intent: 'in-place', profile: 'default' })
    assert.equal(openOptions(row, null, { metaKey: true }).intent, 'tab')
    assert.equal(openOptions(row, null, { ctrlKey: true }).intent, 'tab')
    assert.deepEqual(openOptions(row, OWNERS['agent:studio-laptop:wren'], undefined).route, OWNERS['agent:studio-laptop:wren'].route)
  })
})

describe('status filter menu', () => {
  test('shows a color dot for each status, in status order', () => {
    const { pane, dispose } = setup()
    const dots = walk(pane.render()).filter(item => item.startsWith('dot:'))
    assert.deepEqual(dots, ['dot:needs-input', 'dot:errored', 'dot:unread', 'dot:working', 'dot:draft', 'dot:idle', 'dot:unknown'])
    dispose()
  })
})

describe('main chat rows', () => {
  test('a main chat shows the agent name, not "Bot Chat"', () => {
    const { pane, dispose } = setup()
    queryState({
      sessions: {
        data: {
          rows: [{ id: 'm', title: 'Bot Chat', hidden: true, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 }],
          agents: OWNERS,
          unavailable: []
        }
      }
    })
    const text = walk(pane.render())
    assert.ok(text.includes('mainChat'))
    assert.ok(!text.includes('Bot Chat'))
    dispose()
  })
})

describe('row lead', () => {
  test("a chat the plugin saw working spins; every other row's dot shows the plugin's own status", () => {
    const { pane, dispose } = setup()
    const chat = (id, n = 3) => ({ id, title: id, message_count: n, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 })
    queryState({
      sessions: { data: { rows: [chat('busy'), chat('quiet'), chat('draft', 0)], agents: OWNERS, unavailable: [] } },
      live: {
        data: {
          byRuntime: {},
          waiting: new Set(),
          working: new Set(['local\natlas\nbusy']),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      }
    })
    const text = walk(pane.render())
    const rowStart = text.indexOf('<RowButton>')
    // The walker visits a lone element child twice (as children and as a prop), so collapse repeats.
    const leads = text
      .slice(rowStart)
      .filter(item => item === '<GlyphSpinner>' || item.startsWith('dot:') || item === '<RowButton>')
      .filter((item, index, all) => item !== '<RowButton>' && item !== all[index - 1])
    assert.equal(text.filter(item => item === '<RowButton>').length, 2)
    assert.deepEqual(leads, ['<GlyphSpinner>', 'dot:idle'])
    assert.ok(!text.includes('<SessionStatusDot>'), 'core dot is not used beside the plugin label')
    dispose()
  })
})

describe('needs-you count badge', () => {
  const chat = (id, extra = {}) => ({ id, title: id, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5, ...extra })
  const covered = { data: { byRuntime: {}, waiting: new Set(), working: new Set(), covered: new Set(['agent:local:atlas']), failed: new Map(), ambiguous: new Set() } }

  /** Find the first element whose props match `test`, walking props.children only. */
  function find(node, test) {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, test)
        if (hit) return hit
      }
      return null
    }
    if (node.props && test(node)) return node
    if (typeof node.type === 'function' && /^[A-Z]/.test(node.type.name) && node.type.name !== 'Badge') {
      const rendered = node.type(node.props || {})
      if (rendered) return find(rendered, test)
    }
    return find(node.props?.children, test)
  }

  test('Unread only: neutral, singular tooltip, click toggles Needs you only', () => {
    const { pane, store, dispose } = setup()
    queryState({ sessions: { data: { rows: [chat('u', { unread: true }), chat('q')], agents: OWNERS, unavailable: [] } }, live: covered })
    const badge = find(pane.render(), node => node.type?.name === 'Badge')
    assert.equal(badge.props.variant, 'muted')
    const button = badge.props.children
    assert.equal(button.type, 'button')
    assert.equal(button.props.title, 'needsYouCount')
    assert.equal(store.prefs.get().needsYouOnly, false)
    button.props.onClick()
    assert.equal(store.prefs.get().needsYouOnly, true)
    dispose()
  })

  test('Needs input makes it amber', () => {
    const { pane, dispose } = setup()
    const waiting = { data: { ...covered.data, waiting: new Set(['local\natlas\nw']) } }
    queryState({ sessions: { data: { rows: [chat('w'), chat('u', { unread: true })], agents: OWNERS, unavailable: [] } }, live: waiting })
    assert.equal(find(pane.render(), node => node.type?.name === 'Badge').props.variant, 'warn')
    dispose()
  })

  test('tooltip text is singular for one chat', async () => {
    const source = (await import('node:fs')).readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    assert.match(source, /count === 1 \? '1 chat needs you\./)
  })
})

describe('working colors', () => {
  test('the Working label uses the same accent as the spinner', async () => {
    const source = (await import('node:fs')).readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    assert.match(source, /\.sss-spin\{color:var\(--ui-accent\)/)
    assert.match(source, /\.sss-row\[data-bucket=working\] \.sss-row-status\{color:var\(--ui-accent\)\}/)
  })
})

describe('local reads switch', () => {
  test('appears in the status menu, off by default, and toggles', () => {
    const { pane, store, dispose } = setup()
    const text = walk(pane.render())
    assert.ok(text.includes('readLocal.label'))
    // The risk warning is visible menu text, not only a tooltip.
    assert.ok(text.includes('readLocal.hint'))
    assert.equal(store.prefs.get().readLocal, false)
    store.setPrefs({ readLocal: true })
    assert.equal(store.prefs.get().readLocal, true)
    dispose()
  })
})

describe('row right-click menu', () => {
  test('every row is a context-menu trigger with Open and Open in new tab', () => {
    const { pane, dispose } = setup()
    const chat = { id: 'c', title: 'c', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 }
    queryState({ sessions: { data: { rows: [chat], agents: OWNERS, unavailable: [] } } })
    const text = walk(pane.render())
    assert.equal(text.filter(item => item === '<ContextMenuTrigger>').length, 1)
    assert.ok(text.includes('menu.open') && text.includes('menu.openTab'))
    assert.ok(!text.some(item => /archive|delete|rename/i.test(item)))
    dispose()
  })

  test('color only for chats on the window connection, and only with the SDK action; never pin', async () => {
    const { rowMenuActions } = await import('../desktop/plugin.js')
    const api = { pin: () => undefined, setColor: () => undefined }
    assert.deepEqual(rowMenuActions({ connection_id: 'harbor' }, 'harbor', api), { open: true, openTab: true, markRead: false, color: true })
    assert.deepEqual(rowMenuActions({ connection_id: 'local' }, 'harbor', api), { open: true, openTab: true, markRead: false, color: false })
    assert.deepEqual(rowMenuActions({ connection_id: null }, null, api), { open: true, openTab: true, markRead: false, color: true })
    assert.deepEqual(rowMenuActions({ connection_id: 'harbor' }, 'harbor', undefined), { open: true, openTab: true, markRead: false, color: false })
    assert.deepEqual(rowMenuActions({ connection_id: 'harbor' }, 'harbor', api, true), { open: true, openTab: true, markRead: true, color: true })
  })

  test('Mark as read appears only for plugin-tracked Unread rows and clears unseen locally', async () => {
    const { canMarkRowRead } = await import('../desktop/plugin.js')
    const unseenKey = 'local\natlas\nlocal-unread'
    const unseenSet = new Set([unseenKey])
    const localUnread = { id: 'local-unread', title: 'Local unread', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 }
    const backendUnread = { id: 'backend-unread', title: 'Backend unread', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5, unread: true }
    const quiet = { id: 'quiet', title: 'Quiet', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 }

    assert.equal(canMarkRowRead({ row: localUnread, bucket: 'unread' }, unseenSet), true)
    assert.equal(canMarkRowRead({ row: backendUnread, bucket: 'unread' }, new Set(['local\natlas\nbackend-unread'])), false)
    assert.equal(canMarkRowRead({ row: quiet, bucket: 'idle' }, unseenSet), false)

    const { pane, store, dispose } = setup()
    store.observeLive({ byRuntime: {}, waiting: new Set(), working: new Set([unseenKey]), covered: new Set(['agent:local:atlas']), failed: new Map() }, 'other')
    store.observeLive({ byRuntime: {}, waiting: new Set(), working: new Set(), covered: new Set(['agent:local:atlas']), failed: new Map() }, 'other')
    queryState({
      sessions: { data: { rows: [localUnread, backendUnread, quiet], agents: OWNERS, unavailable: [] } },
      live: { data: { byRuntime: {}, waiting: new Set(), working: new Set(), covered: new Set(['agent:local:atlas']), failed: new Map(), ambiguous: new Set() } }
    })

    // Walk the element tree to find ContextMenuItem nodes.
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const child of node) findAll(child, pred, out)
        return out
      }
      if (node.props && pred(node)) out.push(node)
      if (typeof node.type === 'function' && /^[A-Z]/.test(node.type.name)) {
        const rendered = node.type(node.props || {})
        if (rendered) findAll(rendered, pred, out)
      }
      findAll(node.props?.children, pred, out)
      return out
    }

    const markItems = findAll(pane.render(), node => node.type?.name === 'ContextMenuItem' && node.props?.children === 'menu.markRead')
    assert.equal(markItems.length, 1, 'only the plugin-tracked Unread row offers Mark as read')
    markItems[0].props.onSelect()
    assert.equal(store.unseen.get().size, 0, 'selecting Mark as read clears the plugin unseen entry')

    // Status menu offers Clear unread, disabled when unseen is empty and enabled when populated.
    const clearWhenEmpty = findAll(pane.render(), node => node.type?.name === 'DropdownMenuItem' && node.props?.children === 'menu.clearUnread')
    assert.equal(clearWhenEmpty.length, 1)
    assert.equal(clearWhenEmpty[0].props.disabled, true)

    store.observeLive({ byRuntime: {}, waiting: new Set(), working: new Set([unseenKey]), covered: new Set(['agent:local:atlas']), failed: new Map() }, 'other')
    store.observeLive({ byRuntime: {}, waiting: new Set(), working: new Set(), covered: new Set(['agent:local:atlas']), failed: new Map() }, 'other')
    const clearWhenPopulated = findAll(pane.render(), node => node.type?.name === 'DropdownMenuItem' && node.props?.children === 'menu.clearUnread')
    assert.equal(clearWhenPopulated[0].props.disabled, false)
    clearWhenPopulated[0].props.onSelect()
    assert.equal(store.unseen.get().size, 0, 'selecting Clear unread clears all plugin unseen entries')

    dispose()
  })

  test('the menu never offers Pin or Unpin, and the source never calls sessions.pin (a gateway write)', async () => {
    const { pane, dispose } = setup()
    const chat = { id: 'c', title: 'c', message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5 }
    queryState({ sessions: { data: { rows: [chat], agents: OWNERS, unavailable: [] } } })
    const text = walk(pane.render())
    assert.ok(!text.some(item => /menu\.(un)?pin/.test(item)))
    const source = (await import('node:fs')).readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /sessions\.pin\(|\.pin\(row/)
    dispose()
  })
})

describe('status label colors match core dots', () => {
  test('Needs input amber, Errored danger, Unread success, Working accent', async () => {
    const source = (await import('node:fs')).readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
    assert.match(source, /data-bucket=needs-input\] \.sss-row-status\{color:var\(--portal-status-attention,var\(--ui-status-warning\)\)\}/)
    assert.match(source, /data-bucket=errored\] \.sss-row-status\{color:var\(--portal-text-danger,var\(--dt-destructive\)\)\}/)
    assert.match(source, /data-bucket=unread\] \.sss-row-status\{color:var\(--ui-success\)\}/)
    assert.match(source, /data-bucket=working\] \.sss-row-status\{color:var\(--ui-accent\)\}/)
  })
})

describe('row dot follows the status label', () => {
  const chat = (id, extra = {}) => ({ id, title: id, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: 5, ...extra })

  test('Needs input, Errored-free Unread, Status unavailable and Idle each get a dot of their own bucket', () => {
    const { pane, dispose } = setup()
    queryState({
      sessions: {
        data: {
          rows: [chat('wait'), chat('stored-unread', { unread: true }), chat('remote', { connection_id: 'harbor' }), chat('quiet')],
          agents: OWNERS,
          unavailable: []
        }
      },
      live: {
        data: {
          byRuntime: {},
          waiting: new Set(['local\natlas\nwait']),
          working: new Set(),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      }
    })
    const text = walk(pane.render())
    const rowText = text.slice(text.indexOf('<RowButton>'))
    const dots = rowText.filter(item => item.startsWith('dot:')).filter((item, index, all) => item !== all[index - 1])
    const labels = rowText.filter(item => /^status\.[a-z-]+$/.test(item)).map(item => `dot:${item.slice(7)}`)
    assert.deepEqual(dots, labels, 'each row dot matches its label')
    assert.deepEqual([...new Set(dots)].sort(), ['dot:idle', 'dot:needs-input', 'dot:unknown', 'dot:unread'])
    dispose()
  })
})

describe('time since last activity on Idle and Unread rows', () => {
  const NOW = Date.UTC(2026, 0, 20, 12)
  const DAY = 86400
  const ago = seconds => ({ last_active: NOW / 1000 - seconds })
  const t = key => ({ 'age.now': 'now', 'age.minute': 'm', 'age.hour': 'h', 'age.day': 'd' })[key]

  test('uses the coarsest unit, floored, and reads now under a minute', () => {
    const cases = [
      [0, 'now'],
      [59, 'now'],
      [60, '1m'],
      [3599, '59m'],
      [3600, '1h'],
      [DAY - 1, '23h'],
      [DAY, '1d'],
      [5.9 * DAY, '5d'],
      [400 * DAY, '400d']
    ]

    for (const [seconds, expected] of cases) {
      assert.equal(idleAge(ago(seconds), t, NOW).text, expected, `${seconds}s`)
    }
  })

  test('a clock behind the gateway reads now, never a negative age', () => {
    assert.equal(idleAge(ago(-300), t, NOW).text, 'now')
  })

  test('falls back to started_at, and gives no age without a usable time', () => {
    assert.equal(idleAge({ started_at: NOW / 1000 - 2 * DAY }, t, NOW).text, '2d')

    for (const row of [{}, { last_active: 0 }, { last_active: null }, { last_active: 'soon' }, { last_active: -5 }, { last_active: 1e300 }]) {
      assert.equal(idleAge(row, t, NOW), null, JSON.stringify(row))
    }
  })

  test('carries the exact time for the tooltip', () => {
    const age = idleAge(ago(DAY), t, NOW)
    assert.equal(age.iso, '2026-01-19T12:00:00.000Z')
    assert.match(age.absolute, /Jan 19, 2026/)
  })

  test('only Idle and Unread rows show it, with exact time on the whole status span and dateTime on time', () => {
    const { pane, store, dispose } = setup()
    const threeDaysAgo = Date.now() / 1000 - 3 * DAY - 60
    const chat = (id, extra = {}) => ({
      id, title: id, message_count: 3, profile: 'atlas', connection_id: 'local', source: 'desktop', last_active: threeDaysAgo, ...extra
    })
    store.errored.set(new Set(['agent:local:atlas\nrt-err']))
    queryState({
      sessions: {
        data: {
          rows: [
            chat('wait'),
            chat('err'),
            chat('busy'),
            chat('new', { unread: true }),
            chat('timeless-unread', { unread: true, last_active: 0 }),
            chat('far', { connection_id: 'harbor' }),
            chat('quiet'),
            chat('timeless', { last_active: 0 })
          ],
          agents: OWNERS,
          unavailable: []
        }
      },
      live: {
        data: {
          byRuntime: { 'rt-err': 'local\natlas\nerr' },
          waiting: new Set(['local\natlas\nwait']),
          working: new Set(['local\natlas\nbusy']),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      }
    })

    const labels = {}
    const statusSpans = {}
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (node == null || typeof node !== 'object') return
      if (node.type?.name === 'RowButton') {
        const statusNode = node.props.children.at(-1)
        const rendered = typeof statusNode?.type === 'function' ? statusNode.type(statusNode.props) : statusNode
        labels[node.props.title] = walk(rendered).join('')
        statusSpans[node.props.title] = rendered
        return
      }
      if (typeof node.type === 'function') visit(node.type(node.props))
      visit(node.props?.children)
    }
    visit(pane.render())

    assert.deepEqual(labels, {
      wait: 'status.needs-input',
      err: 'status.errored',
      busy: 'status.working',
      new: 'status.unread · 3age.day',
      'timeless-unread': 'status.unread',
      far: 'status.unknown',
      quiet: 'status.idle · 3age.day',
      timeless: 'status.idle'
    })

    for (const id of ['quiet', 'new']) {
      const span = statusSpans[id]
      assert.equal(span.type, 'span')
      assert.equal(span.props.className, 'sss-row-status')
      assert.equal(typeof span.props.title, 'string', `${id} status span has exact-time title`)
      assert.ok(span.props.title.length > 0)
      const timeEl = span.props.children.find(child => child && typeof child === 'object' && child.type === 'time')
      assert.ok(timeEl, `${id} renders a <time> element`)
      assert.equal(typeof timeEl.props.dateTime, 'string')
      assert.ok(timeEl.props.dateTime.endsWith('Z'))
      assert.equal(timeEl.props.title, undefined, `${id} <time> does not duplicate title`)
    }

    for (const id of ['wait', 'err', 'busy', 'far', 'timeless', 'timeless-unread']) {
      assert.equal(statusSpans[id].props.title, undefined, `${id} keeps no age tooltip`)
    }

    dispose()
  })
})

describe('session model in Sessions tab', () => {
  test('formatModelName formats common model ids into short display names', () => {
    assert.equal(formatModelName('gemini-4-neon'), 'Gemini 4 Neon')
    assert.equal(formatModelName('google/gemini-2.5-pro'), 'Gemini 2.5 Pro')
    assert.equal(formatModelName('anthropic/claude-sonnet-4-6'), 'Claude Sonnet 4.6')
    assert.equal(formatModelName('claude-opus-4-6-20260101'), 'Claude Opus 4.6')
    assert.equal(formatModelName('openai/gpt-5.4'), 'GPT 5.4')
    assert.equal(formatModelName('openai/gpt-4o-mini'), 'GPT 4o Mini')
    assert.equal(formatModelName('Gemini 4 Neon'), 'Gemini 4 Neon')
    assert.equal(formatModelName(''), null)
    assert.equal(formatModelName(null), null)
  })

  test('Sessions tab shows the model next to the agent; Agents and Projects tabs omit it', () => {
    const { pane, store, dispose } = setup()
    const owners = {
      ...OWNERS,
      'agent:local:atlas': { ...OWNERS['agent:local:atlas'], model: 'openai/gpt-5.4' }
    }
    const rows = [
      { id: 'live-override', title: 'Live chat', message_count: 2, profile: 'atlas', connection_id: 'local', project_id: 'p1', source: 'desktop', model: 'anthropic/claude-sonnet-4-6', last_active: 30 },
      { id: 'stored-only', title: 'Stored chat', message_count: 2, profile: 'atlas', connection_id: 'local', project_id: null, source: 'desktop', model: 'google/gemini-4-neon', last_active: 20 },
      { id: 'owner-fallback', title: 'Fallback chat', message_count: 2, profile: 'atlas', connection_id: 'local', project_id: null, source: 'desktop', last_active: 10 }
    ]
    queryState({
      sessions: { data: { rows, agents: owners, unavailable: [] } },
      live: {
        data: {
          byRuntime: {},
          models: { 'local\natlas\nlive-override': 'gemini-4-neon' },
          waiting: new Set(),
          working: new Set(['local\natlas\nlive-override']),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      },
      projects: { data: { p1: 'Tide' } }
    })

    store.setPrefs({ mode: 'sessions' })
    const sessionsText = walk(pane.render())
    assert.ok(sessionsText.includes('Atlas · Gemini 4 Neon · Tide'), 'live model overrides stored model next to agent')
    assert.ok(sessionsText.includes('Atlas · Gemini 4 Neon'), 'stored model shown next to agent')
    assert.ok(sessionsText.includes('Atlas · GPT 5.4'), 'owner model fallback shown when row has no model')

    store.setPrefs({ mode: 'agents' })
    const agentsText = walk(pane.render())
    assert.ok(!agentsText.some(item => item.includes('Gemini 4 Neon') || item.includes('GPT 5.4')), 'Agents tab omits model')

    store.setPrefs({ mode: 'projects' })
    const projectsText = walk(pane.render())
    assert.ok(!projectsText.some(item => item.includes('Gemini 4 Neon') || item.includes('GPT 5.4')), 'Projects tab omits model')

    dispose()
  })

  test('main chats carry profile.model from profiles.list in Sessions mode, and live model still overrides it', async () => {
    const collected = await collectSessions({
      agents: async () => ({
        agents: [{ connectionId: 'local', connectionLabel: 'This device', connectionKind: 'local', profile: 'atlas', profileMetadata: { display_name: 'Atlas' } }],
        primaryConnectionId: 'local'
      }),
      profileRoutes: async () => [],
      listPersistedSessions: async () => ({ sessions: [] }),
      request: async method =>
        method === 'profiles.list'
          ? {
              profiles: [
                {
                  name: 'atlas',
                  model: 'anthropic/claude-sonnet-4-6',
                  canonical_session: { id: 'bc-root', resolved_id: 'bc-tip', title: 'Bot Chat', preview: 'hi', started_at: 100, last_active: 200, message_count: 5 }
                }
              ]
            }
          : {}
    })

    const mainRow = collected.rows.find(r => r.id === 'bc-tip')
    assert.ok(mainRow, 'main chat collected')
    assert.equal(mainRow.model, 'anthropic/claude-sonnet-4-6', 'main chat row carries ProfileRow.model')

    const { pane, store, dispose } = setup()
    store.setPrefs({ mode: 'sessions' })

    // Without live model: renders profile.model.
    queryState({
      sessions: { data: collected },
      live: {
        data: {
          byRuntime: {},
          models: {},
          waiting: new Set(),
          working: new Set(),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      }
    })
    assert.ok(walk(pane.render()).includes('Atlas · Claude Sonnet 4.6'), 'main chat renders profile model in Sessions mode')

    // With live model: live model overrides profile.model.
    queryState({
      sessions: { data: collected },
      live: {
        data: {
          byRuntime: {},
          models: { 'local\natlas\nbc-tip': 'google/gemini-4-neon' },
          waiting: new Set(),
          working: new Set(['local\natlas\nbc-tip']),
          covered: new Set(['agent:local:atlas']),
          failed: new Map(),
          ambiguous: new Set()
        }
      }
    })
    assert.ok(walk(pane.render()).includes('Atlas · Gemini 4 Neon'), 'live model overrides profile model for main chat')

    dispose()
  })
})
