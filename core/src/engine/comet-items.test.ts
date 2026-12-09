import { expect, test } from "bun:test"
import { cometToolPresenter } from "./comet-items"

test("renders show calls as visual items and formats Comet tool labels uniformly", () => {
  expect(
    cometToolPresenter.visual("v1", "show", {
      title: "Metrics",
      parts: [{ type: "actions", options: ["Continue"] }],
    }),
  ).toEqual({
    type: "visual",
    id: "v1",
    title: "Metrics",
    parts: [{ type: "actions", options: ["Continue"] }],
  })

  expect(cometToolPresenter.visual("v2", "show", { parts: [] })).toBeUndefined()
  expect(cometToolPresenter.visual("v3", "delegate", { agent: "codex" })).toBeUndefined()

  const summary = cometToolPresenter.summary("mcp_call", { server: "linear", tool: "list_issues" })
  expect(summary).toBe("linear/list_issues")
  expect(cometToolPresenter.label("mcp_call", summary!, false)).toBe("Calling linear/list_issues")
  expect(cometToolPresenter.label("load_skill", "review", true)).toBe("Loaded skill review")
})
