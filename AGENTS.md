# AGENTS.md

Comet is a Mac workspace for working with coding agents. It wraps Claude Code, Codex and Antigravity in a UI: the thread, tool calls and diffs render as UI, not as a terminal. Spaces, setups and cards let the user shape a window around one job.

Comet replaces the Swift app also called Rune (`~/scmmishra/rune`). Its docs and glossary carry over where they still apply. Below, Rune means Anomaly's Rust UI framework, which Comet is built with.

Always build code cleanly, modularly, and with proper architecture and separation of concerns. Never simply bolt on a feature because I asked for it. If you can’t find an easy way to build it naturally, and you'd recommend a refactor to make the whole thing cleanly, stop your work ahead of time and say so.

## Rules

- Keep Comet minimal and easy to understand. Do not add features or dependencies without a clear need.
- Performance is a requirement. Opening a tab, switching tabs and toggling a pane must feel instant.
- Commit in small steps with conventional commit messages.
- Document workarounds and platform quirks with a short comment that says why.

## Structure

- `core/` is a Bun process. It owns sessions, the agents, Git, PTYs, commands and space data, for every project the window's tabs work in. Later it also owns cards and variables.
- `core/src/agents/` holds the agents Comet runs. `agent.ts` is the interface the rest of the core talks to: sessions, saved threads, and what an agent knows about its install, account and models. Each agent has a folder that turns its own messages into Comet's thread events: `claude/` drives the Claude Agent SDK, `codex/` talks to `codex app-server`, and `antigravity/` runs Google's `agy` CLI through the ACP client in `acp/`. `registry.ts` lists them. Nothing outside an agent's folder reads that agent's types. What every agent's session does the same way lives beside them: `turn-items.ts` (the user's message, a turn's result, an error), `requests.ts` (the requests that wait for the user), `stopping.ts` (a stop that waits for its turn to end), `tasks.ts` (a prompt run to its end in a session no thread lists, for the delegate tool and plugins), `silence.ts` (how long an agent has said nothing), `steps.ts` (how a step is named) and `versions.ts` (which version is newer).
- `core/src/window/` is the window: its tabs, and the thread and the terminals of each. Each module answers the messages about its part. `state.ts` is the file it is saved in, and `store.ts` holds it and tells the app what changed. `tabs.ts` takes the tabs the app saves. `sessions.ts` runs each tab's agent: what is sent, queued and stopped, and where its thread moves. `threads.ts` is what the user does to a whole thread, such as a fork or a rewind. `handoff.ts` writes the transcript a thread handed to another agent carries. `turns.ts` holds the checkpoints Review reads, and `transcripts.ts` reads a thread back. The app owns the tabs, except the folder each is in, which the core owns once the tab is saved.
- `core/src/tools/` is Comet's MCP server, which every session connects to under a token of its own. `sessions.ts` gives each session its tools. Each feature offers its tools as a `ToolGroup`, and each tool says how its call reads in the thread. `rows.ts` lists every tool, so a thread names a call of any of them. `view-pane.ts` lets an agent open a file or a diff in the view pane beside its thread.
- `core/src/delegate/` lets one agent hand a task to another. Its `delegate` tool runs the task on the agent it names and shows it as a subagent of the thread.
- `core/src/visuals/` lets an agent show the user a visual, through the `show` tool. `catalog.ts` lists the parts an agent can send: a table, a chart, a diagram and actions. Each part says what props it takes and turns them into Markdown or buttons, which the thread draws in place of the tool call. Add a part there, and the tool's schema and checks follow. Only an agent with `drawsVisuals` is offered the tool.
- `native/` is Comet: a Rust app built with Rune and `rune-kit`. It is a thin client: it draws what the core sends. Its state lives in modules by concern, such as `workspace.rs` (the list of tabs and what shows), `tabs.rs` (opening, closing and moving a tab, and continuing a thread in one), `threads.rs` (each tab's thread), `projects.rs` (what is read about each project), `keyboard.rs` (where the keyboard goes), `window_frame.rs` (where the window opens), `appearance.rs` (how it looks until the core sends the settings), `account.rs` (settings and the agents) and `agents.rs` (each agent's mark and words). The tabs change only through `Comet::edit`, which saves them and reads what the tab in front shows, so nothing else asks for either. `terminal/` is a terminal's screen, on `alacritty_terminal`, and `terminal_view/` draws it and takes its input. It does not wait for a frame: Rune may draw no frame after the one that runs a press.
- `protocol/` holds the message types the core and its clients share. They talk JSON over one WebSocket on loopback, guarded by a token. The core makes the token and prints it with its port, in the line the app reads from its stdout. The token must never be in an environment or a log. The native app's types are written by hand in `native/src/protocol.rs` for the messages it reads. `protocol/src/fixtures.ts` holds one core message of each type, and the native tests decode them.
- `docs/rune-port.md` records the move from the Electron app, which Comet was until `native/` replaced it, and the gaps Rune still leaves.

