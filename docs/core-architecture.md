# Core Architecture

Comet's Bun core sits between coding agents (Claude Code, Codex, Antigravity) and its clients (Comet.app today, and potentially a TUI or CLI). This document describes the target architecture for the core: moving from a vertical, per-harness mesh entangled with desktop tab state into a strict three-layer horizontal design (`drivers/` -> `engine/` -> `desktop/`) backed by a native Comet wire protocol.

## Goals

- **Mirror, don't replace.** Keep Claude Code, Codex, and Antigravity's native agent loops, prompt caching, built-in tools, and user subscriptions while unifying everything around them in one canonical loop mirror.
- **UI-agnostic engine.** Key `engine/` strictly by `threadId` and `project` (zero `tabId`, `TabInfo`, `PaneWidths`, `PluginLayout`, or `ThreadRows`), so any UI—Comet.app, a TUI, or a CLI—talks to the same engine protocol.
- **Single MCP and Skills plane.** Enforce a Strict Comet MCP Gateway with progressive disclosure and a single `SKILL.md` registry across all harnesses, kept separate from harness control actions (`/compact`, `/rename`, `/rewind`, `/fork`).
- **Strict dependency DAG.** Zero mutual folder cycles, zero imports from `drivers/` into `tools/` or `visuals/`, and zero temporal-dead-zone (TDZ) wiring at startup.
- **Performance by design.** Zero blocking synchronous I/O on the Bun event loop, delta-first streaming with coalescing, binary WebSocket frames for PTYs, out-of-band image blobs, incremental row patches, and two-phase diffs.
- **Lean engine.** Keep `engine/` around 3,500–4,500 code lines by deduplicating cross-agent state machines and removing speculative indirection.

## Why Change

Measuring `core/src/` (150 non-test `.ts` files) shows **18,255 total lines** (**12,351 code lines**, 4,009 comment lines, 1,895 blank lines):

| Area | Files | Total Lines | Code LOC | Share of Code |
|---|---:|---:|---:|---:|
| `agents/codex/` | 20 | 3,123 | 2,089 | 16.9% |
| `agents/claude/` | 21 | 2,515 | 1,709 | 13.8% |
| `agents/antigravity/` | 22 | 2,184 | 1,464 | 11.9% |
| `agents/acp/` | 12 | 1,716 | 1,121 | 9.1% |
| `agents/` shared (`registry.ts`, `tasks.ts`, `json-rpc.ts`, `process.ts`, ...) | 13 | 1,190 | 724 | 5.9% |
| **All of `agents/`** | **88** | **10,728** | **7,107** | **57.5%** |
| `window/` | 11 | 2,047 | 1,409 | 11.4% |
| `plugins/` | 11 | 1,480 | 1,073 | 8.7% |
| Everything else (`server.ts`, `clients.ts`, `checkpoints.ts`, `worktrees.ts`, `tools/`, `visuals/`, `delegate/`, `terminals.ts`, `cli.ts`, ...) | 40 | 4,000 | 2,762 | 22.4% |
| **Total** | **150** | **18,255** | **12,351** | **100%** |

Everything outside `agents/` is already 5,244 code lines. The complexity and latency come from four concrete structural seams:

1. **No shared runtime engine.** `core/src/agents/agent.ts` is only a TypeScript interface, not an execution layer. Each harness re-implements steering (`waiting` items and unsent handback), request lifecycles, stop/force-stop ordering, subagent snapshot tracking, usage polling, MCP reading/toggling, skill discovery, and UI `ThreadItem` shaping—resulting in large multi-concern classes (`codex/session.ts` 1,026 lines, `claude/session.ts` 740 lines, `window/sessions.ts` 690 lines, `acp/session.ts` 676 lines, `claude/thread.ts` 540 lines, `plugins/plugins.ts` 365 lines).
2. **Speculative ACP layer.** Antigravity is the only ACP agent in Comet, yet `acp/` + `antigravity/` totals 2,585 code lines because `acp/flavor.ts` exposes 18 workaround hooks across 34 files.
3. **Coupling knots across directories:**
   - `core/src/clients.ts` embeds presentation state (`ThreadRows` per WebSocket) inside the transport layer and requires `clients.forget(tabId)` plumbed from `window/`.
   - Mutual directory dependencies span `tools/` <-> `delegate/`, `tools/` <-> `visuals/`, and `tools/` <-> `agents/`: `tools/rows.ts` imports `delegate/tools.ts` and `visuals/show.ts`; `agents/claude/thread.ts` and `agents/codex/items.ts` import `tools/mcp.ts`, `tools/rows.ts`, and `visuals/show.ts` directly (while `agents/antigravity/` omits `tools/rows.ts` and renders inconsistent labels).
   - `core/src/server.ts` passes closures referencing `ui`, `plugins`, and `layouts` into `openWindow(...)` before `startPlugins(...)` runs, and `core/src/plugins/index.ts` passes closures referencing `layouts` into `new Plugins(...)` before `new Layouts(...)` is initialized (TDZ circular wiring). `window/sessions.ts` also imports `KeyedThread` from `plugins/plugins.ts`.
   - `window/tabs.ts` reverse-engineers opens, closes, reopens, and agent changes by diffing full `TabInfo[]` arrays sent via `tabs.save`, while `Sessions`, `Tabs`, `Threads`, `Turns`, `Transcripts`, and `Queue` spread `Store.saved` directly.
