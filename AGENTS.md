# AGENTS.md

Comet is a Mac workspace for working with coding agents. It wraps Claude Code, Codex and Antigravity in a UI: the thread, tool calls and diffs render as UI, not as a terminal. Spaces, setups and cards let the user shape a window around one job.

Comet replaces the Swift app also called Rune (`~/scmmishra/rune`). Its docs and glossary carry over where they still apply. Below, Rune means Anomaly's Rust UI framework, which Comet is built with.

Always build code cleanly, modularly, and with proper architecture and separation of concerns. Never simply bolt on a feature because I asked for it. If you can’t find an easy way to build it naturally, and you'd recommend a refactor to make the whole thing cleanly, stop your work ahead of time and say so.

## Rules

- Keep Comet minimal and easy to understand. Do not add features or dependencies without a clear need.
- Performance is a requirement. Opening a tab, switching tabs and toggling a pane must feel instant.
- Commit in small steps with conventional commit messages.
- Comment only what the code cannot say. If code must handle a quirk in macOS, Rune or an agent that Comet cannot fix, say why in a short comment. Also comment a rule that breaks something if removed, and add a `SAFETY:` note on `unsafe`. Do not write doc comments that repeat a name or a type, section dividers, history, or comments that describe what a test does.

## Structure

`core/` is a Bun process that owns sessions, agents, Git, PTYs, commands, plugins, and space data for every project open in the window. Its modules follow a strict acyclic layer DAG (`platform/` <- `engine/` <- `{drivers/, delegate/, visuals/, plugins/, desktop/}`, with `desktop/` also sitting above `delegate/`, `visuals/`, and `plugins/`, and `core/src/server.ts` acting as the composition root), enforced by `core/src/engine/dag.test.ts`:

