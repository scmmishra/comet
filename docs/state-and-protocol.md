# State and protocol

This document says which state the core owns and which state each device owns. It also lists the rules for several clients on one core, and the connection contract.

Rule: the core owns the work. Clients draw it. A device keeps only what describes its own screen.

## Core-owned shared state

Every connected client mirrors this state. A change from one client reaches the others through the core.

| State | Where it lives |
| --- | --- |
| Tabs: the list, the order and the active tab. Per tab: project, agent, model, effort, fast, permission mode, terminals, open files, `pages` (the tabs of the pane's browser), `panelTabs` (the order of the pane's tabs), `panelActive`, `reviewScope` and `panelOpen` | `window.json`, one per core instance |
| Closed tabs, recent projects, tab to thread bindings, plugin layouts | `window.json` |
| Threads, messages, items, checkpoints, turn changes, queues | `comet.db` |
| Image blobs | `blobs/` |
| Settings | `settings.json` |
| Plugins | `plugins.json` |
| Skills | the global skill library, managed with `npx skills` |
| MCP servers | `mcp.json` |
| MCP sign-ins | `mcp-sign-ins.json`, sealed with a Keychain key |
| Whether remote access is on, the paired devices, and the push registration of each | `devices.json`, one per core instance |
| How each thread's last turn ended or the message its agent sent in it, for 5 minutes, and which push notifications each paired device got | core memory |
| Live agent sessions, subagents, background tasks, terminals, Space commands | core memory |
| The screen of each terminal, which answers what its program asks the terminal, and which a window that opens the terminal starts from | core memory |

## Device-owned local state

Each device keeps this state. It never goes through the core.

| State | Where it lives |
| --- | --- |
| Window placement and full screen | `frame.json` |
| Pane sizes, each as its share of the row | `panes.json` |
| Unsent composer drafts | `drafts.json` |
| Last appearance, read at start-up before the core answers | `appearance.json` |
| Single-instance lock | `app.lock` |
| Whether an iPhone or iPad wants notifications, and those of finished turns | its `UserDefaults` |
| The key that decrypts an iPhone's or iPad's notifications. The core has a copy in `devices.json` | its Keychain, in the App Group that the app shares with its notification service extension |
| Scroll positions, focus, popovers, search text, toasts | memory only |

## Several clients on one core

- Every connected client mirrors the same tabs.
- A client saves its tabs with `tabs.save`. If the tabs or the active tab changed, the core sends `recent` and `tabs` to every other client. The client that saved gets no `tabs` echo.
- A save that changes nothing sends nothing to the other clients.
- After `worktree.remove`, the core closes the tab itself and sends every client `recent` and `tabs`, also if the client that asked is gone. Then it answers that client with `worktree.removed`. An older core sends only that answer, and the client closes the tab.
- If the core refuses a tab, it sends `tabs` back to the client that saved, with an error. The other clients hear nothing unless the accepted tabs or the active tab changed.
- A tab that is new to a client loads its transcript once it becomes the active tab, or when the client asks for every tab.
- A welcome with the `thread-load` feature accepts `thread.load`. It sends one tab's transcript to the client that asked, once per connection, and once again after each `thread.resume` of the tab. It changes no tab and sends nothing to the other clients, so a phone can read a thread without moving the Mac's active tab. An unknown tab id is an error.
- A `session.history` ends what a client knew of the live session. The core sends what still runs right after it. A `status` event carries `canStop`, which says whether a turn or a delegated task runs. It can be true while `busy` is false. An older core leaves it out, and the client then goes by `busy` and the delegated subagents.
- From protocol 2, the core says which subagents leave a thread's list. When a new turn starts, `subagents.drop` names those that leave it. `subagents.earlier` carries the whole saved record of the thread: the delegated tasks of the trees that ended before this turn, newest first, each without its prompt. The core sends it with the catch-up of a tab, whether or not a session is open. It also sends it when a session opens and each time it changes. It replaces the one before. If a task in the record goes on, its whole tree comes back as `subagent` events with their items. A `subagent.load` with a task's id answers `subagent.loaded` with the whole task, its prompt and items included, to the client that asked. An id that is no task under the tab's thread is an error. The core sends all of this to a version 1 client too, which ignores the new events and drops finished subagents by its own rule.
- A welcome with the `thread-pages` feature accepts `thread.load` with `turns`, and `thread.older`. `thread.load` with `turns` sends the items of the last turns, at most about 4 MB of them, with every row of the thread. Its `session.history` carries `older`, the id of its first item, while older items remain. `thread.older` with that id answers `session.older`, the items before it, newest first up to the same budget, in thread order. Its `older` names the next cursor. The first page holds every item of a running turn, so live events apply to it as they do to a whole thread. A handed-over thread comes whole, with no `older`. A cursor the core cannot find is an error.
- A client that sends the `history-on-request` feature in its hello gets no transcript that the core would push when a tab becomes active, or when it asks for every tab. It loads each thread with `thread.load`. After a rewind, a client that loaded the thread gets its first page again, with the turns it asked for. One that did not gets nothing. The core still sends it the whole thread after a clear or a handover. The Mac app does not send the feature.
- The core also sends a loaded thread again, as after a rewind, when its agent holds turns that the user ran in the agent's own CLI. The core looks for them when a client loads the thread, when its tab comes to the front, and before a message goes out.
- `thread.resume` binds a tab to a saved thread. A client that does not send `history-on-request` gets the whole thread. A client that sends it gets nothing until it loads the tab with `thread.load`, and then the first page. If it had loaded the tab before the resume, it gets the first page again, with the same `turns`. A `thread.load` that comes while the resume reads the thread waits for it.
- A resume fails if the core cannot read the thread, or the thread has no items. Then the client that sent it gets an `error` with its `reqId`. Every client that holds the tab gets an empty `session.history`. A `thread.load` that waited gets no answer, and the tab does not count as loaded for that client. The tab stays bound, so a second `thread.resume` tries again.
- A core without this resume sends every client the whole thread. A phone that sends `thread.load` after the resume then gets the whole thread and a first page, and keeps the whole thread. So the phone needs no feature flag for it.
- `tab.reopen` answers only the client that asked, with `tab.reopened`. That client then saves its tabs, and the save reaches the others.
- Every client sees each permission prompt and question. The first answer wins. It settles the request, and every client gets the item with `answered: true`. A later answer for the same request does nothing and returns no error.

