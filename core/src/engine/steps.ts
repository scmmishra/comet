import type { Step, StepKind } from "@comet/protocol"
import { textStart } from "../platform/text"

/** A step as the mapper makes it, before it is named. */
export type BareStep = Step extends infer T ? (T extends Step ? Omit<T, "kind" | "label"> : never) : never
type Tool = Extract<Step, { type: "tool" }>
type Thought = Extract<Step, { type: "thinking" }>

/** Words that set up a command or test for one rather than run it, so a label names the program after them. */
const SETUP = /^(cd|pushd|popd|export|source|\.|set|unset|alias|\[|test|for|case|select|fi|done|esac|\})$/
/** Shell words that come right before a command. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{"])
/** Words that run the command after them, such as `sudo npm test`, with their options that take a value. */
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
/** How much of a command a label reads. Its patterns are slow on a very long one, and the program comes early. */
const LABEL_READS = 4000
/** What names no program wherever it stands: a comment on its own line, a `[[ ]]` test, and a variable set before a program. */
const ASIDE = /^\s*#.*$|\[\[\s.*?\s\]\]|(?<![^\s;&|(])[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\$\([^()]*\)|[^\s'"$;&|()]|\$)*/gm

/** How a call that updates the agent's plan reads, in every agent's thread. */
export const PLAN_UPDATED = "Updated the plan"

/** How each status of an item of a plan reads in the plan's step. */
const PLAN_MARKS = { completed: "[x]", inProgress: "[>]", pending: "[ ]" } as const

/** One item of an agent's plan, such as a todo, and how far it got. */
export type PlanItem = { readonly step: string; readonly status: keyof typeof PLAN_MARKS }

/**
 * An agent's plan as its step shows it, the same in every agent's thread. The output lists each item with its
 * status, after the agent's note if it has one. The summary names the item in progress, else the next one.
 */
export function planText(items: readonly PlanItem[], note?: string): { readonly summary: string; readonly output: string } {
  const list = items.map(({ step, status }) => `${PLAN_MARKS[status] ?? PLAN_MARKS.pending} ${step}`).join("\n")
  const current = items.find((item) => item.status === "inProgress") ?? items.find((item) => item.status === "pending")
  return { summary: current?.step ?? "", output: [note?.trim(), list].filter(Boolean).join("\n\n") }
}

/** Tool output beyond this many characters is cut. The thread shows a summary, not a log. */
const MAX_TOOL_OUTPUT = 4000
/** Fallback tool summaries beyond this many UTF-16 units are cut with an ellipsis so raw inputs stay compact in the thread. */
export const MAX_TOOL_SUMMARY = 200

/** Cuts a fallback tool summary at `MAX_TOOL_SUMMARY` UTF-16 units with a trailing ellipsis, preserving whole characters. */
export const cutSummary = (text: string): string => (text.length > MAX_TOOL_SUMMARY ? `${textStart(text, MAX_TOOL_SUMMARY - 1)}…` : text)

/** How much of a tool's output is read for the text to keep. Escape codes and redrawn lines take room there too. */
const OUTPUT_READS = 8 * MAX_TOOL_OUTPUT
/**
 * What a terminal acts on and does not draw: a string such as a link's address or the window's title, a code
 * such as a colour, a shorter escape, and any control character left but a tab or the end of a line. A code
 * that never ends loses only its start.
 */
const CONTROLS = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-Z\\^-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
/** The start of an escape that the end of the read cut. */
const CUT_ESCAPE = /(?:\x1b[\]PX^_][^\x07\x1b]*\x1b?|(?:\x1b\[|\x9b)[0-?]*[ -/]*|\x1b[ -/]*)$/

/** A tool's output as the thread keeps it, as plain text and cut where it runs long. */
export function cutOutput(output: string): string {
  const read = textStart(output, OUTPUT_READS)
  const more = read.length < output.length
  const text = plainText(more ? read.replace(CUT_ESCAPE, "") : read)
  return more || text.length > MAX_TOOL_OUTPUT ? `${textStart(text, MAX_TOOL_OUTPUT)}\n…` : text
}

/** What a terminal would show of a text. */
const plainText = (text: string) => text.replace(CONTROLS, "").split("\n").map(drawnLast).join("\n")

/** A line that carriage returns redraw, as it last had words. One that ends in them, as before a line feed, is whole. */
const drawnLast = (line: string) => (line.includes("\r") ? (line.split("\r").findLast((drawn) => drawn.trim()) ?? "") : line)

/** A path as the thread shows it: relative to the project when it is inside it. */
export const relativeTo = (dir: string, path: string) => (path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path)

/** A label is one line, whatever its target holds, so a long command never spills over the rows below. */
const oneLine = (label: string) => label.replace(/\s+/g, " ").trim()

/** A thought as a step, labelled by its first line. Every agent's thinking reads the same way. */
export function thought(id: string, text?: string): Thought {
  const words = text?.trim()
  return { type: "thinking", id, ...(words ? { text: words } : {}), kind: "thought", label: words ? oneLine(thoughtLine(words)) : "Thought" }
}

