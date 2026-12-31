// Stand-ins for every name desktop/plugin.js may import from
// `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`. Components are inert;
// `atom` is a minimal working store so plugin state can be tested. The UI
// itself is checked in a running Hermes Desktop.
const noop = () => undefined
const component = name => {
  const fn = () => null
  Object.defineProperty(fn, 'name', { value: name })
  return fn
}

export const PALETTE_AREA = 'palette'
export const KEYBINDS_AREA = 'keybinds'

export function atom(initial) {
  let value = initial
  const listeners = new Set()

  return {
    get: () => value,
    set: next => {
      value = next
      for (const listener of listeners) listener(value)
    },
    subscribe: listener => {
      listeners.add(listener)
      listener(value)
      return () => listeners.delete(listener)
    }
  }
}

export const host = {
  agents: async () => ({ agents: [], sources: [], primaryConnectionId: 'local' }),
  listPersistedSessions: async () => ({ sessions: [], total: 0 }),
  notify: noop,
  onEvent: () => noop,
  openSession: async () => undefined,
  paneVisibility: () => atom(false),
  profileRoutes: async () => [],
  request: async () => ({}),
  state: {
    busyBySession: atom({}),
    focusedStoredSessionId: atom(null)
  }
}

// A small real cache with React Query's contract for the methods the plugin
// uses: ensureQueryData returns a cached value without fetching (the shipped
// behavior), fetchQuery with staleTime 0 always fetches and stores.
const cache = new Map()
const cacheKey = queryKey => JSON.stringify(queryKey)

export const queryClient = {
  fetchQuery: async ({ queryKey, queryFn, staleTime }) => {
    const key = cacheKey(queryKey)

    if (staleTime !== 0 && cache.has(key)) {
      return cache.get(key)
    }

    const value = await queryFn()
    cache.set(key, value)

    return value
  },
  ensureQueryData: async options => (cache.has(cacheKey(options.queryKey)) ? cache.get(cacheKey(options.queryKey)) : queryClient.fetchQuery(options)),
  getQueryData: queryKey => cache.get(cacheKey(queryKey)),
  setQueryData: (queryKey, value) => cache.set(cacheKey(queryKey), value),
  clear: () => cache.clear(),
  invalidateQueries: async () => undefined
}

// Tests can set globalThis.__sssUseQuery to drive loading, error and data states.
export const useQuery = options =>
  typeof globalThis.__sssUseQuery === 'function'
    ? globalThis.__sssUseQuery(options)
    : { data: undefined, isPending: true, isError: false, refetch: noop }
export const useValue = store => store.get()

// Same buckets as the SDK's coarseElapsed (Hermes 1.0.0, src/lib/time.ts): coarsest unit, floored, never negative.
export const coarseElapsed = deltaMs => {
  const ms = Math.max(0, deltaMs)

  if (ms >= 86_400_000) return { unit: 'day', value: Math.floor(ms / 86_400_000) }
  if (ms >= 3_600_000) return { unit: 'hour', value: Math.floor(ms / 3_600_000) }
  if (ms >= 60_000) return { unit: 'minute', value: Math.floor(ms / 60_000) }

  return { unit: 'second', value: Math.floor(ms / 1000) }
}
export const fmtDateTime = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
export const usePluginI18n = () => key => key

export const Badge = component('Badge')
export const ColorSwatches = component('ColorSwatches')
export const ContextMenu = component('ContextMenu')
export const ContextMenuContent = component('ContextMenuContent')
export const ContextMenuItem = component('ContextMenuItem')
export const ContextMenuSeparator = component('ContextMenuSeparator')
export const ContextMenuSub = component('ContextMenuSub')
export const ContextMenuSubContent = component('ContextMenuSubContent')
export const ContextMenuSubTrigger = component('ContextMenuSubTrigger')
export const ContextMenuTrigger = component('ContextMenuTrigger')
export const PROFILE_SWATCHES = ['hsl(0 50% 50%)', 'hsl(30 50% 50%)']
export const Button = component('Button')
export const Codicon = component('Codicon')
export const DisclosureCaret = component('DisclosureCaret')
export const DropdownMenu = component('DropdownMenu')
export const DropdownMenuContent = component('DropdownMenuContent')
export const DropdownMenuItem = component('DropdownMenuItem')
export const DropdownMenuSeparator = component('DropdownMenuSeparator')
export const DropdownMenuTrigger = component('DropdownMenuTrigger')
export const GlyphSpinner = component('GlyphSpinner')
export const RowButton = component('RowButton')
export const SearchField = component('SearchField')
export const SegmentedControl = component('SegmentedControl')
export const SessionStatusDot = component('SessionStatusDot')
export const SidebarRowLead = component('SidebarRowLead')
export const Switch = component('Switch')

export const useCallback = fn => fn
export const useEffect = noop
export const useMemo = fn => fn()
export const useRef = value => ({ current: value })
export const useState = initial => [typeof initial === 'function' ? initial() : initial, noop]

export const jsx = (type, props) => ({ type, props })
export const jsxs = jsx
export const Fragment = 'Fragment'

export default { useCallback, useEffect, useMemo, useRef, useState }
