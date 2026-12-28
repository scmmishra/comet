import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import * as readline from "node:readline"
import { invokeCometMcp, loadJsonState, parsePromptInput, saveJsonState, writeEditFile, type McpTarget } from "./mcp-helper"

if (process.argv.includes("--version")) {
  process.stdout.write("1.5.20\n")
  process.exit(0)
}

if (process.argv.includes("usage")) {
  const buckets = [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.6 }]
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } } }))
  process.exit(0)
}

interface PersistedAgyState {
  nextCall: number
}

interface AgySessionRecord {
  id: string
  cwd: string
  mcp?: McpTarget
  mode: string
  cancelPrompt?: () => void
  server?: string
}

const OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-pro",
    options: [
      { value: "gemini-pro", name: "Gemini Pro", description: "Google Pro" },
      { value: "claude-sonnet", name: "Claude Sonnet", description: "Sonnet" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
]

const MODES = [
  { id: "default", name: "Default" },
  { id: "accept-edits", name: "Accept Edits" },
  { id: "auto", name: "Auto" },
]

const statePath = () => join(process.env.COMET_HOME || "/tmp", "fake-agy-state.json")
let state = loadJsonState<PersistedAgyState>(statePath(), () => ({ nextCall: 0 }))
const save = () => saveJsonState(statePath(), state)
const sessions = new Map<string, AgySessionRecord>()

function writeLine(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function sendResult(id: number | string, result: unknown) {
  writeLine({ jsonrpc: "2.0", id, result })
}

function sendError(id: number | string, code: number, message: string) {
  writeLine({ jsonrpc: "2.0", id, error: { code, message } })
}

function notifyUpdate(sessionId: string, update: Record<string, unknown>) {
  writeLine({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })
}

function pickHttpMcp(mcpServers: unknown): McpTarget | undefined {
  if (!Array.isArray(mcpServers)) return undefined
  for (const server of mcpServers) {
    if (server && typeof server === "object" && (server as { type?: string }).type === "http") {
      const s = server as { url?: string; headers?: { name: string; value: string }[] }
      const auth = (s.headers ?? []).find((h) => h.name.toLowerCase() === "authorization")?.value
      if (s.url && auth) return { url: s.url, authorization: auth }
    }
  }
  return undefined
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ""
  return prompt
    .flatMap((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? [String((block as { text?: string }).text ?? "")] : []))
    .join("\n")
}

// agy lists its own commands and the skills it loaded in one list, with nothing to tell them apart.
function offerCommands(session: AgySessionRecord) {
  const folder = join(session.cwd, ".agents", "skills"), skills = existsSync(folder) ? readdirSync(folder) : []
  notifyUpdate(session.id, { sessionUpdate: "available_commands_update", availableCommands: ["goal", ...skills].map((name) => ({ name, description: `Runs ${name}` })) })
}

function record(sessionId: string, path: string, ...lines: object[]) {
  const after = (flag: string) => process.argv[process.argv.indexOf(flag) + 1]!
  const file = join(after("--gemini-dir"), after("--app-data-dir"), "brain", sessionId, ".system_generated", path)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
}

// agy's transcript names the model by an id that ends with its effort.
const recordModel = (sessionId: string, model: string) => record(sessionId, "logs/transcript.jsonl", { type: "PLANNER_RESPONSE", model, input_tokens: 900, output_tokens: 100 })

// A subagent that read a file, ran a command that failed, and reported.
function runSubagent(session: AgySessionRecord) {
  const child = `${session.id}-child`
  const calls = [{ name: "read_file", args: { Path: '"/repo/a.ts"' } }, { name: "run_command", args: { CommandLine: '"bun test"' } }]
  record(child, "logs/transcript.jsonl",
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Check the tests" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: calls },
    { step_index: 2, type: "GENERIC", status: "DONE", content: "export const a = 1" },
    { step_index: 3, type: "GENERIC", status: "DONE", content: "Command exited with code 1.\n\nCommand output:\n1 fail" },
    { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "One test fails." })
  record(session.id, `subagents/${child}.json`, { conversationId: child, state: "SUBAGENT_STATE_ALIVE", subagentDescriptor: { typeName: "research", role: "Tester" } })
  record(session.id, "messages/report.json", { id: "report", sender: child, timestamp: new Date().toISOString(), content: "One test fails." })
  notifyUpdate(session.id, { sessionUpdate: "tool_call", toolCallId: `${child}-call`, title: "Run invoke_subagent", kind: "other", status: "completed", rawInput: { Role: "Tester", Prompt: "Check the tests" }, rawOutput: { conversationId: child } })
}

// A subagent's command that asks the user. agy gives up on the request after a while, and only the end of the call says so.
async function askForSubagent(session: AgySessionRecord) {
  const toolCallId = `${crypto.randomUUID()}:call_1`, call = { toolCallId, title: "echo hi", kind: "execute", rawInput: { CommandLine: "echo hi" } }
  notifyUpdate(session.id, { sessionUpdate: "tool_call", status: "pending", ...call })
  writeLine({ jsonrpc: "2.0", id: "ask", method: "session/request_permission", params: { sessionId: session.id, toolCall: call, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } })
  await Bun.sleep(300)
  notifyUpdate(session.id, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" })
}

async function runPrompt(id: number | string, session: AgySessionRecord, rawText: string) {
  const parsed = parsePromptInput(rawText)
  const directive = parsed.directive

  if (directive.kind === "sign-out") return sendError(id, -32000, "Authentication required")

  if (directive.kind === "slow") {
    notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } })
    await new Promise<void>((resolve) => {
      session.cancelPrompt = resolve
    })
    session.cancelPrompt = undefined
    return sendResult(id, { stopReason: "cancelled" })
  }

  if (directive.kind === "edit") {
    const fullPath = writeEditFile(session.cwd, directive.relPath, directive.content)
    const callId = `agy-call-${++state.nextCall}`
    save()
    notifyUpdate(session.id, {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: `Edit ${directive.relPath}`,
      kind: "edit",
      status: "in_progress",
      locations: [{ path: fullPath }],
    })
    notifyUpdate(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `Updated ${directive.relPath}` } }],
    })
    notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Edited ${directive.relPath}` } })
    notifyUpdate(session.id, { sessionUpdate: "usage_update", used: 1200, size: 100_000 })
    return sendResult(id, { stopReason: "end_turn" })
  }

  if (directive.kind === "call-mcp") {
    const callId = `agy-call-${++state.nextCall}`
    save()
    notifyUpdate(session.id, {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: `Run mcp_comet_${directive.tool}`,
      kind: "other",
      status: "in_progress",
      rawInput: directive.args,
    })
    const res = await invokeCometMcp(session.mcp, directive.tool, directive.args, directive.abortMs)
    notifyUpdate(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: res.isError ? "failed" : "completed",
      content: [{ type: "content", content: { type: "text", text: res.text } }],
    })
    const prefix = parsed.hasContext ? "CONTEXT:" : parsed.hasHandoff ? "HANDOFF:" : ""
    notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${prefix}MCP:${directive.tool}:${res.text}` } })
    notifyUpdate(session.id, { sessionUpdate: "usage_update", used: 1400, size: 100_000 })
    return sendResult(id, { stopReason: "end_turn" })
  }

  if (directive.kind === "subagent") runSubagent(session)
  if (directive.kind === "ask-permission") await askForSubagent(session)
  // A dev server that outlives its turn, and ends with the next prompt.
  if (session.server) notifyUpdate(session.id, { sessionUpdate: "tool_call_update", toolCallId: session.server, status: "completed" })
  session.server = directive.kind === "serve" ? "server" : undefined
  if (session.server) notifyUpdate(session.id, { sessionUpdate: "tool_call", toolCallId: session.server, title: "vite", kind: "execute", status: "in_progress", rawInput: { CommandLine: "vite", IsDaemon: true } })
  notifyUpdate(session.id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Planning**" } })
  const prefix = parsed.hasContext ? "Context " : parsed.hasHandoff ? "Handoff " : ""
  const reply = `${prefix}Agy: ${parsed.userText}`
  const mid = Math.max(1, Math.floor(reply.length / 2))
  notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, mid) } })
  if (reply.length > mid) notifyUpdate(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(mid) } })
  recordModel(session.id, "gemini-pro-high")
  notifyUpdate(session.id, { sessionUpdate: "usage_update", used: 1000, size: 100_000 })
  return sendResult(id, { stopReason: "end_turn" })
}

