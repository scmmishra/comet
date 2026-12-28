import { expect, test } from "bun:test"
import { keptApprovals, permissionItem, permissionResult, questionItem, questionResult } from "./requests"

const options = (extra: object = {}) => ({ signal: new AbortController().signal, toolUseID: "req-1", requestId: "control-1", ...extra })

test("asks to approve the command itself, not Claude's description of it", () => {
  const item = permissionItem("Bash", { command: "git checkout -q next", description: "Switch to the next branch" }, options({ title: "Claude wants to run a command" }))
  expect(item).toEqual({ type: "permission", id: "permission:req-1", requestId: "req-1", tool: "Bash", kind: "command", detail: "git checkout -q next", allowSession: true })
})

test("names a file change with Claude Code's sentence, and gives its reason when the reason adds something", () => {
  const item = permissionItem("Write", { file_path: "/x/a.ts", content: "..." }, options({ title: "Claude wants to write a.ts", decisionReason: "\u001b[1mOutside the project\u001b[0m" }))
  expect(item).toMatchObject({ kind: "file-change", detail: "Claude wants to write a.ts", reason: "Outside the project" })
  expect(permissionItem("Write", {}, options({ decisionReason: "Same" }))).not.toHaveProperty("reason")
})

test("asks with Claude Code's sentence when the command is blank", () => {
  expect(permissionItem("Bash", { command: "  " }, options({ title: "Claude wants to run a command" })).detail).toBe("Claude wants to run a command")
})

test("falls back to the tool and its path, or its input cut short", () => {
  expect(permissionItem("Read", { file_path: "/x/a.ts" }, options()).detail).toBe("Read: /x/a.ts")
  expect(permissionItem("LS", { path: "/x" }, options()).detail).toBe("LS: /x")
  const long = permissionItem("mcp__x__y", { text: "a".repeat(1000) }, options())
  expect(long).toMatchObject({ kind: "permission" })
  expect(long.detail.length).toBe("mcp__x__y: ".length + 400)
  const limit = "/".repeat(400)
  expect(permissionItem("Read", { file_path: limit }, options()).detail).toBe(`Read: ${limit}`)
})

test("withholds Always allow when Claude Code says its rule would grant more than this call", () => {
  expect(permissionItem("Bash", { command: "ls" }, options({ suppressAlwaysAllowRule: true })).allowSession).toBe(false)
})

test("allows for the session with Claude Code's suggestions as session rules, else with a rule for the tool", () => {
  const input = { command: "npm test" }
  const suggestion = { type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow" as const, destination: "localSettings" as const }
  expect(permissionResult("allow-session", "Bash", input, [suggestion])).toEqual({ behavior: "allow", updatedInput: input, updatedPermissions: [{ ...suggestion, destination: "session" }] })
  expect(permissionResult("allow-session", "Bash", input, undefined)).toEqual({ behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }] })
  expect(permissionResult("allow", "Bash", input, [suggestion])).toEqual({ behavior: "allow", updatedInput: input })
})

