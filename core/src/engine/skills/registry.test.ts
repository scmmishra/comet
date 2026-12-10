import { afterEach, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { parseSkillFile, SkillsRegistry } from "./registry"

useTempHome()

let activeRegistry: SkillsRegistry | undefined
afterEach(() => {
  activeRegistry?.close()
  activeRegistry = undefined
})

function writeSkill(base: string, folder: string, content: string) {
  const dir = join(base, folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), content)
  return dir
}

test("parses frontmatter quotes, block scalars, unquoted hints, and fallback names", () => {
  expect(
    parseSkillFile(
      [
        "---",
        'name: "deploy-app"',
        "argument-hint: [env|prod]",
        "description: >",
        "  Deploy the app",
        "  to the cloud.",
        "---",
        "# Steps",
        "Run deploy.",
      ].join("\n"),
      "ignored",
    ),
  ).toEqual({
    name: "deploy-app",
    description: "Deploy the app to the cloud.",
    argumentHint: "[env|prod]",
    body: "# Steps\nRun deploy.",
  })

  expect(parseSkillFile("---\ndescription: |\n  Line 1\n  Line 2\n---\nBody here", "folder-fallback")).toEqual({
    name: "folder-fallback",
    description: "Line 1\nLine 2",
    body: "Body here",
  })

  expect(parseSkillFile("Plain instructions only", "plain-skill")).toEqual({
    name: "plain-skill",
    description: "",
    body: "Plain instructions only",
  })
})

test("scans project/user skills with project precedence, symlink safety, listByAgent builtins, catalog, and invalidation", async () => {
  const userDir = tempFolder("user-skills")
  const project = tempFolder("project-skills")

  writeSkill(join(process.env.COMET_HOME!, "skills"), "shared", "---\nname: shared\ndescription: User version\n---\nuser body")
  writeSkill(userDir, "alpha", "---\nname: alpha\ndescription: Alpha helper\n---\nalpha body")
  writeSkill(join(project, ".comet", "skills"), "shared", "---\nname: shared\ndescription: Project version\n---\nproject body")

  // Linked skill directory plus a deliberate symlink cycle that must terminate cleanly.
  const externalSkill = tempFolder("linked-skill")
  writeFileSync(join(externalSkill, "SKILL.md"), "---\nname: linked\ndescription: Linked tool\n---\nlinked body")
  symlinkSync(externalSkill, join(project, ".comet", "skills", "linked"))
  symlinkSync(join(project, ".comet", "skills"), join(externalSkill, "loop"))

  const registry = (activeRegistry = new SkillsRegistry({ discoverLegacy: false, extraUserDirs: [userDir], cacheTtlMs: 60_000 }))
  const skills = await registry.list(project)
  expect(skills.map((s) => [s.name, s.group, s.ownProject, s.description])).toEqual([
    ["linked", "Project", true, "Linked tool"],
    ["shared", "Project", true, "Project version"],
    ["alpha", "User", false, "Alpha helper"],
  ])

  const found = await registry.find(project, "SHARED")
  expect(found?.body).toBe("project body")
  expect(found?.dir).toBe(join(project, ".comet", "skills", "shared"))

  const claudeBuiltins = [
    { name: "compact", description: "Compact", builtin: true, ownProject: false, group: "Claude Code" },
    { name: "rename", description: "Rename", builtin: true, ownProject: false, group: "Claude Code" },
  ]
  const codexBuiltins = [{ name: "compact", description: "Compact", builtin: true, ownProject: false, group: "Codex" }]
  const byAgent = await registry.listByAgent(project, ["claude", "codex", "antigravity"], { claude: claudeBuiltins, codex: codexBuiltins })
  expect(byAgent.claude?.slice(0, 2).map((s) => [s.name, s.builtin])).toEqual([
    ["compact", true],
    ["rename", true],
  ])
  expect(byAgent.codex?.map((s) => [s.name, s.builtin])).toEqual([
    ["compact", true],
    ["linked", undefined],
    ["shared", undefined],
    ["alpha", undefined],
  ])
  // Agents omitted from builtins receive only scanned skills.
  expect(byAgent.antigravity?.map((s) => s.name)).toEqual(["linked", "shared", "alpha"])
  expect((await registry.listByAgent(project, ["claude"])).claude?.map((s) => s.name)).toEqual(["linked", "shared", "alpha"])

  const cat = await registry.catalog(project)
  expect(cat).toContain("<available_skills>")
  expect(cat).toContain("- shared: Project version")
  expect(registry.cachedCatalog(project)).toBe(cat)

  // Adding a skill is hidden until invalidated.
  writeSkill(join(project, ".comet", "skills"), "added", "---\nname: added\ndescription: Newly added\n---\nnew")
  expect((await registry.list(project)).some((s) => s.name === "added")).toBe(false)
  registry.invalidate(project)
  expect((await registry.list(project)).some((s) => s.name === "added")).toBe(true)
})
