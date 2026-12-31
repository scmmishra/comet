import type { McpEndpoint } from "../driver"
import { ToolRegistry } from "./registry"
import { SERVER_NAME, TOOL_TIMEOUT_MS, type ToolSet } from "./server"
import type { ToolGroup } from "./tool"

export type SessionTools = { readonly server: McpEndpoint; close(): void }

export class ToolSessions {
  private readonly sessions = new Map<string, ToolSet>()
  constructor(
    private readonly endpoint: () => string,
    private readonly registry: Pick<ToolRegistry, "autoApprovedNames"> = new ToolRegistry(),
  ) {}

  open(groups: readonly ToolGroup[]): SessionTools {
    const token = crypto.randomUUID() + crypto.randomUUID()
    const tools = groups.flatMap((group) => group.tools)
    const autoApprovedTools = [...new Set([...this.registry.autoApprovedNames(), ...tools.filter((t) => t.autoApproved === true).map((t) => t.name)])]
    this.sessions.set(token, {
      tools,
      call: async (name, input, signal, meta) => {
        const group = groups.find((found) => found.tools.some((tool) => tool.name === name))
        if (!group) throw new Error(`Comet has no tool called ${name}.`)
        return group.call(name, input, signal, meta)
      },
    })
    return {
      server: { name: SERVER_NAME, url: this.endpoint(), authorization: `Bearer ${token}`, timeoutMs: TOOL_TIMEOUT_MS, autoApprovedTools, instructions: groups.map((g) => g.instructions).join("\n") },
      close: () => void this.sessions.delete(token),
    }
  }

  toolsFor = (authorization: string): ToolSet | undefined => (authorization.startsWith("Bearer ") ? this.sessions.get(authorization.slice("Bearer ".length)) : undefined)
}