4. **Performance and lifecycle bottlenecks:**
   - **Per-token sync FS storm in ACP post-prompt turns:** `acp/after-prompt.ts` (`AfterPrompt.wait()`) runs `callsRun()` three times and calls `antigravity/children.ts` (`childrenAtWork()`) before checking `replyOpen`, performing synchronous `lstatSync`/`readFileSync`/`JSON.parse` scans across up to 64 subagent files and up to 256 inbox files per parent/child (`antigravity/brain.ts`) on Bun's event loop.
   - **Discarded 10 MB diffs and serial Git/GitHub spawns:** `window/turns.ts` (`Turns.finish()`) calls `checkpointChanges()` to build up to 10 MB of unified patches and immediately strips `patch`, while `Sessions` fires `stale(project, "space")`—triggering `space.ts` (`readSpace()`), which spawns up to 11 `git` processes and blocks the response on an uncached, untimed `gh pr view` network call.
   - **O(N²) wire and CPU loops:** `ThreadRows` in `clients.ts` does an O(N) `findIndex`, recomputes all historical turns on every `item`/`status` event, hits an O(G²) array spread in `groupSummary()`, runs `JSON.stringify(rows)` to diff, and calls `wireJson()` (scanning every byte for `\\ud`, false-triggering a second `JSON.stringify` whenever code or diffs contain literal `\ud`) before sending the whole `rows` array. `acp/updates.ts` (`addThought()`) re-emits the entire accumulated thought on every chunk; `claude/subagents.ts`, `codex/subagents.ts`, and `delegate/delegations.ts` re-broadcast the full `Subagent.items` array on every step; `agents/process.ts` (`lines()`) slices the buffer per line and drops trailing UTF-8 bytes; `claude/transcript.ts` (`turnEnd()`) calls `this.indexOf(messageId)` inside `findIndex`.
   - **Synchronous FS blocking and transport bloat:** 173 sync FS calls across 41 non-test files—including synchronous pretty-printed `window.json` writes (`data-files.ts`) on every mid-turn `context` tick, `rmSync(node_modules)` on plugin rollback (`plugins/install.ts`), 50–500 sequential `statSync` calls in `plugins/bundle.ts` (`isCurrent()`) plus top-level `await`, zero in-memory caching in `antigravity/models.ts` (`ModelCache`), full-directory JSON scans in `acp/thread-record.ts` (`AcpThreadStore.list()`), multi-process Claude probes at boot with an 8-second polling loop in `claude/mcp.ts`, 10-step JSON-escaped PTY output (`terminals.ts`), and 16 MB base64 images forcing `backpressureLimit: 0` and Head-of-Line blocking.
   - **Lifecycle leaks:** `delegate/delegations.ts` and `plugins/runs.ts` call `task.session.close()` directly, bypassing `startTask`'s `finish()` in `agents/tasks.ts` so `running.done` never settles (hanging open MCP HTTP requests with `server.timeout(request, 0)`); `delegations.ts` and `claude/session.ts` leak `abort` listeners; `plugins/watch.ts` attaches no `"error"` listeners on `fs.watch`; `claude/probe.ts` omits `running.close()` in `finally`.

## Three-Layer Topology

```text
+-------------------------------------------------------------------------+
|  UI Clients (Comet.app via desktop/, TUI, CLI, Web)                     |
|  - Comet.app mounts desktop/ (tabs, pane widths, plugins, rows.patch)   |
|  - TUI / CLI connects straight to engine/ (keyed by threadId only)      |
+------------------------------------+------------------------------------+
                                     | Engine Protocol (reqId RPCs,
                                     | coalesced deltas, binary PTY, blobs)
+------------------------------------v------------------------------------+
|  ENGINE (core/src/engine/) -- UI-agnostic horizontal core (~3.5-4.5K)   |
|  +-------------------------------+  +--------------------------------+  |
|  | Loop Mirror & Session Engine  |  | Strict Comet MCP Gateway       |  |
|  | - Turn / Queue / Steer FSM    |  | - Warm upstream MCP pool       |  |
|  | - RequestBroker (perm/ask)    |  | - Comet built-in tools         |  |
|  | - Subagent & BG Task Tracker  |  | - Progressive disclosure or    |  |
|  | - Stop / Silence Watchdogs    |  |   virtual /mcp/<server> routes |  |
|  | - SQLite Mirror + Blob Store  |  +--------------------------------+  |
|  | - Cross-Driver Handoff        |  | Unified Skills Registry        |  |
|  | - Git / Worktrees / Review    |  | - SKILL.md scanner & cache     |  |
|  | - PTY Terminals & Commands    |  | - /skill expand + load_skill   |  |
|  +---------------+---------------+  +--------------------------------+  |
+------------------|------------------------------------------------------+
                   | Narrow Driver SPI (raw protocol translation only)
      +------------+------------+
+-----v-----+ +----v----+ +-----v-------+
|  Claude   | |  Codex  | | Antigravity |   (drivers/ -- thin adapters)
|  Driver   | | Driver  | |   Driver    |
+-----------+ +---------+ +-------------+
```

### Target Directory Layout