/** A tool call as a step. Each agent says what kind its tool is and labels it in its own words. */
export function tool(step: Extract<BareStep, { type: "tool" }>, kind: StepKind, label: string): Tool {
  return { ...step, kind, label: oneLine(label) }
}

/**
 * The result of a tool call its turn ended without, after T3 Code. The call shows as stopped when the user
 * stopped the turn, and as failed when the turn failed, so none stays running.
 */
export const unfinishedResult = (end: "failed" | "stopped"): NonNullable<Tool["result"]> => ({
  output: "The tool call did not finish.",
  isError: true,
  ...(end === "stopped" ? { stopped: true } : {}),
})

/** A change a tool makes to a file. */
export type FileChange = keyof typeof CHANGE_WORDS

/** How each change reads once it ran, and in the word a stopped one and a failed one read with. */
const CHANGE_WORDS = {
  edit: { done: "Edited", doing: "editing", verb: "edit" },
  write: { done: "Wrote", doing: "writing", verb: "write" },
  delete: { done: "Deleted", doing: "deleting", verb: "delete" },
  move: { done: "Moved", doing: "moving", verb: "move" },
} as const

/**
 * A tool call that changes a file as a step, named by how it ended, in the words a command reads with.
 * A failed change was never applied, so its diff would only mislead, and its error shows instead. A
 * stopped one keeps its diff, since it may have been applied.
 */
export function editStep({ edits, ...step }: Extract<BareStep, { type: "tool" }>, change: FileChange, target: string): Tool {
  const words = CHANGE_WORDS[change]
  const failed = step.result?.isError && !step.result.stopped
  const label = step.result?.stopped ? `Stopped ${words.doing}` : failed ? `Failed to ${words.verb}` : words.done
  return tool({ ...step, ...(edits && !failed ? { edits } : {}) }, "edit", `${label} ${target}`)
}

/** A command's label: the program it runs, and whether it is running, ran, was stopped or failed. */
export const commandLabel = (command: string, result: Tool["result"]) => `${!result ? "Running" : result.stopped ? "Stopped" : result.isError ? "Failed" : "Ran"} ${commandProgram(command)}`

/**
 * The program a shell command runs, after T3 Code: `cd app && npm test` runs npm, and
 * `. ./env.sh; python3 - <<EOF` runs python3. It skips setup such as `cd` and `export`, comments, tests,
 * variables set before the program, the shell's own words, and wrappers such as `sudo` with their options.
 * It makes a label and is no shell parser. A command that leaves no program names its first word.
 */
function commandProgram(whole: string): string {
  const command = textStart(whole.trimStart(), LABEL_READS)
  for (const segment of segmentsOf(command.replace(ASIDE, ""))) {
    const program = segmentProgram(segment.replace(/^\(\s*/, "").split(/\s+/))
    if (program && !SETUP.test(program)) return program
  }
  return segmentsOf(command)[0]?.split(/\s+/)[0] ?? "a command"
}

const segmentsOf = (command: string) => command.split(/\n|&&|\|\||;|\|/).map((segment) => segment.trim()).filter(Boolean)

/** The program that part of a command runs, past the words before it. A wrapper with nothing after it is the program. */
function segmentProgram(words: string[]): string | undefined {
  let wrapper: string | undefined
  for (let word = words.shift(); word; word = words.shift()) {
    if (KEYWORDS.has(word)) continue
    // A subshell's closing parenthesis may end its last word.
    const name = word.split("/").at(-1)!.replace(/^([^(]*?)\)+$/, "$1")
    const valued = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name]! : undefined
    if (!valued) return name
    wrapper = name
    while (words[0]?.startsWith("-")) if (valued.includes(words.shift()!)) words.shift()
    // The time limit comes before the command.
    if (name === "timeout") words.shift()
  }
  return wrapper
}

const THOUGHT_HEADING = /^\s*\*\*(.+?)\*\*/
const THOUGHT_SENTENCE = /^[\s\S]*?[.!?](?=\s|$)/
const THOUGHT_SENTENCE_SETTLED = /^[\s\S]*?[.!?]\s/
const THOUGHT_HEADING_PREFIX = /^\s*\*/

/** A thought in one line: its leading **heading** if it has one, else its first sentence. */
export function thoughtLine(text: string): string {
  const heading = THOUGHT_HEADING.exec(text)
  if (heading) return heading[1]!.trim()
  const sentence = THOUGHT_SENTENCE.exec(text.trim())
  return (sentence ? sentence[0] : text).replace(/\s+/g, " ").trim()
}

/** True once appending more text cannot change `thoughtLine(text)`, avoiding O(L²) streaming rescans. */
export function thoughtLineSettled(text: string): boolean {
  if (THOUGHT_HEADING.test(text)) return true
  if (THOUGHT_HEADING_PREFIX.test(text)) return false
  return THOUGHT_SENTENCE_SETTLED.test(text.trimStart())
}
