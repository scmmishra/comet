import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { tempFolder, useTempHome } from "../../test-support"
import { mcpConfigPath } from "./config"
import { McpGateway } from "./gateway"
import { MCP_CALL, MCP_DESCRIBE, MCP_READ_RESOURCE, MCP_SEARCH, mcpGatewayTools } from "./meta-tools"

useTempHome()

test("formats concise progressive-disclosure summaries/labels and dispatches to McpGateway", async () => {
  expect(MCP_SEARCH.label(MCP_SEARCH.summary({ query: "issue" }), false)).toBe("Searching MCP for issue")
  expect(MCP_SEARCH.label(MCP_SEARCH.summary({}), true)).toBe("Listed MCP tools")
  expect(MCP_DESCRIBE.label(MCP_DESCRIBE.summary({ server: "github", tool: "get_issue" }), true)).toBe("Described github/get_issue")
  expect(MCP_CALL.label(MCP_CALL.summary({ server: "github", tool: "get_issue" }), false)).toBe("Calling github/get_issue")
  expect(MCP_READ_RESOURCE.label(MCP_READ_RESOURCE.summary({ server: "docs", uri: "docs://intro" }), true)).toBe("Read MCP resource docs docs://intro")

  const dir = tempFolder("meta-tools")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => ({
      tools: [{ name: "lookup", description: "Look up doc.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
      resources: [{ uri: "docs://intro", name: "intro" }],
      callTool: async (name, args) => ({ text: `${name}:${String(args.q)}` }),
      readResource: async (uri) => `body:${uri}`,
      close() {},
    }),
  })

  try {
    const group = mcpGatewayTools(gateway, dir)
    expect(group.instructions).toContain("Enabled external MCP servers: docs.")
    expect(group.tools.map((t) => t.name)).toEqual(["mcp_search", "mcp_describe", "mcp_call", "mcp_read_resource"])

    const signal = new AbortController().signal
    expect((await group.call("mcp_search", {}, signal)).text).toContain("lookup")
    expect(JSON.parse((await group.call("mcp_describe", { server: "docs", tool: "lookup" }, signal)).text)).toMatchObject({
      server: "docs",
      tool: "lookup",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    })
    expect(await group.call("mcp_call", { server: "docs", tool: "lookup", arguments: { q: "auth" } }, signal)).toEqual({ text: "lookup:auth" })
    expect(await group.call("mcp_call", { server: "docs", tool: "lookup" }, signal)).toEqual({ text: "lookup:undefined" })
    expect(await group.call("mcp_read_resource", { server: "docs", uri: "docs://intro" }, signal)).toEqual({ text: "body:docs://intro" })
  } finally {
    gateway.close()
  }
})

test("rejects non-object arguments in mcp_call without invoking the upstream tool", async () => {
  const dir = tempFolder("meta-tools-bad-args")
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }))
  let calls = 0
  const gateway = new McpGateway({
    autoImport: false,
    connect: async () => ({
      tools: [{ name: "lookup", description: "Look up doc.", inputSchema: {} }],
      resources: [],
      callTool: async () => {
        calls++
        return { text: "called" }
      },
      readResource: async () => "",
      close() {},
    }),
  })

  try {
    const group = mcpGatewayTools(gateway, dir)
    const signal = new AbortController().signal
    for (const bad of ["not-an-object", 42, ["x"], null, true]) {
      await expect(group.call("mcp_call", { server: "docs", tool: "lookup", arguments: bad }, signal)).rejects.toThrow('mcp_call field "arguments" must be a JSON object.')
    }
    expect(calls).toBe(0)
  } finally {
    gateway.close()
  }
})
