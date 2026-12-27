import { expect, test } from "bun:test"
import { testToolPresenter } from "../../test-support"
import { allowsCometTool, antigravityTools, cometCall, UpdateMapper } from "./tools"

test("reads a command and its output from Antigravity's own field names", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools)
  mapper.map({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Running run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "bun test", Cwd: "/repo" } }, 1)
  const [done] = mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { combined_output: "3 pass\n", exit_code: 0 } }, 2)
  expect(done).toEqual({ kind: "item", item: { type: "tool", id: "t1", name: "Bash", summary: "bun test", result: { output: "3 pass", isError: false }, kind: "command", label: "Ran bun" } })

  expect(antigravityTools.command({ toolCallId: "t2", rawInput: { command_line: "ls" } })).toBe("ls")
  expect(antigravityTools.command({ toolCallId: "t3", rawOutput: { commandLine: "pwd" } })).toBe("pwd")
  expect(antigravityTools.output({ toolCallId: "t4", content: [{ type: "content", content: { type: "text", text: "plain" } }] })).toBe("plain")
})

test("shows a command that exited non-zero as failed, though agy reports it completed", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools)
  const run = (toolCallId: string, update: object) => {
    mapper.map({ sessionUpdate: "tool_call", toolCallId, kind: "execute", status: "in_progress", rawInput: { CommandLine: "cargo build" } }, 1)
    const [done] = mapper.map({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...update }, 2)
    return done?.kind === "item" && done.item.type === "tool" ? [done.item.label, done.item.result?.isError] : undefined
  }
  const text = (code: number) => ({ content: [{ type: "content", content: { type: "text", text: `Created At: 2026-12-06T11:24:12+05:30\nCommand exited with code ${code}.\n\nCommand output:\nerror` } }] })
  expect(run("t1", text(101))).toEqual(["Failed cargo", true])
  expect(run("t2", text(0))).toEqual(["Ran cargo", false])
  expect(run("t3", { rawOutput: { combined_output: "error", exit_code: 2 } })).toEqual(["Failed cargo", true])
  expect(run("t4", { rawOutput: { combinedOutput: "ok" } })).toEqual(["Ran cargo", false])
})

test("names agy's update_steps call as Claude's plan updates are named, through the update that names it only by id", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools)
  const steps = [{ title: "Create a.txt", status: "in_progress" }]
  const [started] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "u1", title: "Run update_steps", kind: "other", status: "in_progress", rawInput: { steps } }, 1)
  expect(started).toMatchObject({ item: { kind: "other", label: "Updated the plan" } })
  const [done] = mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "u1", status: "completed" }, 2)
  expect(done).toMatchObject({ item: { label: "Updated the plan", result: { isError: false } } })
  const [command] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "u2", title: "Run update_steps", kind: "execute", rawInput: { CommandLine: "ls" } }, 3)
  expect(command).toMatchObject({ item: { kind: "command", label: "Running ls" } })
  expect(antigravityTools.updatesPlan?.({ toolCallId: "u3", title: "Run view_file", kind: "other" })).toBe(false)
  expect(antigravityTools.updatesPlan?.({ toolCallId: "u4", kind: "other" })).toBe(false)
})

const TOOLS = { name: "comet", autoApprovedTools: ["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe"] }
const proxied = (ServerName: unknown, ToolName: unknown, Arguments?: unknown, title = `MCP Tool ${String(ToolName).replaceAll('"', "")}`) => ({ toolCallId: "p1", title, kind: "execute" as const, rawInput: { ServerName, ToolName, Arguments } })

test("outside Auto, allows only built-in/read-only Comet tools, never mcp_call or shell commands", () => {
  expect(allowsCometTool({ toolCallId: "c1", title: "Run mcp_comet_delegate ", kind: "other", rawInput: { agent: "codex" } }, TOOLS, "default")).toBe(true)
  expect(allowsCometTool({ toolCallId: "c2", title: "Run mcp_comet_show?" }, TOOLS, "default")).toBe(true)
  expect(allowsCometTool({ toolCallId: "c2b", title: "Run mcp_comet_mcp_search" }, TOOLS, "acceptEdits")).toBe(true)
  expect(allowsCometTool(proxied("comet", "mcp_search"), TOOLS, "default")).toBe(true)
  expect(allowsCometTool(proxied('"comet"', '"delegate"'), TOOLS, "default")).toBe(true)
  const refused = [
    { toolCallId: "c2d", title: "Run mcp_comet_mcp_call", kind: "other" as const },
    { toolCallId: "c2e", title: "Run mcp_comet_mcp_read_resource", kind: "other" as const },
    proxied("comet", "mcp_call"),
  ]
  expect(refused.map((call) => allowsCometTool(call, TOOLS, "acceptEdits"))).toEqual(refused.map(() => false))
})