```text
core/src/
  main.ts                  # process bootstrap & shutdown
  cli.ts                   # `comet plugin` CLI
  platform/                # data-files, environment, login-environment, shell, command-line-tool, text, errors
  engine/
    engine.ts              # composition root for UI-agnostic engine
    driver.ts              # Driver SPI & Engine interfaces (`ThreadEvent` from `@comet/protocol`)
    session.ts             # SessionRunner (turns, queue, stop, silence, handoff)
    steers.ts              # SteerBuffer
    requests.ts            # RequestBroker (auto-approval, UI routing, cancellation)
    subagents.ts           # SubagentTracker & BackgroundTask state
    usage.ts               # UsagePoller & rate-limit formatting
    store.ts               # bun:sqlite WAL canonical loop mirror
    blobs.ts               # content-addressed image blob store (~/.comet/blobs)
    handoff.ts             # cross-driver handoff transcript builder
    mcp/                   # Strict Comet MCP Gateway + HTTP server
    skills/                # SKILL.md discovery, cache, /skill expansion
    git/                   # git runner, checkpoints, worktrees, space, pull-requests
    project/               # project-path, files, icons, commands, command-sources, settings
    terminal/              # PTY process pool, binary output coalescer, tcflow backpressure
    protocol/              # WebSocket server, binary framing, reqId RPC dispatch, delta coalescer
  drivers/
    claude/                # Claude Agent SDK translator (~500-700 LOC)
    codex/                 # Codex app-server translator (~700-900 LOC)
    antigravity/           # agy ACP translator + private brain/SQLite quirks (~800-1,000 LOC)
  desktop/                 # Optional Comet.app adapter above engine/
    tabs.ts                # tab <-> thread mapping & granular tab commands
    store.ts               # debounced desktop UI state (tabs, widths, layouts)
    thread-rows.ts         # incremental per-tab ThreadRow projection (tail-turn cached)
    view-pane.ts           # open_file / open_diff tools registered into engine MCP
    plugins/               # paths, PluginWorker, PluginRegistry, layouts, bundle, install, manage, watch
```

### Dependency Rules (Strict DAG)

- `platform/` imports nothing from `engine/`, `drivers/`, or `desktop/`.
- `drivers/*` import **only** `engine/driver.ts` (types) and `platform/`. They never import `engine/mcp/`, `visuals/`, `delegate/`, `desktop/`, or `package.json` (`coreVersion` and settings arrive through `DriverHost`).
- `engine/` imports only `platform/`. It never imports `drivers/` or `desktop/`; `server.ts` injects driver factories (`MAKERS`) and feature tools at startup.
- `desktop/` sits above `engine/`. A TUI or headless CLI connects directly to `engine/` without loading `desktop/` (zero SolidJS/Babel plugins, tabs, widths, or `ThreadRows`).

## Protocol Choice: Why Native Comet Protocol Instead of ACP

Comet keeps ACP strictly inside `drivers/antigravity` (where `agy` requires it) and uses its own Engine SPI at the bottom and native Comet Wire Protocol v2 at the top.

### Why ACP falls short below the Engine

1. **Missing first-class capabilities.** ACP v1 (`core/src/agents/acp/protocol.ts`) has no `steer` RPC with accepted/refused acknowledgements, no subagent stream primitives, no background terminal listing/termination, no thread lifecycle (`list`, `fork`, `rewind`, `live-rewind`, `restore-files`, `rename`, `delete`, `compact`), no structured `{ mcpServer, mcpTool }` identity on tool calls, and no plan usage, retry/backoff, compaction, worktree moves, or structured output schemas.
2. **Wrapping Claude and Codex in ACP downgrades both.** Neither Claude Code nor Codex speaks ACP natively. Putting an ACP bridge in front of them loses native features (`strictMcpConfig`, `setMcpServers`, `rewindFiles`, `forwardSubagentText`, `thread/rollback`, `backgroundTerminals`, `autoApprovalReview`, `collabAgentToolCall`) and adds an extra process and serialization hop.
3. **Even native ACP is not uniform.** Antigravity (`agy`) speaks ACP natively, yet `core/src/agents/acp/flavor.ts` still needed 18 workaround hooks and 1,625 lines of brain/inbox/SQLite scraping because `agy` deviates on API error reporting, post-prompt background work, subagent lifecycles, prompt silence, and forms.

### Why ACP falls short above the Engine

ACP models one single-session stdio pipe per client. Comet's Engine-to-UI protocol requires multi-thread, multi-project multiplexing over a single WebSocket, binary PTY terminal frames, out-of-band image blob references (ACP inlines base64 images inside `ContentBlock`), two-phase review diffs, worktrees, Unified MCP/Skills management, queue/steer controls, and cancellable `reqId` RPCs.

### Role of ACP going forward

- `drivers/antigravity` wraps `agy` over ACP and folds `acp/` into that driver instead of maintaining a generic `AcpFlavor` abstraction.
- If long-tail ACP-native agents (such as Gemini CLI or Goose) are added later, a small ~300-line `drivers/acp` can advertise its exact `DriverCapability[]` subset without restricting Claude or Codex.
- Because Comet's Engine protocol is a strict superset of ACP, a thin external ACP server could project down from `engine/` later if an external ACP editor ever wanted to drive Comet.

## Driver SPI (`core/src/engine/driver.ts`)

Drivers are pure protocol translators. They hold no `SteerBuffer`, no `Requests` table, no `Subagent` snapshot arrays, no MCP management, no skill scanning, and no `ThreadItem` or `visual` formatting.

