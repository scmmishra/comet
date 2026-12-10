import { expect, test } from "bun:test"
import type { Skill } from "@comet/protocol"
import { CommandLists } from "./command-lists"
import type { Driver } from "./driver"

const REVIEW: Skill = { name: "review", description: "", ownProject: false, group: "User" }

function driver(answers: (Skill[] | null)[]) {
  let reads = 0
  const agent = { id: "claude", commands: async () => answers[reads++] ?? null } as unknown as Driver
  return { agent, reads: () => reads }
}

test("reads an agent's list once while it is fresh, again after a forget, and again after a failed read", async () => {
  const lists = new CommandLists()
  const { agent, reads } = driver([null, [REVIEW], [REVIEW]])
  expect(await lists.of(agent, "/code")).toBeNull()
  expect(await lists.of(agent, "/code")).toEqual([REVIEW])
  expect(await lists.of(agent, "/code")).toEqual([REVIEW])
  expect(reads()).toBe(2)
  lists.forget()
  await lists.of(agent, "/code")
  expect(reads()).toBe(3)
})

test("lists nothing for an agent with no commands", async () => {
  expect(await new CommandLists().of({ id: "codex" } as unknown as Driver, "/code")).toEqual([])
})
