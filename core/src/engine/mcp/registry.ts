import type { ThreadItem } from "@comet/protocol"
import type { CometToolPresenter } from "../driver"
import { SERVER_NAME } from "./server"
import { given, type CometTool } from "./tool"

/**
 * Dynamic registry of Comet's own MCP tools, supplying auto-approval policy and uniform thread-item
 * formatting without coupling `engine/` to feature or UI tool modules.
 */
export class ToolRegistry implements CometToolPresenter {
  readonly serverName = SERVER_NAME
  private readonly tools = new Map<string, CometTool>()

  constructor(initial: readonly CometTool[] = []) {
    this.register(...initial)
  }

  register(...tools: readonly CometTool[]): this {
    for (const tool of tools) this.tools.set(tool.name, tool)
    return this
  }

  autoApprovedNames(): string[] {
    return [...this.tools.values()].filter((tool) => tool.autoApproved === true).map((tool) => tool.name)
  }

  isAutoApproved(name: string): boolean {
    return this.tools.get(name)?.autoApproved === true
  }

  visual(id: string, tool: string, input: unknown): Extract<ThreadItem, { type: "visual" }> | undefined {
    return this.tools.get(tool)?.visual?.(id, input)
  }

  summary(tool: string, input: unknown): string | undefined {
    return this.tools.get(tool)?.summary(given(input))
  }

  label(tool: string, summary: string, done: boolean): string {
    return this.tools.get(tool)?.label(summary, done) ?? `${tool} ${summary}`.trim()
  }
}