```ts
export type DriverCapability =
  | "steer" | "compact" | "rewind" | "live-rewind" | "restore-files"
  | "fork" | "rename" | "delete" | "move-worktree" | "structured-output"
  | "install" | "update" | "sign-in"

export interface McpEndpoint {
  readonly name: string          // "comet" (and optional /mcp/<server> direct routes)
  readonly url: string           // http://127.0.0.1:<port>/mcp/<name>
  readonly authorization: string // Bearer <session-token>
  readonly timeoutMs: number
}

export interface DriverHost {
  readonly coreVersion: string
  readonly compactIdle: () => boolean
  readonly publish: (reading: DriverReading) => void
}

export interface DriverSessionConfig {
  readonly dir: string
  readonly nativeSessionId?: string
  readonly resumeAt?: string
  readonly settings: RunSettings
  readonly mcpEndpoints: readonly McpEndpoint[]
  readonly instructions?: string // Comet tool instructions + compact <available_skills> catalog
  readonly ephemeral?: boolean
  readonly outputSchema?: Readonly<Record<string, unknown>>
}

export interface PromptInput {
  readonly text: string
  readonly blobs: readonly BlobRef[]
}

export interface Driver {
  readonly id: AgentId
  readonly name: string
  readonly capabilities: readonly DriverCapability[]

  inspect(): Promise<void>
  readUsage(): Promise<PlanUsage | undefined>

  open(config: DriverSessionConfig, emit: (event: DriverEvent) => void): DriverSession

  // Optional external history sync (for sessions started outside Comet)
  listExternal?(dir: string): Promise<ListedThread[]>
  importHistory?(dir: string, nativeSessionId: string): Promise<CanonicalItem[]>

  // Capability-gated control actions
  rename?(dir: string, nativeSessionId: string, title: string): Promise<void>
  fork?(dir: string, nativeSessionId: string, opts: { title: string; upToMessageId?: string }): Promise<string>
  rewind?(dir: string, nativeSessionId: string, messageId: string): Promise<Rewound>
  delete?(dir: string, nativeSessionId: string): Promise<void>

  // Lifecycle management
  install?(signal: AbortSignal): Promise<void>
  update?(): Promise<void>
  signIn?(signal: AbortSignal, publishLink: (url: string) => void): Promise<void>
  close(): void
}

export interface DriverSession {
  prompt(messageId: string, content: PromptInput): void
  steer?(messageId: string, content: PromptInput): void
  compact?(): void
  interrupt(): Promise<void>
  configure(settings: RunSettings): Promise<void>

  respondPermission(requestId: string, answer: PermissionAnswer): void
  respondQuestion(requestId: string, answers: Readonly<Record<string, string>> | undefined): void

  stopTasks?(ids: readonly string[]): Promise<void>
  rewind?(messageId: string): Promise<Rewound>
  restoreFiles?(messageId: string): Promise<void>
  owedTurn?(): Promise<void> | undefined

  close(): void
}
```

### Canonical `DriverEvent` (Delta-First)

> **Implementation note:** The implemented Driver SPI in `core/src/engine/driver.ts` emits `ThreadEvent` from `@comet/protocol` directly rather than maintaining a separate `DriverEvent` union; incremental deltas (`text.delta`, `thought.delta`, `subagent.*`), tool calls, permissions, and lifecycle updates map directly onto `ThreadEvent`.

```ts
export type DriverEvent =
  // Session metadata
  | { kind: "session.id"; nativeSessionId: string }
  | { kind: "session.lost" }
  | { kind: "session.model"; model: string }
  | { kind: "session.renamed"; title: string }
  | { kind: "session.mode"; mode: PermissionMode }
  | { kind: "session.moved"; dir: string }
  | { kind: "context"; reading: ContextReading }
  | { kind: "rateLimit"; usage: PlanUsage }

  // Turn & steer lifecycle
  | { kind: "turn.started"; openerMessageId?: string; selfStarted?: string }
  | { kind: "turn.ended"; status: "done" | "stopped" | "error"; durationMs?: number; output?: unknown; error?: string }
  | { kind: "steer.accepted"; messageId: string }
  | { kind: "steer.refused"; messageId: string }
  | { kind: "retry"; attempt: number; maxRetries?: number; delayMs: number; error: string }

  // Incremental content deltas
  | { kind: "text.start"; id: string }
  | { kind: "text.delta"; id: string; delta: string }
  | { kind: "text.end"; id: string; text?: string; interrupted?: boolean }
  | { kind: "thought.start"; id: string }
  | { kind: "thought.delta"; id: string; delta: string }
  | { kind: "thought.end"; id: string }

  // Raw normalized tools (Engine maps labels, summaries, and `show` visuals)
  | { kind: "tool.start"; id: string; name: string; mcpServer?: string; mcpTool?: string; input: unknown; file?: string; edits?: readonly TextEdit[] }
  | { kind: "tool.update"; id: string; input?: unknown; file?: string; edits?: readonly TextEdit[] }
  | { kind: "tool.end"; id: string; output: string; isError: boolean; stopped?: boolean }

  // Requests (Engine owns open-request table, auto-approval, and cancellation)
  | { kind: "request.permission"; requestId: string; tool: string; mcpServer?: string; kindTag: PermissionKind; detail: string; reason?: string; allowSession: boolean }
  | { kind: "request.question"; requestId: string; questions: readonly Question[] }
  | { kind: "request.resolved"; requestId: string }

  // Compaction, notices, removals
  | { kind: "compaction"; id: string; status: "running" | "done" | "failed" | "stopped"; preTokens?: number; postTokens?: number; error?: string }
  | { kind: "notice"; id: string; text: string; warning: boolean; stopsTurn?: boolean }
  | { kind: "items.remove"; ids: readonly string[] }

  // Subagents & background commands (incremental)
  | { kind: "subagent.open"; id: string; description: string; type?: string; background: boolean; prompt?: string }
  | { kind: "subagent.event"; subagentId: string; event: DriverEvent }
  | { kind: "subagent.status"; id: string; status: "running" | "completed" | "failed" | "stopped"; summary?: string }
  | { kind: "background.set"; tasks: readonly BackgroundTask[] }
```

### Driver vs Engine Responsibility Split

