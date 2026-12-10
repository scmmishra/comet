import { expect, test } from "bun:test"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { CommandCache } from "./commands"

test("lists the commands a session offered in a folder, else the last any session offered, also after a restart", () => {
  const path = join(tempFolder("antigravity-commands"), "commands.json")
  const cache = new CommandCache(() => path)
  expect(cache.of("/a")).toEqual([])

  cache.learn("/a", [
    { name: "goal", description: " Set a goal ", input: { hint: "<goal>" } },
    { name: "goal", description: "Again" },
    { name: " ", description: "Nameless" },
    { name: "compact", description: "", input: null },
  ])
  const listed = [
    { name: "goal", description: "Set a goal", argumentHint: "<goal>", builtin: true, ownProject: false, group: "Antigravity" },
    { name: "compact", description: "", builtin: true, ownProject: false, group: "Antigravity" },
  ]
  expect(cache.of("/a")).toEqual(listed)
  cache.learn("/b", [{ name: "clear", description: "Clear" }])
  expect(cache.of("/a")).toEqual(listed)
  // A folder no session ran in gets the last list, which a new cache reads back.
  expect(new CommandCache(() => path).of("/c")).toEqual([{ name: "clear", description: "Clear", builtin: true, ownProject: false, group: "Antigravity" }])
})
