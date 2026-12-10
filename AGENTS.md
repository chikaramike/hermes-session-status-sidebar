# AGENTS.md

Instructions for AI coding agents working in this repository. Human contributors should read [CONTRIBUTING.md](CONTRIBUTING.md); the rules below match it.

## Purpose

Session Status Sidebar is a Hermes Desktop plugin. It shows one panel listing every chat sorted by status (Needs input, Errored, Unread, Working, Draft, Idle) across all agents and projects. Clicking a row opens that chat in the center workspace while the panel stays open. It is a community stopgap for the feature request [NousResearch/hermes-agent#167238](https://github.com/NousResearch/hermes-agent/issues/167238).

Status: early scaffold. `desktop/plugin.js` registers nothing yet and ships with `defaultEnabled: false`.

## Read first

1. [README.md](README.md): what the plugin does and the planned behavior.
2. [CONTRIBUTING.md](CONTRIBUTING.md): ground rules, checks and commit format.
3. [plugin.yaml](plugin.yaml): the catalog manifest (name, version, `requires_hermes`).
4. `desktop/plugin.js`: the whole plugin, one file.

## Task management

Work is tracked in GitHub issues on this repository. Link the issue in the commit body or pull request (`Refs: #N`, only for real issues in this repo). Larger changes start with an issue before code.

## Guardrails

These follow the Hermes plugin catalog admission rules. Breaking one can get the plugin removed from the Marketplace.

- `desktop/plugin.js` is one plain ESM file, loaded uncompiled. No build step, no JSX syntax: write UI with `jsx()` and `jsxs()` calls.
- Import only `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`.
- No network access beyond the Hermes gateway through SDK helpers. No `fetch`, `XMLHttpRequest`, `WebSocket`, `eval`, `new Function` or dynamic `import()`.
- Read-only toward the gateway. Never call `approval.respond`, `clarify.respond` or `host.restartGateway`, and never write sessions or config.
- SDK only. Do not query core markup (`data-slot`, `data-sidebar`, `data-testid`), use `MutationObserver` on core UI, or call `window.hermesDesktop`. If a capability is missing, propose an SDK addition upstream.
- Style with theme variables. Never hardcode colors.
- English first. Other locales go through `ctx.i18n.register`.
- Public repository: fixtures, screenshots, docs and commit messages use made-up agent, project and host names. Never commit secrets, real hostnames, private URLs, personal paths or real chat content.
- Keep `defaultEnabled: false` until a release says otherwise.

## Verification

Before claiming a change is done, run and report:

```sh
node --check desktop/plugin.js
grep -nE 'fetch|XMLHttpRequest|WebSocket|eval\(|new Function|import\(|approval\.respond|clarify\.respond|restartGateway|data-slot|data-sidebar|data-testid|MutationObserver|window\.hermesDesktop' desktop/plugin.js
grep -nE "from '[^']+'" desktop/plugin.js
```

Expected: `node --check` exits 0, the first grep prints nothing, and the second grep lists only the three allowed specifiers. Unit tests (`node --test`) and CI arrive with the first working version; when they exist, they must pass too. For Markdown changes, check that relative links resolve.

In-app behavior (panel placement, row clicks) can only be verified in a running Hermes Desktop. State plainly when that was not tested.

## Commits

- Conventional Commits with a scope: `<type>(<scope>): <subject>`, lowercase, imperative, no final period, about 50 characters. Example: `feat(panel): add group by control`.
- One logical change per commit. Stage only the files for that change.
- No force-push and no rewriting of published history.