| Concern | Owned by Drivers (`drivers/*`) | Owned by Engine (`engine/*`) |
|---|---|---|
| Subprocess & RPC framing | Spawn/connect SDK, `app-server`, `agy` | WebSocket framing, `reqId` dispatch, binary PTY transport |
| Turn & steer state | Wire `prompt`/`steer`/`interrupt` + emit `steer.accepted`/`refused` | `SessionRunner`, `SteerBuffer`, `Queue`, `Stop`, force-stop, silence watchdog |
| Requests & permissions | Emit raw `request.permission`/`question`, translate answer to wire | `RequestBroker`, auto-approve `comet` tools, settle requests on stop/close |
| Tools, MCP & visuals | Pass `mcpEndpoints` & `instructions`, emit `tool.*` with `mcpServer`/`mcpTool` | `McpGateway`, upstream pools, tool labels/summaries, `show` -> `visual` item |
| Subagents & delegation | Emit incremental `subagent.*` events for native subagents | `SubagentTracker`, `delegate` tasks, `Task.close()`, incremental broadcasts |
| Skills & commands | Never read `SKILL.md` or scan command dirs | `SkillsRegistry`, `/skill` expansion, `load_skill` tool, capability routing |
| History, handoff & rewind | `listExternal` / `importHistory` + native `rewind`/`fork`/`restoreFiles` | `bun:sqlite` mirror, blob store, cross-driver handoff, checkpoint validation |
| Usage & accounts | `readUsage()` + `inspect()` raw probe | `UsagePoller` (in-flight dedup, TTL, failure backoff, `UsageWindow` formatting) |

Moving `SteerBuffer`, `RequestBroker`, `SubagentTracker`, `UsagePoller`, and `SessionRunner` into `engine/` eliminates the ordering and cleanup drift across harnesses: one path handles closing/force-stopping open requests, returning unaccepted steers to `Queue` before emitting `busy: false`, and dropping events after `close()`.

## Canonical Loop Mirror & Storage

Rather than spreading thread state across synchronous `window.json` rewrites, `acp/thread-record.ts` JSON files, and three incompatible transcript parsers, `engine/store.ts` maintains one canonical mirror in **`~/.comet/comet.db`** using Bun's built-in `bun:sqlite` in WAL mode.

### Schema

| Table | Purpose | Key Columns |
|---|---|---|
| `threads` | Thread identity, pointer, checkpoints | `id`, `project`, `driver`, `native_session_id`, `title`, `branch`, `forked_from`, `handoff_from`, `moved_at_msg_id`, `thread_start_sha`, `turn_from_sha`, `turn_to_sha`, `context_json`, `replay_reason`, `updated_at` |
| `items` | Canonical thread items | `(thread_id, seq, id, turn_id, kind, payload_json)` — append on start, update in place on completion |
| `turn_changes` | Per-turn changed file summaries | `(thread_id, message_id, ended_at, files_json)` |
| `turn_checkpoints` | Per-turn Git checkpoint SHAs | `(thread_id, message_id, project, pre_sha, post_sha)` |
| `queue` | Persisted queued messages | `(owner_id, seq, id, text, blobs_json, new_worktree)` |

### Content-Addressed Image Blobs (`~/.comet/blobs/`)

- Attached images are stored once under `~/.comet/blobs/<sha256>.<ext>` by `LoopStore` (`Blobs`) instead of duplicated across session history records in SQLite/JSON.
- *Current status:* `desktop/store.ts` and `LoopStore` externalize stored attachments to `blobs/`, while WebSocket messages and `ThreadItem` still carry inline `ImageAttachment` until native `ImageCache::file(path)` (`BlobRef`) wire reading is finished.
- Unreferenced blobs are swept periodically alongside closed/deleted thread cleanup.

### External Thread Sync & Desktop State

- Listing threads across all drivers is a **<1 ms SQLite query** instead of scanning directories and parsing full transcripts on every palette/start-screen open. `driver.listExternal(dir)` and `driver.importHistory(dir, nativeSessionId)` run only when syncing or opening sessions created outside Comet.
- Cross-driver handoff reads directly from `items` in SQLite without calling back into the previous driver, and rewind validation (`requireSinceHandoff`, `requireAfterMove`, `requireOwnFiles`) avoids re-parsing JSONL transcripts 3–4 times per rewind.
- `desktop/store.ts` persists only small UI state (`tabs`, `active`, `widths`, `layouts`, `recent`, `closed` metadata) using debounced async writes (`fs/promises`, flushed synchronously on shutdown) and atomic PID+UUID temp filenames (`${path}.${process.pid}.${crypto.randomUUID()}.tmp` in `platform/data-files.ts`) so concurrent `comet plugin` CLI runs never collide on `${path}.tmp`.

## Strict Comet MCP Gateway (`core/src/engine/mcp/`)

Instead of running per-harness MCP config readers, pollers, and log scrapers (`claude/mcp.ts`, `codex/mcp.ts`, `antigravity/user-mcp.ts`), `engine/` runs **one warm MCP Gateway**:

1. **Single configuration:** Reads `~/.comet/mcp.json` (global + per-project overrides, with a one-time importer from `~/.claude.json`, `~/.codex/config.toml`, and `~/.gemini/antigravity/mcp_config.json`).
2. **Warm upstream pool:** Connects once per enabled upstream server (stdio or HTTP) and shares it across every session in the project.
3. **Single loopback endpoint per session:** Every session connects to one Bearer-authenticated HTTP endpoint (`http://127.0.0.1:<port>/mcp/comet`), with strict `authorization.startsWith("Bearer ")` verification and JSON-RPC object validation (HTTP 400 `-32600` on invalid bodies).
4. **Progressive disclosure over host-level HTTP MCP (inspired by `openai/mcpfs`):**
   - Always-on built-in tools: `delegate`, `list_agents`, `show`, `move_to_worktree`, plus client-advertised view tools (`open_file`, `open_diff`).
   - Progressive-disclosure meta-tools:
     - `mcp_search(query?)` / `mcp_describe(server, tool)` — browse upstream servers and load input schemas on demand (eliminating 15K–30K tokens of upfront tool schemas).
     - `mcp_call(server, tool, args)` / `mcp_read_resource(server, uri)` — invoke warm upstream tools/resources.
     - `load_skill(name)` — load full `SKILL.md` instructions and supporting files on demand.
   - Optional direct virtual routes (`/mcp/<server>`) can still be enabled for tiny server setups that want direct tool names.