## Connection and versions

- The core runs on its own, apart from the app. Quitting the app leaves it running. launchd starts it at login once `comet core install-service` has run.
- The client connects with a WebSocket over a Unix domain socket. The installed Comet uses `~/.comet/run/core.sock`. Dev Comet uses `~/.comet/native/run/core.sock`. `COMET_SOCKET` names another socket.
- The socket has mode `0600`, in a `run` folder with mode `0700`. Only this user can connect, so the connection carries no token.
- If no core answers on the socket, the app starts one.
- Every request goes over this one connection. That includes `asset.get` for project icons and images, `fs.list` for the folder browser, `files.list` for the file tree of the view pane, `file.check`, and `launch.consume` for a prompt from `comet "<prompt>"`. A client that cannot draw an SVG sets `raster` on `asset.get`, and the core sends the image as a PNG when macOS can draw it.
- MCP sign-in also goes over it. The client sends `mcp.server.signIn` with a `redirectUri`, opens the browser, catches the answer and sends `mcp.server.signInComplete`.
- Its first message must be `hello`, with `minProtocol`, `protocol` and `appVersion`.
- The core picks the highest protocol both sides speak, and answers `welcome` with `ok: true`. The welcome also carries the core version, home folder, hostname, instance and features.
- A request with a `reqId` ends with one answer, sent only to the client that asked. The answer is the request's own reply, an `error` with that `reqId`, or `done` with that `reqId`. `done` means that the core did what was asked and the request has no reply of its own, as with `settings.update` and `plugin.add`. It comes after the messages that tell every client what changed.
- The core sends `done` only to a client that lists `request-done` in its `hello`. If the core's `welcome` does not list it, the client must not wait for `done`.
- A lost connection loses the answers. The Mac app then sends a text setting again once it has the core's settings.
- `settings.update` changes only the fields it names, so two clients can each change another one. A project's change does this with `merge`, where `null` clears a field. With `settings` instead, the change replaces every setting of the project, as an older client expects.
- A client sends `merge` only if the core's `welcome` lists `project-merge`. An older core would clear the project's settings.
- A client asks for the `models` part of a project only if the core's `welcome` lists `project-models`. The part holds the models of each agent whose own list a project's config can change, such as Codex. An agent that is not in it, or is null, keeps the list in `agents`.
- A client sends `subagentId` in `thread.fork` only if the core's `welcome` lists `fork-subagent`. The core then copies that delegated task's thread, and `thread.forked` names the `project` to open it in. An older core would copy the tab's own thread.
- `thread.delete` can name the thread the user was asked about, by its `sessionId`. The core refuses if the tab shows another thread by then. An older core ignores the field, and deletes the thread the tab shows.
- A core whose `welcome` lists `delete-retitles` gives every tab of a deleted thread the title of a new one. With an older core, the client that deletes the thread does so.
- A `layout` can come before every plugin is ready. It then names the tab's sidebar in `lateSidebar` and its panels in `latePanels`, and a later `layout` has them. A client keeps such a view's place, and does not take it as closed. The core sends such a layout only to a client that lists `partial-layouts` in its `hello`. Any other client gets only the whole layout.
- A client that knows the permission mode `plan` lists `plan-mode` in its `hello`. The core sends any other client `default` in its place, and leaves `plan` out of the modes of each model (`core/src/desktop/plan-mode.ts`). If such a client then saves a tab as `default`, the tab keeps `plan`.
- `settings.json` and `window.json` hold `plan` as the mode `default` with `plan: true` beside it (`core/src/engine/project/saved-mode.ts`). A Comet from before plan mode then reads Supervised. A bare `plan` loads as plan too.
- `setups` has the `sidebar` of each setup that has one. A client compares it with the sidebar in each `layout`, to tell which setups are open. An older core leaves it out.
- After the welcome, the core sends `settings`, the plugin state, `recent`, `tabs`, the thread facts of each tab and `agents`.
- If no protocol fits, the core sends `welcome` with `ok: false` and a reason that names the versions. It then closes with code 4000.
- If the first message is not a valid `hello`, or no `hello` comes in time, the core closes with code 4001. It handles nothing sent before the `hello`.
- A second `hello` gets an error, and the connection stays open.