test("in Auto, allows every Comet tool and nothing else", () => {
  expect(allowsCometTool({ toolCallId: "a1", title: "Run mcp_comet_mcp_call", kind: "other" }, TOOLS, "auto")).toBe(true)
  expect(allowsCometTool(proxied("comet", "mcp_call", { server: "Linear", tool: "save_issue" }), TOOLS, "auto")).toBe(true)
  const refused = [
    { toolCallId: "c3", title: "Run mcp_comet_delegate", kind: "execute" as const },
    { toolCallId: "c4", title: "Run mcp_comet_delegate", rawInput: { CommandLine: "mcp_comet_delegate" } },
    { toolCallId: "c5", title: "Run mcp_github_search" },
    { toolCallId: "c6", kind: "other" as const },
    proxied("github", "search"),
    proxied('"github"', "search"),
    proxied("comet", "show", {}, "MCP Tool delegate"),
    proxied("comet", "show", {}, "Running run_command"),
    proxied("comet", "show", {}, "Run mcp_github_create_issue"),
    { ...proxied("comet", "show"), rawInput: { ServerName: "comet", ToolName: "show", CommandLine: "rm -rf ~" } },
  ]
  expect(refused.map((call) => allowsCometTool(call, TOOLS, "auto"))).toEqual(refused.map(() => false))
})

test("reads the tool and its arguments from agy's call_mcp_tool", () => {
  expect(cometCall(proxied("comet", "mcp_call", '{"server":"Exa","tool":"web_search_exa"}'), "comet")).toEqual({ tool: "mcp_call", input: { server: "Exa", tool: "web_search_exa" } })
  expect(cometCall(proxied('"comet"', '"show"', { kind: "table" }), "comet")).toEqual({ tool: "show", input: { kind: "table" } })
  expect(cometCall(proxied("comet", "bad name"), "comet")).toBeUndefined()
  expect(cometCall(proxied("other", "show"), "comet")).toBeUndefined()
})

test("renders Comet tool calls through CometToolPresenter when provided", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools, testToolPresenter)
  const [delegate] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "d1", title: "Run mcp_comet_delegate", kind: "other", status: "in_progress", rawInput: { agent: "codex", task: "Check bugs" } }, 1)
  expect(delegate).toMatchObject({ kind: "item", item: { type: "tool", name: "comet.delegate", label: "Handing a task to codex: Check bugs" } })
  const [proxiedDelegate] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "d2", title: "MCP Tool delegate", kind: "execute", status: "in_progress", rawInput: { ServerName: "comet", ToolName: "delegate", Arguments: '{"agent":"codex","task":"Check bugs"}' } }, 2)
  expect(proxiedDelegate).toMatchObject({ kind: "item", item: { type: "tool", name: "comet.delegate", label: "Handing a task to codex: Check bugs" } })
})

test("a call that opens Review says what it opens, however agy names the call", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools, testToolPresenter), opened = { kind: "review", scope: "turn", path: "a.ts" }
  const [own] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "d1", title: "Run mcp_comet_open_diff", kind: "other", status: "completed", rawInput: { scope: "turn", path: "a.ts" } }, 1)
  expect(own).toMatchObject({ item: { name: "comet.open_diff", opened } })
  const [proxiedCall] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "d2", title: "MCP Tool open_diff", kind: "execute", status: "completed", rawInput: { ServerName: "comet", ToolName: "open_diff", Arguments: '{"scope":"turn","path":"a.ts"}' } }, 2)
  expect(proxiedCall).toMatchObject({ item: { name: "comet.open_diff", opened } })
})