**Benefits of `mcp_call` through `/mcp/comet`:**
- Every harness only ever registers **one** MCP server (`comet`).
- Toggling an upstream MCP server on or off takes effect **mid-session immediately** without restarting or reconfiguring Claude, Codex, or Antigravity.
- Comet's `Engine` resolves `{ server, tool }` uniformly for structured UI labels and permission checks (auto-approving `comet` built-ins and read-only `mcp_search`/`mcp_describe`/`load_skill`; routing `mcp_call` through the thread's permission policy).

### Why Host-Level HTTP MCP Instead of `openai/mcpfs` (FUSE / Shell Shims)

OpenAI's `mcpfs` mounts MCP servers as a read-only filesystem with executable Bash tool scripts, `resources/`, and `skills/`. Comet adopts its core insight (**progressive disclosure** of tools, resources, and skills) over HTTP MCP instead of FUSE or shell wrappers on disk for three concrete reasons:

1. **Linux-only runtime:** `openai/mcpfs` requires Linux FUSE 3 or `vhost-user` `virtio-fs`; shipping a FUSE driver or macFUSE dependency inside a signed macOS app is impractical.
2. **Harness command sandboxes block shell shims:** Codex (macOS Seatbelt) and Antigravity run shell tool calls inside sandboxes that deny loopback `127.0.0.1` access and paths outside the workspace by default. Host-level HTTP MCP runs in the harness host process *outside* the command sandbox.
3. **Structured UI and token isolation:** Shell wrappers reduce rich MCP calls, permissions, and `show` visuals to raw Bash commands and risk leaking Comet's session authorization token into child process environments or scripts on disk.

### Strict Gateway Enforcement per Harness

| Driver | How Harness-Native MCPs Are Suppressed | How `/mcp/comet` Is Attached |
|---|---|---|
| **Claude** | Pass `strictMcpConfig: true` (`sdk.d.ts`) when `/Library/Application Support/ClaudeCode/managed-mcp.json` is absent, plus `ENABLE_CLAUDEAI_MCP_SERVERS: "false"` when skipping claude.ai connectors (fallback: per-session `chmod 0600` config if `strictMcpConfig` blocks `setMcpServers()`). | `query.setMcpServers({ comet: { type: "http", url, headers: { Authorization }, timeout: timeoutMs } })` after init so the Bearer token stays off `argv`. |
| **Codex** | Override every pre-existing entry from `config/read` with `mcp_servers.<k>.enabled = false` in `thread/start` and `thread/resume`. | Pass `config: { "mcp_servers.comet": { url, http_headers: { Authorization }, tool_timeout_sec, omit_tools_from: ["code_mode", "deferred"] } }`. |
| **Antigravity** | Stop symlinking `config/mcp_config.json` in `antigravity/user-config.ts` (Comet already isolates `--gemini-dir` and `--app-data-dir`). | Pass `mcpServers: [{ type: "http", name: "comet", url, headers: [{ name: "Authorization", value }] }]` in `session/new` and `session/resume`. |

**Modules removed:** `agents/claude/mcp.ts` (including its 8-second polling probe), `agents/codex/mcp.ts`, and `agents/antigravity/user-mcp.ts` (including its `--log-file` internal-port scraper).

## Unified Skills vs Engine Actions (`core/src/engine/skills/`)

### Unified Skills Registry (`SKILL.md`)

- **Sources:** Scans `~/.comet/skills/**/SKILL.md` and `<project>/.comet/skills/**/SKILL.md` (with optional read-only discovery of `~/.agents/skills`, `~/.claude/skills`, and `~/.gemini/skills`), cached in memory with mtime/directory watcher invalidation.
- **Two uniform delivery paths across every driver:**
  1. **User-triggered `/<skill> <args>`:** `SessionRunner` expands `/<skill>` from the project's registry before invoking `driver.prompt()`, substituting `$ARGUMENTS` and the skill directory while keeping the user's clean `/skill ...` text in the mirrored thread.
  2. **Model-triggered discovery:** `DriverSessionConfig.instructions` includes a compact `<available_skills>` index (`name` + one-line description), and the model calls `load_skill(name)` on `/mcp/comet` to read the full skill on demand.
- **Modules removed:** `agents/claude/skills.ts`, `agents/claude/skill-files.ts`, `agents/codex/skills.ts`, `agents/antigravity/commands.ts`, and the skill symlinks in `agents/antigravity/user-config.ts`.

### Harness Control Actions

Session-mutating commands (`/compact`, `/clear`, `/rename`, `/fork`, `/rewind`, `/delete`) are not skills; they stay explicit Engine RPC methods gated by `driver.capabilities` and exposed uniformly to any client UI.

## Wire Protocol v2 & Performance Design

Updating `protocol/src/index.ts` and `native/src/protocol.rs` eliminates the main serialization, latency, and coupling bottlenecks between Core and Native:

1. **Correlated RPC envelope (`reqId`):**
   - Separate request/response calls (`{ reqId, type, ... }` -> `{ reqId, ok: true, result }` or `{ reqId, ok: false, error, detail? }`, plus `{ type: "cancel", reqId }`) from server-pushed state events (`session.*`, `project.updated`, `agent.patch`, `plugin.ops`).
   - Eliminates the 2-second timeout workaround in `native/src/file_search.rs` (`ANSWERS_IN`), out-of-order overwrites on `review.get`/`file.find`/`worktree.check`/`setups.get`, and uncorrelated `CoreMessage::Error`.
   - Replace `CoreMessage::Project { part: String, value: serde_json::Value }` in `native/src/protocol.rs` with a strongly typed `ProjectData` enum to eliminate double-parsing on the UI thread, and send per-agent `agent.patch` updates instead of full 3-agent model catalogs on every usage tick.

