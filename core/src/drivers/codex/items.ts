import { IMAGE_TYPES, type ImageAttachment, type TextEdit, type ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { commandLabel, cutOutput, cutSummary, editStep, PLAN_UPDATED, planText, relativeTo, thought, tool, unfinishedResult } from "../../engine/steps"
import { firstLine } from "../../platform/text"
import type { CodexItem, CodexSkill, CodexTurn, FileUpdate, PlanUpdate, UserInput } from "./protocol"

export const SPAWN_AGENT = "spawnAgent"
type ToolItem = Extract<ThreadItem, { type: "tool" }>

const SHELL_NAME = String.raw`(?:ba|z|da|k)?sh`
const SHELL_WRAPPER = new RegExp(String.raw`^\s*(?:\S*/)?${SHELL_NAME}\s+-l?c\s+(?=["'])([\s\S]*)$`), SHELL_PATH = new RegExp(String.raw`(?:^|/)${SHELL_NAME}$`)
const SHELL_WORD_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])|(\S)/g

export const shellScript = (cmd: string): string => { const w = SHELL_WRAPPER.exec(cmd)?.[1]; return w === undefined ? cmd : Array.from(w.matchAll(SHELL_WORD_PIECE), ([, d, s, e, b]) => d?.replace(/\\(["\\$`])/g, "$1") ?? s ?? e ?? b).join("") }
export const scriptOfWords = (w: readonly string[]): string => (w.length === 3 && SHELL_PATH.test(w[0]!) && /^-l?c$/.test(w[1]!) ? w[2]! : w.join(" "))
export const leadingCommand = (text: string) => /^\s*\/([^\s/]+)/.exec(text)?.[1]
// Codex runs a skill only from a skill item, as its own `$name` mention sends one. The text stays as typed.
export const skillInput = (skill: Pick<CodexSkill, "name" | "path">): object => ({ type: "skill", name: skill.name, path: skill.path })
export const userInput = (text: string, images: readonly ImageAttachment[]): object[] => [...(text ? [{ type: "text", text, text_elements: [] }] : []), ...images.map((img) => ({ type: "image", url: `data:${img.mediaType};base64,${img.data}` }))]
export function imageAttachment(input: UserInput): ImageAttachment[] {
  const m = input.type === "image" ? /^data:([^;]+);base64,(.*)$/s.exec(input.url) : null, mediaType = IMAGE_TYPES.find((t) => t === m?.[1])
  return m && mediaType ? [{ mediaType, data: m[2]! }] : []
}

export function fileEdits(change: FileUpdate): TextEdit[] {
  if (change.kind.type === "add") return [{ before: "", after: change.diff }]
  if (change.kind.type === "delete") return [{ before: change.diff, after: "" }]
  const edits: TextEdit[] = []
  let hunk: { before: string[]; after: string[] } | undefined
  const close = () => hunk && (hunk.before.length || hunk.after.length) && edits.push({ before: hunk.before.join("\n"), after: hunk.after.join("\n") })
  for (const line of change.diff.split("\n")) {
    if (line.startsWith("@@")) { close(); hunk = { before: [], after: [] } }
    else if (hunk && line.startsWith("-")) hunk.before.push(line.slice(1))
    else if (hunk && line.startsWith("+")) hunk.after.push(line.slice(1))
  }
  close()
  return edits
}

export function threadItems(dir: string, item: CodexItem, done: boolean, at?: number, presenter: CometToolPresenter = NULL_PRESENTER): ThreadItem[] {
  const fin = (isError: boolean) => (done ? { result: { output: "", isError } } : {})
  switch (item.type) {
    case "agentMessage": return [{ type: "text", id: item.id, text: item.text, done, ...(done && at !== undefined ? { at } : {}) }]
    case "reasoning": return [thought(item.id, (item.summary.length ? item.summary : item.content).join("\n\n"))]
    case "commandExecution": {
      const summary = shellScript(item.command), result = done ? { output: cutOutput(item.aggregatedOutput ?? ""), isError: item.status === "failed" || item.status === "declined" || (item.exitCode !== null && item.exitCode !== 0) } : undefined
      return [tool({ type: "tool", id: item.id, name: "Bash", summary, ...(result ? { result } : {}) }, "command", commandLabel(summary, result))]
    }
    case "fileChange":
      return item.changes.map((c, i) => {
        const moved = c.kind.type === "update" ? c.kind.move_path : null, target = changeTarget(dir, c.path, moved)
        const kind = moved ? "move" : c.kind.type === "add" ? "write" : c.kind.type === "delete" ? "delete" : "edit"
        return editStep({ type: "tool", id: `${item.id}:${i}`, name: "Edit", summary: target, file: relativeTo(dir, moved || c.path), edits: fileEdits(c), ...fin(item.status !== "completed") }, kind, target)
      })
    case "mcpToolCall": {
      const isComet = item.server === presenter.serverName, visual = isComet ? presenter.visual(item.id, item.tool, item.arguments) : undefined
      if (visual) return [visual]
      const out = item.error ? item.error.message : (item.result?.content ?? []).map((p) => (isText(p) ? p.text : `[${(p as { type?: string })?.type ?? "content"}]`)).join("\n")
      const result = done ? { output: cutOutput(out), isError: !!item.error || item.status === "failed" } : undefined
      const name = `${item.server}.${item.tool}`, comet = isComet ? presenter.summary(item.tool, item.arguments) : undefined
      const summary = comet ?? cutSummary(item.arguments == null ? "" : JSON.stringify(item.arguments))
      return [tool({ type: "tool", id: item.id, name, summary, ...(result ? { result } : {}) }, "other", comet === undefined ? `${name} ${summary}` : presenter.label(item.tool, summary, done))]
    }
    case "webSearch": { const s = webSearch(item); return [tool({ type: "tool", id: item.id, name: "WebSearch", summary: s.summary, ...fin(false) }, "web", s.done)] }
    case "imageView": { const file = relativeTo(dir, item.path); return [tool({ type: "tool", id: item.id, name: "Read", summary: file, file, ...fin(false) }, "read", `Read ${file}`)] }
    case "contextCompaction": return [{ type: "compaction", id: item.id, status: done ? "done" : "running" }]
    case "collabAgentToolCall": return item.tool === SPAWN_AGENT ? [tool({ type: "tool", id: item.id, name: "Agent", summary: firstLine(item.prompt ?? ""), ...fin(item.status === "failed") }, "other", `Started an agent: ${firstLine(item.prompt ?? "")}`)] : []
    case "subAgentActivity": return item.kind === "started" ? [tool({ type: "tool", id: item.id, name: "Agent", summary: agentName(item.agentPath), ...fin(false) }, "other", `Started an agent: ${agentName(item.agentPath)}`)] : []
    case "imageGeneration": {
      const prompt = firstLine(item.revisedPrompt ?? ""), isError = item.failure !== null || item.status === "failed"
      const output = isError ? (item.failure?.type === "usageLimitExceeded" ? "The image generation limit is used up." : "Codex could not generate the image.") : (item.savedPath ?? "")
      return [tool({ type: "tool", id: item.id, name: "ImageGeneration", summary: prompt, ...(done ? { result: { output, isError } } : {}) }, "other", prompt ? `Generated an image: ${prompt}` : "Generated an image")]
    }
    default: return []
  }
}

// Codex may start these items and never complete them.
export const mayStayOpen = (item: CodexItem) => ["webSearch", "contextCompaction", "fileChange", "mcpToolCall", "imageGeneration"].includes(item.type) || (item.type === "collabAgentToolCall" && item.tool === SPAWN_AGENT)

export function unfinishedItems(dir: string, item: CodexItem, turn: CodexTurn["status"], presenter: CometToolPresenter = NULL_PRESENTER): ThreadItem[] {
  if (item.type === "contextCompaction") return [{ type: "compaction", id: item.id, status: turn === "failed" ? "failed" : "stopped" }]
  const result = item.type === "webSearch"
    ? { output: "The search did not finish.", isError: turn !== "completed", ...(turn === "interrupted" ? { stopped: true } : {}) }
    : unfinishedResult(turn === "interrupted" ? "stopped" : "failed")
  return threadItems(dir, item, item.type === "commandExecution" || item.type === "webSearch", undefined, presenter).map((found) =>
    found.type !== "tool" ? found : item.type === "commandExecution" ? tool({ ...found, result }, "command", commandLabel(found.summary, result)) : item.type === "webSearch" ? tool({ ...found, result }, "web", `Did not finish ${webSearch(item).doing}`) : { ...found, result },
  )
}

function webSearch(item: Extract<CodexItem, { type: "webSearch" }>) {
  const a = item.action
  if (a?.type === "openPage" && a.url) return { summary: a.url, done: `Opened ${a.url}`, doing: `opening ${a.url}` }
  if (a?.type === "findInPage" && a.pattern) { const p = a.url ?? "the page"; return { summary: `${a.pattern} in ${p}`, done: `Searched ${p} for ${a.pattern}`, doing: `searching ${p} for ${a.pattern}` } }
  const summary = [...new Set((a?.type === "search" ? [...(a.queries ?? []), a.query, item.query] : [item.query]).flatMap((q) => (q?.trim() ? [q.trim()] : [])))].join(", ")
  return { summary, done: `Searched the web for ${summary}`, doing: `searching the web for ${summary}` }
}

export const changedPaths = (dir: string, changes: readonly { readonly path: string; readonly kind?: { readonly type?: string; readonly move_path?: string | null } }[]) => changes.map(({ path, kind }) => changeTarget(dir, path, kind && "move_path" in kind ? kind.move_path : null))
const changeTarget = (dir: string, path: string, movedTo: string | null | undefined) => (movedTo ? `${relativeTo(dir, path)} → ${relativeTo(dir, movedTo)}` : relativeTo(dir, path))
export const planStep = (u: PlanUpdate): ToolItem => { const { summary, output } = planText(u.plan, u.explanation ?? undefined); return tool({ type: "tool", id: `plan:${u.turnId}`, name: "UpdatePlan", summary, result: { output, isError: false } }, "other", PLAN_UPDATED) }
export const agentName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path
const isText = (part: unknown): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string"
