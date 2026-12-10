/**
 * Session Status Sidebar: a Hermes Desktop panel that lists every chat sorted
 * by status (needs input, errored, unread, working) across agents and projects.
 *
 * A right-sidebar pane. Read-only: it lists and opens chats, and never answers
 * approvals or questions. Off by default. See README.md and
 * https://github.com/NousResearch/hermes-agent/issues/167238
 *
 * Plain ESM, loaded uncompiled. Only `@hermes/plugin-sdk`, `react` and
 * `react/jsx-runtime` may be imported.
 */

import {
  atom,
  Badge,
  Button,
  Codicon,
  DisclosureCaret,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  GlyphSpinner,
  host,
  KEYBINDS_AREA,
  PALETTE_AREA,
  queryClient,
  RowButton,
  SegmentedControl,
  SessionStatusDot,
  Switch,
  usePluginI18n,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'session-status-sidebar'

// ---------------------------------------------------------------------------
// Model: pure functions, no SDK or React. Unit-tested under Node (test/).
// ---------------------------------------------------------------------------

/** Status buckets, most urgent first. Unread ranks above Working on purpose
 *  (the issue's order), which differs from core's order. */
export const STATUS_ORDER = Object.freeze(['needs-input', 'errored', 'unread', 'working', 'draft', 'idle'])

export const RANK = Object.freeze(Object.fromEntries(STATUS_ORDER.map((bucket, index) => [bucket, index])))

const has = (set, id) => Boolean(set && typeof set.has === 'function' && set.has(id))

/**
 * The status bucket for one stored session row.
 * @param {object} row  A row from `host.listPersistedSessions`.
 * @param {{ needsInput?: Set<string>, errored?: Set<string>, busy?: Set<string> }} [live]
 *   Session ids seen live in this window.
 */
export function statusBucket(row, live) {
  const state = live || {}

  if (has(state.needsInput, row.id)) {
    return 'needs-input'
  }

  if (has(state.errored, row.id)) {
    return 'errored'
  }

  // Unread: the stored server flag, or a turn the plugin saw finish while you were elsewhere.
  // Plugin-tracked unseen waits until core's busy flag clears, so the label
  // turns Unread together with core's green dot, not at message.complete.
  if (row.unread || (has(state.unseen, row.id) && !has(state.busy, row.id))) {
    return 'unread'
  }

  // is_active is a stored "touched in the last 5 minutes" flag; trust it only when live status is unknown.
  if (has(state.busy, row.id) || (!state.known && row.is_active)) {
    return 'working'
  }

  if (!row.message_count) {
    return 'draft'
  }

  return 'idle'
}

/** Latest activity in Unix seconds (`last_active`, else `started_at`, else 0). */
export function activityTime(row) {
  const value = Number(row.last_active ?? row.started_at ?? 0)

  return Number.isFinite(value) ? value : 0
}

/** Most urgent first; equal rank by latest activity, then id for a stable order. */
export function compareEntries(a, b) {
  return a.rank - b.rank || activityTime(b.row) - activityTime(a.row) || String(a.row.id).localeCompare(String(b.row.id))
}

/**
 * Global status sort across every agent and project.
 * @returns {{ row: object, bucket: string, rank: number }[]} a new array; input rows are not changed.
 */
export function sortRows(rows, live) {
  return rows
    .map(row => {
      const bucket = statusBucket(row, live)

      return { row, bucket, rank: RANK[bucket] }
    })
    .sort(compareEntries)
}

/** External messaging platforms, mirroring core's MESSAGING_SESSION_SOURCE_IDS. */
const MESSAGING_SOURCES = new Set([
  'api_server',
  'bluebubbles',
  'dingtalk',
  'discord',
  'email',
  'feishu',
  'homeassistant',
  'matrix',
  'mattermost',
  'photon',
  'qqbot',
  'signal',
  'slack',
  'sms',
  'telegram',
  'webhook',
  'wecom',
  'weixin',
  'whatsapp',
  'yuanbao'
])

const normalizeSource = source => (typeof source === 'string' ? source.trim().toLowerCase() : '')

/** True for chats that arrive through a messaging platform (Telegram, Discord, ...). */
export function isMessagingRow(row) {
  return MESSAGING_SOURCES.has(normalizeSource(row.source))
}

export const GROUP_MODES = Object.freeze(['agents', 'sessions', 'projects'])

/** One agent = one profile on one connection (the same profile name can live on two machines). */
export const agentKey = (connectionId, profile) => `agent:${connectionId || 'local'}:${profile}`

function groupIdentity(row, mode) {
  if (mode === 'sessions') {
    return { key: 'all', kind: 'all' }
  }

  if (isMessagingRow(row)) {
    return { key: 'messaging', kind: 'messaging' }
  }

  if (mode === 'projects') {
    const projectId = row.project_id ?? null

    return { key: `project:${projectId ?? 'none'}`, kind: 'project', projectId }
  }

  const connectionId = row.connection_id || 'local'

  return { key: agentKey(connectionId, row.profile), kind: 'agent', connectionId, profile: row.profile }
}

/**
 * Group sorted entries (from `sortRows`) by agent, project, or one flat list.
 * Entries keep their sorted order inside a group. A group ranks by its most
 * urgent chat, then its latest activity, then key.
 * @param {{ row: object, bucket: string, rank: number }[]} sorted
 * @param {'agents' | 'sessions' | 'projects'} mode  Unknown values mean 'agents'.
 */
export function groupRows(sorted, mode) {
  const resolved = GROUP_MODES.includes(mode) ? mode : 'agents'
  const groups = new Map()

  for (const entry of sorted) {
    const identity = groupIdentity(entry.row, resolved)
    let group = groups.get(identity.key)

    if (!group) {
      group = { ...identity, entries: [], rank: Infinity, latest: 0, counts: {} }
      groups.set(identity.key, group)
    }

    group.entries.push(entry)
    group.rank = Math.min(group.rank, entry.rank)
    group.latest = Math.max(group.latest, activityTime(entry.row))
    group.counts[entry.bucket] = (group.counts[entry.bucket] || 0) + 1
  }

  return [...groups.values()].sort((a, b) => a.rank - b.rank || b.latest - a.latest || a.key.localeCompare(b.key))
}

/** Sources that are not conversations: core's Chats list hides these, and cron
 *  runs are excluded too (core shows them under Routines). */
const NON_CHAT_SOURCES = new Set(['acp', 'cron', 'kanban', 'oneshot', 'subagent', 'tool'])

/**
 * An agent's main chat. Bot Mode keeps one per agent, stored hidden and titled
 * exactly "Bot Chat" (core plugins/hermes-bots/canonical-chat.ts); core's Chats
 * list never shows it, but a question asked there still needs you.
 */
const MAIN_CHAT_TITLE = 'Bot Chat'

export const isMainChat = row => row.title === MAIN_CHAT_TITLE

/**
 * Rows worth listing: conversations only, not archived, not hidden (except
 * agents' main chats), not empty drafts, first copy of each id. Keeps the
 * input order.
 */
export function listableRows(rows) {
  const seen = new Set()

  return rows.filter(row => {
    // message_count 0 = an empty draft; core's Chats list hides those too.
    if (NON_CHAT_SOURCES.has(normalizeSource(row.source)) || row.archived || (row.hidden && !isMainChat(row)) || row.message_count === 0 || seen.has(row.id)) {
      return false
    }

    seen.add(row.id)

    return true
  })
}

/** The buckets that want the user's attention. */
export const NEEDS_YOU = new Set(['needs-input', 'errored', 'unread'])

/**
 * Filter sorted entries by status, keeping order.
 * @param {{ bucket: string }[]} entries
 * @param {Iterable<string> | null | undefined} buckets  Allowed buckets; null or undefined allows all.
 * @param {boolean} needsYouOnly  Keep only Needs input, Errored and Unread.
 */
export function filterRows(entries, buckets, needsYouOnly) {
  const allowed = buckets == null ? null : new Set(buckets)

  return entries.filter(entry => (!allowed || allowed.has(entry.bucket)) && (!needsYouOnly || NEEDS_YOU.has(entry.bucket)))
}

// ---------------------------------------------------------------------------
// Data: chats from every agent. `api` is the SDK `host` (injected for tests).
// ---------------------------------------------------------------------------

/** Rows requested per agent. The SDK caps a page at 500, ordered by creation. */
export const SESSION_LIMIT = 500

const errorText = error => (error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error))

