import type { ThreadItem } from "@comet/protocol"
import { SERVER_NAME } from "../../tools/mcp"
import { cometToolLabel, cometToolSummary } from "../../tools/rows"
import { visualItem } from "../../visuals/show"
import { firstLine, textStart } from "../../text"
import { commandLabel, cutOutput, editStep, PLAN_UPDATED, relativeTo, thought, tool, unfinishedResult } from "../steps"
import { fileEdits } from "./diff"
import type { CodexItem, CodexTurn, FileUpdate, PlanUpdate } from "./protocol"
import { shellScript } from "./shell"

/** A tool call's arguments beyond this many characters are cut in its summary. */
const MAX_SUMMARY = 200
/** The collab tool that starts one of Codex's own agents. Its other tools, such as waiting for one, are not shown. */
export const SPAWN_AGENT = "spawnAgent"

type ToolItem = Extract<ThreadItem, { type: "tool" }>

/**
 * A Codex item as thread items. `done` says the item has completed, and `at` stamps finished text. A
 * file change becomes one item per file. A user message makes none, since the session or the history
 * adds the user's messages itself. Items Comet does not show, such as plans, make none.
 */
export function threadItems(dir: string, item: CodexItem, done: boolean, at?: number): ThreadItem[] {
  switch (item.type) {
    case "agentMessage":
      return [{ type: "text", id: item.id, text: item.text, done, ...(done && at !== undefined ? { at } : {}) }]
    case "reasoning":
      return [thought(item.id, (item.summary.length ? item.summary : item.content).join("\n\n"))]
    case "commandExecution": {
      const summary = shellScript(item.command)
      const failed = item.status === "failed" || item.status === "declined" || (item.exitCode !== null && item.exitCode !== 0)
      const result = done ? { output: cutOutput(item.aggregatedOutput ?? ""), isError: failed } : undefined
      return [tool({ type: "tool", id: item.id, name: "Bash", summary, ...(result ? { result } : {}) }, "command", commandLabel(summary, result))]
    }
    case "fileChange":
      return item.changes.map((change, index) => fileItem(dir, `${item.id}:${index}`, change, done ? item.status !== "completed" : undefined))
    case "mcpToolCall": {
      // A visual draws in place of its call, and its result adds nothing to it.
      const visual = item.server === SERVER_NAME ? visualItem(item.id, item.tool, item.arguments) : undefined
      if (visual) return [visual]
      const result = done ? (item.error ? { output: cutOutput(item.error.message), isError: true } : { output: cutOutput(contentText(item.result?.content ?? [])), isError: item.status === "failed" }) : undefined
      const name = `${item.server}.${item.tool}`
      // A tool of Comet's own reads the same in every agent's thread.
      const comet = item.server === SERVER_NAME ? cometToolSummary(item.tool, item.arguments) : undefined
      const summary = comet ?? argumentsSummary(item.arguments)
      return [tool({ type: "tool", id: item.id, name, summary, ...(result ? { result } : {}) }, "other", comet === undefined ? `${name} ${summary}` : cometToolLabel(item.tool, summary, done))]
    }
    case "webSearch": {
      const search = webSearch(item)
      return [tool({ type: "tool", id: item.id, name: "WebSearch", summary: search.summary, ...finished(done, false) }, "web", search.done)]
    }
    case "imageView": {
      // Codex looked at an image, and the step names its file, as a read does.
      const file = relativeTo(dir, item.path)
      return [tool({ type: "tool", id: item.id, name: "Read", summary: file, file, ...finished(done, false) }, "read", `Read ${file}`)]
    }
    case "contextCompaction":
      return [{ type: "compaction", id: item.id, status: done ? "done" : "running" }]
    case "collabAgentToolCall":
      if (item.tool !== SPAWN_AGENT) return []
      return [tool({ type: "tool", id: item.id, name: "Agent", summary: firstLine(item.prompt ?? ""), ...finished(done, item.status === "failed") }, "other", `Started an agent: ${firstLine(item.prompt ?? "")}`)]
    case "subAgentActivity":
      if (item.kind !== "started") return []
      return [tool({ type: "tool", id: item.id, name: "Agent", summary: agentName(item.agentPath), ...finished(done, false) }, "other", `Started an agent: ${agentName(item.agentPath)}`)]
    case "imageGeneration": {
      const prompt = firstLine(item.revisedPrompt ?? "")
      const failed = item.failure !== null || item.status === "failed"
      // The output holds where the image went, since a step shows no image.
      const result = done ? { output: failed ? imageFailure(item.failure) : (item.savedPath ?? ""), isError: failed } : undefined
      return [tool({ type: "tool", id: item.id, name: "ImageGeneration", summary: prompt, ...(result ? { result } : {}) }, "other", prompt ? `Generated an image: ${prompt}` : "Generated an image")]
    }
    default:
      return []
  }
}

/**
 * Whether Codex may start the item and never complete it, so the thread shows it running after its turn ended.
 * A command may also stay open, but it may still run in the background, so the session checks its terminal.
 */
export const mayStayOpen = (item: CodexItem) => item.type === "webSearch" || item.type === "contextCompaction"

/**
 * An item the turn left open, as it shows once the turn ended. A search that did not finish has no result
 * to show, so its step says so. It is an error when the turn failed or the user stopped it, after T3 Code.
 * A command's result is not known, so it shows as failed, or as stopped when the user stopped the turn.
 */
