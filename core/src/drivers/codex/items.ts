import type { ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { firstLine } from "../../platform/text"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, planText, relativeTo, thought, tool, unfinishedResult } from "../../engine/steps"
import { fileEdits } from "./diff"
import type { CodexItem, CodexTurn, FileUpdate, PlanUpdate } from "./protocol"
import { shellScript } from "./shell"

export const SPAWN_AGENT = "spawnAgent"

type ToolItem = Extract<ThreadItem, { type: "tool" }>

export function threadItems(
  dir: string,
  item: CodexItem,
  done: boolean,
  at?: number,
  presenter: CometToolPresenter = NULL_PRESENTER,
): ThreadItem[] {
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
      const isComet = item.server === presenter.serverName
      const visual = isComet ? presenter.visual(item.id, item.tool, item.arguments) : undefined
      if (visual) return [visual]
      const result = done ? (item.error ? { output: cutOutput(item.error.message), isError: true } : { output: cutOutput(contentText(item.result?.content ?? [])), isError: item.status === "failed" }) : undefined
      const name = `${item.server}.${item.tool}`
      const comet = isComet ? presenter.summary(item.tool, item.arguments) : undefined
      const summary = comet ?? argumentsSummary(item.arguments)
      return [tool({ type: "tool", id: item.id, name, summary, ...(result ? { result } : {}) }, "other", comet === undefined ? `${name} ${summary}` : presenter.label(item.tool, summary, done))]
    }
    case "webSearch": {
      const search = webSearch(item)
      return [tool({ type: "tool", id: item.id, name: "WebSearch", summary: search.summary, ...finished(done, false) }, "web", search.done)]
    }
    case "imageView": {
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
      const result = done ? { output: failed ? imageFailure(item.failure) : (item.savedPath ?? ""), isError: failed } : undefined
      return [tool({ type: "tool", id: item.id, name: "ImageGeneration", summary: prompt, ...(result ? { result } : {}) }, "other", prompt ? `Generated an image: ${prompt}` : "Generated an image")]
    }
    default:
      return []
  }
}

// Codex may start these items and never complete them.
export const mayStayOpen = (item: CodexItem) =>
  item.type === "webSearch" ||
  item.type === "contextCompaction" ||
  item.type === "fileChange" ||
  item.type === "mcpToolCall" ||
  item.type === "imageGeneration" ||
  (item.type === "collabAgentToolCall" && item.tool === SPAWN_AGENT)

export function unfinishedItems(
  dir: string,
  item: CodexItem,
  turn: CodexTurn["status"],
  presenter: CometToolPresenter = NULL_PRESENTER,
): ThreadItem[] {
  if (item.type === "contextCompaction") return [{ type: "compaction", id: item.id, status: turn === "failed" ? "failed" : "stopped" }]
  const end = turn === "interrupted" ? "stopped" : "failed"
  if (item.type === "commandExecution") {
    const result = unfinishedResult(end)
    return threadItems(dir, item, true, undefined, presenter).map((found) => (found.type === "tool" ? tool({ ...found, result }, "command", commandLabel(found.summary, result)) : found))
  }
  if (item.type === "webSearch") {
    return threadItems(dir, item, true, undefined, presenter).map((found) =>
      found.type === "tool"
        ? tool({ ...found, result: { output: "The search did not finish.", isError: turn !== "completed", ...(turn === "interrupted" ? { stopped: true } : {}) } }, "web", `Did not finish ${webSearch(item).doing}`)
        : found,
    )
  }
  const result = unfinishedResult(end)
  return threadItems(dir, item, false, undefined, presenter).map((found) => (found.type === "tool" ? { ...found, result } : found))
}

type WebSearch = Extract<CodexItem, { type: "webSearch" }>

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

function fileItem(dir: string, id: string, change: FileUpdate, isError: boolean | undefined): ToolItem {
  const moved = change.kind.type === "update" ? change.kind.move_path : null
  const file = relativeTo(dir, moved || change.path)
  const target = changeTarget(dir, change.path, moved)
  const kind = moved ? "move" : change.kind.type === "add" ? "write" : change.kind.type === "delete" ? "delete" : "edit"
  const result = isError === undefined ? {} : { result: { output: "", isError } }
  return editStep({ type: "tool", id, name: "Edit", summary: target, file, edits: fileEdits(change), ...result }, kind, target)
}

export const changedPaths = (dir: string, changes: readonly { readonly path: string; readonly kind?: { readonly type?: string; readonly move_path?: string | null } }[]) =>
  changes.map(({ path, kind }) => changeTarget(dir, path, kind && "move_path" in kind ? kind.move_path : null))

const changeTarget = (dir: string, path: string, movedTo: string | null | undefined) => (movedTo ? `${relativeTo(dir, path)} → ${relativeTo(dir, movedTo)}` : relativeTo(dir, path))

export function planStep(update: PlanUpdate): ToolItem {
  const { summary, output } = planText(update.plan, update.explanation ?? undefined)
  return tool({ type: "tool", id: `plan:${update.turnId}`, name: "UpdatePlan", summary, result: { output, isError: false } }, "other", PLAN_UPDATED)
}

const finished = (done: boolean, isError: boolean) => (done ? { result: { output: "", isError } } : {})

const imageFailure = (failure: { readonly type: string } | null) => (failure?.type === "usageLimitExceeded" ? "The image generation limit is used up." : "Codex could not generate the image.")

export const agentName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path

function argumentsSummary(args: unknown): string {
  const text = args === null || args === undefined ? "" : JSON.stringify(args)
  return cutSummary(text)
}

function contentText(content: readonly unknown[]): string {
  return content.map((part) => (isText(part) ? part.text : `[${(part as { type?: string })?.type ?? "content"}]`)).join("\n")
}

const isText = (part: unknown): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string"
