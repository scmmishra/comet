import type { Step, StepKind } from "@comet/protocol"
import { textStart } from "../platform/text"

export type BareStep = Step extends infer T ? (T extends Step ? Omit<T, "kind" | "label"> : never) : never
type Tool = Extract<Step, { type: "tool" }>
type Thought = Extract<Step, { type: "thinking" }>

const SETUP = /^(cd|pushd|popd|export|source|\.|set|unset|alias|\[|test|for|case|select|fi|done|esac|\})$/
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{"])
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  sudo: ["-u", "--user", "-g", "--group", "-h", "-p", "-C", "-D", "-R", "-T"],
  env: ["-u", "--unset", "-C", "--chdir"],
  timeout: ["-k", "--kill-after", "-s", "--signal"],
  nice: ["-n", "--adjustment"],
  exec: ["-a"],
  time: [],
  nohup: [],
  command: [],
}
const LABEL_READS = 4000
const ASIDE = /^\s*#.*$|\[\[\s.*?\s\]\]|(?<![^\s;&|(])[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\$\([^()]*\)|[^\s'"$;&|()]|\$)*/gm

export const PLAN_UPDATED = "Updated the plan"

const PLAN_MARKS = { completed: "[x]", inProgress: "[>]", pending: "[ ]" } as const

export type PlanItem = { readonly step: string; readonly status: keyof typeof PLAN_MARKS }

export function planText(items: readonly PlanItem[], note?: string): { readonly summary: string; readonly output: string } {
  const list = items.map(({ step, status }) => `${PLAN_MARKS[status] ?? PLAN_MARKS.pending} ${step}`).join("\n")
  const current = items.find((item) => item.status === "inProgress") ?? items.find((item) => item.status === "pending")
  return { summary: current?.step ?? "", output: [note?.trim(), list].filter(Boolean).join("\n\n") }
}

const MAX_TOOL_OUTPUT = 4000
export const MAX_TOOL_SUMMARY = 200

export const cutSummary = (text: string): string => (text.length > MAX_TOOL_SUMMARY ? `${textStart(text, MAX_TOOL_SUMMARY - 1)}…` : text)

const OUTPUT_READS = 8 * MAX_TOOL_OUTPUT
const CONTROLS = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-Z\\^-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const CUT_ESCAPE = /(?:\x1b[\]PX^_][^\x07\x1b]*\x1b?|(?:\x1b\[|\x9b)[0-?]*[ -/]*|\x1b[ -/]*)$/

export function cutOutput(output: string): string {
  const read = textStart(output, OUTPUT_READS)
  const more = read.length < output.length
  const text = plainText(more ? read.replace(CUT_ESCAPE, "") : read)
  return more || text.length > MAX_TOOL_OUTPUT ? `${textStart(text, MAX_TOOL_OUTPUT)}\n…` : text
}

const plainText = (text: string) => text.replace(CONTROLS, "").split("\n").map(drawnLast).join("\n")

const drawnLast = (line: string) => (line.includes("\r") ? (line.split("\r").findLast((drawn) => drawn.trim()) ?? "") : line)

export const relativeTo = (dir: string, path: string) => (path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path)

const oneLine = (label: string) => label.replace(/\s+/g, " ").trim()

export function thought(id: string, text?: string): Thought {
  const words = text?.trim()
  return { type: "thinking", id, ...(words ? { text: words } : {}), kind: "thought", label: words ? oneLine(thoughtLine(words)) : "Thought" }
}

export function tool(step: Extract<BareStep, { type: "tool" }>, kind: StepKind, label: string): Tool {
  return { ...step, kind, label: oneLine(label) }
}

export const unfinishedResult = (end: "failed" | "stopped"): NonNullable<Tool["result"]> => ({
  output: "The tool call did not finish.",
  isError: true,
  ...(end === "stopped" ? { stopped: true } : {}),
})

export type FileChange = keyof typeof CHANGE_WORDS

const CHANGE_WORDS = {
  edit: { done: "Edited", doing: "editing", verb: "edit" },
  write: { done: "Wrote", doing: "writing", verb: "write" },
  delete: { done: "Deleted", doing: "deleting", verb: "delete" },
  move: { done: "Moved", doing: "moving", verb: "move" },
} as const

export function editStep({ edits, ...step }: Extract<BareStep, { type: "tool" }>, change: FileChange, target: string): Tool {
  const words = CHANGE_WORDS[change]
  // A failed change was never applied, so it shows no diff. A stopped one may have been.
  const failed = step.result?.isError && !step.result.stopped
  const label = step.result?.stopped ? `Stopped ${words.doing}` : failed ? `Failed to ${words.verb}` : words.done
  return tool({ ...step, ...(edits && !failed ? { edits } : {}) }, "edit", `${label} ${target}`)
}

export const commandLabel = (command: string, result: Tool["result"]) => `${!result ? "Running" : result.stopped ? "Stopped" : result.isError ? "Failed" : "Ran"} ${commandProgram(command)}`

function commandProgram(whole: string): string {
  const command = textStart(whole.trimStart(), LABEL_READS)
  for (const segment of segmentsOf(command.replace(ASIDE, ""))) {
    const program = segmentProgram(segment.replace(/^\(\s*/, "").split(/\s+/))
    if (program && !SETUP.test(program)) return program
  }
  return segmentsOf(command)[0]?.split(/\s+/)[0] ?? "a command"
}

const segmentsOf = (command: string) => command.split(/\n|&&|\|\||;|\|/).map((segment) => segment.trim()).filter(Boolean)

function segmentProgram(words: string[]): string | undefined {
  let wrapper: string | undefined
  for (let word = words.shift(); word; word = words.shift()) {
    if (KEYWORDS.has(word)) continue
    const name = word.split("/").at(-1)!.replace(/^([^(]*?)\)+$/, "$1")
    const valued = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name]! : undefined
    if (!valued) return name
    wrapper = name
    while (words[0]?.startsWith("-")) if (valued.includes(words.shift()!)) words.shift()
    if (name === "timeout") words.shift()
  }
  return wrapper
}

const THOUGHT_HEADING = /^\s*\*\*(.+?)\*\*/
const THOUGHT_SENTENCE = /^[\s\S]*?[.!?](?=\s|$)/
const THOUGHT_SENTENCE_SETTLED = /^[\s\S]*?[.!?]\s/
const THOUGHT_HEADING_PREFIX = /^\s*\*/

export function thoughtLine(text: string): string {
  const heading = THOUGHT_HEADING.exec(text)
  if (heading) return heading[1]!.trim()
  const sentence = THOUGHT_SENTENCE.exec(text.trim())
  return (sentence ? sentence[0] : text).replace(/\s+/g, " ").trim()
}

export function thoughtLineSettled(text: string): boolean {
  if (THOUGHT_HEADING.test(text)) return true
  if (THOUGHT_HEADING_PREFIX.test(text)) return false
  return THOUGHT_SENTENCE_SETTLED.test(text.trimStart())
}