/** Why an agent could not be listed: a sleeping cloud machine, or anything else. */
export function unavailableReason(error) {
  return /machine_asleep/.test(errorText(error)) ? 'asleep' : 'unreachable'
}

/** null for the local source; otherwise the registry's route, else one built from the roster row. */
export function routeFor(agent, routes) {
  if (!agent || agent.connectionKind === 'local') {
    return null
  }

  const match = (routes || []).find(route => route.connectionId === agent.connectionId && route.profile === agent.profile)

  return (
    match ?? {
      connectionId: agent.connectionId,
      mode: 'remote',
      profile: agent.profile,
      targetProfile: agent.targetProfile || agent.profile
    }
  )
}

const backendProfileOf = agent => String(agent?.targetProfile || agent?.profile || '').trim() || 'default'

/**
 * A route descriptor for `host.requestProfile`, local agents included: once a
 * second connection is registered, the SDK refuses a bare profile name
 * (sdk/profile-request.ts). Prefers the registry's own route.
 */
export function liveRouteFor(agent, routes) {
  const connectionId = agent.connectionId || 'local'
  const match = (routes || []).find(route => route.connectionId === connectionId && route.profile === agent.profile)

  return (
    match ?? {
      connectionId,
      mode: agent.connectionKind === 'local' || connectionId === 'local' ? 'local' : 'remote',
      profile: agent.profile,
      targetProfile: backendProfileOf(agent)
    }
  )
}

/**
 * Read every agent's stored chats. An agent that fails is listed in
 * `unavailable` (once per remote connection) and is never retried on the
 * local route: that fallback re-reads this machine's chats under the wrong
 * agent.
 * @returns {Promise<{ rows: object[], agents: Record<string, object>, unavailable: object[] }>}
 */