## Deflated frames

- A paired device that lists `deflated-frames` in its `hello` gets large messages compressed. The core never does this on the Unix socket. An older core ignores the feature, and an older app does not list it. Both then use plain JSON.
- Such a message is one binary WebSocket frame: the byte 5, the size of the JSON in bytes as a big-endian `u32`, then the JSON as raw deflate (`protocol/src/deflated-frame.ts`). The first bytes 1 to 4 are PTY frames. Each frame stands alone, so no message shares a dictionary with another.
- The core deflates only the types that carry a thread's content or a project's files, and only from 1 KB on (`core/src/platform/clients.ts`). The size of a deflated message can tell something of its text. So a type that can hold a pairing code, a sign-in link, a setting or an MCP server's address always goes as plain JSON.
- A client takes deflated and plain messages in the order they come. It never inflates past the size the frame says. A frame that ends too soon was cut off with the connection. One that inflates to another size, or not at all, is damaged. The iPhone app then connects again, and does not list the feature until it starts anew.

## Terminal answers

- A program can ask its terminal questions, such as where the cursor is or which colour the background has. The core answers each one from its own screen of the terminal, with or without a client.
- The core's screen and the app's screen run the same library, libghostty-vt, set up by the same shim, `vt/comet-vt.c`. So they answer alike.
- A client that lists `terminal-answers` in its `hello` drops every answer its own screen gives. It sends `terminal.host` with its terminal colours, cell size in pixels and theme after it connects, and again when they change.
- The core answers colour, pixel-size and theme questions from the last `terminal.host` it got. Until it gets one, it does not answer the foreground, background or theme questions. It answers palette questions with Ghostty's default colours, and pixel-size questions with 0.
- A client that clears a terminal sends `terminal.clear`, and does not clear its own screen. The core clears its screen and sends the bytes of the clear to every client, in their place in the output. So every screen clears the same lines.
- A client that does not list `terminal-answers` answers its terminals itself. Once such a client opens a terminal, the core answers nothing for that terminal until the client disconnects, so no question gets two answers.
- A client answers its terminals itself if the core's `welcome` does not list `terminal-answers`.

## Terminal snapshots

- A client that opens a terminal gets one replay frame. If its `hello` lists `terminal-snapshot:<commit>` with the core's Ghostty commit, the frame holds a snapshot of the core's screen at the client's size, in Ghostty's snapshot format: both screens, history, modes, colours, title and any unfinished sequence. The client takes it in place of what its screen shows.
- Any other client gets the bytes that draw the active screen and its history on a blank terminal, without the palette. An app and a core from different Ghostty commits meet during an update with turns running, since the new app opens while the old core runs on.
- Output the core gathered before the snapshot goes to every client first. So the snapshot comes after it everywhere, and holds it too.
- A snapshot is no output of the program, so a client does not count it in `terminal.taken`.
- Ghostty's snapshot format 1 has no compatibility promise, so a snapshot is named by the Ghostty commit `vt/ghostty.env` pins. The shim gets it from `vt/build.sh` and `native/build.rs`.
- When a program ends, the core writes how it ended into the terminal, and sends it as output. So every screen and every later snapshot holds the same lines. A client writes that line itself only for a core whose `welcome` does not list `terminal-answers`.

## Reading a terminal