Keep logic in the core. The clients only draw it.

## UI components

Build the UI from `rune-kit`. Its components match `@opencode/ui` by name, variant and state, and Comet's design comes from `@opencode/ui`. `docs/rune-port.md` lists the design rules that are easy to miss.

- Before you write a component, look for one in `rune-kit`. OpenCode's stories in `~/scmmishra/reference/opencode/packages/ui` show how each one is meant to look and behave.
- Use the component as it is. Change its look only when Comet's design needs it.
- Take icons from `rune-theme-opencode` through `native/src/icons.rs`. Add a Comet glyph there only when the catalog has no icon for the job.
- Colour with Comet's tokens. `native/src/theme.rs` points the kit's colours at Comet's palette. Add a colour there when a component needs one.
- Write a component of your own only when no component fits. Say why in a comment. Do not patch Rune. A gap Rune leaves goes in `docs/rune-port.md`.

## Run

- `mise run install` builds Comet.app and installs it in `/Applications`. If Comet is running, Comet quits, updates and opens again. `mise run package` only builds it, in `dist/mac-arm64`. The app carries the core's source, its packages and a Bun binary in `Contents/Resources`, and is signed ad hoc for this Mac. It runs the Claude Code and the Codex installed on the Mac, found as `claude` and `codex` on the login shell's PATH. Set `COMET_CLAUDE` or `COMET_CODEX` to run another. Antigravity is Google's `agy` CLI. Comet runs the `agy` on the login shell's PATH if it is version 1.5.1 or newer. The user updates that one. Otherwise Comet installs its own into `~/.comet/agents/antigravity` from Settings, and updates it from Google's release channel. Set `COMET_ANTIGRAVITY` to run another `agy`, by path or by name.
- `bin/comet` opens the folder it runs in, in a new tab of the installed Comet, through the link `comet://open?dir=<folder>`. `comet <folder>` opens that folder instead. `comet "<prompt>"` also sends the prompt there, on the default agent and model. The prompt goes through a file in `~/.comet/launch`, not the link, since any web page can open a link. Comet.app carries a copy in `Contents/Resources/bin`, which serves that app. The core links it into `~/.local/bin` as `comet` when it starts, if nothing is there or a link there points to something gone.
- `comet plugin` installs, updates, links and removes plugins, and turns them on and off. It runs `core/src/cli.ts` with the installed Comet's Bun. `docs/plugins.md` describes it.
- A window with no tabs opens on the most recent project, else asks for a folder. ⌘O opens a folder in a new tab.
- One Comet runs at a time, with one window. Its tabs are saved in `~/.comet/window.json`.
- `mise run dev` runs Comet from the repo with `cargo run`. It keeps its tabs and plugin builds in `~/.comet/native`, so it runs beside the installed Comet. Settings, commands and plugins are shared. `COMET_DIR=<folder> mise run dev` opens a folder in it.
- A Comet run from the repo starts the core with `bun` from `PATH`. Set `COMET_BUN` to use another binary. The core needs Bun 1.4 or newer.
- `mise run test` runs the core, protocol and native tests. `mise run check` typechecks, lints and runs every test.
- `mise run mutants` tests the native tests, with `cargo-mutants`. It makes one small change at a time to the lines changed since the last commit, and lists each change no test notices. `mise run mutants <commit>` takes the lines changed since that commit. Other arguments go to `cargo-mutants`, as in `mise run mutants -- --file src/tabs.rs`. It works in a copy of the repo, so no change reaches the files being worked on. The copy takes about a minute, and each change about 9 seconds. It fails when a change goes unnoticed. The core has no such task.
- `assets/logo.svg` is the logo, which is black in light and dark mode alike. `mise run icons` renders it into `native/assets/Comet.icon`. Commit what it writes.

## Release

