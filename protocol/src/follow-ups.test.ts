import { expect, test } from "bun:test"
import { followUpFor } from "."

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