export function unfinishedItems(dir: string, item: CodexItem, turn: CodexTurn["status"]): ThreadItem[] {
  if (item.type === "contextCompaction") return [{ type: "compaction", id: item.id, status: turn === "failed" ? "failed" : "stopped" }]
  if (item.type === "commandExecution") {
    const result = unfinishedResult(turn === "interrupted" ? "stopped" : "failed")
    return threadItems(dir, item, true).map((found) => (found.type === "tool" ? tool({ ...found, result }, "command", commandLabel(found.summary, result)) : found))
  }
  return threadItems(dir, item, true).map((found) =>
    found.type === "tool" && item.type === "webSearch"
      ? tool({ ...found, result: { output: "The search did not finish.", isError: turn !== "completed", ...(turn === "interrupted" ? { stopped: true } : {}) } }, "web", `Did not finish ${webSearch(item).doing}`)
      : found,
  )
}

type WebSearch = Extract<CodexItem, { type: "webSearch" }>

/**
 * What a web search did, after T3 Code: searched for its queries, opened a page, or looked for words in one.
 * `done` labels it once it ran, and `doing` names it in "Did not finish …". Codex repeats a value of the
 * action in `query`, so each value counts once.
 */
function webSearch(item: WebSearch): { readonly summary: string; readonly done: string; readonly doing: string } {
  const action = item.action
  if (action?.type === "openPage" && action.url) return { summary: action.url, done: `Opened ${action.url}`, doing: `opening ${action.url}` }
  if (action?.type === "findInPage" && action.pattern) {
    const page = action.url ?? "the page"
    return { summary: `${action.pattern} in ${page}`, done: `Searched ${page} for ${action.pattern}`, doing: `searching ${page} for ${action.pattern}` }
  }
  const queries = action?.type === "search" ? [...(action.queries ?? []), action.query, item.query] : [item.query]
  const summary = [...new Set(queries.flatMap((query) => (query?.trim() ? [query.trim()] : [])))].join(", ")
  return { summary, done: `Searched the web for ${summary}`, doing: `searching the web for ${summary}` }
}

/** One file of a patch, with its path relative to the project. A moved file names both paths, and opens where it went. */
function fileItem(dir: string, id: string, change: FileUpdate, isError: boolean | undefined): ToolItem {
  const moved = change.kind.type === "update" ? change.kind.move_path : null
  const file = relativeTo(dir, moved || change.path)
  const target = changeTarget(dir, change.path, moved)
  const kind = moved ? "move" : change.kind.type === "add" ? "write" : change.kind.type === "delete" ? "delete" : "edit"
  const result = isError === undefined ? {} : { result: { output: "", isError } }
  return editStep({ type: "tool", id, name: "Edit", summary: target, file, edits: fileEdits(change), ...result }, kind, target)
}

/** The paths a patch changes, relative to the project, for the request that asks to apply it. A move names both paths. */
export const changedPaths = (dir: string, changes: readonly { readonly path: string; readonly kind?: { readonly type?: string; readonly move_path?: string | null } }[]) =>
  changes.map(({ path, kind }) => changeTarget(dir, path, kind && "move_path" in kind ? kind.move_path : null))

/** The file a change makes, relative to the project. A move names the path it left and the path it went to. */
const changeTarget = (dir: string, path: string, movedTo: string | null | undefined) => (movedTo ? `${relativeTo(dir, path)} → ${relativeTo(dir, movedTo)}` : relativeTo(dir, path))

/** How each status of a plan's step reads in the step's output. */
const PLAN_MARKS: Record<PlanUpdate["plan"][number]["status"], string> = { completed: "[x]", inProgress: "[>]", pending: "[ ]" }

/**
 * Codex's plan as a step. Codex's plan tool makes no item, and each update sends the whole plan, so one
 * step per turn shows the latest. Its output lists each step with its status, and its summary names the
 * step in progress.
 */
export function planStep(update: PlanUpdate): ToolItem {
  const steps = update.plan.map(({ step, status }) => `${PLAN_MARKS[status] ?? PLAN_MARKS.pending} ${step}`).join("\n")
  const output = [update.explanation?.trim(), steps].filter(Boolean).join("\n\n")
  const current = update.plan.find((step) => step.status === "inProgress") ?? update.plan.find((step) => step.status === "pending")
  return tool({ type: "tool", id: `plan:${update.turnId}`, name: "UpdatePlan", summary: current?.step ?? "", result: { output, isError: false } }, "other", PLAN_UPDATED)
}

/** A result with no output, for a call whose output Comet does not show. A call still running has none. */
const finished = (done: boolean, isError: boolean) => (done ? { result: { output: "", isError } } : {})

/** Why Codex made no image. Codex names one reason, a used-up limit. */
const imageFailure = (failure: { readonly type: string } | null) => (failure?.type === "usageLimitExceeded" ? "The image generation limit is used up." : "Codex could not generate the image.")

/** The last part of a subagent's path, such as "say_hello" from "/root/say_hello". */
export const agentName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path

function argumentsSummary(args: unknown): string {
  const text = args === null || args === undefined ? "" : JSON.stringify(args)
  return text.length > MAX_SUMMARY ? `${textStart(text, MAX_SUMMARY - 1)}…` : text
}

/** An MCP result's text. Content that is not text shows as its type. */
function contentText(content: readonly unknown[]): string {
  return content.map((part) => (isText(part) ? part.text : `[${(part as { type?: string })?.type ?? "content"}]`)).join("\n")
}

const isText = (part: unknown): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string"
