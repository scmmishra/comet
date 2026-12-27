import { expect, test } from "bun:test"
import { skillFrontmatter } from "./frontmatter"

test("reads a skill's name and description from quoted, folded and literal frontmatter", () => {
  expect(skillFrontmatter('---\nname: "deploy-app"\nargument-hint: [env|prod]\ndescription: >\n  Deploy the app\n  to the cloud.\n---\n# Steps')).toEqual({ name: "deploy-app", description: "Deploy the app to the cloud." })
  expect(skillFrontmatter("\uFEFF---\ndescription: |\n  Line 1\n  Line 2\n---\nBody").description).toBe("Line 1\nLine 2")
  expect(skillFrontmatter("---\ndescription: 'It''s quoted'\n---\n").description).toBe("It's quoted")
})

test("gives no description for a file without closed frontmatter", () => {
  expect(skillFrontmatter("Plain instructions only").description).toBeUndefined()
  expect(skillFrontmatter("---\ndescription: never closed").description).toBeUndefined()
  expect(skillFrontmatter("---\nname: x\n---\nBody").description).toBeUndefined()
})
