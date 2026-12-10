import { expect, test } from "bun:test"
import { modeId, resolvedMode } from "./models"

test("resolves supported modes without fallback and falls back unsupported modes to default", () => {
  expect(resolvedMode("auto", ["default", "accept-edits"])).toEqual({ mode: "default", id: "default", fellBack: true })
  expect(resolvedMode("acceptEdits", ["default", "accept-edits"])).toEqual({ mode: "acceptEdits", id: "accept-edits", fellBack: false })
  expect(resolvedMode("default", ["default"])).toEqual({ mode: "default", id: "default", fellBack: false })
  expect(resolvedMode("bypassPermissions", ["default", "auto"])).toEqual({ mode: "default", id: "default", fellBack: true })
  expect(resolvedMode("auto", undefined)).toEqual({ mode: "auto", id: "auto", fellBack: false })
  expect(modeId("auto", ["default"])).toBe("default")
  expect(modeId("acceptEdits", ["default", "accept-edits"])).toBe("accept-edits")
})
