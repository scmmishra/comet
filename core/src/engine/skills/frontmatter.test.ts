import { expect, test } from "bun:test"
import { skillDescription } from "./frontmatter"

test("reads a skill's description from quoted, folded and literal frontmatter", () => {
  expect(skillDescription('---\nname: "deploy-app"\nargument-hint: [env|prod]\ndescription: >\n  Deploy the app\n  to the cloud.\n---\n# Steps')).toBe("Deploy the app to the cloud.")
  expect(skillDescription("\uFEFF---\ndescription: |\n  Line 1\n  Line 2\n---\nBody")).toBe("Line 1\nLine 2")
  expect(skillDescription("---\ndescription: 'It''s quoted'\n---\n")).toBe("It's quoted")
})

test("gives no description for a file without closed frontmatter", () => {
  expect(skillDescription("Plain instructions only")).toBe("")
  expect(skillDescription("---\ndescription: never closed")).toBe("")
  expect(skillDescription("---\nname: x\n---\nBody")).toBe("")
})
