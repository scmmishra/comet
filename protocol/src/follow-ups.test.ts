import { expect, test } from "bun:test"
import { followUpFor, isCompactCommand } from "."

test("a slash command sent while the agent works waits in the queue, and other messages follow the choice", () => {
  expect(followUpFor("/rename Contact Import Review", "steer")).toBe("queue")
  expect(followUpFor("  /compact", "steer")).toBe("queue")
  expect(followUpFor("/compact\nkeep the plan", "steer")).toBe("queue")
  expect(followUpFor("/", "steer")).toBe("queue")
  expect(followUpFor("/tmp/notes.txt says why", "steer")).toBe("steer")
  expect(followUpFor("  /usr/bin/", "steer")).toBe("steer")
  expect(followUpFor("Check the import too", "steer")).toBe("steer")
  expect(followUpFor("Check the import too", "queue")).toBe("queue")
})

test("identifies /compact commands with optional arguments or exact-only matching", () => {
  expect(isCompactCommand("/compact")).toBe(true)
  expect(isCompactCommand("  /Compact  ")).toBe(true)
  expect(isCompactCommand("/compact keep the plan")).toBe(true)
  expect(isCompactCommand("/compact\nkeep the plan")).toBe(true)
  expect(isCompactCommand("/compactor docs")).toBe(false)
  expect(isCompactCommand("please /compact")).toBe(false)
  expect(isCompactCommand("/compact/extra")).toBe(false)

  expect(isCompactCommand("/compact", true)).toBe(true)
  expect(isCompactCommand(" /Compact ", true)).toBe(true)
  expect(isCompactCommand("/compact keep the plan", true)).toBe(false)
  expect(isCompactCommand("/compactor", true)).toBe(false)
})