- The version in `native/Cargo.toml` is Comet's version. `scripts/package.sh` writes it into Comet.app's `Info.plist`.
- Changes go in `CHANGELOG.md` under `## Unreleased` until they ship. CI fails when the version has no section.
- To release, rename `## Unreleased` to the new version, set the version in `native/Cargo.toml` to match, and push to `main`. Then start the Release workflow by hand. It publishes `Comet-arm64.zip` as the GitHub release `v<version>`, with the version's section as its notes.
- Comet has no auto-update yet. `mise run install` updates the installed Comet from the checkout.

## Check the UI

Do not take screen captures. Rune runs Comet headless, with no window and no core, so a check never touches the running Comet:

- `cargo run -- --scene thread --snap out.png` renders a scene to a PNG. `--tree out.json` writes the accessibility tree instead, with each element's key, role, label and rect. `--size 1280x820`, `--theme light` and `--at <seconds>` set the window, the theme and the moment.
- `src/scenes.rs` lists the scenes. The `file` scene takes core messages from the JSON file `COMET_SCENE_FILE` names, so any thread, review or plugin view can be drawn from data.
- `--script events.json` replays input: `tap`, `move`, `drag`, `wheel`, `type`, `key` and `paste`, each at a time `t`. A text field takes keys only once it has focus. A tap gives it focus, and so does `{"focus_key": "<key>"}`.
- A headless run has no system input method, no system clipboard and no core. A Rust test sends input method events with `Runtime::ime`. Check the real ones in the installed app.
- A headless run plays its frames in virtual time, faster than images decode. An image the view starts to load never shows. A scene that must show one waits on it with `Image::wait` before its first frame.

## References

T3 Code and OpenCode are cloned in `~/scmmishra/reference`. T3 Code's server shows how to drive the Agent SDK and shape thread items. OpenCode's `packages/ui` and `packages/session-ui` show how `@opencode/ui` is meant to be used.

## Glossary

- **Space.** A repo and its branch.
- **Agent.** A coding agent Comet runs: Claude Code, Codex or Antigravity. Each uses the login and the plan it already has on this Mac.
- **Tab.** One top tab of the window. A tab is a session in one project, on one agent. Tabs from several projects share the window.
- **Session.** One conversation with an agent in a tab. A thread runs on one agent at a time. Picking another agent's model in a started thread hands the thread over: the tab gets a new session on that agent, and its first message carries a transcript of the earlier turns.
- **Thread.** The messages of a session, as Comet draws them.
- **Plugin.** A TSX module in `~/.comet/plugins` that adds sidebars, panels, cards, setups and commands. `docs/plugins.md` describes it.
- **Setup.** A starting layout for a tab, registered by a plugin: a sidebar, panels and cards to leave out.
- **Card.** One unit of information in the card stack beside the thread, such as the Space card.
- **View pane.** The pane beside the thread that holds Review, terminals, open files and plugin panels.

## Add an agent

1. Add its id to `AGENTS` in `protocol/src/index.ts`, and its defaults to `DEFAULT_SETTINGS`.
2. Write `core/src/agents/<id>/index.ts`, which makes an `Agent` from an `AgentHost`. An agent that speaks ACP fills in an `AcpFlavor` and reuses `acp/`. List only the features it has. The core refuses the rest and the app does not offer them.
3. List it in `MAKERS` in `core/src/agents/registry.ts`.
4. Give it a mark and a colour in `native/src/agents.rs`.

Test an agent against a fake of its process on an in-memory transport, as `codex/test-app-server.ts` and `acp/test-agent.ts` do.

## Known quirks

