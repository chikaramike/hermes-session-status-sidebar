/**
 * Session Status Sidebar: a Hermes Desktop panel that lists every chat sorted
 * by status (needs input, errored, unread, working) across agents and projects.
 *
 * Early: the model below is tested; the panel is not registered yet. Off by
 * default. See README.md and https://github.com/NousResearch/hermes-agent/issues/167238
 *
 * Plain ESM, loaded uncompiled. Only `@hermes/plugin-sdk`, `react` and
 * `react/jsx-runtime` may be imported.
 */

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

  if (row.unread) {
    return 'unread'
  }

  if (has(state.busy, row.id) || row.is_active) {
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
 * Rows worth listing: conversations only, not archived or hidden, first copy
 * of each id. Keeps the input order.
 */
export function listableRows(rows) {
  const seen = new Set()

  return rows.filter(row => {
    if (NON_CHAT_SOURCES.has(normalizeSource(row.source)) || row.archived || row.hidden || seen.has(row.id)) {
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
 * Read every agent's stored chats. An agent that fails is listed in
 * `unavailable` (once per remote connection) and is never retried on the
 * local route: that fallback re-reads this machine's chats under the wrong
 * agent.
 * @returns {Promise<{ rows: object[], agents: Record<string, object>, unavailable: object[] }>}
 */
export async function collectSessions(api) {
  const roster = await api.agents()
  const agents = Array.isArray(roster) ? roster : Array.isArray(roster?.agents) ? roster.agents : []
  let routes = []

  if (typeof api.profileRoutes === 'function' && agents.some(agent => agent.connectionKind !== 'local')) {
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
      route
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

  return { rows, agents: owners, unavailable }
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
export function buildLive(active, erroredRuntime, busyBySession) {
  const busy = new Set(active?.working ?? [])

  for (const [runtimeId, isBusy] of Object.entries(busyBySession || {})) {
    if (isBusy) {
      busy.add(toStored(active, runtimeId))
    }
  }

  return {
    needsInput: new Set(active?.waiting ?? []),
    errored: new Set([...(erroredRuntime || [])].map(runtimeId => toStored(active, runtimeId))),
    busy
  }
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
  'message.start'
])
const LIST_EVENTS = new Set(['error', 'message.complete', 'sessions.changed'])

/** Which queries a gateway event should refresh. */
export function invalidationFor(type) {
  return { live: LIVE_EVENTS.has(type), sessions: LIST_EVENTS.has(type) }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export default {
  id: 'session-status-sidebar',
  name: 'Session Status Sidebar',
  description: 'Every chat sorted by status across agents and projects (early, not usable yet).',
  defaultEnabled: false,
  register() {}
}
