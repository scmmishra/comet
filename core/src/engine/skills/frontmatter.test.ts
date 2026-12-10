import { expect, test } from "bun:test"
import { parseSkillFile } from "./frontmatter"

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