- `core/src/platform/` holds low-level transport, process, abort, semver, OS/environment, file, power assertion (`power.ts`), remote Tailscale/Ed25519 bridge (`remote/`), and WebSocket framing utilities (`json-rpc.ts`, `process.ts`, `abort.ts`, `versions.ts`, `environment.ts`, `login-environment.ts`, `shell.ts`, `data-files.ts`, `errors.ts`, `text.ts`, `handlers.ts`, `images.ts`, `clients.ts`, `command-line-tool.ts`).
- `core/src/drivers/` holds per-harness adapters (`claude/` via the Claude Agent SDK, `codex/` via `codex app-server`, and `antigravity/` via Google's `agy` CLI over ACP). Each driver implements `Driver` / `DriverSession` from `core/src/engine/driver.ts` and is injected into `Engine` from `core/src/server.ts`; nothing outside a driver's folder reads that harness's native types.
- `core/src/engine/` holds the UI-agnostic runtime shared by all interfaces: `driver.ts` (Driver SPI), `registry.ts` (driver lifecycle and incremental `agent.patch` updates), `session.ts` (`SessionRunner` + `thought.delta` sanitization + buffered turn mirroring), `store.ts` (`LoopStore` SQLite schema v4 single source of truth in `~/.comet/comet.db` with immutable `threadId`, items, checkpoints, turn changes, queues, and parked plugin keys), `blobs.ts` (content-addressed image blob store in `~/.comet/blobs/`), `subagents.ts` (incremental subagent tracking), `handoff.ts`, `run.ts` (`SessionRuns`, the runs of one session, and `startRun`, the one-shot run plugins use), `work.ts` (whether a session's turn and subagents have ended), `turn-items.ts`, `requests.ts`, `stopping.ts`, `steers.ts`, `silence.ts`, `steps.ts`, and `usage.ts`. It also owns the Strict Comet MCP Gateway and internal `/mcp` server (`engine/mcp/` with dynamic `ToolRegistry` and `ToolSessions`, the Settings list of the user's servers in `settings.ts`, and OAuth sign-in for remote servers in `auth.ts`), the global skill library that Settings manages with `npx skills` (`engine/skills/`), Git/worktrees/checkpoints/review (`engine/git/`, including `move-tool.ts`), PTY terminals and flow control (`engine/terminal/`), and project files/icons/commands/settings (`engine/project/`).
- `core/src/desktop/` holds the desktop window/tab adapter (`state.ts` for slim per-instance `window.json` UI chrome, `migrate.ts` for atomic idempotent first-launch migration from legacy `window.json` into `comet.db`, `store.ts`, `tabs.ts` with on-demand background tab hydration, `coalescer.ts` (`DeltaCoalescer`), `queue.ts`, `sessions.ts` with deferred background Space refreshes, `threads.ts`, `turns.ts` with `rev`-cached Review diffs, `transcripts.ts`, `thread-rows.ts` with closed-turn prefix caching and `session.rows.patch`, `terminals.ts`, `clients.ts`, `turn.ts`, and `view-pane.ts`). The app owns the tabs, except the folder each is in, which the core owns once saved.
- `core/src/delegate/` sits above `engine/` and lets one agent hand a task to another via `delegate`, showing it as a subagent of the thread (`delegations.ts` for a thread's tasks and the tool calls, `task.ts` for one live task, `status.ts` for the status every tool returns, `input.ts` for what the tools accept, `tools.ts` for their definitions). A task is a saved child thread, and its session stays open after a run ends, so its background commands live on. A turn its agent starts by itself is the task's next run, or is stopped if the task was cancelled. The session closes with the parent's. `delegate` returns at once by default, and `task_status`, `task_wait` and `task_cancel` work on this thread's own tasks only. When a run ends, a call that waits for it returns the result. If no call waits, Comet sends it to the parent as a message. `core/src/server.ts` registers `DELEGATE_TOOLS` with `engine.registerTools(...)`.
- `core/src/visuals/` sits above `engine/` and lets an agent with `drawsVisuals` show a visual (`catalog.ts`, `show.ts`); `core/src/server.ts` registers `SHOW` with `engine.registerTools(...)`.
- `core/src/plugins/` sits above `engine/` and manages plugin installation, bundling (`@comet/plugin`), config, layouts, file watching, and commands (`index.ts`, `plugins.ts`, `manage.ts`, `bundle.ts`, `install.ts`, `layouts.ts`, `runs.ts`, `watch.ts`).
- `native/` is Comet: a Rust app built with Rune and `rune-kit`. It is a thin client: it draws what the core sends. Its state lives in modules by concern, such as `workspace.rs`, `tabs.rs`, `threads.rs`, `projects.rs`, `keyboard.rs`, `window_frame.rs`, `appearance.rs`, `account.rs`, and `agents.rs`. `core/` events arrive via `core/link.rs` in coalesced batches (`Event::Batch`) decoded alongside binary PTY frames (`core/pty_frame.rs`), with inactive-tab redraw gating in `shell.rs`. `terminal/` holds the terminal screen on libghostty-vt, wrapping `vt/comet-vt.c` in `terminal/vt.rs`, and `terminal_view/` draws it and takes its input without waiting for a frame.
- `vt/` builds Ghostty's terminal library, libghostty-vt, which the core and the app both run, from the commit `ghostty.env` pins. `build.sh` builds it with the Zig in `mise.toml`, into `~/.cache/comet/ghostty-vt`, which every checkout shares. A cold build takes about a minute. `comet-vt.c` is the single boundary to libghostty-vt for both the core and the app: it sets a terminal up, answers what a program asks, and handles rendering, selection, search and Kitty key encoding. The core loads it through `bun:ffi` (`core/src/engine/terminal/vt.ts`), from `vt/lib`, which `vt/build.sh core` writes. Comet.app carries that library in `Contents/Resources/core/vt/lib`. The app links Ghostty's library and the shim in, through `native/build.rs`.
- `protocol/` holds the shared Wire Protocol v2 contract (`index.ts`, `fixtures.ts`, `pty-frame.ts`) over one loopback WebSocket guarded by a session token printed on core stdout, combining correlated (`reqId`/`cancel`) JSON messages (`thought.delta`, `subagent.meta`/`subagent.items`, `session.rows.patch`, `agent.patch`, `rev`-cached `review`) with binary PTY stream frames (`pty-frame.ts` / `native/src/core/pty_frame.rs`). The token must never be in an environment or a log.
- `docs/core-architecture.md` documents the layered core architecture, gateway, SQLite mirror, and Wire Protocol v2; `docs/rune-port.md` records the move from Electron and the gaps Rune still leaves.

Keep logic in the core. The clients only draw it.

## UI components

Build the UI from `rune-kit`. Its components match `@opencode/ui` by name, variant and state, and Comet's design comes from `@opencode/ui`. `docs/rune-port.md` lists the design rules that are easy to miss.

- Before you write a component, look for one in `rune-kit`. OpenCode's stories in `~/scmmishra/reference/opencode/packages/ui` show how each one is meant to look and behave.
- Use the component as it is. Change its look only when Comet's design needs it.
- Take icons from `rune-theme-opencode` through `native/src/icons.rs`. Add a Comet glyph there only when the catalog has no icon for the job.
- Colour with Comet's tokens. `native/src/theme.rs` points the kit's colours at Comet's palette. Add a colour there when a component needs one.
- Write a component of your own only when no component fits. Say why in a comment. Do not patch Rune. A gap Rune leaves goes in `docs/rune-port.md`.

## Run

- `mise run install` builds Comet.app and installs it in `/Applications`. If Comet is running, Comet quits, updates and opens again. `mise run package` only builds it, in `dist/mac-arm64`. The app carries the core and its CLI, compiled ahead of time, and a Bun binary in `Contents/Resources`, and is signed ad hoc for this Mac. It runs the Claude Code and the Codex installed on the Mac, found as `claude` and `codex` on the login shell's PATH. Set `COMET_CLAUDE` or `COMET_CODEX` to run another. Antigravity is Google's `agy` CLI. Comet runs the `agy` on the login shell's PATH if it is version 1.5.1 or newer. The user updates that one. Otherwise Comet installs its own into `~/.comet/agents/antigravity` from Settings, and updates it from Google's release channel. Set `COMET_ANTIGRAVITY` to run another `agy`, by path or by name.
- `bin/comet` opens the folder it runs in, in a new tab of the installed Comet, through the link `comet://open?dir=<folder>`. `comet <folder>` opens that folder instead. `comet "<prompt>"` also sends the prompt there, on the default agent and model. The prompt goes through a file in `~/.comet/launch`, not the link, since any web page can open a link. Comet.app carries a copy in `Contents/Resources/bin`, which serves that app. The core links it into `~/.local/bin` as `comet` when it starts, if nothing is there or a link there points to something gone.
- `comet plugin` installs, updates, links and removes plugins, and turns them on and off. It runs the installed Comet's CLI, compiled from `core/src/cli.ts`. `docs/plugins.md` describes it.
- A window with no tabs opens on the most recent project, else asks for a folder. ⌘O opens a folder in a new tab.
- One Comet runs at a time, with one window. Its tabs are saved in `~/.comet/window.json`.
- `mise run dev` runs Comet from the repo with `cargo run`. It keeps its tabs and plugin builds in `~/.comet/native`, so it runs beside the installed Comet. Settings, commands and plugins are shared. `COMET_DIR=<folder> mise run dev` opens a folder in it.
- A Comet run from the repo starts the core with `bun` from `PATH`. Set `COMET_BUN` to use another binary. The core needs Bun 1.5 or newer.
- `mise run test` builds the core's terminal library, then runs the core, protocol and native tests. Core also has four integration layers under `core/test/` (`wire/` black-box Wire Protocol v2 suite — never allowed to import `core/src/`, enforced by `dag.test.ts`; `contract/` shared driver contract suite; `golden/` recorded trace replays; `invariants/` stateful fuzzer; plus the opt-in live `canary/`). `mise run check` typechecks, lints and runs every test. `COMET_TEST_STAGE=dist/stage bun test core/test/wire` runs the wire suite against the compiled core that `scripts/stage-core.sh` writes. The live canary takes the same variable.
- `mise run mutants` tests the native tests, with `cargo-mutants`. It makes one small change at a time to the lines changed since the last commit, and lists each change no test notices. `mise run mutants <commit>` takes the lines changed since that commit. Other arguments go to `cargo-mutants`, as in `mise run mutants -- --file src/tabs.rs`. It works in a copy of the repo, so no change reaches the files being worked on. The copy takes about a minute, and each change about 9 seconds. It fails when a change goes unnoticed. The core has no such task.
- `assets/logo.svg` is the logo, which is black in light and dark mode alike. `mise run icons` renders it into `native/assets/Comet.icon` and the iOS app icon. It also renders `assets/agents/antigravity.svg`, Google's Antigravity mark, into a PNG for the iOS app. The Mac app draws the SVG. Commit what it writes.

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
2. Write `core/src/drivers/<id>/index.ts`, which builds a `Driver` from a `DriverHost` (`core/src/engine/driver.ts`). List only the features it has; the core refuses the rest and the app does not offer them.
3. Register its factory in `MAKERS` in `core/src/server.ts`.
4. Give it a mark and a colour in `native/src/agents.rs`.

Test a driver against a fake of its process on an in-memory transport, as `drivers/codex/test-app-server.ts` and `drivers/antigravity/test-agent.ts` do, and add it to the shared driver contract suite in `core/test/contract/drivers.contract.test.ts`.

## Known quirks

- `scripts/stage-core.sh` compiles the core with `bun compile`, which Bun marks as experimental. Only the Bun that compiled it can run it, so the two ship together. A module of a compiled core has no folder on disk, so `import.meta.dir` names no real folder there. Take the core's own files from `core/src/platform/core-files.ts`. Plugins load from disk, so Bun interprets them, without a JIT. A core run from the repo still runs from source.
- An app opened from the Dock or Finder starts with launchd's short PATH. The core takes the login shell's PATH at start (`core/src/main.ts`), so Claude Code and the tools Comet runs find the user's.
- Antigravity's CLI takes its folder from `--gemini-dir` and `--app-data-dir`, not from GEMINI_HOME. Comet passes the folder that Google's ACP server, which Comet installed before, kept its conversations in. The CLI keeps the Google sign-in in the macOS keychain, not in that folder, so every `agy` on the Mac shares one sign-in. Comet links the user's global rules (`AGENTS.md`, `GEMINI.md`) and skill folders (`config/skills`, `antigravity-cli/skills`) from `~/.gemini` into that folder (`drivers/antigravity/user-config.ts`). It removes a linked MCP config, since external MCP servers live in Comet's Strict MCP Gateway (`~/.comet/mcp.json`).
- `agy usage` takes no `--gemini-dir` or `--app-data-dir`, and reads the sign-in only under the user's real HOME. So Comet's plan usage read runs on `~/.gemini`, and writes its logs and cache there.
- Antigravity ends a turn that an API error stopped as a normal turn, with the error line as its reply. Comet reads the error from the session's log in that folder, and fails the turn.
- Antigravity 1.5 runs `/compact` and auto-compaction without sending ACP `compaction_update` notifications. Comet advertises `session.compaction` and maps `compaction_update` for future releases, shows a running compaction item while `/compact` runs when `compact` is advertised, and reads `CHECKPOINT` (`step_type = 23`, `status = 3`) from the session SQLite log at turn end to confirm both `/compact` and auto-compaction.
- Antigravity answers its prompt while a command it put in the background still runs, and replies by itself when the command ends, with no prompt open. It marks the end of every model call with `usage_update`, not only the reply's last. Comet keeps the turn open while such a command runs, and opens a turn for a reply agy starts itself.
- Antigravity keeps a wake that comes while it replies in the session's inbox, `brain/<session>/.system_generated/messages`, and replies to it after a pause. Comet reads that inbox and the last step of `logs/transcript.jsonl`, read-only, and keeps the turn open for the queued reply, up to the open-reply limit.
- Antigravity's own subagents work on after the call that started them, and agy says nothing over ACP when one ends. While a turn that started one waits, Comet reads their records under the session's `brain` folder every 5 seconds, for up to 30 minutes of quiet. On a forced stop or a restart, agy stops every subagent and leaves each record alive. It says so only with a low-priority `system` notice in the parent's inbox, which Comet reads as the end of every subagent started before it.
- Antigravity's MCP client stops a tool call after 3 minutes, and `session/new` cannot change that. So `delegate` in `wait` mode and `task_wait` wait at most 45 seconds, well under that limit. Then the task runs on, and Comet sends its result to the thread when it ends.
- Antigravity runs a known slash command found anywhere in a prompt. Comet puts a word joiner after the `/` of each command inside a delegated task's text, except a leading one.
- Antigravity's `agy` keeps a session's first folder when Comet resumes it with another, and runs every command there. So an Antigravity thread never moves into a worktree. Claude Code finds a thread's transcript from any worktree of its repo, but resumes a thread in the worktree its EnterWorktree tool last entered, whatever folder Comet names. Codex resumes it in the folder Comet names, but lists it under the folder it started in, so Comet records where a moved thread runs.
- Antigravity may finish its reply and never answer the prompt. Comet ends a prompt that stays silent for 15 minutes with nothing open to wait for, and completes the turn if the session's log ends with a finished reply.
- Claude Code starts a turn of its own right after a result when a subagent reported after the turn's last tool result. A task handed to Claude waits for that turn. Its session has Claude Code report its state, through `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`, so it hears when no turn follows.
- Codex accepts a message into a running turn before it takes it, and drops it if a Stop ends the turn first. It has taken one only once it reports it as a `userMessage` item, with the id Comet sent as `clientUserMessageId`. Comet puts a message a Stop cut off back in the queue.
- Codex keeps an unsubscribed thread loaded for a while, and refuses a resume while the thread closes. Comet starts the app-server with `thread_unload_delay_secs=0`, and waits for `thread/closed` before it resumes a thread it let go. It unarchives a thread Codex refuses as archived, and tries once more. Both match Codex's exact words in `codex/server.ts`.
- Codex does not wake when a command in a background terminal ends after its turn. Comet only settles the command, and the Background card drops it.
- An app-server keeps the Codex binary it started with. After an upgrade, Comet starts a new one only once nothing holds the old one: no request, sign-in, owned thread, or thread Codex lists as loaded.
- Codex and Antigravity say that a saved session is gone only with the exact answers `drivers/codex/session.ts` and `drivers/antigravity/session.ts` match. A match drops the thread's session, so nothing looser may match.
- Codex asks before it calls an MCP tool in Supervised mode, and Antigravity asks in every mode. One engine rule, `cometToolPolicy` in `engine/driver.ts`, decides for Claude, Codex and Antigravity. It auto-approves only the tools in the endpoint's `autoApprovedTools` (`delegate`, `list_agents`, `task_status`, `task_wait`, `task_cancel`, `show`, `mcp_search`, `mcp_describe`, etc.), so a thread can hand work off without a prompt on every call. Every other Comet tool, including `mcp_call`, `mcp_read_resource` and a tool name Comet cannot parse, follows the thread's permission policy. Comet never offers or grants session-wide approval (`allow-session` / `allow_always`) for one. Antigravity asks before every MCP call, even one its Auto review has cleared, and `agy acp` ignores the permission rules in its `settings.json`. So in Auto, Comet lets every Comet tool through for Antigravity. agy 1.5.26 and newer call Comet's tools through `call_mcp_tool`, titled `MCP Tool <tool>`, and name the server only in `rawInput` (`cometCall` in `drivers/antigravity/tools.ts`).
- Repo-local `<project>/.mcp.json` and `<project>/.comet/mcp.json` servers stay disabled until approved by config fingerprint (`projects[dir].approved` in `~/.comet/mcp.json`). A change to the config revokes the approval. `toggleMcpServer` preserves unknown JSON fields. It stores per-project overrides of global servers in `projects[dir].enabled` and `projects[dir].disabled`. A corrupt `~/.comet/mcp.json` or a server with invalid `args` throws `McpConfigError`, so it never reads as an empty config.
- Non-native Git-checkpoint file restores capture a persistent pre-restore backup ref (`refs/comet/<instance>/restore-backups/`) before resetting the working tree. `comet restore list` lists those backups, and `comet restore undo [commit]` puts the files back, the newest backup by default.
- The Agent SDK writes `mcpServers` on Claude Code's command line, where other programs can read it. Comet registers its own tools with `setMcpServers` after start, so their token stays off it, and holds the first message until that answers.
- Claude Code that cannot start in Auto reports the mode it fell back to only in the `init` frame, not in a `status` frame.
- Claude Code reports an API error as a `<synthetic>` assistant message and a `success` result with `is_error`. Comet fails the turn instead of showing the error as a reply.
- Claude Code ends a call of an MCP server over HTTP after 60 seconds, unless the server has a `timeout`. Comet sets one for its own tools.
- Bun's `Terminal` cannot stop reading. The core stops a terminal the app falls behind on in the kernel, with `tcflow` (`core/src/engine/terminal/terminal-flow.ts`).
- Rune tells only the root element that the window gained or lost focus.
- Comet seals the OAuth sign-ins of remote MCP servers in `~/.comet/mcp-sign-ins.json`, with a key it keeps in the Keychain (`engine/mcp/credentials.ts`). It writes the key through `/usr/bin/security`, not `Bun.secrets`, since Comet.app is signed ad hoc and an item its own Bun wrote would ask for the password after each update. `security -i` takes a line of about 4,000 characters at most, which some tokens pass, so the Keychain holds only the key.
- Each agent loads its own skills. Settings manages the global ones with a pinned `npx skills` (`engine/skills/library.ts`), since Comet reads that version's `ls --json`. A Codex message that starts with `/name` carries a skill item, since Codex runs a skill only from one.
- A Comet started from inside Claude Code inherits that session's `CLAUDECODE` and `CLAUDE_CODE_*` variables. Claude sessions that Comet starts would then take themselves for children of that session. The core removes those variables at start, by prefix.