export async function collectSessions(api, now = Date.now() / 1000) {
  const roster = await api.agents()
  const agents = Array.isArray(roster) ? roster : Array.isArray(roster?.agents) ? roster.agents : []
  let routes = []

  // Always read the registry: live-status calls need a route descriptor for every agent.
  if (typeof api.profileRoutes === 'function') {
    try {
      routes = (await api.profileRoutes()) || []
    } catch {
      routes = []
    }
  }

  const results = await Promise.all(
    agents.map(async agent => {
      const route = routeFor(agent, routes)
      const backendProfile = backendProfileOf(agent)

      try {
        const page = await api.listPersistedSessions(route, { profile: backendProfile, limit: SESSION_LIMIT })

        return { agent, route, backendProfile, sessions: Array.isArray(page?.sessions) ? page.sessions : [] }
      } catch (error) {
        return { agent, route, backendProfile, sessions: [], reason: unavailableReason(error) }
      }
    })
  )

  const rows = []
  const owners = {}
  const unavailable = []
  const reported = new Set()

  for (const { agent, route, backendProfile, sessions, reason } of results) {
    const connectionId = agent.connectionId || 'local'
    const key = agentKey(connectionId, agent.profile)

    owners[key] = {
      key,
      connectionId,
      connectionLabel: agent.connectionLabel || connectionId,
      label: agent.profileMetadata?.display_name || agent.handle || agent.profile,
      profile: agent.profile,
      backendProfile,
      route,
      liveRoute: liveRouteFor(agent, routes)
    }

    if (reason) {
      const local = agent.connectionKind === 'local'
      const reportKey = local ? key : connectionId

      if (!reported.has(reportKey)) {
        reported.add(reportKey)
        unavailable.push({
          connectionId,
          label: local ? `${agent.connectionLabel || connectionId} / ${agent.profile}` : agent.connectionLabel || connectionId,
          reason
        })
      }

      continue
    }

    for (const row of sessions) {
      rows.push({ ...row, connection_id: connectionId, profile: agent.profile, backend_profile: backendProfile })
    }
  }

  for (const row of await collectMainChats(api, owners, rows, now)) {
    rows.push(row)
  }

  return { rows, agents: owners, unavailable }
}

/**
 * Agents' main chats. The stored-session list never returns hidden rows, so
 * read each local profile's `canonical_session` from the active gateway's
 * `profiles.list` (one call; it reads every profile's store without dialing
 * their backends; core's roster polls it too). Rows use the live tip id.
 */
async function collectMainChats(api, owners, rows, now) {
  if (typeof api.request !== 'function') {
    return []
  }

  let result

  try {
    result = await api.request('profiles.list', { include_sessions: true })
  } catch {
    return []
  }

  const seen = new Set(rows.map(row => row.id))
  const out = []

  for (const profile of Array.isArray(result?.profiles) ? result.profiles : []) {
    const main = profile?.canonical_session
    const owner = Object.values(owners).find(item => item.connectionId === 'local' && item.backendProfile === profile?.name)
    const id = main && (main.resolved_id || main.id)

    if (!owner || !id || seen.has(id)) {
      continue
    }

    const lastActive = Number(main.last_active || main.started_at || 0)

    out.push({
      id,
      // A compressed lineage's tip can carry another title; the row is still the main chat.
      title: MAIN_CHAT_TITLE,
      preview: main.preview || '',
      hidden: true,
      source: 'desktop',
      started_at: main.started_at,
      last_active: lastActive,
      message_count: Number(main.message_count || 0),
      is_active: now - lastActive < 300,
      connection_id: 'local',
      profile: owner.profile,
      backend_profile: owner.backendProfile
    })
  }

  return out
}

/**
 * Project id -> display name, read with the gateway's read-only `projects.list`
 * once per profile. A profile that fails simply contributes no names.
 */
export async function collectProjects(api, profiles) {
  const names = {}

  if (typeof api.request !== 'function') {
    return names
  }

  for (const profile of new Set(profiles)) {
    try {
      const result = await api.request('projects.list', { profile })

      for (const project of result?.projects ?? []) {
        if (project?.id) {
          names[project.id] = project.name || project.slug || project.id
        }
      }
    } catch {
      // Names are cosmetic; the group falls back to the project id.
    }
  }

  return names
}

// ---------------------------------------------------------------------------
// Live state: runtime ids (events, busy map) -> stored ids (rows).
// ---------------------------------------------------------------------------

/**
 * Parse `session.active_list`: each live chat's runtime `id`, stored id
 * (`session_key`) and `status` (waiting = an approval or question is pending).
 */
export function parseActiveList(result) {
  const byRuntime = {}
  const waiting = new Set()
  const working = new Set()

  for (const item of Array.isArray(result?.sessions) ? result.sessions : []) {
    if (!item || typeof item.id !== 'string') {
      continue
    }

    const stored = typeof item.session_key === 'string' && item.session_key ? item.session_key : item.id
    byRuntime[item.id] = stored

    if (item.status === 'waiting') {
      waiting.add(stored)
    } else if (item.status === 'working' || item.status === 'starting') {
      working.add(stored)
    }
  }

  return { byRuntime, waiting, working }
}

/**
 * Routes whose gateway should be asked for live status: each agent runs its
 * own gateway, so one `session.active_list` only sees one agent. Only local
 * agents with a recently active chat are asked (plus the focused agent), so
 * idle agents' backends and remote machines are never woken.
 */
export function liveRoutes(rows, owners, focusedProfile) {
  const keys = new Set()

  if (focusedProfile) {
    keys.add(agentKey('local', focusedProfile))
  }

  for (const row of rows) {
    if (row.is_active && (row.connection_id || 'local') === 'local') {
      keys.add(agentKey('local', row.profile))
    }
  }

  return [...keys]
    .sort()
    .map(key => owners?.[key]?.liveRoute)
    .filter(Boolean)
}

/** Merge `session.active_list` from each route's gateway. Throws only if every route fails. */
export async function collectLive(api, routes) {
  const ask = route =>
    typeof api.requestProfile === 'function'
      ? api.requestProfile(route, 'session.active_list', {})
      : api.request('session.active_list', {})
  const settled = await Promise.allSettled(routes.map(ask))
  const ok = settled.filter(result => result.status === 'fulfilled')

  if (routes.length > 0 && ok.length === 0) {
    const reasons = settled.map((result, i) => `${routes[i].profile}: ${errorText(result.reason)}`)

    throw new Error(reasons.join(' | '))
  }

  return parseActiveList({ sessions: ok.flatMap(result => (Array.isArray(result.value?.sessions) ? result.value.sessions : [])) })
}

