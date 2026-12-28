import { expect, test } from "bun:test"
import { testToolPresenter } from "../../test-support"
import { changedPaths, mayStayOpen, threadItems, unfinishedItems } from "./items"
import type { WebSearchAction } from "./protocol"

const DIR = "/p"

test("shows a call of Comet's tools in the words every agent's thread uses", () => {
  const delegate = { type: "mcpToolCall", id: "m1", server: "comet", tool: "delegate", status: "completed", arguments: { agent: "antigravity", task: "Check the build." }, result: { content: [{ type: "text", text: "It builds." }] }, error: null } as const
  expect(threadItems(DIR, delegate, true, undefined, testToolPresenter)).toEqual([
    { type: "tool", id: "m1", name: "comet.delegate", summary: "antigravity: Check the build.", result: { output: "It builds.", isError: false }, kind: "other", label: "Handed a task to antigravity: Check the build." },
  ])
  expect(threadItems(DIR, delegate, false, undefined, testToolPresenter)[0]).toMatchObject({ label: "Handing a task to antigravity: Check the build." })
  const listAgents = { ...delegate, id: "m2", tool: "list_agents", arguments: {} }
  expect(threadItems(DIR, listAgents, true, undefined, testToolPresenter)[0]).toMatchObject({ name: "comet.list_agents", summary: "", label: "Listed the agents" })
})

test("draws a show call as its visual, and one Comet cannot draw as a failed call", () => {
  const call = { type: "mcpToolCall", id: "m1", server: "comet", tool: "show", status: "completed", arguments: { title: "Next", parts: [{ type: "actions", options: ["Go on"] }] }, result: { content: [{ type: "text", text: "Shown" }] }, error: null } as const
  const visual = { type: "visual", id: "m1", title: "Next", parts: [{ type: "actions", options: ["Go on"] }] } as const
  expect(threadItems(DIR, call, false, undefined, testToolPresenter)).toEqual([visual])
  expect(threadItems(DIR, call, true, undefined, testToolPresenter)).toEqual([visual])
  const wrong = { ...call, status: "failed", arguments: { title: "Next", parts: [] }, result: null, error: { message: "`parts` needs at least one part." } } as const
  expect(threadItems(DIR, wrong, true, undefined, testToolPresenter)).toEqual([{ type: "tool", id: "m1", name: "comet.show", summary: "Next", result: { output: "`parts` needs at least one part.", isError: true }, kind: "other", label: "Tried to show Next" }])
  expect(threadItems(DIR, { ...call, server: "github" }, true, undefined, testToolPresenter)[0]).toMatchObject({ type: "tool", name: "github.show", label: `github.show ${JSON.stringify(call.arguments)}` })
})

test("a call that opens a file or Review says what it opens, and any other does not", () => {
  const call = { type: "mcpToolCall", id: "m1", server: "comet", tool: "open_file", status: "completed", arguments: { path: "/p/src/login.ts" }, result: { content: [{ type: "text", text: "Opened" }] }, error: null } as const
  expect(threadItems(DIR, call, true, undefined, testToolPresenter)).toMatchObject([{ opened: { kind: "file", path: "/p/src/login.ts" } }])
  expect(threadItems(DIR, { ...call, tool: "open_diff", arguments: {} }, true, undefined, testToolPresenter)).toMatchObject([{ opened: { kind: "review", scope: "git" } }])
  expect(threadItems(DIR, { ...call, tool: "list_agents", arguments: {} }, true, undefined, testToolPresenter)[0]).not.toHaveProperty("opened")
})

test("stamps an agent's text only once it is done", () => {
  const message = { type: "agentMessage", id: "a1", text: "Hi" } as const
  expect(threadItems(DIR, message, true, 1790295409000)).toEqual([{ type: "text", id: "a1", text: "Hi", done: true, at: 1790295409000 }])
  expect(threadItems(DIR, message, false, 1790295409000)[0]).not.toHaveProperty("at")
  expect(threadItems(DIR, message, true)[0]).not.toHaveProperty("at")
})

test("shows reasoning by its summary, else by its full text", () => {
  expect(threadItems(DIR, { type: "reasoning", id: "r1", summary: ["Plan", "Act"], content: ["Long thought"] }, true)).toEqual([{ type: "thinking", id: "r1", text: "Plan\n\nAct", kind: "thought", label: "Plan Act" }])
  expect(threadItems(DIR, { type: "reasoning", id: "r1", summary: [], content: ["Long thought"] }, true)[0]).toMatchObject({ text: "Long thought" })
})

