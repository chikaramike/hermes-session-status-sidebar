/**
 * Chat Status Sidebar: a Hermes Desktop panel that lists chats sorted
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
  coarseElapsed,
  Codicon,
  ColorSwatches,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DisclosureCaret,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  fmtDateTime,
  GlyphSpinner,
  host,
  KEYBINDS_AREA,
  PALETTE_AREA,
  PROFILE_SWATCHES,
  queryClient,
  RowButton,
  SearchField,
  SegmentedControl,
  SidebarRowLead,
  Switch,
  usePluginI18n,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'session-status-sidebar'

// ---------------------------------------------------------------------------
// Model: pure functions, no SDK or React. Unit-tested under Node (test/).
// ---------------------------------------------------------------------------

/** Status buckets, most urgent first. Unread ranks above Working on purpose
 *  (the issue's order), which differs from core's order. */
export const STATUS_ORDER = Object.freeze(['needs-input', 'errored', 'unread', 'working', 'draft', 'idle', 'unknown'])

export const RANK = Object.freeze(Object.fromEntries(STATUS_ORDER.map((bucket, index) => [bucket, index])))

const has = (set, id) => Boolean(set && typeof set.has === 'function' && set.has(id))

/**
 * The status bucket for one stored session row.
 * @param {object} row  A collected row (carries `connection_id` and `profile`).
 * @param {{ covered?: Set<string>, needsInput?: Set<string>, errored?: Set<string>, busy?: Set<string>, unseen?: Set<string> }} [live]
 *   Live sets keyed by `rowKey`; `covered` holds the agents (`agentKey`) whose
 *   live status was read. A chat of an agent that was not read is 'unknown',
 *   never Idle: a failed, skipped or unpolled owner is not evidence of idle.
 */
export function statusBucket(row, live) {
  const state = live || {}
  const key = rowKey(row)

  if (has(state.needsInput, key)) {
    return 'needs-input'
  }

  if (has(state.errored, key)) {
    return 'errored'
  }

  // The row's own stored unread flag is a stored fact, but a live running turn
  // still shows Working until busy clears (a multi-step turn can advance
  // last_active past last_read_at while still streaming). When live status is
  // ambiguous, keep the stored unread fact instead of hiding it as unknown.
  if (row.unread && (!has(state.busy, key) || has(state.ambiguous, key))) {
    return 'unread'
  }

  // The open gateway listed a live chat with this id but did not prove whose
  // it is: Status unavailable, never another agent's status or a tracked Unread.
  if (has(state.ambiguous, key)) {
    return 'unknown'
  }

  // A turn the plugin saw finish on a read owner while you were elsewhere.
  // It waits until busy clears, so it turns Unread with core's green dot.
  // Backend read watermarks clear unseen through `reconcileUnseenWithRows` on
  // fresh list fetches rather than here, so a stale cached row can never hide
  // a newer completion before its own list refreshes.
  if (has(state.unseen, key) && !has(state.busy, key)) {
    return 'unread'
  }

  if (has(state.busy, key)) {
    return 'working'
  }

  if (!row.message_count) {
    return 'draft'
  }

  // The stored is_active flag ("touched in the last 5 minutes") is not live
  // evidence, so it no longer stands in for Working.
  return has(state.covered, ownerKeyOfRow(row)) ? 'idle' : 'unknown'
}

/** Latest activity in Unix seconds (`last_active`, else `started_at`, else 0). */
export function activityTime(row) {
  const value = Number(row.last_active ?? row.started_at ?? 0)

  return Number.isFinite(value) ? value : 0
}