/** Errored runtime ids: an `error` event marks a session, its next `message.start` clears it. */
export function nextErrored(errored, event) {
  const sessionId = event && typeof event.session_id === 'string' ? event.session_id : null

  if (!sessionId) {
    return errored
  }

  if (event.type === 'error' && !errored.has(sessionId)) {
    return new Set(errored).add(sessionId)
  }

  if (event.type === 'message.start' && errored.has(sessionId)) {
    const next = new Set(errored)
    next.delete(sessionId)

    return next
  }

  return errored
}

const toStored = (active, runtimeId) => active?.byRuntime?.[runtimeId] ?? runtimeId

/** The live sets `statusBucket` reads, keyed by stored session id. */
export function buildLive(active, erroredRuntime, busyBySession, unseen) {
  const busy = new Set(active?.working ?? [])

  for (const [runtimeId, isBusy] of Object.entries(busyBySession || {})) {
    if (isBusy) {
      busy.add(toStored(active, runtimeId))
    }
  }

  return {
    known: Boolean(active),
    unseen: new Set(unseen || []),
    needsInput: new Set(active?.waiting ?? []),
    errored: new Set([...(erroredRuntime || [])].map(runtimeId => toStored(active, runtimeId))),
    busy
  }
}

/**
 * Finished, unseen chats the plugin tracks itself. Core's green "finished,
 * unread" dot lives in browser state the SDK cannot read, so mirror its rule:
 * a chat that was working at the last poll and no longer is, while you are in
 * another chat, becomes unseen. A chat that was only waiting does not (you
 * answered it). Working again, or focused, clears it.
 * Returns the same Set when nothing changed.
 */
export function nextUnseen(unseen, previousActive, active, focusedId) {
  const next = new Set(unseen)
  const running = new Set([...(active?.working ?? []), ...(active?.waiting ?? [])])

  for (const id of previousActive?.working ?? []) {
    if (!running.has(id) && id !== focusedId) {
      next.add(id)
    }
  }

  for (const id of running) {
    next.delete(id)
  }

  if (focusedId) {
    next.delete(focusedId)
  }

  return next.size === unseen.size && [...next].every(id => unseen.has(id)) ? unseen : next
}

/** Poll the live list faster while something is working or waiting. */
export function pollInterval(active) {
  return active && (active.waiting.size > 0 || active.working.size > 0) ? 5000 : 15000
}

const LIVE_EVENTS = new Set([
  'approval.cancelled',
  'approval.settled',
  'clarify.request',
  'clarify.settled',
  'connection.request',
  'error',
  'message.complete',
  'message.start',
  // A clarify question arrives as a server request, not an event plugins hear;
  // the tool events around it are the earliest signal to re-read live status.
  'request.cancel',
  'session.info',
  'tool.complete',
  'tool.start'
])
const LIST_EVENTS = new Set(['error', 'message.complete', 'sessions.changed'])

/** Which queries a gateway event should refresh. */
export function invalidationFor(type) {
  return { live: LIVE_EVENTS.has(type), sessions: LIST_EVENTS.has(type) }
}

// ---------------------------------------------------------------------------
// Panel state: preferences and view (pure), store (ctx.storage-backed)
// ---------------------------------------------------------------------------

export const DEFAULT_PREFS = Object.freeze({ mode: 'agents', buckets: null, needsYouOnly: false })

/** Saved preferences, with anything unknown dropped. `buckets: null` means all statuses. */
export function normalizePrefs(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const chosen = Array.isArray(value.buckets) ? new Set(value.buckets) : null

  return {
    mode: GROUP_MODES.includes(value.mode) ? value.mode : DEFAULT_PREFS.mode,
    buckets: chosen ? STATUS_ORDER.filter(bucket => chosen.has(bucket)) : null,
    needsYouOnly: value.needsYouOnly === true
  }
}

/** Flip one status in the filter. All six selected collapses back to null (all). */
export function toggleBucket(buckets, bucket) {
  const chosen = new Set(buckets ?? STATUS_ORDER)

  if (chosen.has(bucket)) {
    chosen.delete(bucket)
  } else {
    chosen.add(bucket)
  }

  return chosen.size === STATUS_ORDER.length ? null : STATUS_ORDER.filter(item => chosen.has(item))
}

/** Everything the panel shows, from stored rows, live sets and preferences. */
export function buildView(rows, live, prefs) {
  const sorted = sortRows(listableRows(rows), live)
  const filtered = filterRows(sorted, prefs.buckets, prefs.needsYouOnly)

  return {
    total: sorted.length,
    needsYou: sorted.filter(entry => NEEDS_YOU.has(entry.bucket)).length,
    sorted,
    groups: groupRows(filtered, prefs.mode)
  }
}

/** A group's heading. `t` is the plugin translator. */
export function groupLabel(group, owners, projectNames, t) {
  if (group.kind === 'agent') {
    const owner = owners?.[group.key]
    const label = owner?.label || group.profile

    return owner && owner.connectionId !== 'local' ? `${label} (${owner.connectionLabel})` : label
  }

  if (group.kind === 'project') {
    return projectNames?.[group.projectId] || group.projectId || t('group.noProject')
  }

  return group.kind === 'messaging' ? t('group.messaging') : t('group.all')
}

/**
 * The chat "Next chat that needs me" opens: the most urgent Needs input,
 * Errored or Unread chat. From one of those, step to the next and wrap, so
 * repeated use walks the queue. null when nothing needs you.
 */
