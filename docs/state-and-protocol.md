# State and protocol

This document says which state the core owns and which state each device owns. It also lists the rules for several clients on one core, and the connection contract.

Rule: the core owns the work. Clients draw it. A device keeps only what describes its own screen.

## Core-owned shared state

Every connected client mirrors this state. A change from one client reaches the others through the core.

| State | Where it lives |
| --- | --- |
| Tabs: the list, the order and the active tab. Per tab: project, agent, model, effort, fast, permission mode, terminals, open files, `panelActive`, `reviewScope` and `panelOpen` | `window.json`, one per core instance |
| Closed tabs, recent projects, tab to thread bindings, plugin layouts | `window.json` |
| Threads, messages, items, checkpoints, turn changes, queues | `comet.db` |
| Image blobs | `blobs/` |
| Settings | `settings.json` |
| Plugins | `plugins.json` |
| Skills | the global skill library, managed with `npx skills` |
| MCP servers | `mcp.json` |
| MCP sign-ins | `mcp-sign-ins.json`, sealed with a Keychain key |
| Live agent sessions, subagents, background tasks, terminals, Space commands | core memory |

## Device-owned local state

Each device keeps this state. It never goes through the core.

| State | Where it lives |
| --- | --- |
| Window placement and full screen | `frame.json` |
| Pane widths | `panes.json` |
| Unsent composer drafts | `drafts.json` |
| Last appearance, read at start-up before the core answers | `appearance.json` |
| Single-instance lock | `app.lock` |
| Scroll positions, focus, popovers, search text, toasts | memory only |

## Several clients on one core

- Every connected client mirrors the same tabs.
- A client saves its tabs with `tabs.save`. If the tabs or the active tab changed, the core sends `recent` and `tabs` to every other client. The client that saved gets no `tabs` echo.
- A save that changes nothing sends nothing to the other clients.
- If the core refuses a tab, it sends `tabs` back to the client that saved, with an error. The other clients hear nothing unless the accepted tabs or the active tab changed.
- A tab that is new to a client loads its transcript once it becomes the active tab, or when the client asks for every tab.
- `tab.reopen` answers only the client that asked, with `tab.reopened`. That client then saves its tabs, and the save reaches the others.
- Every client sees each permission prompt and question. The first answer wins. It settles the request, and every client gets the item with `answered: true`. A later answer for the same request does nothing and returns no error.

## Connection and versions

- The client connects over one loopback WebSocket with the session token.
- Its first message must be `hello`, with `minProtocol`, `protocol` and `appVersion`.
- The core picks the highest protocol both sides speak, and answers `welcome` with `ok: true`. The welcome also carries the core version, home folder, hostname, instance and features.
- After the welcome, the core sends `settings`, the plugin state, `widths`, `recent`, `tabs`, the thread facts of each tab and `agents`.
- `widths` is a legacy copy of the pane widths. A client uses it once, only if it has no `panes.json` yet, and saves it there. It ignores every later `widths`.
- If no protocol fits, the core sends `welcome` with `ok: false` and a reason that names the versions. It then closes with code 4000.
- If the first message is not a valid `hello`, or no `hello` comes in time, the core closes with code 4001. It handles nothing sent before the `hello`.
- A second `hello` gets an error, and the connection stays open.
