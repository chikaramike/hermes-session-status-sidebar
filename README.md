# Session Status Sidebar

A Hermes Desktop plugin that lists your chats from all agents and projects in one panel, sorted by status: Needs input, Errored, Unread, Working, Draft, Idle, Status unavailable. It helps a chat that is waiting on you surface above working chats in other projects, within the limits described below.

The panel stays open while you click through it. The chat you pick opens in the center workspace.

It is a community stopgap for the redesigned Chats sidebar feature request [NousResearch/hermes-agent#167238](https://github.com/NousResearch/hermes-agent/issues/167238) (Group by Agents/Sessions/Projects plus a global Status sort). It does not change the built-in Chats sidebar; desktop plugins cannot.

How it came about, and what it takes to reach the plugin catalog: [Building a status sidebar for Hermes Desktop](https://mikes.blog/articles/building-a-status-sidebar-for-hermes-desktop/).

<img src="docs/images/window.png" width="800" alt="Mock-up with sample data: Hermes Desktop with the Chat status panel docked on the right, listing chats grouped by agent and sorted by status.">

*Mock-ups with sample data; agent, project and chat names are made up.*

## Status

Beta. Once its [plugin catalog](https://hermes-agent.nousresearch.com/docs/user-guide/features/plugin-catalog) entry is merged, install it with `hermes plugins install session-status-sidebar`. To install by hand, see [Beta install](#beta-install). The plugin ships disabled (`defaultEnabled: false`): turn it on in Settings > Plugins.

## What it does

<img src="docs/images/chat-status.png" width="480" alt="Mock-up with sample data: the Chat status panel in the Sessions grouping, one chat per status from Needs input down to Status unavailable.">

- A right-sidebar pane, docked as a tab beside Overview, available next to the chat view. Group by Sessions (default, flat list), Pinned (flat list of pinned chats), Projects or Agents; the choice is remembered. Pinned chats also show a small pin icon after the title.
- Status order: Needs input, Errored, Unread, Working, Draft, Idle, Status unavailable. Unread ranks above Working on purpose, which differs from the core order.
- Filter by status, or show only chats that need you (Needs input, Errored, Unread). The count beside the filter toggles that view; it is amber only when a chat needs input or errored.
- Instant search right under the filter bar: narrows listed chats as you type (case-insensitive NFKC multi-word match across visible title, agent, project name, model, messaging source and status), temporarily expands collapsed groups while searching without changing saved collapse state, and clears on `Escape` or the clear button without making extra gateway requests.
- A "Next chat that needs me" palette command and an unbound keybind action. The command refreshes chat and live status before it picks a chat.
- Each row's dot shows the same status as its label, in the same colors as core's dots. A chat the plugin sees working shows a spinner instead. Core's own dot is not used here: it is keyed by chat id for the window's connection only, so beside the plugin's label it could disagree (for example another agent's Needs input). Core states the plugin does not track, such as a background job, delegated work or a stalled turn, are not shown.
- Idle and Unread rows also show the time since the chat's last activity (`Idle · 5d`, `Unread · 2h`), in the same units as core's Chats sidebar; hover the status for the exact time. It comes from the stored `last_active` time, so it counts from the last recorded activity.
- Clicking a row opens the chat in the center workspace (Cmd/Ctrl-click opens a new tab). The pane stays open. Right-click a row for Open, Open in new tab, Mark as read (for plugin-tracked Unread rows; client-side only) and, for chats on the window's connection, Color. The status menu also offers Clear unread to dismiss all plugin-tracked unseen marks at once. Core keeps the chosen color in the Desktop's own storage (on this device, not on the gateway), so it stays after the plugin is removed; clear it with "No color". Pin is not offered because core saves pins on the gateway. Archive, rename and delete are not available to plugins yet; use the Chats sidebar.
- Read-only toward the gateway. It never answers approvals or questions (you answer those in the chat itself) and never writes sessions or config. The only change it can make is a chat color you pick from the menu, stored by core on this device.


<img src="docs/images/menus.png" width="640" alt="Mock-up with sample data: the status menu with Clear unread and the Also read agents on this device option and its warning, and an unread row's right-click menu with Open, Open in new tab, Mark as read and Color.">

## Where status comes from, and its limits

- **Stored chat lists.** For each agent in the roster, the plugin reads stored session metadata through the SDK (`host.listPersistedSessions`): id, title or preview, source, project, message count, timestamps, and the stored pinned and unread flags. It requests up to 500 rows per agent, newest created first (core back-fills pinned rows past that cap), then filters locally, so this is a cap on created rows, not 500 visible chats. Archived (even when pinned), hidden, automation (cron, kanban, subagent, tool, one-shot, ACP) and empty chats are left out. Pinning or unpinning a chat in Desktop appears here on the next chat-list refresh (within 30 s or on a list event); main chats (`profiles.list`) do not carry a `pinned` flag.
- **Main chats.** Agents' main chats (Bot Mode) are stored hidden. The plugin reads them with `profiles.list` (`include_sessions: true`) once on the active gateway (`host.request`, when its source can be told) and once per distinct non-active remote (URL) connection whose chat list loaded (`host.requestProfile`, 8 s timeout, failure-isolated; never ssh, cloud, unknown or non-active local connections), binding rows to the connection that answered. It recognizes a main chat by the core title convention "Bot Chat"; that is a core convention, not an SDK guarantee. The plugin only requests data; core's gateway (`tui_gateway/methods_profiles.py`) may restore an accidentally archived main chat while answering `include_sessions: true` on active or remote sources.
- **Live status (Needs input, Working).** For the agent open in this window, read from the gateway the window already has open (`session.active_list` through `host.request`). For every other agent on a remote (URL) connection whose chat list loaded, the plugin asks that agent's own session handler (`host.requestProfile`). For a remote connection the Desktop starts no process, and the server answers only for agents it already serves, so this never starts a stopped agent. Agents on SSH or cloud connections can be started or woken by such a request, so they are never asked and show **Status unavailable**, and the footer says so. Agents on this device are asked only when you turn on "Also read agents on this device" in the status menu (off by default); if such an agent is stopped, that starts its gateway, which also runs its bots and scheduled jobs. An agent whose live read fails is shown the same way. The stored "recently active" flag is not treated as Working. Live status matches the core Chats sidebar's behavior: core keys live status by chat id and takes ownership from each agent's stored chat list, and so does the plugin. The live list does not name each chat's agent. On Hermes 1.0.0 it holds only the open agent's live chats; older gateways could list several agents' chats, so a live chat is credited to the one agent whose loaded chats hold its id. Like core, a chat's compression lineage counts: a live status keyed to the conversation's original or an earlier segment id reaches the loaded row. Two edge cases, as in core: if two agents hold the same chat id (a copied or imported chat), those rows show Status unavailable; and an agent's copy beyond the loaded rows (the 500-created-rows cap) is not seen, so the status goes to the agent whose copy is loaded. Errors and finished turns that name an agent go to that agent; untagged ones are matched by chat id. A chat that becomes shared never turns Unread.
- **Errored.** Only failed turns this window saw happen, on the open gateway.
- **Unread.** The stored unread flag, plus turns the plugin saw finish while you were in another chat: on the open agent (from gateway events or polls) and on any other agent whose live status it polls (a chat that was working at one poll and is not at the next). When a persisted chat list reports a backend `last_read_at` watermark at or after a chat's latest activity (and `unread` is false), the plugin clears its local unseen mark for that chat (and any compression lineage aliases), so chats marked read on another device drop out of Unread on the next refresh. Automatic cross-device clearing requires the other client to write `last_read_at` on the gateway (tracked upstream for Desktop/Mobile sync in [NousResearch/hermes-agent#171466](https://github.com/NousResearch/hermes-agent/issues/171466)), and main chats (`profiles.list`) do not carry `last_read_at` yet. Until then, you can dismiss plugin-tracked unseen marks locally with right-click > Mark as read or Clear unread in the status menu (client-side only; backend-stored `unread` flags are never mutated). Turns that finished while the app was closed, on another device, or on an agent whose live status is not read are missed unless the backend flags them unread.
- **Incomplete lists.** If an agent cannot be reached, is asleep, or reports a store read error, the footer names it and says its list is missing or may be incomplete. It is never shown as "no chats".
- **Polling.** Live status every 5 s while something is working or waiting, else every 15 s, one small request per polled agent; the chat list every 30 s; project names every 5 minutes. Gateway events trigger an early refresh: a new, started or finished turn re-reads only that agent's chat list about 250 ms later (one request per agent however many events arrive), and a chat you open that the panel does not list yet is fetched at once, so a new chat appears close to when core's Chats sidebar shows it. Only agents the full sweep already lists are re-read this way, with the same request: the open agent, remote (URL) agents, and agents on this device when you turned that on; other agents' new chats appear with the next 30 s sweep. No placeholder row is shown before the list has the chat. All polling runs through the shared Desktop query client. Sockets held open for polled remote agents are released when the pane unmounts, and otherwise within 45 s after polling stops (pane hidden or collapsed, window in the background). The next-chat command reads once and holds nothing.

## Privacy and network

- The plugin talks only to Hermes gateways through SDK helpers. It makes no direct network calls, contacts no third-party service and sends no telemetry.
- It stores its own preferences in plugin storage (`ctx.storage`): grouping and filter choice, collapsed groups, and up to 200 unseen chat keys (connection, agent and chat id).

## Beta install

The beta is a single file, `plugin.js`, attached to each [GitHub release](https://github.com/chikaramike/hermes-session-status-sidebar/releases) (all current releases are pre-releases). Install from a release, not from `main`: `main` can hold unreleased commits. It needs Hermes Desktop 1.0.0 or newer.

1. Open the latest release and download its `plugin.js`. The release notes list the file's sha256.
2. Check the download: `shasum -a 256 plugin.js` (macOS) or `sha256sum plugin.js` (Linux) must print the sha256 from the release notes. If it does not match, do not install it.
3. Put it in `<HERMES_HOME>/desktop-plugins/session-status-sidebar/plugin.js`. Create the folder if it does not exist.
   - macOS and Linux: `HERMES_HOME` defaults to `~/.hermes`, so the path is `~/.hermes/desktop-plugins/session-status-sidebar/plugin.js`.
   - If you set `HERMES_HOME` yourself, use that folder instead.
   - Hermes Webapp: the folder is on the machine that serves the Webapp, under that machine's `HERMES_HOME`.
   - In Desktop, the folder button in Settings > Plugins opens the desktop plugins folder for you.
4. Open the command palette (Cmd+K on macOS, Ctrl+K on Linux) and run "Reload desktop plugins".
5. Turn on "Session Status Sidebar" in Settings > Plugins. A "Chat status" tab appears in the right sidebar.

### Updating

The same steps work as an update; a script or agent can automate them:

1. Read the latest release from `https://api.github.com/repos/chikaramike/hermes-session-status-sidebar/releases` (include pre-releases) and compare its tag with the one you have installed.
2. If it is newer, download its `plugin.js` to a temporary file and check its sha256 against the release notes.
3. Keep the installed file as `plugin.js.prev` in the same folder, then move the new file into place.
4. Write `SOURCE.txt` next to it with the release tag, the sha256 and the install date, so the next update knows what is installed.
5. Reload desktop plugins.

To roll back, move `plugin.js.prev` back to `plugin.js` (or download an older release's `plugin.js`), update `SOURCE.txt`, and reload desktop plugins.

Known limits in the beta:

- Live status (Needs input, Working) comes from the agent open in this window and from agents on remote (URL) connections. Agents on SSH or cloud connections, and on this device unless you turn that on in the status menu, show Status unavailable.
- If two agents hold the same chat id (a copied or imported chat), those rows show Status unavailable.
- Each agent's list reads up to 500 created chats, so very old chats beyond that are not listed.
- During overlapping list refreshes, a new working chat can temporarily disappear or be marked Unread; this corrects after a later successful chat-list refresh includes it and live status is read again.
- It is a beta: expect rough edges, and check a chat itself before acting on a status.

Feedback: open an issue with the [Beta feedback](https://github.com/chikaramike/hermes-session-status-sidebar/issues/new?template=beta-feedback.yml) form. Include your Hermes version, OS, and whether you use Desktop or the Webapp. Use made-up names in screenshots and remove chat content you do not want to share; this repository is public.

## Install, disable, roll back

- Opt-in: enable it in Settings > Plugins after installing.
- Closing the pane with X disables the plugin; re-enable it in Settings > Plugins.
- To roll back, disable or uninstall it there. It changes no core settings or chats. Chat colors you picked from its menu are core's and stay; clear them from the menu (or core's Chats sidebar) before removing the plugin if you do not want them.

## Compatibility

Requires Hermes 1.0.0 or newer; tested on 1.0.0. `plugin.yaml` declares `requires_hermes: >=1.0.0`. Testing means the automated suite and `hermes plugins validate` against the Hermes 1.0.0 SDK and source.

## License

MIT. See [LICENSE](LICENSE).
