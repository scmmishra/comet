import { expect, test } from "bun:test"
import { cometToolPresenter } from "../../engine/comet-items"
import { UpdateMapper } from "./updates"
import { antigravityTools, isCometTool } from "./normalize"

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
  // agy 1.5 writes the exit code only in its text output, after the command's timestamps.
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
  // A command whose title looks like it still reads as a command.
  const [command] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "u2", title: "Run update_steps", kind: "execute", rawInput: { CommandLine: "ls" } }, 3)
  expect(command).toMatchObject({ item: { kind: "command", label: "Running ls" } })
  // Only that title is a plan update.
  expect(antigravityTools.updatesPlan?.({ toolCallId: "u3", title: "Run view_file", kind: "other" })).toBe(false)
  expect(antigravityTools.updatesPlan?.({ toolCallId: "u4", kind: "other" })).toBe(false)
})

test("auto-approves only built-in/read-only Comet tools by title, never mcp_call or shell commands", () => {
  const autoApproved = new Set(["list_agents", "delegate", "show", "move_to_worktree", "open_file", "open_diff", "mcp_search", "mcp_describe", "load_skill"])
  expect(isCometTool({ toolCallId: "c1", title: "Run mcp_comet_delegate ", kind: "other", rawInput: { agent: "codex" } }, "comet", autoApproved)).toBe(true)
  expect(isCometTool({ toolCallId: "c2", title: "Run mcp_comet_show?" }, "comet", autoApproved)).toBe(true)
  expect(isCometTool({ toolCallId: "c2b", title: "Run mcp_comet_mcp_search" }, "comet", autoApproved)).toBe(true)
  expect(isCometTool({ toolCallId: "c2c", title: "Run mcp_comet_load_skill" }, "comet", autoApproved)).toBe(true)
  const refused = [
    { toolCallId: "c2d", title: "Run mcp_comet_mcp_call", kind: "other" as const },
    { toolCallId: "c2e", title: "Run mcp_comet_mcp_read_resource", kind: "other" as const },
    { toolCallId: "c3", title: "Run mcp_comet_delegate", kind: "execute" as const },
    { toolCallId: "c4", title: "Run mcp_comet_delegate", rawInput: { CommandLine: "mcp_comet_delegate" } },
    { toolCallId: "c5", title: "Run mcp_github_search" },
    { toolCallId: "c6", kind: "other" as const },
  ]
  expect(refused.map((call) => isCometTool(call, "comet", autoApproved))).toEqual(refused.map(() => false))
})

test("renders Comet tool calls through CometToolPresenter when provided", () => {
  const mapper = new UpdateMapper("/repo", antigravityTools, cometToolPresenter)
  const [delegate] = mapper.map({ sessionUpdate: "tool_call", toolCallId: "d1", title: "Run mcp_comet_delegate", kind: "other", status: "in_progress", rawInput: { agent: "codex", task: "Check bugs" } }, 1)
  expect(delegate).toMatchObject({ kind: "item", item: { type: "tool", name: "comet.delegate", label: "Handing a task to codex: Check bugs" } })
})