/** Numeric positive backend read watermark (`last_read_at`), else 0. */
function readWatermark(row) {
  const value = Number(row?.last_read_at)

  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * True when the backend's `last_read_at` watermark proves this chat was
 * marked read at or after its latest activity (`last_read_at > 0` and
 * `row.unread !== true`). A missing/null watermark ("never tracked") or `0`
 * (explicitly marked unread) proves nothing and returns false.
 */
export function isReadOnBackend(row) {
  if (!row || row.unread === true) {
    return false
  }

  const lastRead = readWatermark(row)

  return lastRead > 0 && lastRead >= activityTime(row)
}

/** Most urgent first; equal rank by latest activity, then id for a stable order. */
export function compareEntries(a, b) {
  return a.rank - b.rank || activityTime(b.row) - activityTime(a.row) || rowKey(a.row).localeCompare(rowKey(b.row))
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

export const GROUP_MODES = Object.freeze(['sessions', 'pinned', 'projects', 'agents'])

/** Whether the stored session row is pinned on its gateway. */
export const isPinnedRow = row => Boolean(row?.pinned)

/** One agent = one profile on one connection (the same profile name can live on two machines). */
export const agentKey = (connectionId, profile) => `agent:${connectionId || 'local'}:${profile}`

function groupIdentity(row, mode) {
  if (mode === 'sessions') {
    return { key: 'all', kind: 'all' }
  }

  if (mode === 'pinned') {
    return { key: 'pinned', kind: 'pinned' }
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
 * Group sorted entries (from `sortRows`) by agent, project, or one flat list
 * (`sessions` or `pinned`). Entries keep their sorted order inside a group. A
 * group ranks by its most urgent chat, then its latest activity, then key.
 * @param {{ row: object, bucket: string, rank: number }[]} sorted
 * @param {'sessions' | 'pinned' | 'projects' | 'agents'} mode  Unknown values mean 'sessions'.
 */
export function groupRows(sorted, mode) {
  const resolved = GROUP_MODES.includes(mode) ? mode : 'sessions'
  const groups = new Map()

  for (const entry of sorted) {
    if (resolved === 'pinned' && !isPinnedRow(entry.row)) {
      continue
    }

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
 * agents' main chats), not empty drafts, first copy of each owner-scoped id
 * (connection + profile + id: a copied or imported history can share an id
 * with another owner's chat). Keeps the input order.
 */
export function listableRows(rows) {
  const seen = new Set()

  return rows.filter(row => {
    const key = rowKey(row)

    // message_count 0 = an empty draft; core's Chats list hides those too.
    if (NON_CHAT_SOURCES.has(normalizeSource(row.source)) || row.archived || (row.hidden && !isMainChat(row)) || row.message_count === 0 || seen.has(key)) {
      return false
    }

    seen.add(key)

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

const LIVE_REMOTE_TIMEOUT_MS = 8000

const errorText = error => (error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error))

/**
 * Store read problems an otherwise successful list page reports: `errors`
 * (a profile store that could not be read) and `storage` (stores flagged
 * corrupt). Non-empty means the page may be missing chats.
 */
export function pageProblems(page) {
  const errors = Array.isArray(page?.errors) ? page.errors.filter(Boolean) : []
  const storage = page?.storage
  const corrupt = Array.isArray(storage) ? storage.length > 0 : Boolean(storage && typeof storage === 'object' && Object.keys(storage).length > 0)

  return errors.length > 0 || corrupt
}

/** Why an agent could not be listed: a sleeping cloud machine, or anything else. */
export function unavailableReason(error) {
  return /machine_asleep/.test(errorText(error)) ? 'asleep' : 'unreachable'
}

/**
 * The route for an agent's chat list and row clicks: the registry's route,
 * else one built from the roster row. Local agents are pinned to
 * `connectionId: 'local'` too: a null route goes to the active connection,
 * so with a remote primary it would read that machine's same-named profile
 * as "this device" (core `api/client.ts` capabilityScoped notes the same).
 */
export function routeFor(agent, routes) {
  if (!agent) {
    return null
  }

  const connectionId = agent.connectionId || 'local'
  const match = (routes || []).find(route => route.connectionId === connectionId && route.profile === agent.profile)

  return (
    match ?? {
      connectionId,
      mode: agent.connectionKind === 'local' || connectionId === 'local' ? 'local' : 'remote',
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

        return {
          agent,
          route,
          backendProfile,
          sessions: Array.isArray(page?.sessions) ? page.sessions : [],
          // A successful response can still carry store read errors: the list is then incomplete.
          reason: pageProblems(page) ? 'degraded' : undefined
        }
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
      model: agent.model || agent.profileMetadata?.model || null,
      route,
      liveRoute: liveRouteFor(agent, routes),
      // A missing kind is unknown, never 'remote': an unknown ssh or cloud entry must never be polled.
      kind: agent.connectionKind || (connectionId === 'local' ? 'local' : 'unknown'),
      // Its chat list loaded this cycle (a passive read): the source answered.
      listed: !reason || reason === 'degraded'
    }

    if (reason) {
      const local = agent.connectionKind === 'local'
      const reportKey = `${reason}:${local || reason === 'degraded' ? key : connectionId}`

      if (!reported.has(reportKey)) {
        reported.add(reportKey)
        unavailable.push({
          connectionId,
          label: local || reason === 'degraded' ? `${agent.connectionLabel || connectionId} / ${agent.profile}` : agent.connectionLabel || connectionId,
          reason
        })
      }

      // A degraded page still lists the chats it could read.
      if (reason !== 'degraded') {
        continue
      }
    }

    for (const row of sessions) {
      rows.push({ ...row, connection_id: connectionId, profile: agent.profile, backend_profile: backendProfile })
    }
  }

  for (const row of await collectMainChats(api, owners, rows, now, agents)) {
    rows.push(row)
  }

  return { rows, agents: owners, unavailable }
}

/**
 * The connection the active gateway belongs to: the SDK's `connectionId`, or
 * 'local' when it is unset and every roster agent is local. null when it
 * cannot be told (an unset id with remote agents in the roster).
 */
export function activeConnection(api, agents) {
  const value = api?.state?.connectionId?.get?.()

  if (typeof value === 'string' && value) {
    return value
  }

  return (agents || []).every(agent => (agent.connectionId || 'local') === 'local') ? 'local' : null
}

function mainChatRowsFor(connectionId, result, owners, seen, now) {
  const out = []

  for (const profile of Array.isArray(result?.profiles) ? result.profiles : []) {
    const main = profile?.canonical_session
    const owner = Object.values(owners).find(item => item.connectionId === connectionId && item.backendProfile === profile?.name)
    const id = main && (main.resolved_id || main.id)
    const key = owner && id ? scopedKey(connectionId, owner.profile, id) : null

    if (!key || seen.has(key)) {
      continue
    }

    seen.add(key)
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
      connection_id: connectionId,
      profile: owner.profile,
      backend_profile: owner.backendProfile,
      model: profile?.model || null,
      ...(main.id && main.id !== id ? { _lineage_root_id: main.id } : {})
    })
  }

  return out
}

/**
 * Agents' main chats. The stored-session list never returns hidden rows, so
 * read each profile's `canonical_session` from `profiles.list` (one call per
 * connection; it reads every profile's store without dialing their backends;
 * core's roster polls it too). Reads the active gateway through `host.request`
 * when its connection can be told, plus each distinct non-active remote (URL)
 * connection whose chat list loaded through `host.requestProfile` (never ssh,
 * cloud, unknown or non-active local connections). Rows are bound to the
 * connection that answered and use the live tip id. `include_sessions` is a
 * read; core may repair a recoverably archived main chat while answering it,
 * which is core behavior, not a plugin write.
 */
async function collectMainChats(api, owners, rows, now, agents) {
  const activeId = activeConnection(api, agents)
  const queries = []

  if (typeof api.request === 'function' && activeId) {
    queries.push({
      connectionId: activeId,
      read: () => api.request('profiles.list', { include_sessions: true })
    })
  }

  if (typeof api.requestProfile === 'function') {
    const remoteByConnection = new Map()

    for (const owner of Object.values(owners || {})) {
      if (owner.kind !== 'remote' || owner.listed !== true || !owner.liveRoute || owner.connectionId === activeId) {
        continue
      }

      const existing = remoteByConnection.get(owner.connectionId)

      if (!existing || (existing.backendProfile !== 'default' && owner.backendProfile === 'default')) {
        remoteByConnection.set(owner.connectionId, owner)
      }
    }

    for (const [connectionId, owner] of remoteByConnection) {
      queries.push({
        connectionId,
        read: () => api.requestProfile(owner.liveRoute, 'profiles.list', { include_sessions: true }, LIVE_REMOTE_TIMEOUT_MS)
      })
    }
  }

  if (queries.length === 0) {
    return []
  }

  const results = await Promise.all(
    queries.map(async ({ connectionId, read }) => {
      try {
        return { connectionId, result: await read() }
      } catch {
        return { connectionId, result: null }
      }
    })
  )

  const seen = new Set(rows.map(rowKey))
  const out = []

  for (const { connectionId, result } of results) {
    if (result) {
      out.push(...mainChatRowsFor(connectionId, result, owners, seen, now))
    }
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
// Live state. Every status key is owner-scoped: connection + profile + stored
// id (`rowKey`), so the same durable id on two owners never shares a status.
// ---------------------------------------------------------------------------

/** Owner-scoped identity of one stored chat. Profile names cannot hold a newline. */
export const scopedKey = (connectionId, profile, id) => `${connectionId || 'local'}\n${profile}\n${id}`

/** `scopedKey` for a collected row (rows carry `connection_id` and `profile`). */
export const rowKey = row => scopedKey(row.connection_id, row.profile, row.id)

/** The agent (`agentKey`) a scoped key belongs to. */
export function ownerOfKey(key) {
  const [connectionId, profile] = String(key).split('\n')

  return agentKey(connectionId, profile)
}

const ownerKeyOfRow = row => agentKey(row.connection_id || 'local', row.profile)

/**
 * The agent whose gateway this window already has open: the only gateway the
 * plugin asks for live status. The SDK has no request that is guaranteed not
 * to start a stopped backend (`requestProfile` may cold-spawn one), so other
 * agents are never polled and show "Status unavailable" instead of Idle.
 * Matches the SDK's active connection and socket profile against the roster
 * (roster profile or its backend profile); null when nothing matches.
 */
export function openGatewayOwner(owners, connectionId, profile) {
  const connection = connectionId || 'local'
  const name = String(profile || '').trim() || 'default'
  const list = Object.values(owners || {}).filter(owner => owner.connectionId === connection)

  return list.find(owner => owner.profile === name) ?? list.find(owner => owner.backendProfile === name) ?? null
}

/**
 * The open gateway owner derived from SDK `host.state`: prefers
 * `gatewayProfile` (the window socket's actual home profile, which does not
 * move with tile focus across connections), falling back to `profile` on older
 * Desktop builds.
 */
export function openGatewayOwnerForState(owners, state) {
  const read = name => state?.[name]?.get?.() ?? null

  return openGatewayOwner(owners, read('connectionId'), read('gatewayProfile') || read('profile'))
}

const emptyLive = () => ({
  byRuntime: {},
  models: {},
  waiting: new Set(),
  working: new Set(),
  covered: new Set(),
  failed: new Map(),
  ambiguous: new Set()
})

/**
 * Parse the open gateway's `session.active_list` for `owner` (the open
 * agent): each live chat's runtime `id`, stored id (`session_key`) and
 * `status` (waiting = an approval or question is pending).
 *
 * Parity with core's Chats sidebar, which keys live status by chat id and
 * takes ownership from the per-profile stored lists. The list names no
 * profile, and a launch gateway that serves several profiles lists all of
 * their live chats. So an unlabelled item goes to the one collected owner on
 * the open connection whose rows hold that stored id. When two or more
 * owners there hold it (a copied or imported history), each of their rows
 * shows Status unavailable. An id no collected row holds is left out. An
 * item that names a profile (and connection) is matched to that owner.
 *
 * `owners` is the collected roster; `rows` the collected rows. Coverage
 * (absence means not live) is claimed for the open agent only. A response
 * without a `sessions` array establishes nothing.
 */
/**
 * The stored ids a loaded row answers to: its own id plus its compression
 * lineage (`_lineage_root_id`, `_lineage_ids`), the same aliases core's
 * `lineageAliases` uses, so a live status keyed to the root or an
 * intermediate segment reaches the loaded tip row.
 */
export function rowAliases(row) {
  const ids = new Set([row.id])

  if (typeof row._lineage_root_id === 'string' && row._lineage_root_id) {
    ids.add(row._lineage_root_id)
  }

  for (const id of Array.isArray(row._lineage_ids) ? row._lineage_ids : []) {
    if (typeof id === 'string' && id) {
      ids.add(id)
    }
  }

  return ids
}

export function parseActiveList(result, owner, options) {
  const live = emptyLive()

  if (!owner) {
    return live
  }

  if (!Array.isArray(result?.sessions)) {
    live.failed.set(owner.key, 'malformed session.active_list response')

    return live
  }

  live.covered.add(owner.key)

  const owners = Object.values(options?.owners ?? { [owner.key]: owner }).filter(item => item.connectionId === owner.connectionId)
  const ownerByProfile = new Map(owners.map(item => [item.profile, item]))
  const holders = new Map()

  // alias -> owner key -> { holder, ids: loaded row ids of that owner answering to the alias }
  for (const row of Array.isArray(options?.rows) ? options.rows : []) {
    const holder = (row.connection_id || 'local') === owner.connectionId && ownerByProfile.get(row.profile)

    if (!holder) {
      continue
    }

    for (const alias of rowAliases(row)) {
      const byOwner = holders.get(alias) ?? new Map()
      const entry = byOwner.get(holder.key) ?? { holder, ids: new Set() }
      entry.ids.add(row.id)
      byOwner.set(holder.key, entry)
      holders.set(alias, byOwner)
    }
  }

  // The keys a status for `stored` lands on for one owner: its loaded rows
  // answering to that id (lineage aliases included), else the id itself.
  const keysFor = (target, stored) => {
    const ids = holders.get(stored)?.get(target.key)?.ids

    return [...(ids?.size ? ids : [stored])].map(id => scopedKey(target.connectionId, target.profile, id))
  }

  for (const item of result.sessions) {
    if (!item || typeof item.id !== 'string') {
      continue
    }

    const stored = typeof item.session_key === 'string' && item.session_key ? item.session_key : item.id
    const profile = typeof item.profile === 'string' && item.profile ? item.profile : null
    const connection = typeof item.connectionId === 'string' && item.connectionId ? item.connectionId : null
    let target = null

    if (profile || connection) {
      if (profile && (!connection || connection === owner.connectionId)) {
        target = owners.find(item_ => item_.profile === profile || item_.backendProfile === profile) ?? null
      }
    } else {
      const byOwner = holders.get(stored)

      if (byOwner?.size > 1) {
        for (const { holder } of byOwner.values()) {
          for (const key of keysFor(holder, stored)) {
            live.ambiguous.add(key)
          }
        }

        continue
      }

      target = byOwner ? [...byOwner.values()][0].holder : null
    }

    if (!target) {
      continue
    }

    const keys = keysFor(target, stored)
    const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : null
    live.byRuntime[item.id] = keys[0]

    for (const key of keys) {
      if (model) {
        live.models[key] = model
      }

      if (item.status === 'waiting') {
        live.waiting.add(key)
      } else if (item.status === 'working' || item.status === 'starting') {
        live.working.add(key)
      }
    }
  }

  return live
}

const activeListParams = owner => {
  const profile = owner?.backendProfile || owner?.profile

  return profile ? { profile } : {}
}

/**
 * Live status from the open gateway only (`host.request` on the socket the
 * window already holds; it never dials another backend). Passes the open
 * owner's backend profile so a shared-primary multiplexed gateway routes the
 * read to that profile's authority rather than the socket's launch profile.
 * Never throws: a failed read is recorded in `failed`, and no owner is then
 * covered. With no open owner nothing is covered and nothing is asked.
 */
export async function collectLive(api, owner, options) {
  if (!owner || typeof api.request !== 'function') {
    return emptyLive()
  }

  try {
    return parseActiveList(await api.request('session.active_list', activeListParams(owner)), owner, options)
  } catch (error) {
    const live = emptyLive()
    live.failed.set(owner.key, errorText(error))

    return live
  }
}

/**
 * Agents whose live status may be asked of their own session handler with
 * `host.requestProfile`: on a remote (URL) connection whose chat list loaded
 * this cycle, other than the open agent. For such a source the Desktop
 * sends the request over the connection it already holds (or opens a socket
 * to the URL); it starts no process, and the server routes it only to an
 * agent it already serves, refusing others (core `gateway/session_controls.py`
 * `_sibling_for`). Local, ssh and cloud sources can start or wake a backend,
 * so they are never asked and show Status unavailable, except that agents
 * on this device are asked when the user turns on `readLocal` (the switch says
 * it may start a stopped agent's gateway). ssh and cloud are never asked.
 */
export function remoteLiveOwners(owners, openOwner, { readLocal = false } = {}) {
  return Object.values(owners || {}).filter(
    owner =>
      (owner.kind === 'remote' || (readLocal && owner.kind === 'local')) &&
      owner.listed === true &&
      owner.liveRoute &&
      owner.key !== openOwner?.key
  )
}

// Sockets held open for polled remote agents (owner key -> release). Without
// a hold, a route that does not ride the window's own connection would open
// and close a socket on every poll (core #93594). Local routes are exempt in
// core, and only remote agents are polled here.
const retained = new Map()

// Holds are a lease renewed by each poll. When polling stops (the pane is
// hidden, collapsed or unmounted, or the window is in the background) and no
// poll renews the lease, every hold is released. Longer than the slowest
// poll (15 s) plus its request timeout.
export const SOCKET_LEASE_MS = 45000
let leaseTimer = null

function renewLease() {
  if (leaseTimer !== null) {
    globalThis.clearTimeout(leaseTimer)
    leaseTimer = null
  }

  if (retained.size > 0) {
    leaseTimer = globalThis.setTimeout(releaseRemoteSockets, SOCKET_LEASE_MS)
    leaseTimer?.unref?.()
  }
}

/** Number of sockets currently held (for tests). */
export function heldSocketCount() {
  return retained.size
}

/**
 * Hold sockets for exactly `owners` that are on another connection than the
 * window's; release any no longer held. Agents on the window's own
 * connection ride its existing socket, and a held secondary there would be a
 * second socket to the same backend (core `ridesPrimaryBackend` notes).
 */
export function retainRemoteSockets(api, owners, activeConnectionId = null) {
  const held = owners.filter(owner => !activeConnectionId || owner.connectionId !== activeConnectionId)
  const keep = new Set(held.map(owner => owner.key))

  for (const [key, release] of retained) {
    if (!keep.has(key)) {
      retained.delete(key)
      release()
    }
  }

  if (typeof api.retainProfileSocket !== 'function') {
    return
  }

  for (const owner of held) {
    if (!retained.has(owner.key)) {
      retained.set(owner.key, api.retainProfileSocket(owner.liveRoute))
    }
  }

  renewLease()
}

/** Release every held socket (polling stopped, pane unmounted, or plugin disposed). */
export function releaseRemoteSockets() {
  for (const [key, release] of retained) {
    retained.delete(key)
    release()
  }

  renewLease()
}

/**
 * Live status for every agent the plugin may ask: the open agent through
 * the window's own gateway (`host.request`), and each `remoteLiveOwners`
 * agent through `host.requestProfile`. A per-agent answer comes from that
 * agent's own handler, so its items are that agent's. One agent failing
 * leaves only that agent uncovered.
 */
export async function collectAllLive(api, openOwner, options) {
  const owners = options?.owners ?? {}
  const rows = Array.isArray(options?.rows) ? options.rows : []
  const remotes = typeof api.requestProfile === 'function' ? remoteLiveOwners(owners, openOwner, { readLocal: options?.readLocal === true }) : []

  // A one-shot read (the next-chat command) takes no holds and leaves the pane's holds as they are.
  if (options?.retain !== false) {
    retainRemoteSockets(api, remotes, options?.activeConnectionId ?? openOwner?.connectionId ?? null)
  }

  const parts = await Promise.all([
    collectLive(api, openOwner, options),
    ...remotes.map(async owner => {
      const own = { owners: { [owner.key]: owner }, rows: rows.filter(row => agentKey(row.connection_id || 'local', row.profile) === owner.key) }

      try {
        return parseActiveList(
          await api.requestProfile(owner.liveRoute, 'session.active_list', activeListParams(owner), LIVE_REMOTE_TIMEOUT_MS),
          owner,
          own
        )
      } catch (error) {
        const live = emptyLive()
        live.failed.set(owner.key, errorText(error))

        return live
      }
    })
  ])

  const merged = emptyLive()

  for (const part of parts) {
    Object.assign(merged.byRuntime, part.byRuntime)
    Object.assign(merged.models, part.models)

    for (const name of ['waiting', 'working', 'covered', 'ambiguous']) {
      for (const value of part[name]) {
        merged[name].add(value)
      }
    }

    for (const [key, value] of part.failed) {
      merged.failed.set(key, value)
    }
  }

  return merged
}

/**
 * Live status for one owner alone, using the same transport and eligibility
 * rules as `collectAllLive`: the open owner through `host.request`, a
 * `remoteLiveOwners` owner through `host.requestProfile`, and null (not asked)
 * for any other owner (ssh, cloud, unknown, or local with readLocal off).
 * Never takes socket holds (one-shot read).
 */
export async function collectOwnerLive(api, owner, openOwner, options) {
  if (!owner) {
    return null
  }

  const owners = options?.owners ?? {}
  const rows = Array.isArray(options?.rows) ? options.rows : []

  if (openOwner && owner.key === openOwner.key) {
    return collectLive(api, owner, { owners, rows })
  }

  const allowed =
    typeof api.requestProfile === 'function' &&
    remoteLiveOwners(owners, openOwner, { readLocal: options?.readLocal === true }).some(item => item.key === owner.key)

  if (!allowed) {
    return null
  }

  const own = { owners: { [owner.key]: owner }, rows: rows.filter(row => agentKey(row.connection_id || 'local', row.profile) === owner.key) }

  try {
    return parseActiveList(
      await api.requestProfile(owner.liveRoute, 'session.active_list', activeListParams(owner), LIVE_REMOTE_TIMEOUT_MS),
      owner,
      own
    )
  } catch (error) {
    const live = emptyLive()
    live.failed.set(owner.key, errorText(error))

    return live
  }
}

/**
 * Replace one owner's live slice inside the cached live state, keeping every
 * other owner's coverage, statuses and runtime mappings intact.
 */
export function mergeOwnerLive(existing, ownerKey, ownerLive) {
  const merged = emptyLive()

  if (existing) {
    for (const [runtimeId, key] of Object.entries(existing.byRuntime || {})) {
      if (ownerOfKey(key) !== ownerKey) {
        merged.byRuntime[runtimeId] = key
      }
    }

    for (const [key, model] of Object.entries(existing.models || {})) {
      if (ownerOfKey(key) !== ownerKey) {
        merged.models[key] = model
      }
    }

    for (const name of ['waiting', 'working', 'ambiguous']) {
      for (const key of existing[name] || []) {
        if (ownerOfKey(key) !== ownerKey) {
          merged[name].add(key)
        }
      }
    }

    for (const key of existing.covered || []) {
      if (key !== ownerKey) {
        merged.covered.add(key)
      }
    }

    for (const [key, value] of existing.failed || []) {
      if (key !== ownerKey) {
        merged.failed.set(key, value)
      }
    }
  }

  if (ownerLive) {
    Object.assign(merged.byRuntime, ownerLive.byRuntime)
    Object.assign(merged.models, ownerLive.models)

    for (const key of ownerLive.waiting || []) {
      merged.working.delete(key)
      merged.ambiguous.delete(key)
      merged.waiting.add(key)
    }

    for (const key of ownerLive.working || []) {
      merged.waiting.delete(key)
      merged.ambiguous.delete(key)
      merged.working.add(key)
    }

    for (const name of ['covered', 'ambiguous']) {
      for (const value of ownerLive[name] || []) {
        merged[name].add(value)
      }
    }

    for (const [key, value] of ownerLive.failed || []) {
      merged.failed.set(key, value)
    }

    // If an item became ambiguous on this read, clear any stale working/waiting,
    // model and runtime mappings pointing at those keys.
    for (const key of merged.ambiguous) {
      merged.working.delete(key)
      merged.waiting.delete(key)
      delete merged.models[key]
    }

    for (const [runtimeId, key] of Object.entries(merged.byRuntime)) {
      if (merged.ambiguous.has(key)) {
        delete merged.byRuntime[runtimeId]
      }
    }
  }

  return merged
}

/**
 * Keep newer per-owner live slices from `cached` when an older full poll
 * resolves after targeted owner reads, applying `incoming` for every other
 * owner so slow remotes are not dropped.
 */
export function preserveOwners(incoming, cached, keepOwners) {
  if (!keepOwners?.size || !cached) {
    return incoming
  }

  const merged = emptyLive()

  const copyFrom = (source, match) => {
    if (!source) {
      return
    }

    for (const [runtimeId, key] of Object.entries(source.byRuntime || {})) {
      if (match(ownerOfKey(key))) {
        merged.byRuntime[runtimeId] = key
      }
    }

    for (const [key, model] of Object.entries(source.models || {})) {
      if (match(ownerOfKey(key))) {
        merged.models[key] = model
      }
    }

    for (const name of ['waiting', 'working', 'ambiguous']) {
      for (const key of source[name] || []) {
        if (match(ownerOfKey(key))) {
          merged[name].add(key)
        }
      }
    }

    for (const key of source.covered || []) {
      if (match(key)) {
        merged.covered.add(key)
      }
    }

    for (const [key, value] of source.failed || []) {
      if (match(key)) {
        merged.failed.set(key, value)
      }
    }
  }

  copyFrom(incoming, owner => !keepOwners.has(owner))
  copyFrom(cached, owner => keepOwners.has(owner))

  for (const key of merged.ambiguous) {
    merged.working.delete(key)
    merged.waiting.delete(key)
    delete merged.models[key]
  }

  for (const [runtimeId, key] of Object.entries(merged.byRuntime)) {
    if (merged.ambiguous.has(key)) {
      delete merged.byRuntime[runtimeId]
    }
  }

  return merged
}

/**
 * Which owner a gateway event names. An event tagged with `profile` (and
 * `connectionId`, when present) is matched to that owner among `owners` on
 * the open connection; no match means the event is ignored (null). An
 * untagged event returns '' (attributed later by chat id, like core). A
 * connection-only tag names nobody (null).
 */
export function eventOwner(event, owner, owners) {
  if (!owner || !event) {
    return null
  }

  const connectionId = typeof event.connectionId === 'string' && event.connectionId ? event.connectionId : null
  const profile = typeof event.profile === 'string' && event.profile ? event.profile : null

  if (!connectionId && !profile) {
    return ''
  }

  if (!profile || (connectionId && connectionId !== owner.connectionId)) {
    return null
  }

  const match = Object.values(owners || { [owner.key]: owner }).find(
    item => item.connectionId === owner.connectionId && (item.profile === profile || item.backendProfile === profile)
  )

  return match ? match.key : null
}

/**
 * Errored runtime ids: an `error` event marks a session, its next
 * `message.start` clears it. With `ownerKey`, the entry is stored as
 * `<ownerKey>\n<runtime id>` so it can only ever map through that owner.
 */
export function nextErrored(errored, event, ownerKey) {
  const runtimeId = event && typeof event.session_id === 'string' ? event.session_id : null
  const sessionId = runtimeId && ownerKey ? `${ownerKey}\n${runtimeId}` : runtimeId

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

/**
 * The live sets `statusBucket` reads, all keyed by `scopedKey`. Runtime ids
 * (core's busy map, error events) count only when the open gateway's active
 * list maps them to an owner; an unmapped runtime id is dropped rather than
 * guessed. `covered` holds the agents whose live status was actually read.
 */
export function buildLive(active, erroredRuntime, busyBySession, unseen) {
  const byRuntime = active?.byRuntime ?? {}
  const busy = new Set(active?.working ?? [])
  const errored = new Set()

  for (const [runtimeId, isBusy] of Object.entries(busyBySession || {})) {
    if (isBusy && byRuntime[runtimeId]) {
      busy.add(byRuntime[runtimeId])
    }
  }

  const covered = new Set(active?.covered ?? [])

  for (const entry of erroredRuntime || []) {
    const split = String(entry).lastIndexOf('\n')
    const ownerKey = split === -1 ? null : entry.slice(0, split)
    const runtimeId = split === -1 ? entry : entry.slice(split + 1)
    const key = byRuntime[runtimeId]

    // An owner-qualified error maps only to that owner's chat.
    if (key && (!ownerKey || ownerOfKey(key) === ownerKey)) {
      errored.add(key)
    }
  }

  return {
    known: covered.size > 0,
    covered,
    failed: new Map(active?.failed ?? []),
    unseen: new Set(unseen || []),
    needsInput: new Set(active?.waiting ?? []),
    ambiguous: new Set(active?.ambiguous ?? []),
    errored,
    busy
  }
}

/**
 * Finished, unseen chats the plugin tracks itself. Core's green "finished,
 * unread" dot lives in browser state the SDK cannot read, so mirror its rule:
 * a chat that was working at the last poll and no longer is, while you are in
 * another chat, becomes unseen. Only an owner this poll actually read can
 * finish a chat: a failed, skipped or switched-away owner proves nothing. A
 * chat that was only waiting does not (you answered it). Working again, or
 * focused, clears it. Returns the same Set when nothing changed.
 */
export function nextUnseen(unseen, previousActive, active, focusedKey) {
  const next = new Set(unseen)
  const covered = active?.covered ?? new Set()
  const ambiguous = active?.ambiguous ?? new Set()
  const running = new Set([...(active?.working ?? []), ...(active?.waiting ?? [])])

  for (const key of previousActive?.working ?? []) {
    if (!running.has(key) && !ambiguous.has(key) && key !== focusedKey && covered.has(ownerOfKey(key))) {
      next.add(key)
    }
  }

  // An ambiguous id proves nothing about this owner's chat: drop any unseen mark.
  for (const key of ambiguous) {
    next.delete(key)
  }

  for (const key of running) {
    next.delete(key)
  }

  if (focusedKey) {
    next.delete(focusedKey)
  }

  return next.size === unseen.size && [...next].every(key => unseen.has(key)) ? unseen : next
}

/** Latest known `last_read_at` watermark for `key` (or any lineage alias) in `rows`, else 0. */
function rowReadWatermark(rows, key) {
  if (!Array.isArray(rows) || !key) {
    return 0
  }

  let max = 0

  for (const row of rows) {
    let matched = rowKey(row) === key

    if (!matched) {
      for (const id of rowAliases(row)) {
        if (scopedKey(row.connection_id, row.profile, id) === key) {
          matched = true
          break
        }
      }
    }

    if (matched) {
      const mark = readWatermark(row)

      if (mark > max) {
        max = mark
      }
    }
  }

  return max
}

/**
 * Return `active` with `keys` removed from `active.working` (leaving every
 * other field and still-working chat intact), so a manually cleared or already
 * event-observed completion is not re-added by the next idle live poll.
 */
function dropWorkingKeys(active, keys) {
  if (!active?.working?.size || !keys?.size) {
    return active
  }

  let next = null

  for (const key of keys) {
    if (active.working.has(key)) {
      next ??= new Set(active.working)
      next.delete(key)
    }
  }

  return next ? { ...active, working: next } : active
}

/**
 * Drop plugin-tracked unseen keys whose freshly fetched persisted row proves
 * the chat was read on the backend (for example on Hermes Mobile or another
 * Desktop window). Clears both the row's key and any compression lineage alias
 * keys for the same owner, since the backend stamps `last_read_at` across the
 * lineage.
 *
 * When `options.meta` / `options.fetchSeq` are supplied, a mark is only
 * cleared if the list read started after that mark was recorded (`fetchSeq > seq`)
 * AND the row's `last_read_at` strictly exceeds the watermark already present
 * when that completion was observed (`readWatermark(row) > baseline`). That
 * prevents stale cached rows or in-flight snapshots from erasing a newer
 * completion. Returns the same Set when nothing changed.
 */
export function reconcileUnseenWithRows(unseen, rows, options) {
  if (!unseen || unseen.size === 0 || !Array.isArray(rows) || rows.length === 0) {
    return unseen
  }

  const fetchSeq = options?.fetchSeq
  const meta = options?.meta
  let next = null

  for (const row of rows) {
    if (!isReadOnBackend(row)) {
      continue
    }

    const lastRead = readWatermark(row)

    for (const id of rowAliases(row)) {
      const key = scopedKey(row.connection_id, row.profile, id)

      if (!(next ?? unseen).has(key)) {
        continue
      }

      const info = meta?.get(key)

      if (info && lastRead <= info.baseline) {
        continue
      }

      if (fetchSeq != null && info && fetchSeq <= info.seq) {
        continue
      }

      next ??= new Set(unseen)
      next.delete(key)
    }
  }

  return next ?? unseen
}

/** Poll the live list faster while something is working or waiting. */
export function pollInterval(active) {
  return active && (active.waiting.size > 0 || active.working.size > 0) ? 5000 : 15000
}

/**
 * The focused chat's scoped key: the SDK's connection-qualified focus owner,
 * matched against the roster like `openGatewayOwner`. null when unknown.
 */
export function focusKey(owners, focusOwner, storedId) {
  if (!storedId || !focusOwner) {
    return null
  }

  const owner = openGatewayOwner(owners, focusOwner.connectionId, focusOwner.profile)

  return owner ? scopedKey(owner.connectionId, owner.profile, storedId) : null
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
// message.start and session.info come first for a new chat, so its row appears as soon as core's does.
const LIST_EVENTS = new Set(['error', 'message.complete', 'message.start', 'session.info', 'sessions.changed'])

/** Which queries a gateway event should refresh. */
export function invalidationFor(type) {
  return { live: LIVE_EVENTS.has(type), sessions: LIST_EVENTS.has(type) }
}

/** Debounce for event-driven list refreshes, the same scale as the live refresh. */
export const LIST_REFRESH_MS = 250

/**
 * The roster owner whose chat list an event concerns: the profile (and
 * connection, when present) it is tagged with, else the open agent for an
 * untagged event (the window's own socket). null when it cannot be told.
 */
export function listOwnerFor(event, owners, openOwner) {
  const profile = typeof event?.profile === 'string' && event.profile ? event.profile : null
  const connectionId = typeof event?.connectionId === 'string' && event.connectionId ? event.connectionId : null

  if (!profile && !connectionId) {
    return openOwner ?? null
  }

  if (!profile) {
    return null
  }

  const connection = connectionId ?? openOwner?.connectionId ?? null

  return (
    Object.values(owners || {}).find(
      owner => owner.connectionId === connection && (owner.profile === profile || owner.backendProfile === profile)
    ) ?? null
  )
}

/**
 * Whether one agent's chat list may be re-read on its own. Only agents the
 * last full sweep listed, on the same route and with the same request the
 * sweep uses (nothing new is asked): the open agent; agents on remote (URL)
 * connections; agents on this device only when readLocal is on. ssh, cloud
 * and unknown-kind agents wait for the regular sweep.
 */
export function mayRefreshOwnerList(owner, openOwner, readLocal = false) {
  if (!owner || owner.listed !== true || !owner.route) {
    return false
  }

  if (openOwner && owner.key === openOwner.key) {
    return true
  }

  return owner.kind === 'remote' || (owner.kind === 'local' && readLocal === true)
}

/** Stamp freshly fetched persisted rows with their owner's connection and profile fields. */
function stampOwnerRows(owner, sessions) {
  return sessions.map(row => ({ ...row, connection_id: owner.connectionId, profile: owner.profile, backend_profile: owner.backendProfile }))
}

/**
 * Replace one owner's listed rows with a fresh page, keeping every other
 * owner's rows and this owner's main chat (main chats come from
 * profiles.list, not from the listing).
 */
export function patchOwnerRows(data, owner, sessions) {
  const mine = row => agentKey(row.connection_id || 'local', row.profile) === owner.key
  const fresh = stampOwnerRows(owner, sessions)
  const ids = new Set(fresh.map(row => row.id))
  const mains = (data.rows ?? []).filter(row => mine(row) && row.hidden === true && !ids.has(row.id))

  return { ...data, rows: [...(data.rows ?? []).filter(row => !mine(row)), ...fresh, ...mains] }
}

/** Whether `after` introduces any visible chat row that `before` did not list. */
export function hasNewVisibleRows(before, after) {
  const seen = new Set(listableRows(before?.rows ?? []).map(rowKey))

  return listableRows(after?.rows ?? []).some(row => !seen.has(rowKey(row)))
}

/**
 * Coalesce per-key refresh requests: while a refresh for a key is waiting or
 * running, more requests for it do not start another; one that arrives while
 * it runs schedules a single follow-up. `schedule(fn, ms)` returns a cancel.
 * A request with a shorter delay pulls a waiting refresh forward.
 */
export function createListRefresher(run, schedule, delay = LIST_REFRESH_MS) {
  const entries = new Map()

  const fire = async key => {
    const entry = entries.get(key)

    if (!entry) {
      return
    }

    entry.cancel = null
    entry.running = true

    try {
      await run(key)
    } catch {
      // A failed refresh leaves the cached list as it was.
    } finally {
      entry.running = false

      if (entry.again) {
        entry.again = false
        entry.ms = delay
        entry.cancel = schedule(() => void fire(key), delay)
      } else {
        entries.delete(key)
      }
    }
  }

  return {
    request(key, ms = delay) {
      const entry = entries.get(key)

      if (entry) {
        if (entry.running) {
          entry.again = true
        } else if (entry.cancel && ms < entry.ms) {
          entry.cancel()
          entry.ms = ms
          entry.cancel = schedule(() => void fire(key), ms)
        }

        return
      }

      const created = { running: false, again: false, ms, cancel: null }
      entries.set(key, created)
      created.cancel = schedule(() => void fire(key), ms)
    },
    pending: () => entries.size,
    cancelAll() {
      for (const entry of entries.values()) {
        entry.cancel?.()
      }

      entries.clear()
    }
  }
}

// ---------------------------------------------------------------------------
// Panel state: preferences and view (pure), store (ctx.storage-backed)
// ---------------------------------------------------------------------------

export const DEFAULT_PREFS = Object.freeze({ mode: 'sessions', buckets: null, needsYouOnly: false, readLocal: false })

/** Saved preferences, with anything unknown dropped. `buckets: null` means all statuses. */
export function normalizePrefs(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const chosen = Array.isArray(value.buckets) ? new Set(value.buckets) : null

  return {
    mode: GROUP_MODES.includes(value.mode) ? value.mode : DEFAULT_PREFS.mode,
    buckets: chosen ? STATUS_ORDER.filter(bucket => chosen.has(bucket)) : null,
    needsYouOnly: value.needsYouOnly === true,
    // Opt-in: asking an agent on this device may start its gateway if it is stopped.
    readLocal: value.readLocal === true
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

/** Split a search query into NFKC-normalized lowercase terms (empty array when blank). */
export function searchTokens(query) {
  if (typeof query !== 'string') {
    return []
  }

  return query.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function searchTextFor(entry, context) {
  const { row, bucket } = entry
  const owners = context?.owners
  const projectNames = context?.projectNames
  const liveModels = context?.liveModels
  const t = context?.t
  const owner = owners?.[agentKey(row.connection_id, row.profile)]
  const key = rowKey(row)
  const rawModel = liveModels?.[key] || row.model || owner?.model
  // Search what the row displays: main chats show their localized main-chat label (not hidden "Bot Chat"),
  // and untitled chats fall back to preview or the localized "Untitled chat" label.
  const displayTitle = isMainChat(row)
    ? typeof t === 'function'
      ? t('mainChat', owner?.label || row.profile)
      : owner?.label || row.profile
    : row.title || row.preview || (typeof t === 'function' ? t('untitled') : '')

  return [
    displayTitle,
    owner?.label,
    row.profile,
    owner?.connectionId && owner.connectionId !== 'local' ? owner.connectionLabel : null,
    projectNames?.[row.project_id],
    formatModelName(rawModel),
    rawModel,
    isMessagingRow(row) ? row.source : null,
    typeof t === 'function' ? t(`status.${bucket}`) : bucket
  ]
    .filter(Boolean)
    .join('\n')
    .normalize('NFKC')
    .toLowerCase()
}

/** Narrow sorted entries to those matching every whitespace-separated term. */
export function filterBySearch(entries, queryOrTokens, context) {
  const tokens = Array.isArray(queryOrTokens) ? queryOrTokens : searchTokens(queryOrTokens)

  if (tokens.length === 0) {
    return entries
  }

  return entries.filter(entry => {
    const haystack = searchTextFor(entry, context)

    return tokens.every(token => haystack.includes(token))
  })
}

/** Everything the panel shows, from stored rows, live sets, preferences and optional search context. */
export function buildView(rows, live, prefs, searchContext = null) {
  const sorted = sortRows(listableRows(rows), live)
  const filtered = filterRows(sorted, prefs.buckets, prefs.needsYouOnly)
  const tokens = searchTokens(searchContext?.query)
  const searched = tokens.length > 0 ? filterBySearch(filtered, tokens, searchContext) : filtered

  return {
    total: sorted.length,
    pinnedTotal: sorted.filter(entry => isPinnedRow(entry.row)).length,
    needsYou: sorted.filter(entry => NEEDS_YOU.has(entry.bucket)).length,
    // Needs input or Errored: the only counts that earn the amber "act now" tone.
    urgent: sorted.filter(entry => entry.bucket === 'needs-input' || entry.bucket === 'errored').length,
    sorted,
    groups: groupRows(searched, prefs.mode)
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

  if (group.kind === 'pinned') {
    return t('group.pinned')
  }

  return group.kind === 'messaging' ? t('group.messaging') : t('group.all')
}

/**
 * The chat "Next chat that needs me" opens: the most urgent Needs input,
 * Errored or Unread chat. From one of those, step to the next and wrap, so
 * repeated use walks the queue. null when nothing needs you.
 */
export function nextNeedsYou(sorted, currentKey) {
  const queue = sorted.filter(entry => NEEDS_YOU.has(entry.bucket))

  if (queue.length === 0) {
    return null
  }

  const index = queue.findIndex(entry => rowKey(entry.row) === currentKey)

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
// v2 holds owner-scoped keys; v1 held bare ids, which are ambiguous across owners and are dropped.
const UNSEEN_KEY = 'unseen.v2'
const UNSEEN_MAX = 200
const COLLAPSED_KEY = 'collapsed.v1'

function createStore(ctx) {
  const savedCollapsed = ctx.storage.get(COLLAPSED_KEY, {})
  const prefs = atom(normalizePrefs(ctx.storage.get(PREFS_KEY, null)))
  const collapsed = atom(savedCollapsed && typeof savedCollapsed === 'object' && !Array.isArray(savedCollapsed) ? savedCollapsed : {})
  const search = atom('')
  const errored = atom(new Set())
  const savedUnseen = ctx.storage.get(UNSEEN_KEY, [])
  const unseen = atom(new Set(Array.isArray(savedUnseen) ? savedUnseen.filter(key => typeof key === 'string' && key.split('\n').length === 3) : []))
  const unseenMeta = new Map()
  let clock = 0
  let liveClock = 0
  let appliedFullLiveSeq = 0
  const appliedOwnerLiveSeq = new Map()
  const workingFloorByKey = new Map()
  const workingBaselineByKey = new Map()
  let lastActive = null

  const recordWorkingFloor = keys => {
    if (!keys?.size) {
      return
    }

    const floor = ++liveClock

    for (const key of keys) {
      workingFloorByKey.delete(key)
      workingFloorByKey.set(key, floor)
    }

    while (workingFloorByKey.size > UNSEEN_MAX) {
      const oldest = workingFloorByKey.keys().next().value
      workingFloorByKey.delete(oldest)
    }
  }

  const setUnseen = next => {
    if (next !== unseen.get()) {
      unseen.set(next)
      ctx.storage.set(UNSEEN_KEY, [...next].slice(-UNSEEN_MAX))
    }
  }

  return {
    prefs,
    collapsed,
    search,
    errored,
    unseen,
    setSearch(next) {
      search.set(typeof next === 'string' ? next : '')
    },
    /** Capture a monotonic sequence before starting a persisted list read. */
    beginFetch() {
      return ++clock
    },
    /** Capture a monotonic sequence before starting a live status read. */
    beginLive() {
      return ++liveClock
    },
    /**
     * Feed each live poll: chats that stopped working while you were elsewhere
     * become unseen. When `options.liveSeq` is supplied, snapshots started
     * before a newer applied live read are ignored (returns `false`) so an
     * out-of-order sweep or poll cannot overwrite fresher status or resurrect
     * cleared Unread marks. Returns the effective snapshot when applied.
     */
    observeLive(active, focusedKey, options) {
      const liveSeq = options?.liveSeq
      const ownerKey = options?.ownerKey
      let effective = active
      let preservedOwners = null

      if (liveSeq != null) {
        if (ownerKey) {
          const floor = Math.max(appliedFullLiveSeq, appliedOwnerLiveSeq.get(ownerKey) ?? 0)

          if (liveSeq <= floor) {
            return false
          }
        } else {
          if (liveSeq <= appliedFullLiveSeq) {
            return false
          }

          const newer = new Set()

          for (const [key, seq] of appliedOwnerLiveSeq) {
            if (seq > liveSeq) {
              newer.add(key)
            }
          }

          if (newer.size > 0) {
            preservedOwners = newer
            effective = preserveOwners(active, options?.cachedLive ?? lastActive, newer)
          }
        }
      }

      if (liveSeq != null && effective?.working?.size && workingFloorByKey.size > 0) {
        const staleKeys = new Set()

        for (const key of effective.working) {
          const floor = workingFloorByKey.get(key)

          if (floor != null) {
            const keyOwner = ownerOfKey(key)
            const fromCache = (ownerKey && keyOwner !== ownerKey) || (preservedOwners && preservedOwners.has(keyOwner))

            if (fromCache || floor > liveSeq) {
              staleKeys.add(key)
            } else {
              workingFloorByKey.delete(key)
            }
          }
        }

        if (staleKeys.size > 0) {
          effective = dropWorkingKeys(effective, staleKeys)
        }
      }

      const previous = unseen.get()
      const next = nextUnseen(previous, lastActive, effective, focusedKey)

      for (const key of previous) {
        if (!next.has(key)) {
          unseenMeta.delete(key)
        }
      }

      for (const key of next) {
        if (!previous.has(key)) {
          // Never backdate a newly observed completion before an earlier list
          // snapshot; only a list read started strictly after this observation
          // with an advanced last_read_at watermark can clear it. Prefer the
          // watermark captured when the chat was first seen working so a sweep
          // carrying a post-completion read between polls does not lock the
          // baseline at that read.
          const baseline = workingBaselineByKey.has(key)
            ? workingBaselineByKey.get(key)
            : rowReadWatermark(options?.baselineRows, key)
          workingBaselineByKey.delete(key)
          unseenMeta.set(key, { seq: ++clock, baseline })
        }
      }

      if (effective?.working) {
        for (const key of workingBaselineByKey.keys()) {
          if (!effective.working.has(key)) {
            workingBaselineByKey.delete(key)
          }
        }

        if (Array.isArray(options?.baselineRows)) {
          for (const key of effective.working) {
            if (!workingBaselineByKey.has(key)) {
              workingBaselineByKey.set(key, rowReadWatermark(options.baselineRows, key))
            }
          }
        }
      } else {
        workingBaselineByKey.clear()
      }

      setUnseen(next)
      lastActive = effective

      if (liveSeq != null) {
        if (ownerKey) {
          appliedOwnerLiveSeq.set(ownerKey, liveSeq)
        } else {
          appliedFullLiveSeq = liveSeq

          for (const [key, seq] of appliedOwnerLiveSeq) {
            if (seq <= liveSeq) {
              appliedOwnerLiveSeq.delete(key)
            }
          }
        }
      }

      return effective
    },
    /** A finished turn (message.complete) from `ownerKey`'s gateway for a chat you are not in. */
    markFinished(runtimeId, focusedKey, ownerKey, baselineRows) {
      const key = lastActive?.byRuntime?.[runtimeId]

      if (key && (!ownerKey || ownerOfKey(key) === ownerKey)) {
        // Drop from lastActive.working so a pending idle poll will not re-add
        // this same completion after it is focused or manually cleared.
        const finished = new Set([key])
        const baseline = workingBaselineByKey.has(key)
          ? workingBaselineByKey.get(key)
          : rowReadWatermark(baselineRows, key)
        workingBaselineByKey.delete(key)
        lastActive = dropWorkingKeys(lastActive, finished)
        recordWorkingFloor(finished)

        if (key !== focusedKey && !unseen.get().has(key)) {
          unseenMeta.set(key, { seq: ++clock, baseline })
          setUnseen(new Set(unseen.get()).add(key))
        }
      }
    },
    /**
     * Opening a chat clears it. `key` is the focused chat's scoped key; when
     * the owner is unknown, a bare stored id clears only if exactly one
     * owner holds that id.
     */
    clearSeen(key, storedId) {
      let target = key && unseen.get().has(key) ? key : null

      if (!target && !key && storedId) {
        const matches = [...unseen.get()].filter(item => item.split('\n')[2] === storedId)
        target = matches.length === 1 ? matches[0] : null
      }

      if (target) {
        unseenMeta.delete(target)
        workingBaselineByKey.delete(target)
        const cleared = new Set([target])
        lastActive = dropWorkingKeys(lastActive, cleared)
        recordWorkingFloor(cleared)
        const next = new Set(unseen.get())
        next.delete(target)
        setUnseen(next)
      }
    },
    /** Drop locally tracked unseen marks for freshly fetched chats the backend already marks read. */
    reconcileRead(rows, fetchSeq) {
      const previous = unseen.get()
      const next = reconcileUnseenWithRows(previous, rows, { fetchSeq, meta: unseenMeta })

      if (next !== previous) {
        const removed = new Set()

        for (const key of previous) {
          if (!next.has(key)) {
            removed.add(key)
            unseenMeta.delete(key)
            workingBaselineByKey.delete(key)
          }
        }

        lastActive = dropWorkingKeys(lastActive, removed)
        recordWorkingFloor(removed)
        setUnseen(next)
      }
    },
    /** Clear every locally tracked unseen mark (client-side only; never writes the gateway). */
    clearAllSeen() {
      const previous = unseen.get()

      if (previous.size > 0) {
        for (const key of previous) {
          workingBaselineByKey.delete(key)
        }

        lastActive = dropWorkingKeys(lastActive, previous)
        recordWorkingFloor(previous)
        unseenMeta.clear()
        setUnseen(new Set())
      }
    },
    setPrefs(patch) {
      const before = prefs.get()
      const next = normalizePrefs({ ...before, ...patch })
      prefs.set(next)
      ctx.storage.set(PREFS_KEY, next)

      // Turning local reads on or off changes who is asked: refresh live status now.
      if (next.readLocal !== before.readLocal) {
        void queryClient.invalidateQueries({ queryKey: LIVE_KEY })
      }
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
    pinned: 'Pinned',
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
    unknown: 'Status unavailable',
    draft: 'Draft',
    idle: 'Idle'
  },
  age: {
    now: 'now',
    minute: 'm',
    hour: 'h',
    day: 'd'
  },
  filter: {
    all: 'All statuses',
    some: (count, total) => `${count} of ${total} statuses`,
    reset: 'Show all statuses',
    needsYou: 'Needs you only'
  },
  menu: {
    open: 'Open',
    openTab: 'Open in new tab',
    markRead: 'Mark as read',
    clearUnread: 'Clear unread',
    color: 'Color',
    colorClear: 'No color'
  },
  readLocal: {
    label: 'Also read agents on this device',
    hint: 'Ask agents on this device for live status too. If an agent is stopped, this starts its gateway, which also runs its bots and scheduled jobs.'
  },
  needsYouCount: count => (count === 1 ? '1 chat needs you. Click to show only chats that need you.' : `${count} chats need you. Click to show only chats that need you.`),
  loading: 'Loading chats',
  loadError: 'Could not load chats.',
  retry: 'Try again',
  empty: 'No chats yet.',
  emptyPinned: 'No pinned chats.',
  emptyPinnedFiltered: 'No pinned chats match these filters.',
  emptyPinnedSearch: 'No pinned chats match your search.',
  emptyPinnedSearchFiltered: 'No pinned chats match your search and filters.',
  emptyFiltered: 'No chats match these filters.',
  emptySearch: 'No chats match your search.',
  emptySearchFiltered: 'No chats match your search and filters.',
  search: {
    placeholder: 'Search chats...',
    label: 'Search chats'
  },
  pinned: 'Pinned',
  untitled: 'Untitled chat',
  mainChat: label => `${label} (main chat)`,
  unavailable: {
    asleep: label => `${label} is asleep, so its chats are not listed.`,
    unreachable: label => `${label} could not be reached, so its chats are not listed.`,
    degraded: label => `${label}: some chats could not be read, so this list may be incomplete.`
  },
  liveUnavailable: 'Live status could not be read. Showing stored status only.',
  liveOthers: 'Live status is read from the agent open in this window and from agents on remote connections. Agents on this device (unless turned on in the status menu), SSH or cloud connections show Status unavailable.',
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
    pinned: 'ピン留め',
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
    unknown: '状態不明',
    draft: '下書き',
    idle: '待機中'
  },
  age: {
    now: 'たった今',
    minute: '分',
    hour: '時間',
    day: '日'
  },
  filter: {
    all: 'すべての状態',
    some: (count, total) => `${total} 件中 ${count} 件の状態`,
    reset: 'すべての状態を表示',
    needsYou: '要対応のみ'
  },
  menu: {
    open: '開く',
    openTab: '新しいタブで開く',
    markRead: '既読にする',
    clearUnread: '未読をクリア',
    color: '色',
    colorClear: '色なし'
  },
  readLocal: {
    label: 'このデバイスのエージェントも取得',
    hint: 'このデバイスのエージェントからもライブの状態を取得します。停止中のエージェントはゲートウェイが起動し、ボットや予定ジョブも動き出します。'
  },
  needsYouCount: count => `要対応のチャット ${count} 件。クリックで要対応のみ表示します。`,
  loading: 'チャットを読み込み中',
  loadError: 'チャットを読み込めませんでした。',
  retry: '再試行',
  empty: 'チャットはまだありません。',
  emptyPinned: 'ピン留めされたチャットはありません。',
  emptyPinnedFiltered: 'この条件に合うピン留めされたチャットはありません。',
  emptyPinnedSearch: '検索に一致するピン留めされたチャットはありません。',
  emptyPinnedSearchFiltered: '検索とフィルターに一致するピン留めされたチャットはありません。',
  emptyFiltered: 'この条件に合うチャットはありません。',
  emptySearch: '検索に一致するチャットはありません。',
  emptySearchFiltered: '検索とフィルターに一致するチャットはありません。',
  search: {
    placeholder: 'チャットを検索...',
    label: 'チャットを検索'
  },
  pinned: 'ピン留め',
  untitled: '無題のチャット',
  mainChat: label => `${label} (メインチャット)`,
  unavailable: {
    asleep: label => `${label} はスリープ中のため、そのチャットは表示されません。`,
    unreachable: label => `${label} に接続できないため、そのチャットは表示されません。`,
    degraded: label => `${label}: 一部のチャットを読み込めなかったため、一覧が不完全な可能性があります。`
  },
  liveUnavailable: 'ライブの状態を取得できません。保存済みの状態のみ表示しています。',
  liveOthers: 'ライブの状態は、このウィンドウで開いているエージェントとリモート接続のエージェントから取得します。このデバイスのエージェント（ステータスメニューでオンにした場合を除く）と SSH、クラウド接続のエージェントは状態不明と表示されます。',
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
.sss-tabs{width:100%;max-width:100%}
.sss-tabs button{min-width:0;padding-inline:2px}
.sss-tab-label{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sss-header-row{display:flex;align-items:center;gap:6px;min-width:0}
.sss-search{width:100%}
.sss-header .sss-search{opacity:0.75}
.sss-header .sss-search:hover,.sss-header .sss-search:focus-within,.sss-header .sss-search-active{opacity:1}
.sss-switch{display:flex;align-items:center;gap:6px;margin-left:auto;cursor:pointer;color:var(--ui-text-secondary);font-size:11px;white-space:nowrap}
.sss-filter-item{display:flex;align-items:center;gap:6px}
.sss-risk-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.sss-risk-hint{font-size:0.6875rem;line-height:1.3;color:var(--ui-text-tertiary);white-space:normal;max-width:16rem}
.sss-dot{flex-shrink:0;width:8px;height:8px;border-radius:9999px;background:var(--ui-text-quaternary)}
.sss-dot[data-bucket=needs-input]{background:var(--portal-status-attention,var(--ui-status-warning))}
.sss-dot[data-bucket=errored]{background:var(--portal-text-danger,var(--dt-destructive))}
.sss-dot[data-bucket=unread]{background:var(--ui-success)}
.sss-dot[data-bucket=working]{background:var(--ui-accent)}
.sss-dot[data-bucket=unknown]{background:transparent;border:1px dashed var(--ui-text-quaternary)}
.sss-dot[data-bucket=draft]{background:transparent;border:1px solid var(--ui-text-quaternary)}
.sss-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:4px}
.sss-note{display:flex;align-items:center;gap:6px;padding:12px 8px;color:var(--ui-text-tertiary)}
.sss-group+.sss-group{margin-top:4px}
.sss-group-header{display:flex;align-items:center;gap:6px;width:100%;padding:4px;border-radius:4px;background:none;border:0;cursor:pointer;text-align:left;font-size:11px;color:var(--ui-text-tertiary)}
.sss-group-header:hover{background:var(--chrome-action-hover)}
.sss-group-header-static{cursor:default}
.sss-group-header-static:hover{background:none}
.sss-group-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--ui-text-secondary)}
.sss-group-loudest,.sss-group-count{flex-shrink:0;white-space:nowrap}
.sss-group-loudest[data-bucket=needs-input],.sss-group-loudest[data-bucket=errored]{color:var(--ui-text-primary);font-weight:600}
.sss-row{display:flex;align-items:center;gap:8px;width:100%;padding:4px 6px;border-radius:4px;text-align:left}
.sss-row:hover,.sss-row[data-current=true]{background:var(--chrome-action-hover)}
.sss-row-text{display:flex;flex-direction:column;flex:1;min-width:0}
.sss-row-title-line{display:flex;align-items:center;gap:4px;min-width:0}
.sss-row-title,.sss-row-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sss-row-title{min-width:0;color:var(--ui-text-primary)}
.sss-pin{display:inline-flex;align-items:center;flex-shrink:0;color:var(--portal-text-danger,var(--ui-red))}
.sss-row-meta{font-size:11px;color:var(--ui-text-quaternary)}
.sss-swatches{padding:8px}
.sss-count{cursor:pointer;border:0}
.sss-spin{color:var(--ui-accent);font-size:0.875rem}
.sss-row-status{flex-shrink:0;font-size:11px;color:var(--ui-text-tertiary)}
.sss-row[data-bucket=working] .sss-row-status{color:var(--ui-accent)}
.sss-row[data-bucket=needs-input] .sss-row-status,.sss-row[data-bucket=errored] .sss-row-status{font-weight:600}
.sss-row[data-bucket=needs-input] .sss-row-status{color:var(--portal-status-attention,var(--ui-status-warning))}
.sss-row[data-bucket=errored] .sss-row-status{color:var(--portal-text-danger,var(--dt-destructive))}
.sss-row[data-bucket=unread] .sss-row-status{color:var(--ui-success)}
.sss-footer{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-top:1px solid var(--ui-stroke-secondary);font-size:11px;color:var(--ui-text-quaternary)}
`

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const SESSIONS_KEY = [ID, 'sessions']
const LIVE_KEY = [ID, 'live']

const loadSessions = () => collectSessions(host)
const atomValue = name => host.state[name]?.get?.() ?? null
// Live status comes only from the gateway this window already has open (see openGatewayOwner).
const openOwnerFor = data => openGatewayOwnerForState(data?.agents ?? {}, host.state)
const loadLiveFor = (data, prefs = DEFAULT_PREFS, retain = true) =>
  collectAllLive(host, openOwnerFor(data), {
    owners: data?.agents ?? {},
    rows: data?.rows ?? [],
    activeConnectionId: atomValue('connectionId'),
    readLocal: prefs.readLocal === true,
    retain
  })
const currentKeyFor = data => focusKey(data?.agents ?? {}, atomValue('focusedSessionOwner'), atomValue('focusedStoredSessionId'))

/**
 * Re-read one owner's chat list (the same route and request as the full
 * sweep) and patch it into the cached list. Any failure, a degraded page, or
 * a cache without that owner leaves the cache untouched. When `syncLive` is
 * on and the page introduces a newly visible chat, read that owner's live
 * status against the patched rows and update the live cache before publishing
 * the row, so a working new chat renders Working (spinning) on its first frame
 * instead of flashing Idle until the next poll. Returns whether it patched.
 */
export async function refreshOwnerList(api, client, ownerKey, options) {
  const owner = client.getQueryData(SESSIONS_KEY)?.agents?.[ownerKey]

  if (!owner || typeof api.listPersistedSessions !== 'function') {
    return false
  }

  const fetchSeq = options?.beginFetch?.()
  const beforeRows = client.getQueryData(SESSIONS_KEY)?.rows
  let page

  try {
    page = await api.listPersistedSessions(owner.route, { profile: owner.backendProfile, limit: SESSION_LIMIT })
  } catch {
    return false
  }

  if (!Array.isArray(page?.sessions) || pageProblems(page)) {
    return false
  }

  const latest = client.getQueryData(SESSIONS_KEY)
  const current = latest?.agents?.[ownerKey]

  if (!current) {
    return false
  }

  let patched = patchOwnerRows(latest, current, page.sessions)
  let finalOwner = current

  if (options?.syncLive && hasNewVisibleRows(latest, patched)) {
    const readLive = data => {
      const target = data.agents?.[ownerKey]

      if (!target) {
        return Promise.resolve(null)
      }

      const openOwner = typeof options.openOwner === 'function' ? options.openOwner(data) : null
      const readLocal = typeof options.readLocal === 'function' ? options.readLocal() === true : options.readLocal === true

      return collectOwnerLive(api, target, openOwner, {
        owners: data.agents,
        rows: data.rows,
        readLocal
      })
    }

    let liveSeq = options.beginLive?.()
    let ownerLive = await readLive(patched)
    let fresh = client.getQueryData(SESSIONS_KEY)
    let freshOwner = fresh?.agents?.[ownerKey]

    if (!freshOwner) {
      return false
    }

    patched = patchOwnerRows(fresh, freshOwner, page.sessions)
    finalOwner = freshOwner

    // If another owner's list changed while we awaited, re-read once against the
    // final rows so cross-owner attribution and ambiguity reflect both updates.
    if (fresh !== latest && ownerLive) {
      liveSeq = options.beginLive?.()
      ownerLive = await readLive(patched)
      fresh = client.getQueryData(SESSIONS_KEY)
      freshOwner = fresh?.agents?.[ownerKey]

      if (!freshOwner) {
        return false
      }

      patched = patchOwnerRows(fresh, freshOwner, page.sessions)
      finalOwner = freshOwner
    }

    if (ownerLive) {
      const applyMerged = (liveResult, seq) => {
        const merged = mergeOwnerLive(client.getQueryData(LIVE_KEY), freshOwner.key, liveResult)
        const applied = options.observeLive?.(merged, patched, {
          baselineRows: beforeRows,
          liveSeq: seq,
          ownerKey: freshOwner.key
        })

        if (applied === false) {
          return false
        }

        client.setQueryData(LIVE_KEY, applied && typeof applied === 'object' ? applied : merged)
        return true
      }

      // If a newer full poll overtook our targeted read (possibly against the
      // pre-patch rows without this new chat), re-read once against the patched
      // rows before publishing SESSIONS_KEY so a new working chat never flashes Idle.
      if (!applyMerged(ownerLive, liveSeq)) {
        liveSeq = options.beginLive?.()
        ownerLive = await readLive(patched)
        fresh = client.getQueryData(SESSIONS_KEY)
        freshOwner = fresh?.agents?.[ownerKey]

        if (!freshOwner) {
          return false
        }

        patched = patchOwnerRows(fresh, freshOwner, page.sessions)
        finalOwner = freshOwner

        // Overtaken twice: the newer poll never saw this row, so publishing it
        // would show a working chat as Idle. Leave it to the next list refresh.
        if (ownerLive && !applyMerged(ownerLive, liveSeq)) {
          return false
        }
      }
    }
  }

  // Reconcile only this owner's freshly read rows (never other owners' cached
  // rows or cached main chats) against the pre-read sequence.
  options?.reconcileRead?.(stampOwnerRows(finalOwner, page.sessions), fetchSeq)
  client.setQueryData(SESSIONS_KEY, patched)

  return true
}

/** Whether the cached list holds a stored id (its own id or a lineage alias). */
export function listHolds(data, storedId) {
  return (data?.rows ?? []).some(row => rowAliases(row).has(storedId))
}

function useSessions(store) {
  return useQuery({
    queryKey: SESSIONS_KEY,
    queryFn: async () => {
      const previous = queryClient.getQueryData(SESSIONS_KEY)
      const fetchSeq = store?.beginFetch?.()
      const next = await loadSessions()

      try {
        if (store && previous && queryClient.getQueryData(LIVE_KEY) && hasNewVisibleRows(previous, next)) {
          const active = await fetchLive(store, next, false, { baselineRows: previous.rows, staleFallback: true })

          if (active) {
            queryClient.setQueryData(LIVE_KEY, active)
          }
        }
      } finally {
        store?.reconcileRead?.(next?.rows, fetchSeq)
      }

      return next
    },
    staleTime: 10000,
    refetchInterval: 30000
  })
}

/** The live query function: read the open gateway, then feed the unseen tracker. */
async function fetchLive(store, sessions, retain = true, options) {
  let data = sessions ?? queryClient.getQueryData(SESSIONS_KEY)
  const startRows = data?.rows
  let liveSeq = store.beginLive?.()
  let active = await loadLiveFor(data, store.prefs.get(), retain)

  // If SESSIONS_KEY changed while an unpinned live poll was in flight (for
  // example a targeted refresh added a new working chat), parseActiveList ran
  // against older rows and could drop that chat and mark it Unread. Re-read
  // once against the latest cached rows before applying.
  if (!sessions) {
    const latest = queryClient.getQueryData(SESSIONS_KEY)

    if (latest && latest !== data) {
      data = latest
      liveSeq = store.beginLive?.()
      active = await loadLiveFor(data, store.prefs.get(), retain)
    }
  }

  const applied = store.observeLive(active, currentKeyFor(data), {
    baselineRows: options?.baselineRows ?? startRows,
    cachedLive: queryClient.getQueryData(LIVE_KEY),
    liveSeq
  })

  if (applied === false) {
    return options?.staleFallback ? null : (queryClient.getQueryData(LIVE_KEY) ?? active)
  }

  return applied && typeof applied === 'object' ? applied : active
}

function useLive(store, enabled = true) {
  return useQuery({
    queryKey: LIVE_KEY,
    // Idle and Unread ages refresh without their own timer only because each
    // live poll returns new Set/Map references, so query-core notifies even
    // when status is unchanged. If unchanged results are ever structurally
    // shared or reused, ages will freeze silently and a 60 s clock (like
    // core's useMinuteClock) will be needed.
    queryFn: () => fetchLive(store),
    // Wait for the chat list: before it loads there are no owners, so a read would mark every chat unknown.
    enabled,
    staleTime: 2000,
    retry: false,
    refetchInterval: query => pollInterval(query.state.data)
  })
}

/**
 * Backend profiles whose project names `host.request` can read: it answers
 * from the active gateway, so only agents on the active connection qualify.
 */
export function projectProfiles(owners, activeConnectionId) {
  const connection = activeConnectionId || 'local'

  return [...new Set(Object.values(owners || {}).filter(owner => owner.connectionId === connection).map(owner => owner.backendProfile))].sort()
}

function useProjectNames(owners) {
  const profiles = projectProfiles(owners, atomValue('connectionId'))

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

function StatusFilter({ prefs, store, unseenCount = 0, t }) {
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
          }),
          jsx(DropdownMenuItem, {
            disabled: unseenCount === 0,
            onSelect: () => store.clearAllSeen(),
            children: t('menu.clearUnread')
          }),
          jsx(DropdownMenuSeparator, {}),
          jsxs(DropdownMenuItem, {
            className: 'sss-filter-item sss-risk-item',
            onSelect: event => {
              event.preventDefault()
              store.setPrefs({ readLocal: !store.prefs.get().readLocal })
            },
            children: [
              jsx(Codicon, { name: 'check', style: { visibility: prefs.readLocal ? 'visible' : 'hidden' } }),
              jsxs('span', {
                className: 'sss-risk-text',
                children: [jsx('span', { children: t('readLocal.label') }), jsx('span', { className: 'sss-risk-hint', children: t('readLocal.hint') })]
              })
            ]
          })
        ]
      })
    ]
  })
}

function Header({ prefs, store, search = '', needsYou, urgent = 0, unseenCount = 0, t }) {
  return jsxs('div', {
    className: 'sss-header',
    // No inner title: the tab already names the panel.
    children: [
      jsx(SegmentedControl, {
        className: 'sss-tabs',
        options: GROUP_MODES.map(mode => {
          const text = t(`group.${mode}`)

          return { id: mode, label: jsx('span', { className: 'sss-tab-label', title: text, children: text }) }
        }),
        value: prefs.mode,
        onChange: mode => store.setPrefs({ mode }),
        sizing: 'equal'
      }),
      jsxs('div', {
        className: 'sss-header-row',
        children: [
          jsx(StatusFilter, { prefs, store, unseenCount, t }),
          // Clicking the count toggles "Needs you only". Amber only when something needs input or
          // errored; Unread alone stays neutral.
          needsYou > 0 &&
            jsx(Badge, {
              asChild: true,
              variant: urgent > 0 ? 'warn' : 'muted',
              size: 'xs',
              children: jsx('button', {
                type: 'button',
                className: 'sss-count',
                title: t('needsYouCount', needsYou),
                'aria-pressed': prefs.needsYouOnly,
                onClick: () => store.setPrefs({ needsYouOnly: !prefs.needsYouOnly }),
                children: String(needsYou)
              })
            }),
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
      }),
      jsx(SearchField, {
        placeholder: t('search.placeholder'),
        'aria-label': t('search.label'),
        value: search,
        onChange: value => store.setSearch(value),
        onKeyDown: event => {
          // Do not clear the whole query when Escape cancels an active IME conversion.
          if (event.key === 'Escape' && (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229)) {
            event.preventDefault()
          }
        },
        variant: 'underline',
        escapeClears: true,
        containerClassName: search ? 'sss-search sss-search-active' : 'sss-search'
      })
    ]
  })
}

/**
 * True when the row is Unread solely because of the plugin's own unseen
 * tracking (not a backend-stored `row.unread` flag, which this read-only
 * plugin never mutates on the gateway).
 */
export function canMarkRowRead(entry, unseen) {
  return Boolean(entry && entry.bucket === 'unread' && !entry.row?.unread && has(unseen, rowKey(entry.row)))
}

/**
 * Which right-click actions a row offers. Open and Open in new tab always.
 * Mark as read appears for plugin-tracked Unread rows only (client-side
 * unseen state; never writes the gateway).
 * Color goes through the SDK's `host.sessions.setColor`, only for chats on
 * the window's own connection (the ones core's Chats sidebar lists). Core
 * keeps the color in its own client-side storage, so it stays after the
 * plugin is removed; nothing is written to the gateway.
 * Pin is not offered: core mirrors pins to the gateway (sessions.pinned), a
 * session write. Archive, rename and delete have no SDK action.
 */
export function rowMenuActions(row, activeConnectionId, sessionsApi, canMarkRead = false) {
  const local = (row.connection_id || 'local') === (activeConnectionId || 'local')

  return {
    open: true,
    openTab: true,
    markRead: canMarkRead === true,
    color: local && Boolean(sessionsApi) && typeof sessionsApi.setColor === 'function'
  }
}

function RowMenu({ entry, owner, store, unseen, t }) {
  const { row } = entry
  const actions = rowMenuActions(row, atomValue('connectionId'), host.sessions, canMarkRowRead(entry, unseen))
  const items = [
    jsx(ContextMenuItem, { onSelect: () => void openRow(row, owner, undefined, t), children: t('menu.open') }, 'open'),
    jsx(ContextMenuItem, { onSelect: () => void openRow(row, owner, { metaKey: true }, t), children: t('menu.openTab') }, 'tab')
  ]

  if (actions.markRead) {
    items.push(
      jsx(
        ContextMenuItem,
        { onSelect: () => store?.clearSeen(rowKey(row), row.id), children: t('menu.markRead') },
        'mark-read'
      )
    )
  }

  if (actions.color) {
    items.push(jsx(ContextMenuSeparator, {}, 'sep'))
    items.push(
      jsxs(
        ContextMenuSub,
        {
          children: [
            jsx(ContextMenuSubTrigger, { children: t('menu.color') }),
            jsx(ContextMenuSubContent, {
              className: 'sss-swatches',
              children: jsx(ColorSwatches, {
                swatches: PROFILE_SWATCHES,
                value: null,
                onChange: color => host.sessions.setColor(row.id, color ?? null),
                clearLabel: t('menu.colorClear')
              })
            })
          ]
        },
        'color'
      )
    )
  }

  return jsx(ContextMenuContent, { children: items })
}

function Row({ store, unseen, ...props }) {
  return jsxs(ContextMenu, {
    children: [
      jsx(ContextMenuTrigger, { asChild: true, children: jsx(RowBody, props) }),
      jsx(RowMenu, { entry: props.entry, owner: props.owner, store, unseen, t: props.t })
    ]
  })
}

const MODEL_ACRONYMS = new Set(['gpt', 'glm', 'llm', 'vl', 'r1', 'o1', 'o3', 'o4'])

/**
 * Short display label for a model id (for example `google/gemini-4-neon` ->
 * `Gemini 4 Neon`, `anthropic/claude-sonnet-4-6` -> `Claude Sonnet 4.6`,
 * `openai/gpt-5.4` -> `GPT 5.4`). Strips provider prefixes and trailing
 * YYYYMMDD date stamps; already-formatted labels keep their casing.
 */
export function formatModelName(raw) {
  const text = String(raw || '').trim()

  if (!text) {
    return null
  }

  const base = text.includes('/') ? text.slice(text.lastIndexOf('/') + 1) : text
  const trimmed = base.replace(/-\d{8}$/, '')
  const dotted = trimmed.replace(/(^|[-_\s])(\d+)-(\d+)(?=$|[-_\s])/g, '$1$2.$3')

  return dotted
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(token => {
      const lower = token.toLowerCase()

      if (MODEL_ACRONYMS.has(lower)) {
        return token.toUpperCase()
      }

      if (/[A-Z]/.test(token)) {
        return token
      }

      return token[0].toUpperCase() + token.slice(1)
    })
    .join(' ')
}

/**
 * How long ago a chat was last active, in the units core's Chats sidebar uses
 * ("now" under a minute, then 5m, 3h, 12d), plus the exact time for the
 * tooltip. Null when the row has no usable timestamp.
 */
export function idleAge(row, t, now = Date.now()) {
  const at = new Date(activityTime(row) * 1000)

  if (!(at.getTime() > 0)) {
    return null
  }

  const { unit, value } = coarseElapsed(now - at.getTime())

  return {
    text: unit === 'second' ? t('age.now') : `${value}${t(`age.${unit}`)}`,
    absolute: fmtDateTime.format(at),
    iso: at.toISOString()
  }
}

/** The row's status label; Idle and Unread also say how long ago the chat was last active. */
function RowStatus({ row, bucket, t }) {
  const label = t(`status.${bucket}`)
  const age = bucket === 'idle' || bucket === 'unread' ? idleAge(row, t) : null

  if (!age) {
    return jsx('span', { className: 'sss-row-status', children: label })
  }

  return jsxs('span', {
    className: 'sss-row-status',
    title: age.absolute,
    children: [label, ' · ', jsx('time', { dateTime: age.iso, children: age.text })]
  })
}

function RowBody({ entry, owner, model, projectName, showAgent, showProject, current, t, ...rest }) {
  const { row, bucket } = entry
  const title = isMainChat(row) ? t('mainChat', owner?.label || row.profile) : row.title || row.preview || t('untitled')
  const meta = [showAgent ? owner?.label || row.profile : null, model, showProject ? projectName : null, isMessagingRow(row) ? row.source : null]
    .filter(Boolean)
    .join(' · ')
  const pinned = isPinnedRow(row)

  return jsxs(RowButton, {
    ...rest,
    className: 'sss-row',
    'data-bucket': bucket,
    'data-current': current,
    title,
    onClick: event => void openRow(row, owner, event, t),
    children: [
      // The dot shows the same status as the label. Core's SessionStatusDot is keyed by bare
      // stored id and knows only the window's connection, so beside the plugin's label it could
      // disagree (another agent's Needs input, a shared id, an Errored turn). Working spins.
      jsx(SidebarRowLead, {
        children:
          bucket === 'working'
            ? jsx(GlyphSpinner, { ariaLabel: t('status.working'), className: 'sss-spin' })
            : jsx('span', { className: 'sss-dot', 'data-bucket': bucket, 'aria-hidden': true })
      }),
      jsxs('span', {
        className: 'sss-row-text',
        children: [
          jsxs('span', {
            className: 'sss-row-title-line',
            children: [
              jsx('span', { className: 'sss-row-title', children: title }),
              pinned &&
                jsx('span', {
                  className: 'sss-pin',
                  role: 'img',
                  'aria-label': t('pinned'),
                  title: t('pinned'),
                  children: jsx(Codicon, { name: 'pinned', size: '0.6875rem' })
                })
            ]
          }),
          meta && jsx('span', { className: 'sss-row-meta', children: meta })
        ]
      }),
      jsx(RowStatus, { row, bucket, t })
    ]
  })
}

function Group({ group, mode, owners, projectNames, liveModels, collapsed, searching = false, store, unseen, currentKey, t }) {
  const flat = mode === 'sessions' || mode === 'pinned'
  const rows = group.entries.map(entry => {
    const key = rowKey(entry.row)
    const owner = owners[agentKey(entry.row.connection_id, entry.row.profile)]

    return jsx(
      Row,
      {
        entry,
        owner,
        store,
        unseen,
        model: flat ? formatModelName(liveModels?.[key] || entry.row.model || owner?.model) : null,
        projectName: projectNames[entry.row.project_id] || null,
        showAgent: mode !== 'agents' || group.kind === 'messaging',
        showProject: mode !== 'projects' || group.kind === 'messaging',
        current: currentKey === key,
        t
      },
      key
    )
  })

  if (flat) {
    return jsx('div', { className: 'sss-group', children: rows })
  }

  const isCollapsed = !searching && Boolean(collapsed[group.key])
  const loudest = STATUS_ORDER[group.rank]
  const headerChildren = [
    !searching && jsx(DisclosureCaret, { open: !isCollapsed }),
    jsx('span', { className: 'sss-group-label', children: groupLabel(group, owners, projectNames, t) }),
    jsx('span', { className: 'sss-group-loudest', 'data-bucket': loudest, children: `${t(`status.${loudest}`)} ${group.counts[loudest]}` }),
    jsx('span', { className: 'sss-group-count', children: `/ ${group.entries.length}` })
  ]

  return jsxs('section', {
    className: 'sss-group',
    children: [
      searching
        ? jsxs('div', { className: 'sss-group-header sss-group-header-static', children: headerChildren })
        : jsxs('button', {
            type: 'button',
            className: 'sss-group-header',
            'aria-expanded': !isCollapsed,
            onClick: () => store.toggleCollapsed(group.key),
            children: headerChildren
          }),
      !isCollapsed && jsx('div', { children: rows })
    ]
  })
}

function Panel({ store }) {
  const t = usePluginI18n(ID)
  const prefs = useValue(store.prefs)
  const collapsed = useValue(store.collapsed)
  const search = useValue(store.search)
  const erroredRuntime = useValue(store.errored)
  const unseen = useValue(store.unseen)
  const busyBySession = useValue(host.state.busyBySession)
  const focusedId = useValue(host.state.focusedStoredSessionId)
  const focusOwner = host.state.focusedSessionOwner ? useValue(host.state.focusedSessionOwner) : null
  const sessions = useSessions(store)
  const live = useLive(store, Boolean(sessions.data))

  // The pane going away (hidden, collapsed, closed) stops its polling, so its socket holds go too.
  useEffect(() => releaseRemoteSockets, [])
  const owners = sessions.data?.agents ?? {}
  const projectNames = useProjectNames(owners).data ?? {}
  const searching = searchTokens(search).length > 0
  const statusFiltered = prefs.needsYouOnly || Array.isArray(prefs.buckets)
  const view = buildView(sessions.data?.rows ?? [], buildLive(live.data, erroredRuntime, busyBySession, unseen), prefs, {
    query: search,
    owners,
    projectNames,
    liveModels: live.data?.models,
    t
  })
  const currentKey = focusKey(owners, focusOwner, focusedId)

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
  } else if (prefs.mode === 'pinned' && view.pinnedTotal === 0) {
    body = jsx('div', { className: 'sss-note', children: t('emptyPinned') })
  } else if (view.groups.length === 0) {
    const emptyKey =
      prefs.mode === 'pinned'
        ? searching
          ? statusFiltered
            ? 'emptyPinnedSearchFiltered'
            : 'emptyPinnedSearch'
          : 'emptyPinnedFiltered'
        : searching
          ? statusFiltered
            ? 'emptySearchFiltered'
            : 'emptySearch'
          : 'emptyFiltered'

    body = jsx('div', { className: 'sss-note', children: t(emptyKey) })
  } else {
    body = view.groups.map(group =>
      jsx(
        Group,
        { group, mode: prefs.mode, owners, projectNames, liveModels: live.data?.models, collapsed, searching, store, unseen, currentKey, t },
        group.key
      )
    )
  }

  const notes = [
    ...(sessions.data?.unavailable ?? []).map(item => t(`unavailable.${item.reason}`, item.label)),
    // Only the open agent's failed read warns; a remote agent that did not answer just shows Status unavailable.
    ...(live.isError || live.data?.failed?.has(openOwnerFor(sessions.data)?.key) ? [t('liveUnavailable')] : []),
    ...(view.sorted.some(entry => entry.bucket === 'unknown') ? [t('liveOthers')] : [])
  ]

  return jsxs('div', {
    className: 'sss-panel',
    children: [
      jsx(Header, { prefs, store, search, needsYou: view.needsYou, urgent: view.urgent, unseenCount: unseen.size, t }),
      jsx('div', { className: 'sss-body', children: body }),
      notes.length > 0 && jsx('div', { className: 'sss-footer', children: notes.map(note => jsx('div', { children: note }, note)) })
    ]
  })
}

/**
 * Fetch now, through the shared cache. `staleTime: 0` makes `fetchQuery`
 * treat any cached value as stale, so the command never picks from an old
 * list while the pane is closed or polling has stopped (`ensureQueryData`
 * would return the cached value as-is).
 */
export function fetchFresh(client, queryKey, queryFn) {
  return typeof client?.fetchQuery === 'function' ? client.fetchQuery({ queryKey, queryFn, staleTime: 0 }) : queryFn()
}

/** Palette command and keybind action: open the next chat that needs you. */
export async function openNextNeedsYou(store, t, client = queryClient) {
  try {
    const previous = client?.getQueryData?.(SESSIONS_KEY)
    let active

    // When cached owners and rows already exist, read live status first so any
    // working -> idle transition is observed before `fetchSeq` starts and can
    // be reconciled against the fresh persisted list without backdating.
    if (previous) {
      try {
        active = await fetchFresh(client, LIVE_KEY, () => fetchLive(store, previous, false))
      } catch {
        active = undefined
      }
    }

    const fetchSeq = store.beginFetch?.()
    const sessions = await fetchFresh(client, SESSIONS_KEY, loadSessions)
    store.reconcileRead?.(sessions?.rows, fetchSeq)

    if (!previous || (active !== undefined && hasNewVisibleRows(previous, sessions))) {
      try {
        active = await fetchFresh(client, LIVE_KEY, () =>
          fetchLive(store, sessions, false, { baselineRows: previous?.rows ?? sessions?.rows })
        )
      } catch {
        active = active ?? undefined
      }
    }

    const live = buildLive(active, store.errored.get(), host.state.busyBySession.get(), store.unseen.get())
    const view = buildView(sessions?.rows ?? [], live, DEFAULT_PREFS)
    const next = nextNeedsYou(view.sorted, currentKeyFor(sessions))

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
  name: 'Chat Status Sidebar',
  description: 'Chats from all agents and projects sorted by status (needs input, errored, unread, working).',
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
    // Coalesce live refreshes without resetting the timer on every event, so a
    // burst of tool.start/tool.complete/session.info events never starves live status.
    const scheduleLive = () => {
      if (cancelLive) {
        return
      }

      cancelLive = ctx.setTimeout(() => {
        cancelLive = null
        void queryClient.invalidateQueries({ queryKey: LIVE_KEY }, { cancelRefetch: false })
      }, 300)
    }

    // Event-driven list refreshes re-read only the agent concerned; the full sweep stays on its 30 s poll.
    const lists = createListRefresher(
      key =>
        refreshOwnerList(host, queryClient, key, {
          syncLive: true,
          openOwner: openOwnerFor,
          readLocal: () => store.prefs.get().readLocal === true,
          beginFetch: () => store.beginFetch(),
          beginLive: () => store.beginLive(),
          observeLive: (active, data, options) => store.observeLive(active, currentKeyFor(data), options),
          reconcileRead: (rows, fetchSeq) => store.reconcileRead(rows, fetchSeq)
        }),
      (fn, ms) => ctx.setTimeout(fn, ms)
    )
    ctx.onDispose(() => lists.cancelAll())
    const refreshListFor = (owner, ms) => {
      const data = queryClient.getQueryData(SESSIONS_KEY)

      if (!data) {
        return
      }

      if (owner && mayRefreshOwnerList(owner, openOwnerFor(data), store.prefs.get().readLocal)) {
        lists.request(owner.key, ms)
      } else if (!owner) {
        // Whose list changed cannot be told: one debounced full sweep.
        cancelList = later(cancelList, SESSIONS_KEY, LIST_REFRESH_MS)
      }
      // A known agent that may not be re-read on its own (ssh, cloud, local without readLocal) waits for the sweep.
    }

    // Opening a chat marks it seen. A focused chat the list does not hold yet is fetched at once.
    const focus = host.state.focusedStoredSessionId

    if (focus && typeof focus.subscribe === 'function') {
      ctx.onDispose(
        focus.subscribe(id => {
          const data = queryClient.getQueryData(SESSIONS_KEY)
          store.clearSeen(currentKeyFor(data), id)

          if (id && data && !listHolds(data, id)) {
            const focusOwner = atomValue('focusedSessionOwner')
            const owner = focusOwner ? openGatewayOwner(data.agents ?? {}, focusOwner.connectionId, focusOwner.profile) : openOwnerFor(data)
            refreshListFor(owner, 0)
          }
        })
      )
    }

    ctx.onEvent('*', event => {
      const data = queryClient.getQueryData(SESSIONS_KEY)
      const owner = openOwnerFor(data)

      // Tagged events go to the owner they name; untagged ones map by chat id, like core.
      const ownerKey = eventOwner(event, owner, data?.agents)

      if (ownerKey !== null) {
        if (event.type === 'message.complete' && typeof event.session_id === 'string') {
          store.markFinished(event.session_id, currentKeyFor(data), ownerKey || null, data?.rows)
        }

        const previous = store.errored.get()
        const next = nextErrored(previous, event, ownerKey || undefined)

        if (next !== previous) {
          store.errored.set(next)
        }
      }

      const refresh = invalidationFor(event?.type)

      if (refresh.live) {
        scheduleLive()
      }

      if (refresh.sessions) {
        refreshListFor(listOwnerFor(event, data?.agents, owner), LIST_REFRESH_MS)
      }
    })
    ctx.onDispose(() => {
      cancelLive?.()
      cancelLive = null
      cancelList?.()
      releaseRemoteSockets()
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
