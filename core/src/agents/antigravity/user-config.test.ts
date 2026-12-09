import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { linkUserConfig } from "./user-config"

const isLink = (path: string) => existsSync(path) && lstatSync(path).isSymbolicLink()

test("links only global rules into Comet's Gemini folder and unlinks legacy MCP/skill symlinks", () => {
  const root = tempFolder("antigravity-user-config")
  const user = join(root, "user")
  const home = join(root, "home")
  mkdirSync(join(user, "config", "skills"), { recursive: true })
  mkdirSync(join(user, "antigravity-cli", "skills"), { recursive: true })
  writeFileSync(join(user, "AGENTS.md"), "rules")
  writeFileSync(join(user, "config", "mcp_config.json"), '{"mcpServers":{}}')

  // Simulate legacy symlinks previously created into `userGemini`.
  mkdirSync(join(home, "config"), { recursive: true })
  mkdirSync(join(home, "antigravity-acp"), { recursive: true })
  symlinkSync(join(user, "config", "mcp_config.json"), join(home, "config", "mcp_config.json"))
  symlinkSync(join(user, "config", "skills"), join(home, "config", "skills"))
  symlinkSync(join(user, "antigravity-cli", "skills"), join(home, "antigravity-acp", "skills"))

  linkUserConfig(user, home)
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("rules")
  expect(isLink(join(home, "config", "mcp_config.json"))).toBe(false)
  expect(isLink(join(home, "config", "skills"))).toBe(false)
  expect(isLink(join(home, "antigravity-acp", "skills"))).toBe(false)
  expect(existsSync(join(home, "GEMINI.md"))).toBe(false)

  // A second launch keeps rules links and drops rules links whose target is gone.
  rmSync(join(user, "AGENTS.md"))
  linkUserConfig(user, home)
  expect(isLink(join(home, "AGENTS.md"))).toBe(false)
})

test("keeps non-symlink files of Comet's own in place", () => {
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
