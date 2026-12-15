# Contributing

Feedback, bug reports and pull requests are welcome. The plugin is early, so please open an issue to discuss a larger change before writing it.

## Ground rules

These follow the Hermes plugin catalog admission rules, so the plugin can stay listed in the Marketplace.

- `desktop/plugin.js` is one plain ESM file, loaded uncompiled. Write UI with `jsx()` calls, not JSX syntax.
- Import only `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`.
- No network calls beyond the Hermes gateway (`host.request`, `host.onEvent` and the other SDK helpers). No `fetch`, `XMLHttpRequest`, `WebSocket`, `eval`, `new Function` or dynamic `import()`.
- Stay read-only toward the gateway. Never call `approval.respond`, `clarify.respond` or `host.restartGateway`, and never write sessions.
- Use the SDK only. Do not query core markup (`data-slot`, `data-sidebar`, `data-testid`), observe `document.body`, or call `window.hermesDesktop` directly. If a capability is missing, propose an SDK hook upstream instead.
- Style with theme variables. Never hardcode colors.
- English first. Other locales go through `ctx.i18n.register`.
- Fixtures and screenshots use made-up agent and project names.

## Checks

Run before opening a pull request (Node 22 or newer, no install step):

```sh
sh scripts/static-check.sh   # syntax, banned patterns, allowed imports
npm test                     # unit tests for the model in desktop/plugin.js
```

CI runs both on every push to `main` and every pull request.

Tests live in `test/`. `test/loader.mjs` maps the three allowed imports to `test/stub-sdk.mjs`, so `desktop/plugin.js` loads under plain Node. They cover the model (ranking, sorting, grouping, filtering), data collection (routes, degraded pages, main chats), live status (open gateway and polled remote agents, per-owner coverage, owner-scoped identity, unseen tracking, socket holds), the store, the element tree the panel renders, and the next-chat command against a cache with React Query's `ensureQueryData`/`fetchQuery` contract. The stub does not run real React, real gateways or real reloads: pane docking, real polling and in-app behavior are checked in a running Hermes Desktop.

## Commits

Use Conventional Commits with a scope, for example `feat(panel): add group by control` or `fix(model): rank unread above working`. Keep each commit to one logical change.

## License

By contributing you agree that your contributions are licensed under the MIT License.

## Releases

Each release is a GitHub pre-release (while in beta) tagged `vX.Y.Z-beta`, with `desktop/plugin.js` from the tagged commit attached as `plugin.js`. The release notes must include a line `plugin.js sha256: <hash>`, computed from the attached file; the README's install and update steps rely on it.