export function nextNeedsYou(sorted, currentId) {
  const queue = sorted.filter(entry => NEEDS_YOU.has(entry.bucket))

  if (queue.length === 0) {
    return null
  }

  const index = queue.findIndex(entry => entry.row.id === currentId)

  return index === -1 ? queue[0] : queue[(index + 1) % queue.length]
}

/** `host.openSession` options for a row: in place, or a new tab with Cmd/Ctrl like core. */
export function openOptions(row, owner, event) {
  const options = {
    intent: event && (event.metaKey || event.ctrlKey) ? 'tab' : 'in-place',
    profile: row.backend_profile || row.profile
  }

  if (owner?.route) {
    options.route = owner.route
  }

  return options
}

const PREFS_KEY = 'prefs.v1'
const UNSEEN_KEY = 'unseen.v1'
const UNSEEN_MAX = 200
const COLLAPSED_KEY = 'collapsed.v1'

function createStore(ctx) {
  const savedCollapsed = ctx.storage.get(COLLAPSED_KEY, {})
  const prefs = atom(normalizePrefs(ctx.storage.get(PREFS_KEY, null)))
  const collapsed = atom(savedCollapsed && typeof savedCollapsed === 'object' && !Array.isArray(savedCollapsed) ? savedCollapsed : {})
  const errored = atom(new Set())
  const savedUnseen = ctx.storage.get(UNSEEN_KEY, [])
  const unseen = atom(new Set(Array.isArray(savedUnseen) ? savedUnseen.filter(id => typeof id === 'string') : []))
  let lastActive = null

  const setUnseen = next => {
    if (next !== unseen.get()) {
      unseen.set(next)
      ctx.storage.set(UNSEEN_KEY, [...next].slice(-UNSEEN_MAX))
    }
  }

  return {
    prefs,
    collapsed,
    errored,
    unseen,
    /** Feed each live poll: chats that stopped working while you were elsewhere become unseen. */
    observeLive(active, focusedId) {
      setUnseen(nextUnseen(unseen.get(), lastActive, active, focusedId))
      lastActive = active
    },
    /** A finished turn (message.complete) for a chat you are not in. */
    markFinished(runtimeId, focusedId) {
      const stored = lastActive?.byRuntime?.[runtimeId]

      if (stored && stored !== focusedId && !unseen.get().has(stored)) {
        setUnseen(new Set(unseen.get()).add(stored))
      }
    },
    /** Opening a chat clears it. */
    clearSeen(id) {
      if (id && unseen.get().has(id)) {
        const next = new Set(unseen.get())
        next.delete(id)
        setUnseen(next)
      }
    },
    setPrefs(patch) {
      const next = normalizePrefs({ ...prefs.get(), ...patch })
      prefs.set(next)
      ctx.storage.set(PREFS_KEY, next)
    },
    toggleCollapsed(key) {
      const next = { ...collapsed.get() }

      if (next[key]) {
        delete next[key]
      } else {
        next[key] = true
      }

      collapsed.set(next)
      ctx.storage.set(COLLAPSED_KEY, next)
    }
  }
}

// ---------------------------------------------------------------------------
// Strings (English first; other locales are added in their own bundles)
// ---------------------------------------------------------------------------

const EN = {
  title: 'Status',
  paneTitle: 'Chat status',
  group: {
    agents: 'Agents',
    sessions: 'Sessions',
    projects: 'Projects',
    noProject: 'No project',
    messaging: 'Messaging',
    all: 'All chats'
  },
  status: {
    'needs-input': 'Needs input',
    errored: 'Errored',
    unread: 'Unread',
    working: 'Working',
    draft: 'Draft',
    idle: 'Idle'
  },
  filter: {
    all: 'All statuses',
    some: (count, total) => `${count} of ${total} statuses`,
    reset: 'Show all statuses',
    needsYou: 'Needs you only'
  },
  needsYouCount: count => `${count} chats need you`,
  loading: 'Loading chats',
  loadError: 'Could not load chats.',
  retry: 'Try again',
  empty: 'No chats yet.',
  emptyFiltered: 'No chats match these filters.',
  untitled: 'Untitled chat',
  mainChat: label => `${label} (main chat)`,
  unavailable: {
    asleep: label => `${label} is asleep, so its chats are not listed.`,
    unreachable: label => `${label} could not be reached, so its chats are not listed.`
  },
  liveUnavailable: 'Live status is unavailable. Showing stored status only.',
  openFailed: 'Could not open that chat.',
  next: {
    command: 'Next chat that needs me',
    nothing: 'No chat needs you right now.'
  }
}

const JA = {
  title: 'ステータス',
  paneTitle: 'チャットの状態',
  group: {
    agents: 'エージェント',
    sessions: 'セッション',
    projects: 'プロジェクト',
    noProject: 'プロジェクトなし',
    messaging: 'メッセージング',
    all: 'すべてのチャット'
  },
  status: {
    'needs-input': '入力待ち',
    errored: 'エラー',
    unread: '未読',
    working: '実行中',
    draft: '下書き',
    idle: '待機中'
  },
  filter: {
    all: 'すべての状態',
    some: (count, total) => `${total} 件中 ${count} 件の状態`,
    reset: 'すべての状態を表示',
    needsYou: '要対応のみ'
  },
  needsYouCount: count => `要対応のチャット ${count} 件`,
  loading: 'チャットを読み込み中',
  loadError: 'チャットを読み込めませんでした。',
  retry: '再試行',
  empty: 'チャットはまだありません。',
  emptyFiltered: 'この条件に合うチャットはありません。',
  untitled: '無題のチャット',
  mainChat: label => `${label} (メインチャット)`,
  unavailable: {
    asleep: label => `${label} はスリープ中のため、そのチャットは表示されません。`,
    unreachable: label => `${label} に接続できないため、そのチャットは表示されません。`
  },
  liveUnavailable: 'ライブの状態を取得できません。保存済みの状態のみ表示しています。',
  openFailed: 'チャットを開けませんでした。',
  next: {
    command: '次の要対応チャット',
    nothing: '今、対応が必要なチャットはありません。'
  }
}

