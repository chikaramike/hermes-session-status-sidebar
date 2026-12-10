# Session Status Sidebar

A Hermes Desktop plugin that lists every chat in one panel, sorted by status: Needs input, Errored, Unread, Working, Draft, Idle. It works across all agents and projects, so a chat that is waiting on you is never buried under a working one in another project.

The panel stays open while you click through it. The chat you pick opens in the center workspace.

It is a community stopgap for the redesigned Chats sidebar feature request [NousResearch/hermes-agent#167238](https://github.com/NousResearch/hermes-agent/issues/167238) (Group by Agents/Sessions/Projects plus a global Status sort). It does not change the built-in Chats sidebar; desktop plugins cannot.

## Status

Early, not usable yet. The repo holds a scaffold only. The plugin registers nothing and ships disabled by default.

## Planned behavior

- Group by Agents (default), Sessions (flat list) or Projects, remembered between sessions.
- Status order: Needs input, Errored, Unread, Working, Draft, Idle. Unread ranks above Working on purpose, which differs from the core order.
- Read-only. It never answers approvals or questions; you answer those in the chat itself.

## License

MIT. See [LICENSE](LICENSE).