2. **Delta-only streaming, coalescing, and Native batching:**
   - Add `thought.delta` (eliminating O(L²) full-thought re-broadcasts in ACP), `text.end` without repeating full text when it matches streamed deltas, `tool.end` without repeating `edits: TextEdit[]`, and incremental `subagent.upsert` (metadata/status/`toolUses`) + `subagent.item` / `subagent.items.remove` (eliminating O(M²) full `Subagent.items` re-broadcasts).
   - Coalesce streaming deltas in Core on an 8–16 ms frame timer (immediate first delta for 0 ms time-to-first-token; 250 ms or badge-only throttling for unfocused threads with immediate flush when focused).
   - Drain all ready non-blocking WebSocket frames in a batch inside `native/src/core/link.rs` (`run()`) to trigger one `update_if` + one `settle()` per batch, and gate `receive_if()` / `changing_field()` in `native/src/shell.rs` so inactive tabs and pure text deltas never force 3× linear `pending_question()` scans or full active-tab UI redraws.
   - Sanitize lone UTF-16 surrogates once at driver ingress (`s.isWellFormed() ? s : s.toWellFormed()`) instead of scanning every outbound message in `clients.ts` (`wireJson()`).

3. **Incremental `session.rows.patch` (Desktop only):**
   - Move `ThreadRows` out of `clients.ts` into `desktop/thread-rows.ts`, keeping a lightweight structural projection with a `Map<id, index>`, cached closed turns (recomputing only the active tail turn), and an O(G) `groupSummary()` accumulation (`push` instead of `[...prev, tool]`).
   - Embed initial `rows` inside `session.history` and emit tail suffix patches (`{ type: "session.rows.patch", tabId, from, rows }`) during live turns, preserving `virtual_rows` append-only identity in `native/`.

4. **Binary WebSocket frames for PTY terminals:**
   - Replace JSON-escaped `terminal.output`, `terminal.input`, and `terminal.taken` with WebSocket Binary frames (`[kind: u8][id_len: u8][id: utf8][payload]`, with `u32_be` byte count for `taken`).
   - Removes the 10-step UTF-8 -> UTF-16 -> `JSON.stringify` (`\u001b` 6× ESC expansion) -> `serde_json` -> `as_bytes()` detour (`terminals.ts` / `terminal-flow.ts`), cutting TUI bandwidth by 40–65% and counting `bytes.byteLength` in O(1).

