import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { mcpOptions } from "./probe"
import { tempFolder } from "../../test-support"

test("keeps MCP servers out of a probe with strict MCP config, unless an administrator manages them", () => {
  const dir = tempFolder("claude-managed-mcp")
  const managed = join(dir, "managed-mcp.json")
  expect(mcpOptions({}, managed)).toEqual({ mcpServers: {}, strictMcpConfig: true })
  // Claude Code refuses --strict-mcp-config when the managed file exists.
  writeFileSync(managed, "{}")
  expect(mcpOptions({}, managed)).toEqual({ mcpServers: {} })
  expect(mcpOptions({ loadMcp: true }, managed)).toEqual({})
})
