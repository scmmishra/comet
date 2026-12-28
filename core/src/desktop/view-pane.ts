import { basename, relative, resolve } from "node:path"
import { REVIEW_SCOPES, type FileChange, type ReviewScope } from "@comet/protocol"
import { openableFile } from "../engine/project/files"
import { checkoutRoot } from "../platform/checkouts"
import type { CometTool, ToolGroup } from "../engine/mcp/tool"

const DEFAULT_SCOPE: ReviewScope = "git"
const SCOPE_WORDS: Record<ReviewScope, string> = {
  git: "uncommitted changes, as they are now", branch: "changes since this branch left the default branch",
  thread: "changes this thread made, up to its last finished turn", turn: "changes of the last finished turn",
}
const INSTRUCTIONS =
  "Comet shows a view pane beside this thread. Call `open_file` to show the user a file there, at a line, and `open_diff` to show them changes in Review.\n" +
  "Use them when the user asks to see a file or a diff, or when the lines your answer is about are easier to read in place. Do not open every file you read. Each brings what it opens to the front of the view pane, unless the user is typing there. Neither switches the user's tab. Call `open_diff` on its own, right after the edits it shows. Do not batch it with a long command, such as a test run. It would wait until that command ends."

export interface ViewPaneHost {
  project(): string; reviewFolder(scope: ReviewScope): string; changes(scope: ReviewScope): Promise<readonly FileChange[]>
  showFile(path: string, line: number | undefined): void; showReview(scope: ReviewScope, path: string | undefined): void
}

const lineOf = (input: Record<string, unknown>) => (typeof input.line === "number" && Number.isInteger(input.line) && input.line > 0 ? input.line : undefined)
const pathOf = (input: Record<string, unknown>) => (typeof input.path === "string" && input.path.trim()) || undefined
const scopeOf = (input: Record<string, unknown>) => (input.scope === undefined ? DEFAULT_SCOPE : REVIEW_SCOPES.find((s) => s === input.scope))

export const OPEN_FILE: CometTool = {
  name: "open_file", autoApproved: true,
  description: "Opens a file in the view pane beside this thread, scrolled to `line` when given. A file already open there comes to the front.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["path"],
    properties: { path: { type: "string", description: "The file's path, absolute or relative to the project's folder." }, line: { type: "integer", minimum: 1, description: "The line to show, counted from 1." } },
  },
  summary: (input) => `${basename(String(input.path ?? ""))}${lineOf(input) ? `:${lineOf(input)}` : ""}`,
  label: (summary, done) => `${done ? "Opened" : "Opening"} ${summary}`,
  opened: (input) => { const path = pathOf(input), line = lineOf(input); return path ? { kind: "file", path, ...(line ? { line } : {}) } : undefined },
}

export const OPEN_DIFF: CometTool = {
  name: "open_diff", autoApproved: true,
  description: `Opens Review in the view pane beside this thread, on the changes over \`scope\`, scrolled to \`path\` when given. The scopes:\n${REVIEW_SCOPES.map((s) => `- \`${s}\`: ${SCOPE_WORDS[s]}.`).join("\n")}`,
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      path: { type: "string", description: "A changed file to scroll to: absolute, relative to the project's folder, or relative to the repo's root." },
      scope: { type: "string", enum: [...REVIEW_SCOPES], description: `The changes to show. Leave it out for \`${DEFAULT_SCOPE}\`.` },
    },
  },
  summary: (input) => (typeof input.path === "string" && input.path ? basename(input.path) : ""),
  label: (summary, done) => (summary ? `${done ? "Opened the diff of" : "Opening the diff of"} ${summary}` : done ? "Opened Review" : "Opening Review"),
  opened: (input) => { const path = pathOf(input), scope = scopeOf(input); return scope ? { kind: "review", scope, ...(path ? { path } : {}) } : undefined },
}

export const viewPaneTools = (host: ViewPaneHost): ToolGroup => ({
  instructions: INSTRUCTIONS, tools: [OPEN_FILE, OPEN_DIFF],
  call: async (name, input) => {
    if (name === OPEN_FILE.name) {
      const path = pathOf(input)
      if (!path) throw new Error("`path` names the file to open. It cannot be empty.")
      const file = openableFile(host.project(), path)
      if (!file) throw new Error(`No file is at ${path}.`)
      host.showFile(file, lineOf(input))
      return { text: "Opened in the view pane." }
    }
    const scope = scopeOf(input)
    if (!scope) throw new Error(`\`scope\` is one of: ${REVIEW_SCOPES.join(", ")}.`)
    const changes = await host.changes(scope)
    if (!changes.length) throw new Error(`There are no ${SCOPE_WORDS[scope]}.`)
    const path = pathOf(input)
    if (!path) { host.showReview(scope, undefined); return { text: "Opened Review in the view pane." } }
    const folder = host.reviewFolder(scope), wanted = relative(checkoutRoot(folder) ?? folder, resolve(folder, path))
    const change = changes.find((f) => f.path === wanted) ?? changes.find((f) => f.path === path)
    if (!change) {
      const listed = changes.slice(0, 20).map((f) => f.path)
      throw new Error(`${path} is not among the ${SCOPE_WORDS[scope]}. Those are, from the repo's root: ${listed.join(", ")}${changes.length > listed.length ? ", and more" : ""}.`)
    }
    host.showReview(scope, change.path)
    return { text: "Opened Review in the view pane, at the file." }
  },
})