test("shows each file of a patch by its path in the project, and whether it applied", () => {
  const patch = {
    type: "fileChange",
    id: "p1",
    status: "completed",
    changes: [
      { path: "/p/new.ts", kind: { type: "add" }, diff: "one\n" },
      { path: "/p/old.ts", kind: { type: "delete" }, diff: "gone\n" },
      { path: "/elsewhere/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
    ],
  } as const
  expect(threadItems(DIR, patch, true)).toEqual([
    { type: "tool", id: "p1:0", name: "Edit", summary: "new.ts", file: "new.ts", edits: [{ before: "", after: "one\n" }], result: { output: "", isError: false }, kind: "edit", label: "Wrote new.ts" },
    { type: "tool", id: "p1:1", name: "Edit", summary: "old.ts", file: "old.ts", edits: [{ before: "gone\n", after: "" }], result: { output: "", isError: false }, kind: "edit", label: "Deleted old.ts" },
    { type: "tool", id: "p1:2", name: "Edit", summary: "/elsewhere/a.ts", file: "/elsewhere/a.ts", edits: [{ before: "a", after: "b" }], result: { output: "", isError: false }, kind: "edit", label: "Edited /elsewhere/a.ts" },
  ])
  expect(threadItems(DIR, { ...patch, status: "declined" }, true)).toEqual([
    { type: "tool", id: "p1:0", name: "Edit", summary: "new.ts", file: "new.ts", result: { output: "", isError: true }, kind: "edit", label: "Failed to write new.ts" },
    { type: "tool", id: "p1:1", name: "Edit", summary: "old.ts", file: "old.ts", result: { output: "", isError: true }, kind: "edit", label: "Failed to delete old.ts" },
    { type: "tool", id: "p1:2", name: "Edit", summary: "/elsewhere/a.ts", file: "/elsewhere/a.ts", result: { output: "", isError: true }, kind: "edit", label: "Failed to edit /elsewhere/a.ts" },
  ])
  expect(threadItems(DIR, { ...patch, status: "inProgress" }, false).filter((found) => "result" in found)).toEqual([])
  expect(changedPaths(DIR, patch.changes)).toEqual(["new.ts", "old.ts", "/elsewhere/a.ts"])
})

test("summarizes a call's arguments, cut when long, and shows a result's parts that are not text by type", () => {
  const call = { type: "mcpToolCall", id: "m1", server: "github", tool: "search", status: "completed", arguments: null, result: { content: [] }, error: null } as const
  expect(threadItems(DIR, call, true)[0]).toMatchObject({ summary: "", label: "github.search" })
  expect(threadItems(DIR, { ...call, arguments: undefined }, true)[0]).toMatchObject({ summary: "" })
  const fits = { q: "x".repeat(192) }
  expect(threadItems(DIR, { ...call, arguments: fits }, true)[0]).toMatchObject({ summary: JSON.stringify(fits) })
  const summary = threadItems(DIR, { ...call, arguments: { q: "x".repeat(193) } }, true)[0]
  expect(summary).toMatchObject({ summary: `{"q":"${"x".repeat(193)}…` })
  expect(summary?.type === "tool" && summary.summary.length).toBe(200)
  const parts = [null, { text: "no type" }, { type: "text" }, { type: "text", text: 5 }]
  expect(threadItems(DIR, { ...call, result: { content: parts } }, true)[0]).toMatchObject({ result: { output: "[content]\n[content]\n[text]\n[text]", isError: false } })
  expect(threadItems(DIR, { ...call, status: "failed", result: null }, true)[0]).toMatchObject({ result: { output: "", isError: true } })
})

test("shows another MCP server's call by server and tool, with its text result or its error", () => {
  const call = { type: "mcpToolCall", id: "m1", server: "github", tool: "search", status: "completed", arguments: { q: "bug" }, result: { content: [{ type: "text", text: "Done" }, { type: "image" }] }, error: null } as const
  expect(threadItems(DIR, call, true)).toEqual([
    { type: "tool", id: "m1", name: "github.search", summary: '{"q":"bug"}', result: { output: "Done\n[image]", isError: false }, kind: "other", label: 'github.search {"q":"bug"}' },
  ])
  expect(threadItems(DIR, { ...call, status: "failed", result: null, error: { message: "Timed out" } }, true)[0]).toMatchObject({ result: { output: "Timed out", isError: true } })
  expect(threadItems(DIR, { ...call, status: "failed", result: null, error: { message: "\x1b[31mTimed out\x1b[0m" } }, true)[0]).toMatchObject({ result: { output: "Timed out" } })
  expect(threadItems(DIR, { ...call, status: "failed", result: null, error: { message: "x".repeat(5000) } }, true)[0]).toMatchObject({ result: { output: `${"x".repeat(4000)}\n…` } })
  expect(threadItems(DIR, call, false)[0]).not.toHaveProperty("result")
})

test("shows a web search by its query, and a compaction while it runs and once done", () => {
  expect(threadItems(DIR, { type: "webSearch", id: "w1", query: "bun 1.4 release" }, true)).toEqual([
    { type: "tool", id: "w1", name: "WebSearch", summary: "bun 1.4 release", result: { output: "", isError: false }, kind: "web", label: "Searched the web for bun 1.4 release" },
  ])
  expect(threadItems(DIR, { type: "webSearch", id: "w1", query: "bun 1.4 release" }, false)[0]).not.toHaveProperty("result")
  expect(threadItems(DIR, { type: "contextCompaction", id: "c1" }, false)).toEqual([{ type: "compaction", id: "c1", status: "running" }])
  expect(threadItems(DIR, { type: "contextCompaction", id: "c1" }, true)).toEqual([{ type: "compaction", id: "c1", status: "done" }])
})

test("labels a web search by what it did: searched, opened a page or found words in one", () => {
  const search = (action: WebSearchAction, query = "") => ({ type: "webSearch", id: "w1", query, action }) as const
  const shown = (found: ReturnType<typeof search>, done = true) => threadItems(DIR, found, done)[0]
  expect(shown(search({ type: "search", query: "bun release", queries: ["bun release", "bun 1.4 notes"] }, "bun release"))).toMatchObject({ summary: "bun release, bun 1.4 notes", label: "Searched the web for bun release, bun 1.4 notes" })
  expect(shown(search({ type: "openPage", url: "https://bun.sh/blog" }, "https://bun.sh/blog"))).toMatchObject({ summary: "https://bun.sh/blog", label: "Opened https://bun.sh/blog" })
  expect(shown(search({ type: "findInPage", url: "https://bun.sh/blog", pattern: "1.4" }))).toMatchObject({ summary: "1.4 in https://bun.sh/blog", label: "Searched https://bun.sh/blog for 1.4" })
  expect(shown(search({ type: "other" }, "bun"))).toMatchObject({ summary: "bun", label: "Searched the web for bun" })
  expect(unfinishedItems(DIR, search({ type: "openPage", url: "https://bun.sh/blog" }), "interrupted")[0]).toMatchObject({ label: "Did not finish opening https://bun.sh/blog" })
  expect(unfinishedItems(DIR, search({ type: "findInPage", url: "https://bun.sh/blog", pattern: "1.4" }), "failed")[0]).toMatchObject({ label: "Did not finish searching https://bun.sh/blog for 1.4" })
})

test("shows a file Codex moved as moved, by both its paths, and opens it where it went", () => {
  const moved = { type: "fileChange", id: "p1", status: "completed", changes: [{ path: "/p/src/a.ts", kind: { type: "update", move_path: "/p/lib/a.ts" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }] } as const
  expect(threadItems(DIR, moved, true)).toEqual([
    { type: "tool", id: "p1:0", name: "Edit", summary: "src/a.ts → lib/a.ts", file: "lib/a.ts", edits: [{ before: "a", after: "b" }], result: { output: "", isError: false }, kind: "edit", label: "Moved src/a.ts → lib/a.ts" },
  ])
  expect(threadItems(DIR, { ...moved, status: "failed" }, true)[0]).toMatchObject({ label: "Failed to move src/a.ts → lib/a.ts" })
})

test("shows an image Codex looked at as a read of its file", () => {
  expect(threadItems(DIR, { type: "imageView", id: "i1", path: "/p/shots/home.png" }, true)).toEqual([{ type: "tool", id: "i1", name: "Read", summary: "shots/home.png", file: "shots/home.png", result: { output: "", isError: false }, kind: "read", label: "Read shots/home.png" }])
  expect(threadItems(DIR, { type: "imageView", id: "i1", path: "/tmp/a.png" }, false)[0]).not.toHaveProperty("result")
})

test("shows an image Codex generates by its prompt, with where Codex saved it or why it failed", () => {
  const image = { type: "imageGeneration", id: "ig_1", status: "generating", revisedPrompt: "A red fox in snow\nWatercolor", failure: null } as const
  expect(threadItems(DIR, image, false)).toEqual([{ type: "tool", id: "ig_1", name: "ImageGeneration", summary: "A red fox in snow", kind: "other", label: "Generated an image: A red fox in snow" }])
  expect(threadItems(DIR, { ...image, status: "completed", savedPath: "/Users/ada/.codex/generated_images/ig_1.png" }, true)[0]).toMatchObject({
    result: { output: "/Users/ada/.codex/generated_images/ig_1.png", isError: false },
  })
  expect(threadItems(DIR, { ...image, status: "failed", failure: { type: "usageLimitExceeded" } }, true)[0]).toMatchObject({ result: { output: "The image generation limit is used up.", isError: true } })
  expect(threadItems(DIR, { ...image, revisedPrompt: null }, false)[0]).toMatchObject({ summary: "", label: "Generated an image" })
  expect(threadItems(DIR, { ...image, status: "failed" }, true)[0]).toMatchObject({ result: { output: "Codex could not generate the image.", isError: true } })
  expect(threadItems(DIR, { ...image, status: "completed", failure: { type: "contentPolicy" } }, true)[0]).toMatchObject({ result: { output: "Codex could not generate the image.", isError: true } })
})

test("shows an agent Codex starts, and leaves out its other agent calls and the user's messages", () => {
  expect(threadItems(DIR, { type: "subAgentActivity", id: "s1", kind: "started", agentThreadId: "t", agentPath: "/root/say_hello" }, true)[0]).toMatchObject({ label: "Started an agent: say_hello", result: { isError: false } })
  const spawn = { type: "collabAgentToolCall", id: "c2", tool: "spawnAgent", status: "completed", receiverThreadIds: [], prompt: "Review the diff\nCarefully" } as const
  expect(threadItems(DIR, spawn, true)).toEqual([{ type: "tool", id: "c2", name: "Agent", summary: "Review the diff", result: { output: "", isError: false }, kind: "other", label: "Started an agent: Review the diff" }])
  expect(threadItems(DIR, { ...spawn, status: "failed", prompt: null }, true)[0]).toMatchObject({ summary: "", label: "Started an agent:", result: { isError: true } })
  expect(threadItems(DIR, { type: "subAgentActivity", id: "s2", kind: "completed", agentThreadId: "t", agentPath: "/root/say_hello" }, true)).toEqual([])
  expect(threadItems(DIR, { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: [], prompt: null }, true)).toEqual([])
  expect(threadItems(DIR, { type: "userMessage", id: "u1", clientId: null, content: [] }, true)).toEqual([])
})

test("marks a declined command as failed, and cuts long output", () => {
  const command = { type: "commandExecution", id: "e1", command: "rm -rf /", status: "declined", aggregatedOutput: "x".repeat(5000), exitCode: null } as const
  const [found] = threadItems(DIR, command, true)
  expect(found).toMatchObject({ label: "Failed rm", result: { isError: true } })
  expect(found?.type === "tool" && found.result?.output.length).toBe(4002)
})

test("marks a command failed by its status or its exit code, and shows one still running with no result", () => {
  const command = { type: "commandExecution", id: "e1", command: "npm test", status: "completed", aggregatedOutput: "ok", exitCode: 0 } as const
  const result = (item: object) => threadItems(DIR, { ...command, ...item }, true)[0]
  expect(result({})).toMatchObject({ label: "Ran npm", result: { output: "ok", isError: false } })
  expect(result({ exitCode: null })).toMatchObject({ result: { isError: false } })
  expect(result({ exitCode: 1 })).toMatchObject({ label: "Failed npm", result: { isError: true } })
  expect(result({ status: "failed" })).toMatchObject({ label: "Failed npm", result: { isError: true } })
  expect(result({ aggregatedOutput: null })).toMatchObject({ result: { output: "" } })
  const running = threadItems(DIR, { ...command, status: "inProgress", exitCode: null }, false)[0]
  expect(running).toMatchObject({ label: "Running npm" })
  expect(running).not.toHaveProperty("result")
})

test("shows an open command as stopped when the user stopped its turn, else as failed", () => {
  const command = { type: "commandExecution", id: "e1", command: "npm run dev", status: "inProgress", aggregatedOutput: "listening", exitCode: null } as const
  expect(unfinishedItems(DIR, command, "interrupted")).toEqual([
    { type: "tool", id: "e1", name: "Bash", summary: "npm run dev", result: { output: "The tool call did not finish.", isError: true, stopped: true }, kind: "command", label: "Stopped npm" },
  ])
  expect(unfinishedItems(DIR, command, "failed")[0]).toMatchObject({ label: "Failed npm", result: { output: "The tool call did not finish.", isError: true } })
  expect(unfinishedItems(DIR, command, "failed")[0]).not.toHaveProperty("result.stopped")
})

test("shows an open web search as one that did not finish, with its turn's end deciding whether it is an error", () => {
  const search = { type: "webSearch", id: "w1", query: "bun 1.4 release" } as const
  const unfinished = (result: { output: string; isError: boolean; stopped?: boolean }) => ({ type: "tool" as const, id: "w1", name: "WebSearch", summary: "bun 1.4 release", result, kind: "web" as const, label: "Did not finish searching the web for bun 1.4 release" })
  expect(unfinishedItems(DIR, search, "completed")).toEqual([unfinished({ output: "The search did not finish.", isError: false })])
  expect(unfinishedItems(DIR, search, "failed")).toEqual([unfinished({ output: "The search did not finish.", isError: true })])
  expect(unfinishedItems(DIR, search, "interrupted")).toEqual([unfinished({ output: "The search did not finish.", isError: true, stopped: true })])
})

test("shows an open compaction as stopped, or failed when the turn failed", () => {
  const compaction = { type: "contextCompaction", id: "c1" } as const
  expect(unfinishedItems(DIR, compaction, "completed")).toEqual([{ type: "compaction", id: "c1", status: "stopped" }])
  expect(unfinishedItems(DIR, compaction, "interrupted")).toEqual([{ type: "compaction", id: "c1", status: "stopped" }])
  expect(unfinishedItems(DIR, compaction, "failed")).toEqual([{ type: "compaction", id: "c1", status: "failed" }])
  expect(mayStayOpen(compaction)).toBe(true)
  expect(mayStayOpen({ type: "webSearch", id: "w1", query: "bun" })).toBe(true)
  expect(mayStayOpen({ type: "agentMessage", id: "a1", text: "" })).toBe(false)
})

test("treats all in-progress tools that may stay open as settleable unfinished items", () => {
  const fileChange = { type: "fileChange", id: "fc1", status: "inProgress", changes: [{ path: "/p/a.ts", kind: { type: "update", move_path: null }, diff: "" }] } as const
  const mcp = { type: "mcpToolCall", id: "m1", server: "github", tool: "search", status: "inProgress", arguments: {}, result: null, error: null } as const
  const img = { type: "imageGeneration", id: "ig1", status: "generating", revisedPrompt: "Fox", failure: null } as const
  const spawn = { type: "collabAgentToolCall", id: "ca1", tool: "spawnAgent", status: "inProgress", senderThreadId: "t", receiverThreadIds: [], prompt: "Check" } as const
  const wait = { type: "collabAgentToolCall", id: "ca2", tool: "wait", status: "inProgress", senderThreadId: "t", receiverThreadIds: [], prompt: null } as const

  for (const open of [fileChange, mcp, img, spawn]) expect(mayStayOpen(open)).toBe(true)
  expect(mayStayOpen(wait)).toBe(false)
  expect(mayStayOpen({ type: "commandExecution", id: "c1", command: "ls", status: "inProgress", aggregatedOutput: null, exitCode: null, processId: null })).toBe(false)

  expect(unfinishedItems(DIR, fileChange, "interrupted")[0]).toMatchObject({ result: { output: "The tool call did not finish.", isError: true, stopped: true } })
  expect(unfinishedItems(DIR, mcp, "failed")[0]).toMatchObject({ result: { output: "The tool call did not finish.", isError: true } })
  expect(unfinishedItems(DIR, mcp, "failed")[0]).not.toHaveProperty("result.stopped")
  expect(unfinishedItems(DIR, img, "interrupted")[0]).toMatchObject({ result: { output: "The tool call did not finish.", isError: true, stopped: true } })
  expect(unfinishedItems(DIR, spawn, "failed")[0]).toMatchObject({ result: { output: "The tool call did not finish.", isError: true } })
})
