import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { linkUserConfig } from "./user-config"

const isLink = (path: string) => existsSync(path) && lstatSync(path).isSymbolicLink()

test("links the user's global rules, skills and MCP servers into Comet's Gemini folder", () => {
  const root = tempFolder("antigravity-user-config")
  const user = join(root, "user")
  const home = join(root, "home")
  mkdirSync(join(user, "config", "skills"), { recursive: true })
  mkdirSync(join(user, "antigravity-cli", "skills"), { recursive: true })
  writeFileSync(join(user, "AGENTS.md"), "rules")
  writeFileSync(join(user, "config", "mcp_config.json"), '{"mcpServers":{}}')
  // The CLI wrote an empty MCP config in Comet's folder, which the link replaces.
  mkdirSync(join(home, "config"), { recursive: true })
  writeFileSync(join(home, "config", "mcp_config.json"), "")

  linkUserConfig(user, home)
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("rules")
  expect(readlinkSync(join(home, "config", "mcp_config.json"))).toBe(join(user, "config", "mcp_config.json"))
  expect(readlinkSync(join(home, "config", "skills"))).toBe(join(user, "config", "skills"))
  expect(readlinkSync(join(home, "antigravity-acp", "skills"))).toBe(join(user, "antigravity-cli", "skills"))
  // What the user does not have is not linked.
  expect(existsSync(join(home, "GEMINI.md"))).toBe(false)

  // A second launch keeps the links, and drops the one whose target is gone.
  rmSync(join(user, "AGENTS.md"))
  linkUserConfig(user, home)
  expect(isLink(join(home, "AGENTS.md"))).toBe(false)
  expect(isLink(join(home, "config", "mcp_config.json"))).toBe(true)
})

test("keeps a file of Comet's own that has content in a link's place", () => {
  const root = tempFolder("antigravity-user-config")
  const user = join(root, "user")
  const home = join(root, "home")
  mkdirSync(join(user, "config"), { recursive: true })
  mkdirSync(join(home, "config"), { recursive: true })
  writeFileSync(join(user, "config", "mcp_config.json"), '{"mcpServers":{"a":{}}}')
  writeFileSync(join(home, "config", "mcp_config.json"), '{"mcpServers":{"b":{}}}')
  linkUserConfig(user, home)
  expect(isLink(join(home, "config", "mcp_config.json"))).toBe(false)
  expect(readFileSync(join(home, "config", "mcp_config.json"), "utf8")).toBe('{"mcpServers":{"b":{}}}')
})