test("a new process keeps only the session's allow rules and folders", () => {
  const approvals = [
    { type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test:*" }, { toolName: "Read" }], behavior: "allow" as const, destination: "session" as const },
    { type: "addRules" as const, rules: [{ toolName: "Write" }], behavior: "deny" as const, destination: "session" as const },
    { type: "removeRules" as const, rules: [{ toolName: "Edit" }], behavior: "allow" as const, destination: "session" as const },
    { type: "addDirectories" as const, directories: ["/x/lib"], destination: "session" as const },
    { type: "removeDirectories" as const, directories: ["/x/old"], destination: "session" as const },
  ]
  expect(keptApprovals(approvals)).toEqual({ allowedTools: ["Bash(npm test:*)", "Read"], additionalDirectories: ["/x/lib"] })
})

test("declining lets the turn go on, and cancelling stops it", () => {
  expect(permissionResult("decline", "Bash", {}, undefined)).not.toHaveProperty("interrupt")
  expect(permissionResult("cancel", "Bash", {}, undefined)).toMatchObject({ behavior: "deny", interrupt: true })
})

test("reads AskUserQuestion's questions, numbering a headerless one and leaving out empty ones", () => {
  const item = questionItem(
    {
      questions: [
        { question: " Which background? ", header: "Comet view", multiSelect: false, options: [{ label: "Top fills the window", description: "The comet's top fills it" }, { label: "Same", description: "Same" }, { label: " " }] },
        { question: "" },
        { question: "Anything else?", multiSelect: true },
      ],
    },
    "req-2",
  )
  expect(item).toEqual({
    type: "question",
    id: "question:req-2",
    requestId: "req-2",
    questions: [
      { header: "Comet view", question: "Which background?", options: [{ label: "Top fills the window", description: "The comet's top fills it" }, { label: "Same" }], multiSelect: false },
      { header: "Question 3", question: "Anything else?", options: [], multiSelect: true },
    ],
  })
})

test("leaves out malformed questions and options instead of failing", () => {
  expect(questionItem({}, "req-3").questions).toEqual([])
  const item = questionItem({ questions: [null, { question: 5 }, { question: "Which?", options: [null, { label: 3 }, { label: "A", description: 7 }] }] }, "req-3")
  expect(item.questions).toEqual([{ header: "Question 3", question: "Which?", options: [{ label: "A" }], multiSelect: false }])
})

test("answers go back as AskUserQuestion's input, and a dismissal declines it", () => {
  const input = { questions: [{ question: "Which?" }] }
  expect(questionResult(input, { "Which?": "A, B" })).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which?": "A, B" } } })
  expect(questionResult(input, undefined)).toMatchObject({ behavior: "deny" })
})

test("approves each plan on its own, so no later plan passes unasked, and into Supervised whatever the mode before", () => {
  const plan = { plan: "Fix it." }, item = permissionItem("ExitPlanMode", plan, options())
  expect(item.allowSession).toBe(false)
  const allowed = { behavior: "allow", updatedInput: plan, updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] }
  for (const answer of ["allow", "allow-session"] as const) expect(permissionResult(answer, "ExitPlanMode", plan, undefined)).toEqual(allowed as never)
  for (const answer of ["decline", "cancel"] as const) expect(permissionResult(answer, "ExitPlanMode", plan, undefined)).not.toHaveProperty("updatedPermissions")
})

test("asks to approve a plan with the plan itself, whatever its length", () => {
  const plan = `# Plan\n\n1. Read the parser\n2. ${"Fix it. ".repeat(100)}`
  expect(permissionItem("ExitPlanMode", { plan }, options({ title: "Claude wants to exit plan mode" })).detail).toBe(plan)
})

test("never offers or grants session-wide approval for multiplexed MCP tools", () => {
  const input = { server: "github", tool: "list_issues", arguments: {} }
  const suggestion = { type: "addRules" as const, rules: [{ toolName: "mcp__comet__mcp_call" }], behavior: "allow" as const, destination: "localSettings" as const }
  const callItem = permissionItem("mcp__comet__mcp_call", input, options())
  expect(callItem.allowSession).toBe(false)
  expect(callItem.detail).toBe("github/list_issues: {}")
  const resourceItem = permissionItem("mcp__comet__mcp_read_resource", { server: "docs", uri: "docs://a" }, options())
  expect(resourceItem.allowSession).toBe(false)
  expect(resourceItem.detail).toBe("docs docs://a")
  expect(permissionItem("mcp__custom__mcp_call", input, options(), "custom").allowSession).toBe(false)
  expect(permissionItem("mcp__comet__mcp_search", {}, options(), { name: "comet", autoApprovedTools: ["mcp_search"] }).allowSession).toBe(true)

  expect(permissionResult("allow-session", "mcp__comet__mcp_call", input, [suggestion])).toEqual({ behavior: "allow", updatedInput: input })
  expect(permissionResult("allow-session", "mcp__comet__mcp_read_resource", input, undefined)).toEqual({ behavior: "allow", updatedInput: input })
  expect(permissionResult("allow-session", "mcp__custom__mcp_call", input, [suggestion], "custom")).toEqual({ behavior: "allow", updatedInput: input })
})

test("blocks session-wide approval for every Comet tool that is not auto-approved, and keeps it for other tools", () => {
  const tools = { name: "comet", autoApprovedTools: ["list_agents"] }
  const input = {}
  const suggestion = { type: "addRules" as const, rules: [{ toolName: "mcp__comet__future_tool" }], behavior: "allow" as const, destination: "localSettings" as const }
  for (const tool of ["mcp__comet__future_tool", "mcp__comet__"]) {
    expect(permissionItem(tool, input, options(), tools).allowSession).toBe(false)
    expect(permissionResult("allow-session", tool, input, [suggestion], tools)).toEqual({ behavior: "allow", updatedInput: input })
  }
  expect(permissionItem("mcp__comet__list_agents", input, options(), tools).allowSession).toBe(true)
  for (const tool of ["Bash", "mcp__other__foo"]) {
    expect(permissionItem(tool, input, options(), tools).allowSession).toBe(true)
    expect(permissionResult("allow-session", tool, input, [suggestion], tools)).toEqual({ behavior: "allow", updatedInput: input, updatedPermissions: [{ ...suggestion, destination: "session" }] })
  }
})