// ---------------------------------------------------------------------------
// Styles: disk plugins are not scanned by Tailwind, so layout lives here.
// Theme variables only, never hardcoded colors.
// ---------------------------------------------------------------------------

const CSS = `
.sss-panel{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;color:var(--ui-text-secondary)}
.sss-header{display:flex;flex-direction:column;gap:6px;padding:8px;border-bottom:1px solid var(--ui-stroke-secondary)}
.sss-header-row{display:flex;align-items:center;gap:6px;min-width:0}
.sss-switch{display:flex;align-items:center;gap:6px;margin-left:auto;cursor:pointer;color:var(--ui-text-secondary);font-size:11px;white-space:nowrap}
.sss-filter-item{display:flex;align-items:center;gap:6px}
.sss-dot{flex-shrink:0;width:8px;height:8px;border-radius:9999px;background:var(--ui-text-quaternary)}
.sss-dot[data-bucket=needs-input]{background:var(--portal-status-attention,var(--ui-status-warning))}
.sss-dot[data-bucket=errored]{background:var(--portal-text-danger,var(--dt-destructive))}
.sss-dot[data-bucket=unread]{background:var(--ui-success)}
.sss-dot[data-bucket=working]{background:var(--ui-accent)}
.sss-dot[data-bucket=draft]{background:transparent;border:1px solid var(--ui-text-quaternary)}
.sss-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:4px}
.sss-note{display:flex;align-items:center;gap:6px;padding:12px 8px;color:var(--ui-text-tertiary)}
.sss-group+.sss-group{margin-top:4px}
.sss-group-header{display:flex;align-items:center;gap:6px;width:100%;padding:4px;border-radius:4px;background:none;border:0;cursor:pointer;text-align:left;font-size:11px;color:var(--ui-text-tertiary)}
.sss-group-header:hover{background:var(--chrome-action-hover)}
.sss-group-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--ui-text-secondary)}
.sss-group-loudest,.sss-group-count{flex-shrink:0;white-space:nowrap}
.sss-group-loudest[data-bucket=needs-input],.sss-group-loudest[data-bucket=errored]{color:var(--ui-text-primary);font-weight:600}
.sss-row{display:flex;align-items:center;gap:8px;width:100%;padding:4px 6px;border-radius:4px;text-align:left}
.sss-row:hover,.sss-row[data-current=true]{background:var(--chrome-action-hover)}
.sss-row-text{display:flex;flex-direction:column;flex:1;min-width:0}
.sss-row-title,.sss-row-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sss-row-title{color:var(--ui-text-primary)}
.sss-row-meta{font-size:11px;color:var(--ui-text-quaternary)}
.sss-row-status{flex-shrink:0;font-size:11px;color:var(--ui-text-tertiary)}
.sss-row[data-bucket=needs-input] .sss-row-status,.sss-row[data-bucket=errored] .sss-row-status{color:var(--ui-text-primary);font-weight:600}
.sss-footer{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-top:1px solid var(--ui-stroke-secondary);font-size:11px;color:var(--ui-text-quaternary)}
`

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const SESSIONS_KEY = [ID, 'sessions']
const LIVE_KEY = [ID, 'live']

const loadSessions = () => collectSessions(host)
const focusedProfile = () => host.state.focusedSessionProfile?.get?.() || host.state.profile?.get?.() || null
// One active list per agent gateway that may hold a live chat (see liveRoutes).
const loadLiveFor = data => collectLive(host, liveRoutes(data?.rows ?? [], data?.agents ?? {}, focusedProfile()))
const loadLive = () => loadLiveFor(queryClient.getQueryData(SESSIONS_KEY))

function useSessions() {
  return useQuery({ queryKey: SESSIONS_KEY, queryFn: loadSessions, staleTime: 10000, refetchInterval: 30000 })
}

const focusedStoredId = () => host.state.focusedStoredSessionId?.get?.() ?? null

function useLive(store) {
  return useQuery({
    queryKey: LIVE_KEY,
    queryFn: async () => {
      const active = await loadLive()
      store.observeLive(active, focusedStoredId())

      return active
    },
    staleTime: 2000,
    retry: false,
    refetchInterval: query => pollInterval(query.state.data)
  })
}

