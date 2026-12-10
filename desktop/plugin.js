/**
 * Session Status Sidebar: a Hermes Desktop panel that lists every chat sorted
 * by status (needs input, errored, unread, working) across agents and projects.
 *
 * Early scaffold: registers nothing yet. Off by default.
 * See README.md and https://github.com/NousResearch/hermes-agent/issues/167238
 *
 * Plain ESM, loaded uncompiled. Only `@hermes/plugin-sdk`, `react` and
 * `react/jsx-runtime` may be imported.
 */

export default {
  id: 'session-status-sidebar',
  name: 'Session Status Sidebar',
  description: 'Every chat sorted by status across agents and projects (early, not usable yet).',
  defaultEnabled: false,
  register() {}
}
