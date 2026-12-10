import { expect, test } from "bun:test"
import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk"
import { skillsFrom } from "./skills"

const command = (name: string, description: string, builtin = false) => ({ name, description, argumentHint: "", ...(builtin ? { builtin } : {}) }) as SlashCommand

test("moves the source out of the description, and groups Claude Code's own commands first, then skills in order", () => {
  const skills = skillsFrom([
    command("deploy", "Deploys the app."),
    command("figma:figma-use", "(figma) Load before every use_figma call."),
    command("pdf", "Use this skill for PDFs. (claude.ai sync)"),
    command("review", "Reviews a branch. (project)"),
    command("council", "Says council. (user)"),
    command("help", "Shows help.", true),
  ])
  expect(skills).toEqual([
    { name: "help", description: "Shows help.", builtin: true, ownProject: false, group: "Claude Code" },
    { name: "council", description: "Says council.", ownProject: false, group: "User" },
    { name: "pdf", description: "Use this skill for PDFs.", ownProject: false, group: "claude.ai" },
    { name: "figma:figma-use", description: "Load before every use_figma call.", ownProject: false, group: "Plugin: figma" },
    { name: "review", description: "Reviews a branch.", ownProject: true, group: "project" },
    { name: "deploy", description: "Deploys the app.", ownProject: false, group: "Other" },
  ])
})

test("keeps a command's argument hint, and lists plugins before other sources whatever their names", () => {
  const skills = skillsFrom([
    { ...command("audit", "Audits the repo. (managed)"), argumentHint: "<path>" },
    command("figma:figma-use", "(figma) Load before every use_figma call."),
  ])
  expect(skills).toEqual([
    { name: "figma:figma-use", description: "Load before every use_figma call.", ownProject: false, group: "Plugin: figma" },
    { name: "audit", description: "Audits the repo.", argumentHint: "<path>", ownProject: false, group: "managed" },
  ])
})

test("drops an argument hint that is not text, which an older Claude Code sends for a plugin's unquoted YAML list", () => {
  const listed = { ...command("audit", "Audits the repo. (user)"), argumentHint: ["fast", "full"] } as unknown as SlashCommand
  expect(skillsFrom([listed])).toEqual([{ name: "audit", description: "Audits the repo.", ownProject: false, group: "User" }])
})
