// No-op stand-ins for every name desktop/plugin.js may import from
// `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`. Tests exercise the
// pure model section only; the UI is checked in a running Hermes Desktop.
const noop = () => undefined

export const PALETTE_AREA = 'palette'
export const KEYBINDS_AREA = 'keybinds'

export const host = {
  agents: async () => ({ agents: [], sources: [], primaryConnectionId: 'local' }),
  listPersistedSessions: async () => ({ sessions: [], total: 0 }),
  onEvent: () => noop,
  openSession: noop,
  paneVisibility: () => ({ get: () => false }),
  profileRoutes: async () => [],
  request: async () => ({}),
  state: {}
}

export const useCallback = fn => fn
export const useEffect = noop
export const useMemo = fn => fn()
export const useRef = value => ({ current: value })
export const useState = initial => [typeof initial === 'function' ? initial() : initial, noop]

export const jsx = (type, props) => ({ type, props })
export const jsxs = jsx
export const Fragment = 'Fragment'

export default { useCallback, useEffect, useMemo, useRef, useState }
