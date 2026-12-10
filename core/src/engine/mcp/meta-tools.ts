import { firstLine, textStart } from "../../platform/text"
import type { CometTool, ToolGroup } from "./tool"
import type { McpGateway } from "./gateway"

export const MCP_SEARCH: CometTool = {
  name: "mcp_search",
  autoApproved: true,
  description: "Lists enabled external MCP servers and searches their tools and resources. Call this before `mcp_describe` or `mcp_call`.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Optional keywords to filter tool and resource names or descriptions." },
      server: { type: "string", description: "Optional server name to inspect." },
    },
    additionalProperties: false,
  },
  summary: (input) => {
    const query = str(input.query)
    if (query) return textStart(firstLine(query), 60)
    return str(input.server)
  },
  label: (summary, done) => (summary ? `${done ? "Searched" : "Searching"} MCP for ${summary}` : done ? "Listed MCP tools" : "Listing MCP tools"),
}

export const MCP_DESCRIBE: CometTool = {
  name: "mcp_describe",
  autoApproved: true,
  description: "Returns the full description and input schema of one tool on an enabled external MCP server.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "The MCP server name from `mcp_search`." },
      tool: { type: "string", description: "The tool name to inspect." },
    },
    required: ["server", "tool"],
    additionalProperties: false,
  },
  summary: (input) => serverToolSummary(input),
  label: (summary, done) => `${done ? "Described" : "Describing"} ${summary || "MCP tool"}`,
}

export const MCP_CALL: CometTool = {
  name: "mcp_call",
  description: "Invokes a tool on an enabled external MCP server. Call `mcp_describe` first if you need its schema.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "The MCP server name." },
      tool: { type: "string", description: "The tool name." },
      arguments: { type: "object", description: "JSON arguments object for the tool.", additionalProperties: true },
    },
    required: ["server", "tool"],
    additionalProperties: false,
  },
  summary: (input) => serverToolSummary(input),
  label: (summary, done) => `${done ? "Called" : "Calling"} ${summary || "MCP tool"}`,
}

export const MCP_READ_RESOURCE: CometTool = {
  name: "mcp_read_resource",
  description: "Lists or reads an MCP resource on an enabled external MCP server.",
  inputSchema: {
    type: "object",
    properties: {
      server: { type: "string", description: "The MCP server name." },
      uri: { type: "string", description: "Optional resource URI to read. Leave out to list available resources." },
    },
    required: ["server"],
    additionalProperties: false,
  },
  summary: (input) => [str(input.server), str(input.uri)].filter(Boolean).join(" "),
  label: (summary, done) => `${done ? "Read" : "Reading"} MCP resource${summary ? ` ${summary}` : ""}`,
}

/** Progressive-disclosure MCP tools served through Comet's single `/mcp` endpoint. */
export function mcpGatewayTools(gateway: McpGateway, dir: string): ToolGroup {
  const enabled = gateway.enabledNames(dir)
  const instructions = [
    "Comet manages external MCP servers through progressive disclosure (`mcp_search`, `mcp_describe`, `mcp_call`, `mcp_read_resource`).",
    "Call `mcp_search` to discover external tools or resources, `mcp_describe` to inspect a tool's input schema, and `mcp_call` or `mcp_read_resource` to invoke it.",
    ...(enabled.length ? [`Enabled external MCP servers: ${enabled.join(", ")}.`] : []),
  ].join("\n")

  return {
    instructions,
    tools: [MCP_SEARCH, MCP_DESCRIBE, MCP_CALL, MCP_READ_RESOURCE],
    async call(name, input, signal) {
      switch (name) {
        case MCP_SEARCH.name:
          return { text: await gateway.search(dir, optionalStr(input.query), optionalStr(input.server)) }
        case MCP_DESCRIBE.name: {
          const described = await gateway.describe(dir, requireStr(input, "server"), requireStr(input, "tool"))
          return { text: JSON.stringify(described, null, 2) }
        }
        case MCP_CALL.name: {
          const rawArgs = input.arguments
          if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
            throw new Error('mcp_call field "arguments" must be a JSON object.')
          }
          return gateway.call(dir, requireStr(input, "server"), requireStr(input, "tool"), (rawArgs as Record<string, unknown> | undefined) ?? {}, signal)
        }
        case MCP_READ_RESOURCE.name:
          return { text: await gateway.readResource(dir, requireStr(input, "server"), optionalStr(input.uri), signal) }
        default:
          throw new Error(`Unknown MCP gateway tool: ${name}`)
      }
    },
  }
}

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "")
const optionalStr = (value: unknown) => str(value) || undefined
const requireStr = (input: Record<string, unknown>, field: string) => {
  const value = str(input[field])
  if (!value) throw new Error(`\`${field}\` is required.`)
  return value
}
const serverToolSummary = (input: Record<string, unknown>) => [str(input.server), str(input.tool)].filter(Boolean).join("/")
