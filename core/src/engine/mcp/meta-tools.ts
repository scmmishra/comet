import { firstLine, isRecord, textStart, trimString } from "../../platform/text"
import type { McpGateway, McpUser } from "./gateway"
import type { CometTool, ToolGroup } from "./tool"

const str = (description: string) => ({ type: "string", description })
const schema = (properties: Record<string, unknown>, required?: readonly string[]) => ({ type: "object", properties, ...(required ? { required } : {}), additionalProperties: false })
const serverTool = (i: Record<string, unknown>) => [trimString(i.server), trimString(i.tool)].filter(Boolean).join("/")

export const MCP_SEARCH: CometTool = {
  name: "mcp_search", autoApproved: true,
  description: "Lists enabled external MCP servers and searches their tools and resources. Call this before `mcp_describe` or `mcp_call`.",
  inputSchema: schema({ query: str("Optional keywords to filter tool and resource names or descriptions."), server: str("Optional server name to inspect. Waits for a server that is still connecting.") }),
  summary: (i) => (trimString(i.query) ? textStart(firstLine(trimString(i.query)!), 60) : (trimString(i.server) ?? "")),
  label: (s, done) => (s ? `${done ? "Searched" : "Searching"} MCP for ${s}` : done ? "Listed MCP tools" : "Listing MCP tools"),
}
export const MCP_DESCRIBE: CometTool = {
  name: "mcp_describe", autoApproved: true,
  description: "Returns the full description and input schema of one tool on an enabled external MCP server.",
  inputSchema: schema({ server: str("The MCP server name from `mcp_search`."), tool: str("The tool name to inspect.") }, ["server", "tool"]),
  summary: serverTool,
  label: (s, done) => `${done ? "Described" : "Describing"} ${s || "MCP tool"}`,
}
export const MCP_CALL: CometTool = {
  name: "mcp_call",
  description: "Invokes a tool on an enabled external MCP server. Call `mcp_describe` first if you need its schema.",
  inputSchema: schema({ server: str("The MCP server name."), tool: str("The tool name."), arguments: { type: "object", description: "JSON arguments object for the tool.", additionalProperties: true } }, ["server", "tool"]),
  summary: serverTool,
  label: (s, done) => `${done ? "Called" : "Calling"} ${s || "MCP tool"}`,
}
export const MCP_READ_RESOURCE: CometTool = {
  name: "mcp_read_resource",
  description: "Lists or reads an MCP resource on an enabled external MCP server.",
  inputSchema: schema({ server: str("The MCP server name."), uri: str("Optional resource URI to read. Leave out to list available resources.") }, ["server"]),
  summary: (i) => [trimString(i.server), trimString(i.uri)].filter(Boolean).join(" "),
  label: (s, done) => `${done ? "Read" : "Reading"} MCP resource${s ? ` ${s}` : ""}`,
}

export function mcpGatewayTools(gateway: McpGateway, user: McpUser): ToolGroup {
  const enabled = gateway.enabledNames(user)
  return {
    instructions: [
      "Comet manages external MCP servers through progressive disclosure (`mcp_search`, `mcp_describe`, `mcp_call`, `mcp_read_resource`).",
      "Call `mcp_search` to discover external tools or resources, `mcp_describe` to inspect a tool's input schema, and `mcp_call` or `mcp_read_resource` to invoke it.",
      ...(enabled.length ? [`Enabled external MCP servers: ${enabled.join(", ")}.`] : []),
    ].join("\n"),
    tools: [MCP_SEARCH, MCP_DESCRIBE, MCP_CALL, MCP_READ_RESOURCE],
    async call(name, input, signal) {
      if (name === MCP_SEARCH.name) return { text: await gateway.search(user, trimString(input.query), trimString(input.server)) }
      if (name === MCP_DESCRIBE.name) return { text: JSON.stringify(await gateway.describe(user, req(input, "server"), req(input, "tool")), null, 2) }
      if (name === MCP_CALL.name) {
        if (input.arguments !== undefined && !isRecord(input.arguments)) throw new Error('mcp_call field "arguments" must be a JSON object.')
        return gateway.call(user, req(input, "server"), req(input, "tool"), input.arguments ?? {}, signal)
      }
      if (name === MCP_READ_RESOURCE.name) return { text: await gateway.readResource(user, req(input, "server"), trimString(input.uri), signal) }
      throw new Error(`Unknown MCP gateway tool: ${name}`)
    },
  }
}

const req = (input: Record<string, unknown>, field: string) => { const v = trimString(input[field]); if (!v) throw new Error(`\`${field}\` is required.`); return v }
