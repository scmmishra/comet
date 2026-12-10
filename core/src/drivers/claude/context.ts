import type { Query } from "@anthropic-ai/claude-agent-sdk"
import type { ContextReading } from "@comet/protocol"

export async function readContext(running: Query): Promise<ContextReading> {
  const usage = await running.getContextUsage({ detail: "summary" })
  return { percent: usage.percentage, tokens: usage.totalTokens, maxTokens: usage.maxTokens }
}
