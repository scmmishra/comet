import { mkdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { version as coreVersion } from "../../../package.json"
import type { AgentHost } from "../agent"
import type { AcpFlavor, BackgroundWork } from "../acp/flavor"
import type { InitializeResult, ToolCall } from "../acp/protocol"
import type { Process } from "../process"
import { childCallTitle, childrenAtWork, startsChildren } from "./children"
import type { CommandCache } from "./commands"
import { logsFolder } from "./home"
import type { ModelCache } from "./models"
import { modeId } from "./modes"
import { pendingReply } from "./pending-reply"
import { antigravityTools, isCometTool } from "./normalize"
import { watchPrompt, watchReply } from "./prompt-outcome"
import { readForm } from "./questions"
import { MIN_VERSION } from "./release"
import { launch, onlyServerInstalled, resolveRuntime, tooOldOnPath } from "./runtime"
import { signInLink } from "./sign-in-link"
import { userMcpServers, waitForMcpServers } from "./user-mcp"

/** What to do when Antigravity is not installed, as the app shows it after its own "Antigravity is not installed". */
export const INSTALL_PROBLEM = "Install it to use the models of your Google account."
/** What to do when only the ACP server an earlier Comet installed is there. */
const SERVER_PROBLEM = "Comet now runs Google's Antigravity CLI, not the server it installed before. Install the CLI to go on."
/** What to do when the only `agy` is the user's own on the PATH, at a version older than Comet runs. */
const tooOldProblem = (version: string) => `The agy on your PATH is version ${version}, and Comet runs ${MIN_VERSION} or newer. Update it, or install Comet's own.`

/** What to do when Comet finds no `agy` it runs, as the app shows it after its own "Antigravity is not installed". */
export function missingProblem(): string {
  const old = tooOldOnPath()
  if (old) return tooOldProblem(old)
  return onlyServerInstalled() ? SERVER_PROBLEM : INSTALL_PROBLEM
}

/** What to do when Antigravity is not signed in, as the app shows it after its own "Antigravity is not signed in". */
export const SIGN_IN_PROBLEM = "Sign in with your Google account to use its models."
/** What a turn says when Antigravity needs a sign-in. */
const SIGN_IN_TO_SEND = "Sign in to Antigravity in Settings, then send again."

/** How Comet names itself to Antigravity. The core does not know Comet's version, so it gives its own. */
const CLIENT_INFO = { name: "comet", version: coreVersion }

/** The method that signs in with a personal Google account, so its Google AI plan is used. */
const PERSONAL_GOOGLE_AUTH = "oauth-personal"

/** Antigravity asks its multiple-choice questions as permission requests, marked by the call's id. */
const QUESTION_PREFIX = "interaction_"

/** The titles of Antigravity's `schedule` call, as T3 Code found them. */
const SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"])

/** Whether a command call runs a daemon, such as a server, which Antigravity marks in its input. */
const runsDaemon = (call: ToolCall) => !!call.rawInput && typeof call.rawInput === "object" && (call.rawInput as Record<string, unknown>).IsDaemon === true

/**
 * What Antigravity does after its prompt answers. It answers while a command it put in the background
 * still runs, and replies by itself once the command ends. Its `schedule` call runs until its wake fires,
 * and the wake replies the same way. A daemon may never end, so it does not hold the turn. Antigravity
 * sends usage after each model call, and that update ends a reply it started itself. A wake that comes
 * while it replies waits in its inbox, and Comet reads it there. Its own subagents work on after the call
 * that started them, and Comet reads their records to know when they end.
 */
export const antigravityBackground: BackgroundWork = {
  outlivesPrompt: (call) => SCHEDULE_TITLES.has(call.title ?? "") || (call.kind === "execute" && !runsDaemon(call)),
  endsReply: (update) => update.sessionUpdate === "usage_update",
  pendingReply,
  startsChildren,
  childrenAtWork,
}

/** Whether agy's answer to `initialize` says a session's setup may add to its system prompt, as T3 Code checks it. */
function appendsSystemPrompt(agent: InitializeResult): boolean {
  const own = agent.agentCapabilities?._meta?.antigravity as { systemPrompt?: { append?: unknown } } | undefined
  return own?.systemPrompt?.append === true
}

/** How long a prompt may be silent before Comet ends it, as T3 Code. */
const SILENCE_LIMIT_MS = 15 * 60_000

/** The code of the agent's answer about a session it does not have. */
const SESSION_NOT_FOUND = -32002

/** Starts Antigravity in a folder, with its log in `log` if given. It throws a sentence the user reads when Antigravity is not installed. */
export function launchAntigravity(dir: string, log?: string): Process {
  const runtime = resolveRuntime()
  if (!runtime) throw new Error(`Antigravity is not installed. ${missingProblem()}`)
  return launch(runtime, dir, log)
}

/** What a session's process loads after its session opens: the user's MCP servers, and the log that tells when. */
interface Loading {
  readonly log: string
  readonly servers: readonly string[]
}

/**
 * Starts Antigravity for a session. When the user has MCP servers, agy writes its log to a file, which names
 * the port the wait for those servers asks. The file goes once the process ends.
 */
function launchSession(dir: string, loading: WeakMap<Process, Loading>): Process {
  const servers = userMcpServers()
  if (!servers.length) return launchAntigravity(dir)
  mkdirSync(logsFolder(), { recursive: true, mode: 0o700 })
  const log = join(logsFolder(), `${crypto.randomUUID()}.log`)
  const agy = launchAntigravity(dir, log)
  loading.set(agy, { log, servers })
  void agy.exited.then(() => rm(log, { force: true })).catch(() => undefined)
  return agy
}

/** How Comet runs Antigravity over ACP. */
export function antigravityFlavor(host: AgentHost, models: ModelCache, commands: CommandCache): AcpFlavor {
  const loading = new WeakMap<Process, Loading>()
  return {
    launch: (dir) => launchSession(dir, loading),
    connect: { clientInfo: CLIENT_INFO, authMethod: PERSONAL_GOOGLE_AUTH },
    async loaded(process) {
      const load = loading.get(process)
      if (load) await waitForMcpServers(load.log, load.servers, process.exited)
    },
    modeId: (mode) => modeId(mode, models.modes()),
    tools: { ...antigravityTools, title: childCallTitle },
    instructionsMeta: (agent, append) => (appendsSystemPrompt(agent) ? { antigravity: { systemPrompt: { append } } } : undefined),
    isQuestion: (request) => request.toolCall.toolCallId.startsWith(QUESTION_PREFIX),
    readForm,
    isCometTool: (request) => isCometTool(request.toolCall),
    // agy 1.5.20 answers a load this way. Its answer to a resume reads the same for a log it cannot read.
    sessionGone: (error, sessionId) => error.code === SESSION_NOT_FOUND && error.reason === `Session not found: ${sessionId}`,
    needsSignIn: (line) => signInLink(line) !== undefined,
    watchPrompt,
    silence: { limitMs: SILENCE_LIMIT_MS, watchReply },
    background: antigravityBackground,
    signedOut() {
      host.publish({ state: "signed-out", problem: SIGN_IN_PROBLEM })
      return SIGN_IN_TO_SEND
    },
    learn: (options, opened) => host.publish({ models: models.learn(options, opened) }),
    learnModes: (modes) => host.publish({ models: models.learnModes(modes) }),
    learnCommands: (dir, offered) => commands.learn(dir, offered),
  }
}
