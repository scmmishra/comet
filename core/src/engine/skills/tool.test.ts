import { afterEach, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { SkillsRegistry } from "./registry"
import { LOAD_SKILL, skillTools } from "./tool"

useTempHome()

let registry: SkillsRegistry | undefined
afterEach(() => {
  registry?.close()
  registry = undefined
})

test("loads skill content on demand and reports clean error for missing skill", async () => {
  expect(LOAD_SKILL.label(LOAD_SKILL.summary({ name: "pdf" }), false)).toBe("Loading skill pdf")
  expect(LOAD_SKILL.label(LOAD_SKILL.summary({ name: "pdf" }), true)).toBe("Loaded skill pdf")

  const project = tempFolder("skill-tool")
  const dir = join(project, ".comet", "skills", "pdf")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), "---\nname: pdf\ndescription: Read PDFs\n---\nUse pdftotext.")

  registry = new SkillsRegistry({ discoverLegacy: false })
  const cat = await registry.catalog(project)
  const group = skillTools(registry, project, cat)
  expect(group.instructions).toContain("<available_skills>")
  expect(group.instructions).toContain("- pdf: Read PDFs")

  const signal = new AbortController().signal
  expect(await group.call("load_skill", { name: "pdf" }, signal)).toEqual({
    text: `# Skill: pdf\nDirectory: ${dir}\n\nUse pdftotext.`,
  })

  expect(await group.call("load_skill", { name: "missing" }, signal)).toEqual({
    text: 'No skill named "missing" was found. Available skills: pdf.',
    isError: true,
  })

  const emptyGroup = skillTools(registry, tempFolder("no-skills"), "")
  expect(emptyGroup.instructions).not.toContain("<available_skills>")
})