- A client that cannot draw a terminal sends `terminal.read` with its `id`, only if the core's `welcome` lists `terminal-read`. The core answers `terminal.screen`, to that client alone. A read opens nothing: the terminal keeps its size, its views and its flow, and its output does not start to come.
- The id is a terminal of a tab, or the `terminal` of a command in the `commands` part of a project, which may be in no tab. A terminal that the core does not hold, such as one of a command that never ran, answers with `rev` 0, `running: false` and an empty `text`.
- `text` holds the last 500 rows of the screen in use and its history, one line for each row, without the blank rows at the end. A row that wrapped is more than one line.
- The only codes in `text` are styles, `ESC [ 0 ; ... m`. Each starts with 0, so it replaces the style before it, and none goes on past the end of its line. The 256 palette colours keep their numbers, as `38;5;n`, `48;5;n` and `58;5;n`. A client draws 0 to 15 in its own colours. An underline that is not a plain one is `4:2` to `4:5`.
- `rev` changes each time the screen may have changed. A client that sends the last one back gets `unchanged: true` and an empty `text` if it did not. `cols`, `rows` and `running` are right in every answer.

## Push registration

- A paired device sends `push.register`, only if the core's `welcome` lists `push`. The core takes the device from the connection, not from the message. It refuses the message from a client on the Mac.
- `push` holds the device's token, the key that encrypts the text, `finished` and `phone`. The core refuses a token that is not 64 to 200 hex characters, and a key that is not 32 bytes in base64. A refused `push` changes nothing, and the error does not repeat it.
- A message with no `push` removes the saved one. Removing the device removes it too.
- `devices.state` never carries the registration.
- The iOS app registers with APNs while the user has notifications on and a Mac is paired, and unregisters otherwise. A debug build never registers, since the relay sends to APNs production only.

## Push notifications

- The core decides what to send, and a client has no part in it. Every 5 seconds it compares what the user may need to hear of with what each registered device got. It sends only while remote access is on and the user is away. Away means that the Mac is locked, or that nobody has touched it for 3 minutes. If the core cannot read that, it sends.
- An open permission prompt or question counts until it is answered. A delegated task's permission prompt counts as its thread's. Its question counts only while the thread itself does nothing, since the thread's agent may answer it first.
- A turn that failed or finished counts for 5 minutes, while nothing of its thread runs. The next turn ends that. A turn the user stopped does not count, and neither does one that ended with no result and no error. A finished turn goes only to a device that registered with `finished`.
- A thread's agent can call `notify_user` once for each message it gets, if the user asked to be notified. Its message counts for 5 minutes, also while the turn runs, and goes to every registered device. A turn that sent one sends no notice that it finished. A failure replaces the message, and a stop ends it. The next turn does not, and neither does its end, since it may start from the queue before a device has heard the message. The core also sends `thread.notice` with `tabId` and `message` for each tab that shows the thread. The Mac app then shows one macOS notification, unless Comet is in front. It still shows the one for the turn's end, as for any turn. A delegated task does not have the tool.
- Each notice goes to a device once. A device makes a sound at most once in 2 minutes. A device with `phone: false` makes none while a device with `phone: true` is registered.
- The core posts `{ token, tabId, box, silent? }` to the relay. `box` is the base64 of a nonce of 12 bytes, the ciphertext and a tag of 16 bytes. It is the JSON `{ title, body }`, encrypted with AES-256-GCM under the device's key, with the UTF-8 `tabId` as additional authenticated data. `core/src/desktop/push-box.fixture.json` holds one that every side must open.
- The relay's `200` and `400` settle a notice. The relay answers `400` only for a request it refuses as it came, never for a fault of its own, such as a wrong key. After a `410` the core forgets the registration. After anything else it tries again in 30 seconds.
- The end of a turn or an agent's message that a device has yet to hear of keeps the Mac awake, for 5 minutes at most. `core.status` does not count it, so it never delays a `core.stop` with `whenIdle`.
- A core run from the repo sends nothing. `COMET_PUSH_URL` names another relay, and an empty one turns sending off.

## Core lifecycle

- A welcome with the `core-control` feature accepts `core.status` and `core.stop`. `comet core` uses them.
- `core.status` answers with the core's pid, version, start time, active turns, connected clients and whether it drains. If a Comet newer than both the core and the app that asks is out, `update` holds its version and the link to its release page. A paired device gets no `update`.
- The core reads the latest release from GitHub when it starts and then once a day. A check that fails says nothing, and runs again after an hour. A core run from the repo does not check. `COMET_RELEASE_URL` names another address to read, and an empty one turns the check off.
- `core.stop` stops the core. Running turns end.
- `core.stop` with `whenIdle: true` makes the core drain. It sends `core.status` with `draining: true`, lets the running turns finish, then exits.
- A core that `core.stop` ended exits with code 0, and launchd leaves it stopped. launchd restarts a core that crashed.
- `core.stop` with `restart: true` says a new core should follow. The core then exits with code 75, so launchd starts the new one, also while no client is there. After a `core.stop` without `restart`, a later one with it does not bring the core back. If launchd did not start this core, but the service is installed since, the core has launchd start the new one as it exits.
- `scripts/install.sh` never cuts off a turn unless asked. With no turns running, it restarts the core on the new code. With turns running, it drains the core, or asks in a terminal: wait, keep the old core, or force a restart.