function useProjectNames(owners) {
  const profiles = [...new Set(Object.values(owners).filter(owner => !owner.route).map(owner => owner.backendProfile))].sort()

  return useQuery({
    queryKey: [ID, 'projects', profiles.join(',')],
    queryFn: () => collectProjects(host, profiles),
    enabled: profiles.length > 0,
    staleTime: 300000,
    refetchInterval: 300000
  })
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

async function openRow(row, owner, event, t) {
  try {
    await host.openSession(row.id, openOptions(row, owner, event))
  } catch (error) {
    host.notify({ kind: 'error', message: `${t('openFailed')} ${errorText(error)}` })
  }
}

function StatusFilter({ prefs, store, t }) {
  const selected = new Set(prefs.buckets ?? STATUS_ORDER)
  const label = prefs.buckets == null ? t('filter.all') : t('filter.some', prefs.buckets.length, STATUS_ORDER.length)

  return jsxs(DropdownMenu, {
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs(Button, {
          variant: 'ghost',
          size: 'xs',
          children: [jsx('span', { children: label }), jsx(Codicon, { name: 'chevron-down', size: '0.75rem' })]
        })
      }),
      jsxs(DropdownMenuContent, {
        align: 'start',
        children: [
          ...STATUS_ORDER.map(bucket =>
            jsxs(
              DropdownMenuItem,
              {
                className: 'sss-filter-item',
                onSelect: event => {
                  // Keep the menu open, and read the store so quick toggles never use a stale render.
                  event.preventDefault()
                  store.setPrefs({ buckets: toggleBucket(store.prefs.get().buckets, bucket) })
                },
                children: [
                  jsx(Codicon, { name: 'check', style: { visibility: selected.has(bucket) ? 'visible' : 'hidden' } }),
                  jsx('span', { className: 'sss-dot', 'data-bucket': bucket, 'aria-hidden': true }),
                  jsx('span', { children: t(`status.${bucket}`) })
                ]
              },
              bucket
            )
          ),
          jsx(DropdownMenuSeparator, {}),
          jsx(DropdownMenuItem, {
            disabled: prefs.buckets == null,
            onSelect: () => store.setPrefs({ buckets: null }),
            children: t('filter.reset')
          })
        ]
      })
    ]
  })
}

function Header({ prefs, store, needsYou, t }) {
  return jsxs('div', {
    className: 'sss-header',
    // No inner title: the tab already names the panel.
    children: [
      jsx(SegmentedControl, {
        options: GROUP_MODES.map(mode => ({ id: mode, label: t(`group.${mode}`) })),
        value: prefs.mode,
        onChange: mode => store.setPrefs({ mode }),
        sizing: 'equal'
      }),
      jsxs('div', {
        className: 'sss-header-row',
        children: [
          jsx(StatusFilter, { prefs, store, t }),
          needsYou > 0 && jsx(Badge, { variant: 'warn', size: 'xs', title: t('needsYouCount', needsYou), children: String(needsYou) }),
          jsxs('label', {
            className: 'sss-switch',
            children: [
              jsx(Switch, {
                size: 'xs',
                checked: prefs.needsYouOnly,
                onCheckedChange: checked => store.setPrefs({ needsYouOnly: checked === true })
              }),
              jsx('span', { children: t('filter.needsYou') })
            ]
          })
        ]
      })
    ]
  })
}

function Row({ entry, owner, projectName, showAgent, showProject, current, t }) {
  const { row, bucket } = entry
  const title = isMainChat(row) ? t('mainChat', owner?.label || row.profile) : row.title || row.preview || t('untitled')
  const meta = [showAgent ? owner?.label || row.profile : null, showProject ? projectName : null, isMessagingRow(row) ? row.source : null]
    .filter(Boolean)
    .join(' · ')

  return jsxs(RowButton, {
    className: 'sss-row',
    'data-bucket': bucket,
    'data-current': current,
    title,
    onClick: event => void openRow(row, owner, event, t),
    children: [
      jsx(SessionStatusDot, { storedSessionId: row.id, session: row }),
      jsxs('span', {
        className: 'sss-row-text',
        children: [jsx('span', { className: 'sss-row-title', children: title }), meta && jsx('span', { className: 'sss-row-meta', children: meta })]
      }),
      jsx('span', { className: 'sss-row-status', children: t(`status.${bucket}`) })
    ]
  })
}

function Group({ group, mode, owners, projectNames, collapsed, store, currentId, t }) {
  const rows = group.entries.map(entry =>
    jsx(
      Row,
      {
        entry,
        owner: owners[agentKey(entry.row.connection_id, entry.row.profile)],
        projectName: projectNames[entry.row.project_id] || null,
        showAgent: mode !== 'agents' || group.kind === 'messaging',
        showProject: mode !== 'projects' || group.kind === 'messaging',
        current: currentId === entry.row.id,
        t
      },
      `${entry.row.connection_id}:${entry.row.id}`
    )
  )

  if (mode === 'sessions') {
    return jsx('div', { className: 'sss-group', children: rows })
  }

  const isCollapsed = Boolean(collapsed[group.key])
  const loudest = STATUS_ORDER[group.rank]

  return jsxs('section', {
    className: 'sss-group',
    children: [
      jsxs('button', {
        type: 'button',
        className: 'sss-group-header',
        'aria-expanded': !isCollapsed,
        onClick: () => store.toggleCollapsed(group.key),
        children: [
          jsx(DisclosureCaret, { open: !isCollapsed }),
          jsx('span', { className: 'sss-group-label', children: groupLabel(group, owners, projectNames, t) }),
          jsx('span', { className: 'sss-group-loudest', 'data-bucket': loudest, children: `${t(`status.${loudest}`)} ${group.counts[loudest]}` }),
          jsx('span', { className: 'sss-group-count', children: `/ ${group.entries.length}` })
        ]
      }),
      !isCollapsed && jsx('div', { children: rows })
    ]
  })
}

