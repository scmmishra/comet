import type { Opened, ThreadItem } from "@comet/protocol"
import type { CometToolPresenter } from "../driver"
import { SERVER_NAME } from "./server"
import { given, type CometTool } from "./tool"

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

  autoApprovedNames = (): string[] => [...this.tools.values()].filter((t) => t.autoApproved === true).map((t) => t.name)
  isAutoApproved = (name: string): boolean => this.tools.get(name)?.autoApproved === true
  visual = (id: string, tool: string, input: unknown): Extract<ThreadItem, { type: "visual" }> | undefined => this.tools.get(tool)?.visual?.(id, input)
  opened = (tool: string, input: unknown): Opened | undefined => this.tools.get(tool)?.opened?.(given(input))
  summary = (tool: string, input: unknown): string | undefined => this.tools.get(tool)?.summary(given(input))
  label = (tool: string, summary: string, done: boolean): string => this.tools.get(tool)?.label(summary, done) ?? `${tool} ${summary}`.trim()
}
