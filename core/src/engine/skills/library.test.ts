import { expect, test } from "bun:test"
import type { CoreMessage } from "@comet/protocol"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { addSkills, linkSkill, listSkills, removeSkills, splitSkill, updateSkills, type SkillsCli } from "./library"
import { skillManager } from "./manage"

function recording(output = "[]") {
  const calls: (readonly string[])[] = []
  const cli: SkillsCli = async (args) => {
    calls.push(args)
    return output
  }
  return { calls, cli }
}

test("lists global skills for Comet's agents, with each description read from its SKILL.md", async () => {
  const home = tempFolder("skills-home")
  const animate = join(home, "animate")
  mkdirSync(animate)
  writeFileSync(join(animate, "SKILL.md"), "---\nname: animate\ndescription: Build an animation.\n---\nBody")
  const listed = [
    { name: "animate", path: animate, agents: ["Claude Code", "Codex", "Amp"], source: "emilkowalski/skills" },
    { name: "clove", path: join(home, "clove"), agents: ["Claude Code"], source: null },
  ]
  const { calls, cli } = recording(JSON.stringify(listed))

  expect(await listSkills(cli)).toEqual([
    { name: "animate", description: "Build an animation.", source: "emilkowalski/skills", path: animate, agents: ["claude", "codex"] },
    { name: "clove", description: "", path: join(home, "clove"), agents: ["claude"] },
  ])
  expect(calls).toEqual([["ls", "-g", "--json", "-a", "claude-code", "codex", "antigravity"]])
})

test("installs globally for every agent, and passes a skill named after @ as --skill", async () => {
  const { calls, cli } = recording()
  expect(await addSkills(" emilkowalski/skills@animate ", cli)).toBe("Installed animate from emilkowalski/skills.")
  expect(await addSkills("git@github.com:acme/skills.git", cli)).toBe("Installed the skills in git@github.com:acme/skills.git.")
  expect(calls).toEqual([
    ["add", "emilkowalski/skills", "-g", "-y", "-a", "claude-code", "codex", "antigravity", "--skill", "animate"],
    ["add", "git@github.com:acme/skills.git", "-g", "-y", "-a", "claude-code", "codex", "antigravity"],
  ])
})

test("splits a skill off a source only after the repo's path", () => {
  expect(splitSkill("owner/repo@one")).toEqual({ from: "owner/repo", skill: "one" })
  expect(splitSkill("https://github.com/owner/repo")).toEqual({ from: "https://github.com/owner/repo" })
  expect(splitSkill("git@github.com:owner/repo.git")).toEqual({ from: "git@github.com:owner/repo.git" })
  expect(splitSkill("owner/repo@")).toEqual({ from: "owner/repo@" })
  expect(splitSkill("notion")).toEqual({ from: "notion" })
  expect(splitSkill("owner/repo#main@one")).toEqual({ from: "owner/repo#main", skill: "one" })
  expect(splitSkill("git@github.com:owner/repo.git@one")).toEqual({ from: "git@github.com:owner/repo.git", skill: "one" })
  expect(splitSkill("ssh://git@github.com/owner/repo.git@one")).toEqual({ from: "ssh://git@github.com/owner/repo.git", skill: "one" })
  for (const whole of ["ssh://git@github.com/owner/repo.git", "https://user@git.example.com/owner/repo", "git@host:repo.git", "/Users/maya/work@home/skills", "./skills@work/", "../@work"]) expect(splitSkill(whole)).toEqual({ from: whole })
})

test("adds an installed skill to one more agent from its source", async () => {
  const { calls, cli } = recording()
  expect(await linkSkill("animate", "emilkowalski/skills", "antigravity", cli)).toBe("Antigravity loads animate now.")
  expect(calls).toEqual([["add", "emilkowalski/skills", "-g", "-y", "-a", "antigravity", "--skill", "animate"]])
})

test("removes skills from every agent, and updates one source or all", async () => {
  const { calls, cli } = recording()
  expect(await removeSkills(["animate"], cli)).toBe("Removed animate.")
  expect(await removeSkills(["pdf", "docx"], cli)).toBe("Removed 2 skills.")
  await updateSkills("emilkowalski/skills", cli)
  await updateSkills(undefined, cli)
  expect(calls).toEqual([
    ["remove", "animate", "-g", "-y"],
    ["remove", "pdf", "docx", "-g", "-y"],
    ["update", "-g", "-y", "--source", "emilkowalski/skills"],
    ["update", "-g", "-y"],
  ])
})

test("the manager says what a change did, tells the asker why one failed, drops the agents' cached lists, then lists the skills again", async () => {
  const sent: CoreMessage[] = []
  let failing = false
  const cli: SkillsCli = async (args) => {
    if (failing) throw new Error("no network")
    return args[0] === "ls" ? "[]" : ""
  }
  let changes = 0
  const manager = skillManager((message) => sent.push(message), () => changes++, cli)
  const replied: CoreMessage[] = [], reply = (message: CoreMessage) => replied.push(message)

  await manager.remove(["animate"], reply)
  failing = true
  await manager.add("owner/repo", reply)

  expect(sent).toEqual([
    { type: "notice", message: "Removed animate." },
    { type: "skills", skills: [] },
    { type: "skills", skills: [], problem: "no network" },
  ])
  expect(replied).toEqual([{ type: "error", message: "Comet could not install owner/repo", detail: "no network" }])
  expect(changes).toBe(2)
})