function Panel({ store }) {
  const t = usePluginI18n(ID)
  const prefs = useValue(store.prefs)
  const collapsed = useValue(store.collapsed)
  const erroredRuntime = useValue(store.errored)
  const unseen = useValue(store.unseen)
  const busyBySession = useValue(host.state.busyBySession)
  const currentId = useValue(host.state.focusedStoredSessionId)
  const sessions = useSessions()
  const live = useLive(store)
  const owners = sessions.data?.agents ?? {}
  const projectNames = useProjectNames(owners).data ?? {}
  const view = buildView(sessions.data?.rows ?? [], buildLive(live.data, erroredRuntime, busyBySession, unseen), prefs)

  let body

  if (sessions.isPending) {
    body = jsxs('div', { className: 'sss-note', children: [jsx(GlyphSpinner, {}), t('loading')] })
  } else if (sessions.isError) {
    body = jsxs('div', {
      className: 'sss-note',
      children: [t('loadError'), jsx(Button, { variant: 'ghost', size: 'xs', onClick: () => void sessions.refetch(), children: t('retry') })]
    })
  } else if (view.total === 0) {
    body = jsx('div', { className: 'sss-note', children: t('empty') })
  } else if (view.groups.length === 0) {
    body = jsx('div', { className: 'sss-note', children: t('emptyFiltered') })
  } else {
    body = view.groups.map(group =>
      jsx(Group, { group, mode: prefs.mode, owners, projectNames, collapsed, store, currentId, t }, group.key)
    )
  }

  const notes = [
    ...(sessions.data?.unavailable ?? []).map(item => t(`unavailable.${item.reason}`, item.label)),
    ...(live.isError ? [t('liveUnavailable')] : [])
  ]

  return jsxs('div', {
    className: 'sss-panel',
    children: [
      jsx(Header, { prefs, store, needsYou: view.needsYou, t }),
      jsx('div', { className: 'sss-body', children: body }),
      notes.length > 0 && jsx('div', { className: 'sss-footer', children: notes.map(note => jsx('div', { children: note }, note)) })
    ]
  })
}

/** Palette command and keybind action: open the next chat that needs you. */
async function openNextNeedsYou(store, t) {
  try {
    const sessions = await queryClient.ensureQueryData({ queryKey: SESSIONS_KEY, queryFn: loadSessions })
    let active

    try {
      active = await queryClient.ensureQueryData({ queryKey: LIVE_KEY, queryFn: () => loadLiveFor(sessions) })
    } catch {
      active = undefined
    }

    const live = buildLive(active, store.errored.get(), host.state.busyBySession.get(), store.unseen.get())
    const view = buildView(sessions?.rows ?? [], live, DEFAULT_PREFS)
    const next = nextNeedsYou(view.sorted, host.state.focusedStoredSessionId.get())

    if (!next) {
      host.notify({ kind: 'info', message: t('next.nothing') })
      return
    }

    const owner = sessions.agents?.[agentKey(next.row.connection_id, next.row.profile)]
    await host.openSession(next.row.id, openOptions(next.row, owner, null))
  } catch (error) {
    host.notify({ kind: 'error', message: `${t('openFailed')} ${errorText(error)}` })
  }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export default {
  id: ID,
  name: 'Session Status Sidebar',
  description: 'Every chat sorted by status (needs input, errored, unread, working) across agents and projects.',
  defaultEnabled: false,
  register(ctx) {
    ctx.i18n.register({ en: EN, ja: JA })

    const store = createStore(ctx)

    if (typeof document !== 'undefined') {
      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)
      ctx.onDispose(() => style.remove())
    }

    // Gateway events: track errors, and refresh the live list or the chat list soon after.
    let cancelLive = null
    let cancelList = null
    const later = (cancel, queryKey, ms) => {
      cancel?.()

      return ctx.setTimeout(() => void queryClient.invalidateQueries({ queryKey }), ms)
    }

    // Opening a chat marks it seen.
    const focus = host.state.focusedStoredSessionId

    if (focus && typeof focus.subscribe === 'function') {
      ctx.onDispose(focus.subscribe(id => store.clearSeen(id)))
    }

    ctx.onEvent('*', event => {
      if (event?.type === 'message.complete' && typeof event.session_id === 'string') {
        store.markFinished(event.session_id, focusedStoredId())
      }

      const previous = store.errored.get()
      const next = nextErrored(previous, event)

      if (next !== previous) {
        store.errored.set(next)
      }

      const refresh = invalidationFor(event?.type)

      if (refresh.live) {
        cancelLive = later(cancelLive, LIVE_KEY, 300)
      }

      if (refresh.sessions) {
        cancelList = later(cancelList, SESSIONS_KEY, 1500)
      }
    })
    ctx.onDispose(() => {
      cancelLive?.()
      cancelList?.()
    })

    ctx.register({
      id: 'panel',
      area: 'panes',
      title: ctx.i18n.t('paneTitle'),
      // Join the right sidebar as a tab beside Overview. placement 'right' alone let the
      // pane land in its own column in a live test; the dock hint anchors it to Overview.
      data: {
        placement: 'right',
        collapsible: true,
        dock: { pane: 'portal-overview', pos: 'center' },
        width: '300px',
        // Same size as core's tab icons (Files, Terminal); 'inbox' has a pixel-icon twin in the portal shell.
        tabLead: () => jsx(Codicon, { name: 'inbox', size: '0.8125rem' })
      },
      render: () => jsx(Panel, { store })
    })

    // Unbound by default so it cannot clash with core or another plugin; bind it in keyboard settings.
    const runNext = () => void openNextNeedsYou(store, ctx.i18n.t)
    const nextLabel = ctx.i18n.t('next.command')

    ctx.register({
      id: 'next-needs-you-key',
      area: KEYBINDS_AREA,
      data: { id: `${ID}.nextNeedsYou`, category: 'view', defaults: [], label: nextLabel, run: runNext }
    })
    ctx.register({
      id: 'next-needs-you',
      area: PALETTE_AREA,
      data: {
        id: `${ID}.nextNeedsYou`,
        label: nextLabel,
        action: `${ID}.nextNeedsYou`,
        keywords: ['needs input', 'waiting', 'unread', 'errored', 'triage', 'inbox', 'status'],
        run: runNext
      }
    })

    return store
  }
}
