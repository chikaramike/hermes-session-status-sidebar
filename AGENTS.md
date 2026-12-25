# AGENTS.md

Instructions for AI coding agents working in this repository. Human contributors should read [CONTRIBUTING.md](CONTRIBUTING.md); the rules below match it.

## Purpose

Session Status Sidebar is a Hermes Desktop plugin. It shows one panel listing chats from all agents and projects, sorted by status (Needs input, Errored, Unread, Working, Draft, Idle, Status unavailable). Clicking a row opens that chat in the center workspace while the panel stays open. It is a community stopgap for the feature request [NousResearch/hermes-agent#167238](https://github.com/NousResearch/hermes-agent/issues/167238).

Status: pre-release, not yet in the plugin catalog. `desktop/plugin.js` registers the pane, a palette command and a keybind action, and ships with `defaultEnabled: false`.

Design rules that tests enforce:

- Live status for the open agent comes from the window's gateway (`host.request`). Other agents' live status is read with `host.requestProfile` only through `remoteLiveOwners`, in two cases: agents on a remote (URL) connection whose chat list loaded (such a request starts no process, and the server answers only for agents it already serves); and agents on this device, only after the user turns on the readLocal switch (off by default; it can start a stopped local gateway, and the menu shows that warning as visible text). Main chats (`collectMainChats`) also call `profiles.list` (`include_sessions: true`) once on the active gateway (`host.request`) and once per distinct non-active remote (URL) connection whose chat list loaded (`host.requestProfile`, 8 s timeout, failure-isolated, using the same remote-and-listed eligibility guard; note that core's `tui_gateway/methods_profiles.py` may perform read-repair on a recoverably archived canonical session while answering `include_sessions: true`, which is core behavior rather than a plugin write RPC). Never call `host.requestProfile` for ssh, cloud or unknown-kind agents (a missing `connectionKind` is unknown, never remote), nor for non-active local agents outside `readLocal`. Agents that are not read, or whose read fails, show "Status unavailable", never Idle. Socket holds for polled agents end when polling stops; one-shot reads take none. Event-driven list refreshes re-read one agent's chat list only with the route and request the full sweep already uses, and only for the open agent, remote (URL) agents, or local agents with readLocal on; never ssh, cloud or unknown-kind agents; no optimistic rows.
- Live reads are ordered per full/owner read: a live read that started earlier does not overwrite the result of a newer one or bring back a cleared Unread mark, and a list snapshot taken before a completion does not erase that completion once a later live read observes it. This ordering covers live reads only. Chat lists are not ordered the same way: an older chat-list sweep that finishes after a targeted refresh can still briefly drop a newly added chat or mark it Unread, until a later successful list refresh includes the chat and live status is read again.
- Status identity is connection + profile + stored chat id (`rowKey`) for dedup, status sets, unseen storage and focus matching.
- A successful list response that carries `errors` or `storage` problems is shown as degraded, never as an empty list.
- Parity with core's Chats sidebar for live ownership: an unlabelled live item or event is credited by chat id to the one collected owner on the open connection that holds that id. When two or more collected owners share the id, those rows render "Status unavailable". Items and events that name a profile (and connection) go to that owner. Ambiguity never creates or keeps Unread.

## Read first

1. [README.md](README.md): what the plugin does, where status comes from, and its limits.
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
- Read-only toward the gateway. Never call `approval.respond`, `clarify.respond` or `host.restartGateway`, and never write sessions or config. Never call `host.sessions.pin`: core mirrors pins to the gateway (`sessions.pinned`). `host.sessions.setColor` is allowed: core stores the color client-side, and it stays after the plugin is removed.
- SDK only. Do not query core markup (`data-slot`, `data-sidebar`, `data-testid`), use `MutationObserver` on core UI, or call `window.hermesDesktop`. If a capability is missing, propose an SDK addition upstream.
- Style with theme variables. Never hardcode colors.
- English first. Other locales go through `ctx.i18n.register`.
- Public repository: fixtures, screenshots, docs and commit messages use made-up agent, project and host names. Never commit secrets, real hostnames, private URLs, personal paths or real chat content.
- Keep `defaultEnabled: false` until a release says otherwise.

## Verification

Before claiming a change is done, run and report:

```sh
sh scripts/static-check.sh
npm test
```

Expected: the static check prints `static-check: OK` and every test passes. For Markdown changes, check that relative links resolve.

In-app behavior (panel placement, row clicks) can only be verified in a running Hermes Desktop. State plainly when that was not tested.

## Commits

- Conventional Commits with a scope: `<type>(<scope>): <subject>`, lowercase, imperative, no final period, about 50 characters. Example: `feat(panel): add group by control`.
- One logical change per commit. Stage only the files for that change.
- No force-push and no rewriting of published history.
