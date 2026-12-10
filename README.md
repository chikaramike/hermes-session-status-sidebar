# Session Status Sidebar

A Hermes Desktop plugin that lists your chats from all agents and projects in one panel, sorted by status: Needs input, Errored, Unread, Working, Status unavailable, Draft, Idle. It helps a chat that is waiting on you surface above working chats in other projects, within the limits described below.

The panel stays open while you click through it. The chat you pick opens in the center workspace.

It is a community stopgap for the redesigned Chats sidebar feature request [NousResearch/hermes-agent#167238](https://github.com/NousResearch/hermes-agent/issues/167238) (Group by Agents/Sessions/Projects plus a global Status sort). It does not change the built-in Chats sidebar; desktop plugins cannot.

## Status

Beta. Not yet published to the plugin catalog; install it by hand as described in [Beta install](#beta-install). The plugin ships disabled (`defaultEnabled: false`): turn it on in Settings > Plugins.

## What it does

- A right-sidebar pane, docked as a tab beside Overview, available next to the chat view. Group by Agents (default), Sessions (flat list) or Projects; the choice is remembered.
- Status order: Needs input, Errored, Unread, Working, Status unavailable, Draft, Idle. Unread ranks above Working on purpose, which differs from the core order.
- Filter by status, or show only chats that need you (Needs input, Errored, Unread).
- A "Next chat that needs me" palette command and an unbound keybind action. The command refreshes chat and live status before it picks a chat.
- Clicking a row opens the chat in the center workspace (Cmd/Ctrl-click opens a new tab). The pane stays open.
- Read-only. It never answers approvals or questions; you answer those in the chat itself.

## Where status comes from, and its limits

- **Stored chat lists.** For each agent in the roster, the plugin reads stored session metadata through the SDK (`host.listPersistedSessions`): id, title or preview, source, project, message count, timestamps and the stored unread flag. It requests up to 500 rows per agent, newest created first, then filters locally, so this is a cap on created rows, not 500 visible chats. Archived, hidden, automation (cron, kanban, subagent, tool, one-shot, ACP) and empty chats are left out.
- **Main chats.** Agents' main chats (Bot Mode) are stored hidden. The plugin lists them from the active gateway's `profiles.list` and credits them to that gateway's source; when the source cannot be told, they are left out. It recognizes a main chat by the core title convention "Bot Chat"; that is a core convention, not an SDK guarantee.
- **Live status (Needs input, Working).** Read only from the gateway this window already has open (`session.active_list` through `host.request`). The SDK has no request that is guaranteed not to start a stopped agent backend, so the plugin does not connect to other backends to poll them. When the window is on the gateway's default profile, that gateway lists the live chats of every agent it serves (as named by its `profiles.list`), so a chat of any of those agents that is not live shows Idle, as in the core Chats sidebar. When the window is on another profile, the gateway lists only that profile's chats, so only the open agent's chats can show Idle. Agents the open gateway does not serve, such as agents on another machine, show **Status unavailable**, and the footer names where live status came from. A failed live read is shown the same way. The stored "recently active" flag is not treated as Working. Live status matches the core Chats sidebar's behavior: core keys live status by chat id and takes ownership from each agent's stored chat list, and so does the plugin. The live list does not name each chat's agent, and a gateway that serves several agents lists all of their live chats, so a live chat is credited to the one agent whose loaded chats hold its id. Like core, a chat's compression lineage counts: a live status keyed to the conversation's original or an earlier segment id reaches the loaded row. Two edge cases, as in core: if two agents hold the same chat id (a copied or imported chat), those rows show Status unavailable; and an agent's copy beyond the loaded rows (the 500-created-rows cap) is not seen, so the status goes to the agent whose copy is loaded. Errors and finished turns that name an agent go to that agent; untagged ones are matched by chat id. A chat that becomes shared never turns Unread.
- **Errored.** Only failed turns this window saw happen, on the open gateway.
- **Unread.** The stored unread flag, plus turns the plugin saw finish on the open gateway while you were in another chat. Turns that finished while the app was closed, on another device, or on an agent the open gateway does not cover are missed.
- **Incomplete lists.** If an agent cannot be reached, is asleep, or reports a store read error, the footer names it and says its list is missing or may be incomplete. It is never shown as "no chats".
- **Polling.** Live status every 5 s while something is working or waiting, else every 15 s; the chat list every 30 s; project names every 5 minutes. Gateway events trigger an early refresh. All polling runs through the shared Desktop query client.

## Privacy and network

- The plugin talks only to Hermes gateways through SDK helpers. It makes no direct network calls, contacts no third-party service and sends no telemetry.
- It stores its own preferences in plugin storage (`ctx.storage`): grouping and filter choice, collapsed groups, and up to 200 unseen chat keys (connection, agent and chat id).

## Beta install

The beta is a single file, `plugin.js`, attached to the [v0.1.0-beta release](https://github.com/chikaramike/hermes-session-status-sidebar/releases/tag/v0.1.0-beta). It needs Hermes Desktop 1.0.0 or newer.

1. Download `plugin.js` from the release.
2. Put it in `<HERMES_HOME>/desktop-plugins/session-status-sidebar/plugin.js`. Create the folder if it does not exist.
   - macOS and Linux: `HERMES_HOME` defaults to `~/.hermes`, so the path is `~/.hermes/desktop-plugins/session-status-sidebar/plugin.js`.
   - If you set `HERMES_HOME` yourself, use that folder instead.
   - Hermes Webapp: the folder is on the machine that serves the Webapp, under that machine's `HERMES_HOME`.
   - In Desktop, the folder button in Settings > Plugins opens the desktop plugins folder for you.
3. Open the command palette (Cmd+K on macOS, Ctrl+K on Linux) and run "Reload desktop plugins".
4. Turn on "Session Status Sidebar" in Settings > Plugins. A "Chat status" tab appears in the right sidebar.

Known limits in the beta:

- Live status (Needs input, Working) comes from the gateway already open in this window. The plugin does not connect to other backends to poll them. Agents served by that gateway show their status, including Idle, when the window is on the gateway's default profile. Agents on other machines show Status unavailable.
- If two agents hold the same chat id (a copied or imported chat), those rows show Status unavailable.
- Each agent's list reads up to 500 created chats, so very old chats beyond that are not listed.
- It is a beta: expect rough edges, and check a chat itself before acting on a status.

Feedback: open an issue with the [Beta feedback](https://github.com/chikaramike/hermes-session-status-sidebar/issues/new?template=beta-feedback.yml) form. Include your Hermes version, OS, and whether you use Desktop or the Webapp. Use made-up names in screenshots and remove chat content you do not want to share; this repository is public.

## Install, disable, roll back

- Opt-in: enable it in Settings > Plugins after installing.
- Closing the pane with X disables the plugin; re-enable it in Settings > Plugins.
- To roll back, disable or uninstall it there. It changes no core settings or chats, so nothing else needs undoing.

## Compatibility

Requires Hermes 1.0.0 or newer; tested on 1.0.0. `plugin.yaml` declares `requires_hermes: >=1.0.0`. Testing means the automated suite and `hermes plugins validate` against the Hermes 1.0.0 SDK and source.

## License

MIT. See [LICENSE](LICENSE).