5. **Two-phase Review and non-blocking Space:**
   - Use summary-only `checkpointSummary()` (`diffEntries` without unified patches) in `Turns.finish()`.
   - Split `review.get` into `review.summary` (`{ rev: "<from>:<to>", files: ChangedFile[] }` or `{ unchanged: true }` when `rev` matches Native's cached `rev`) and `review.patch` (fetching patches only for expanded/visible files, respecting `OPEN_FILE_LIMIT = 8` in `native/src/panel.rs`).
   - Return local Git state immediately in `readSpace()` (collapsing metadata reads and sharing recent turn snapshots) while enriching GitHub PR status asynchronously via a shared TTL cache with a timeout. Refresh Space lazily when switching to background tabs rather than eagerly on every background turn end.

6. **Lazy startup hydration and granular Desktop commands:**
   - On connect, hydrate the active thread first (`session.history` + embedded `rows`), keeping background tabs unhydrated until activated.
   - Replace `tabs.save` full-array diffing with granular desktop commands (`tab.open`, `tab.close`, `tab.activate`, `tab.reorder`, `tab.update`, `tab.panel`, `terminal.add/remove`, `file.add/remove`) so Core-originated `tab.moved`/`tab.title`/`tab.mode` updates never bounce redundant `tabs.save` round-trips.
   - Fix unicast vs broadcast inconsistencies (`plugins.resend()` and `layout.get` reply to the requesting socket rather than broadcasting `plugin.ops { reset: true }` to every client).

7. **Event-loop and worker hygiene:**
   - Convert hot sync FS/SQLite paths (`AfterPrompt`, `antigravity/{brain,children,models,pending-reply}`, `plugins/{install,bundle}`, `data-files.ts`) to async `fs/promises` + in-memory/mtime caches, remove top-level `await` from `plugins/bundle.ts`, and serialize builds per plugin.
   - Attach `"error"` listeners to `fs.watch` in `plugins/watch.ts`, filter installs by `PLUGIN_NAME`, stop tearing down unrelated plugin workers on `plugins.json` toggles, add startup/`show` timeouts and silent-exit handling to `PluginWorker`, add timeouts + `GIT_TERMINAL_PROMPT=0` to plugin update checks, implement `Task.close()` in `agents/tasks.ts`, and close `running` in `claude/probe.ts`'s `finally`.

## Feature and Client Validation Matrix

| Feature | Engine + Driver + Protocol Behavior | Edge Case Handled |
|---|---|---|
| **Streaming** | Drivers emit `text.delta`/`thought.delta`; Engine updates canonical mirror & coalesces (8–16 ms focused, 250 ms unfocused) | Fixes ACP O(L²) `addThought`, drops duplicate text on `text.end`, drops `edits` resend on `tool.end` |
| **Steering** | Engine owns `SteerBuffer` + `Queue`; calls `driver.steer()`; promotes or returns unaccepted steers on `turn.ended`/`forceStop`/`close` | Claude missed-steer auto-turn emits `turn.started { openerMessageId }`; Codex steer-during-stop waits cleanly in Engine |
| **Permissions & Questions** | Engine owns `RequestBroker`; auto-approves `comet` built-ins & `mcp_search`/`load_skill`; cancels open requests on stop/close | Claude keeps its `approvals[]` cache internally when `respondPermission("allow-session")` arrives |
| **Subagents & Delegation** | Drivers emit incremental `subagent.*`; `delegate` opens another Engine `SessionRunner` inside `SubagentTracker` | Eliminates O(M²) full `Subagent.items` re-broadcasts; `Task.close()` settles `done` cleanly |
| **Background Tasks** | Drivers emit `background.set`; Engine splits `tasks.stop` between delegated tasks and `driver.stopTasks` | Antigravity post-prompt/self-started turns stay inside `drivers/antigravity` with cached async `children.ts` |
| **Cross-Driver Handoff** | One `threadId` swaps `driver` in SQLite; Engine builds `handoffPrompt()` straight from mirrored `items` (<1 ms) | Switching back before the first turn on the new driver cleanly restores `nativeSessionId` |
| **Rewind & Fork** | Engine checks `movedAt` and conflicting checkout `turn_changes` via SQLite (<1 ms), invokes native `driver.rewind`/`restoreFiles`/`fork` when supported or falls back to `LoopStore` (`replay_reason`, `<comet-context>` continuation replay, atomic `rekeyThread`) and per-turn `turn_checkpoints` Git restore (`restoreCheckpoint`) | Full feature parity (`rename`, `rewind`, `fork`, `restore-files`) across Claude, Codex, and Antigravity; zero 3–4× transcript re-parses; live rewind stays in-place when supported |
| **Worktrees & Review** | Engine owns `git/checkpoints`, `worktrees`, `space`; `Turns` stores summary only; Review serves tree-SHA `summary` + lazy `patch` | `readSpace()` never blocks on `gh pr view`; background tabs refresh Space lazily |
| **Comet.app Desktop** | `desktop/` maps `tabId <-> threadId`, persists slim tab/layout JSON, hosts SolidJS plugins, emits tail `session.rows.patch` | Native remains a thin Rust UI client with binary PTYs and `reqId` RPCs |
| **TUI / Headless CLI** | Connects directly to `engine/` WS (or embeds `Engine` in-process), keyed by `threadId` and `project` | Zero dependency on `tabId`, `TabInfo`, `PaneWidths`, SolidJS/Babel plugins, or `ThreadRows` |

## Migration Plan

Execute in five incremental phases, keeping `mise run check` green after each step:

1. **Phase 1 — Core Perf and Reliability Fixes (Zero protocol changes):**
   - Fix `AfterPrompt.wait()` (`childrenAtWork()` per-token storm + async/mtime cache in `brain.ts`/`children.ts`/`pending-reply.ts`), summary-only `Turns.finish()`, non-blocking async PR enrichment in `readSpace()`, in-memory caching in `ModelCache`, O(G²) `groupSummary()`, O(K²) `process.ts:lines()`, O(N²) `claude/transcript.ts`, and parallel `Threads.list()`.
   - Make `window.json` writes debounced + async with PID+UUID temp files; convert `plugins/install.ts` and `plugins/bundle.ts` to async and drop `bundle.ts` top-level `await`.
   - Fix leaks and crashes: add `Task.close()`, remove `abort` listeners cleanly, attach `"error"` handlers in `plugins/watch.ts`, call `running.close()` in `claude/probe.ts`, add timeouts to plugin update checks and worker `show`, and fix `tools/mcp.ts`/`tools/sessions.ts` request guards.
2. **Phase 2 — Strict Comet MCP Gateway and Unified Skills Registry:**
   - Implement `core/src/engine/mcp/` (`/mcp/comet` + warm upstream pool + progressive disclosure meta-tools) and `core/src/engine/skills/` (`SKILL.md` registry + `/skill` expansion + `load_skill`).
   - Wire all three harnesses to Strict Comet Gateway isolation (`strictMcpConfig`, Codex config overrides, Antigravity `user-config.ts`).
   - Delete `claude/{mcp,skills,skill-files}.ts`, `codex/{mcp,skills}.ts`, and `antigravity/{user-mcp,commands}.ts`.
3. **Phase 3 — `SessionRunner` and Thin Drivers:**
   - Extract `SteerBuffer`, `RequestBroker`, `SubagentTracker`, `UsagePoller`, `SessionRunner`, and Engine-side Comet tool/visual rendering (`show` -> `visual`).
   - Collapse `acp/` + `antigravity/` into `drivers/antigravity` and shrink `drivers/claude` and `drivers/codex` to the Driver SPI (`~500-900` LOC each, breaking all `drivers/ -> tools/ | visuals/ | delegate/` imports and removing `package.json` imports).
4. **Phase 4 — SQLite Loop Mirror and Blob Store:**
   - Introduce `~/.comet/comet.db` (`bun:sqlite` WAL) and `~/.comet/blobs/` content-addressed image storage.
   - Move thread history, listing, cross-driver handoffs, queue persistence, and rewind checks onto the SQLite mirror; delete `acp/thread-record.ts`.
5. **Phase 5 — `engine/` vs `desktop/` Split and Wire Protocol v2:**
   - Separate UI-agnostic `engine/` (keyed by `threadId`) from `desktop/` (tabs, widths, plugins, `ThreadRows`, eliminating TDZ startup wiring and moving `ThreadRows` out of `Clients`).
   - Ship `reqId` RPC correlation, `thought.delta` / `text.end` / `tool.end` / `subagent.*`, delta coalescing + Native frame batching/gating, `session.rows.patch`, binary PTY frames, two-phase `review`, lazy startup tab hydration, and granular tab commands.
