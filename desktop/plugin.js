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

  return { key: `agent:${connectionId}:${row.profile}`, kind: 'agent', connectionId, profile: row.profile }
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
// Plugin entry
// ---------------------------------------------------------------------------

export default {
  id: 'session-status-sidebar',
  name: 'Session Status Sidebar',
  description: 'Every chat sorted by status across agents and projects (early, not usable yet).',
  defaultEnabled: false,
  register() {}
}