async function handleRequest(id: number | string, method: string, params: Record<string, unknown> = {}) {
  switch (method) {
    case "initialize":
      return sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        agentInfo: { name: "fake-agy", version: "1.5.20" },
      })
    case "authenticate":
      return sendResult(id, {})
    case "session/new": {
      const sessionId = crypto.randomUUID()
      const record: AgySessionRecord = {
        id: sessionId,
        cwd: String(params.cwd ?? process.cwd()),
        mcp: pickHttpMcp(params.mcpServers),
        mode: "default",
      }
      sessions.set(sessionId, record)
      sendResult(id, {
        sessionId,
        configOptions: OPTIONS,
        modes: { currentModeId: "default", availableModes: MODES },
      })
      return offerCommands(record)
    }
    case "session/resume": {
      const sessionId = String(params.sessionId)
      const existing = sessions.get(sessionId) ?? {
        id: sessionId,
        cwd: String(params.cwd ?? process.cwd()),
        mcp: pickHttpMcp(params.mcpServers),
        mode: "default",
      }
      if (typeof params.cwd === "string") existing.cwd = params.cwd
      const mcp = pickHttpMcp(params.mcpServers)
      if (mcp) existing.mcp = mcp
      sessions.set(sessionId, existing)
      return sendResult(id, {
        configOptions: OPTIONS,
        modes: { currentModeId: existing.mode, availableModes: MODES },
      })
    }
    case "session/set_mode": {
      const session = sessions.get(String(params.sessionId))
      if (session && typeof params.modeId === "string") session.mode = params.modeId
      return sendResult(id, {})
    }
    case "session/set_config_option":
      return sendResult(id, { configOptions: OPTIONS })
    case "session/prompt": {
      const session = sessions.get(String(params.sessionId))
      if (!session) return sendError(id, -32002, `Session not found: ${String(params.sessionId)}`)
      void runPrompt(id, session, extractPromptText(params.prompt))
      return
    }
    default:
      return sendError(id, -32601, `Unknown method ${method}`)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> }
  if (msg.method && msg.id !== undefined) {
    void handleRequest(msg.id, msg.method, msg.params)
  } else if (msg.method === "session/cancel") {
    const session = sessions.get(String(msg.params?.sessionId))
    session?.cancelPrompt?.()
  }
})
rl.on("close", () => process.exit(0))
