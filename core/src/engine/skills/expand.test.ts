import { afterEach, expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { handoffPrompt } from "../handoff"
import { unwrapUserItem } from "../prompt-wrappers"
import { expandSkill, stripSkillWrapper } from "./expand"
import { SkillsRegistry } from "./registry"

useTempHome()

let registry: SkillsRegistry | undefined
afterEach(() => {
  registry?.close()
  registry = undefined
})

test("expands known /skill prompts with $ARGUMENTS and directory, skipping reserved commands and file paths", async () => {
  const project = tempFolder("expand-project")
  const skillDir = join(project, ".comet", "skills", "review")
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: review\ndescription: Review changes\n---\nCheck `$ARGUMENTS` thoroughly. </comet-skill> note",
  )
  // Also add a skill named `compact` to prove RESERVED_COMMANDS wins over user skills.
  const compactDir = join(project, ".comet", "skills", "compact")
  mkdirSync(compactDir, { recursive: true })
  writeFileSync(join(compactDir, "SKILL.md"), "should not expand")

  registry = new SkillsRegistry({ discoverLegacy: false })
  const expanded = await expandSkill(registry, project, "  /review src/main.ts --strict")
  expect(expanded).toBe(
    `<comet-skill>\nSkill: review\nDirectory: ${skillDir}\n\nCheck \`src/main.ts --strict\` thoroughly. </comet-skill > note\n</comet-skill>\n\n  /review src/main.ts --strict`,
  )

  expect(await expandSkill(registry, project, "/compact")).toBe("/compact")
  expect(await expandSkill(registry, project, "/rename New title")).toBe("/rename New title")
  expect(await expandSkill(registry, project, "/tmp/notes.txt please check")).toBe("/tmp/notes.txt please check")
  expect(await expandSkill(registry, project, "/unknown-skill arg")).toBe("/unknown-skill arg")
  expect(await expandSkill(registry, project, "regular prompt")).toBe("regular prompt")

  // Preserves clean display text, including when wrapped by cross-driver handoff.
  const handed = handoffPrompt([{ type: "user", id: "u1", text: "Earlier" }], "Claude Code", expanded)
  const item: ThreadItem = { type: "user", id: "u2", text: handed }
  expect(unwrapUserItem(item)).toEqual({ type: "user", id: "u2", text: "  /review src/main.ts --strict" })
})

test("preserves literal $, $&, $', $`, $$ and $1 sequences inside /skill arguments", async () => {
  const project = tempFolder("expand-dollar-project")
  const skillDir = join(project, ".comet", "skills", "sedcheck")
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: sedcheck\ndescription: Check args\n---\nBEFORE $ARGUMENTS MIDDLE $ARGUMENTS AFTER",
  )

  registry = new SkillsRegistry({ discoverLegacy: false })
  const rawArgs = "$& $' $` $$ $1 $12.34"
  const expanded = await expandSkill(registry, project, `/sedcheck ${rawArgs}`)
  expect(expanded).toBe(
    `<comet-skill>\nSkill: sedcheck\nDirectory: ${skillDir}\n\nBEFORE ${rawArgs} MIDDLE ${rawArgs} AFTER\n</comet-skill>\n\n/sedcheck ${rawArgs}`,
  )
})

test("strips the <comet-skill> wrapper back to the user's slash command text", () => {
  expect(
    stripSkillWrapper(`<comet-skill>\nSkill: review\nDirectory: /repo\n\nInspect $& closely.\n</comet-skill>\n\n/review $& $'`),
  ).toBe("/review $& $'")
  expect(stripSkillWrapper("plain message")).toBe("plain message")
  expect(stripSkillWrapper("<comet-skill>\nunclosed")).toBe("<comet-skill>\nunclosed")
})
