import type { Opened, ThreadItem } from "@comet/protocol"
import type { CallMeta } from "../driver"
import type { Tool, ToolResult } from "./server"

export interface CometTool extends Tool {
  readonly autoApproved?: boolean
  summary(input: Record<string, unknown>): string
  label(summary: string, done: boolean): string
  visual?(id: string, input: unknown): Extract<ThreadItem, { type: "visual" }> | undefined
  opened?(input: Record<string, unknown>): Opened | undefined
}

export interface ToolGroup {
  readonly instructions: string
  readonly tools: readonly CometTool[]
  call(name: string, input: Record<string, unknown>, signal: AbortSignal, meta?: CallMeta): Promise<ToolResult>
}

export const given = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {})
