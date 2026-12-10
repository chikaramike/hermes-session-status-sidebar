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