- An app opened from the Dock or Finder starts with launchd's short PATH. The core takes the login shell's PATH at start (`core/src/main.ts`), so Claude Code and the tools Comet runs find the user's.
- Antigravity's CLI takes its folder from `--gemini-dir` and `--app-data-dir`, not from GEMINI_HOME. Comet passes the folder that Google's ACP server, which Comet installed before, kept its conversations in. The CLI keeps the Google sign-in in the macOS keychain, not in that folder, so every `agy` on the Mac shares one sign-in. Comet links the user's global rules, skills and MCP servers from `~/.gemini` into that folder, so its sessions read them as the user's own `agy` does.
- Antigravity loads the user's MCP servers after `session/new` answers, so a first prompt can miss their tools. When the user has servers set up, Comet starts agy with `--log-file`, reads its internal server's port from that log, and asks it which servers have loaded, for up to 5 seconds. Any answer it does not know means it stops waiting.
- `agy usage` takes no `--gemini-dir` or `--app-data-dir`, and reads the sign-in only under the user's real HOME. So Comet's plan usage read runs on `~/.gemini`, and writes its logs and cache there.
- Antigravity ends a turn that an API error stopped as a normal turn, with the error line as its reply. Comet reads the error from the session's log in that folder, and fails the turn.
- Antigravity answers its prompt while a command it put in the background still runs, and replies by itself when the command ends, with no prompt open. It marks the end of every model call with `usage_update`, not only the reply's last. Comet keeps the turn open while such a command runs, and opens a turn for a reply agy starts itself.
- Antigravity keeps a wake that comes while it replies in the session's inbox, `brain/<session>/.system_generated/messages`, and replies to it after a pause. Comet reads that inbox and the last step of `logs/transcript.jsonl`, read-only, and keeps the turn open for the queued reply, up to the open-reply limit.
- Antigravity's own subagents work on after the call that started them, and agy says nothing over ACP when one ends. While a turn that started one waits, Comet reads their records under the session's `brain` folder every 5 seconds, for up to 30 minutes of quiet. On a forced stop or a restart, agy stops every subagent and leaves each record alive. It says so only with a low-priority `system` notice in the parent's inbox, which Comet reads as the end of every subagent started before it.
- Antigravity runs a known slash command found anywhere in a prompt. Comet puts a word joiner after the `/` of each command inside a delegated task's text, except a leading one.
- Antigravity's `agy` keeps a session's first folder when Comet resumes it with another, and runs every command there. So an Antigravity thread never moves into a worktree. Claude Code finds a thread's transcript from any worktree of its repo, but resumes a thread in the worktree its EnterWorktree tool last entered, whatever folder Comet names. Codex resumes it in the folder Comet names, but lists it under the folder it started in, so Comet records where a moved thread runs.
- Antigravity may finish its reply and never answer the prompt. Comet ends a prompt that stays silent for 15 minutes with nothing open to wait for, and completes the turn if the session's log ends with a finished reply.
- Claude Code starts a turn of its own right after a result when a subagent reported after the turn's last tool result. A task handed to Claude waits for that turn. Its session has Claude Code report its state, through `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`, so it hears when no turn follows.
- Codex accepts a message into a running turn before it takes it, and drops it if a Stop ends the turn first. It has taken one only once it reports it as a `userMessage` item, with the id Comet sent as `clientUserMessageId`. Comet puts a message a Stop cut off back in the queue.
- Codex keeps an unsubscribed thread loaded for a while, and refuses a resume while the thread closes. Comet starts the app-server with `thread_unload_delay_secs=0`, and waits for `thread/closed` before it resumes a thread it let go. It unarchives a thread Codex refuses as archived, and tries once more. Both match Codex's exact words in `codex/server.ts`.
- Codex does not wake when a command in a background terminal ends after its turn. Comet only settles the command, and the Background card drops it.
- An app-server keeps the Codex binary it started with. After an upgrade, Comet starts a new one only once nothing holds the old one: no request, sign-in, owned thread, or thread Codex lists as loaded.
- Codex and Antigravity say that a saved session is gone only with the exact answers `codex/session.ts` and `antigravity/flavor.ts` match. A match drops the thread's session, so nothing looser may match.
- Codex asks before it calls an MCP tool in Supervised mode, and Antigravity asks in every mode. Comet approves its own tools itself, so a thread can hand work to another agent without a prompt for each call.
- The Agent SDK writes `mcpServers` on Claude Code's command line, where other programs can read it. Comet registers its own tools with `setMcpServers` after start, so their token stays off it, and holds the first message until that answers.
- Claude Code that cannot start in Auto reports the mode it fell back to only in the `init` frame, not in a `status` frame.
- Claude Code reports an API error as a `<synthetic>` assistant message and a `success` result with `is_error`. Comet fails the turn instead of showing the error as a reply.
- Claude Code ends a call of an MCP server over HTTP after 60 seconds, unless the server has a `timeout`. Comet sets one for its own tools.
- Bun's `Terminal` cannot stop reading. The core stops a terminal the app falls behind on in the kernel, with `tcflow` (`core/src/terminal-flow.ts`).
- Rune tells only the root element that the window gained or lost focus.
- A Comet started from inside Claude Code inherits that session's `CLAUDECODE` and `CLAUDE_CODE_*` variables. Claude sessions that Comet starts would then take themselves for children of that session. The core removes those variables at start, by prefix.

