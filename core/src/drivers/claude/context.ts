import type { Query, SDKControlGetContextUsageResponse, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import type { ContextCategory, ContextCategoryKind, ContextReading, ContextTokenBreakdown } from "@comet/protocol"
import { makeTokenBreakdown, nonNegative } from "../../engine/usage"

const VALID_KINDS = new Set<ContextCategoryKind>(["used", "buffer", "free", "deferred"])

export async function readContext(running: Query, total?: ContextTokenBreakdown): Promise<ContextReading> {
  const usage = await running.getContextUsage({ detail: "summary" })
  const model = typeof usage.model === "string" && usage.model ? usage.model : undefined
  const categories = contextCategories(usage.categories)
  const autoCompactThreshold = typeof usage.autoCompactThreshold === "number" && usage.autoCompactThreshold > 0 ? usage.autoCompactThreshold : undefined
  const autoCompactEnabled = typeof usage.isAutoCompactEnabled === "boolean" ? usage.isAutoCompactEnabled : undefined
  const last = lastFromApiUsage(usage.apiUsage)
  return {
    percent: usage.percentage,
    tokens: usage.totalTokens,
    maxTokens: usage.maxTokens,
    ...(model ? { model } : {}),
    ...(categories.length ? { categories } : {}),
    ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
    ...(autoCompactEnabled !== undefined ? { autoCompactEnabled } : {}),
    ...(last ? { last } : {}),
    ...(total ? { total } : {}),
  }
}

export function sessionTotalFromResult(message: SDKResultMessage): ContextTokenBreakdown | undefined {
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let modelCost = 0
  for (const usage of Object.values(message.modelUsage ?? {})) {
    if (!usage) continue
    const fresh = nonNegative(usage.inputTokens)
    const cacheRead = nonNegative(usage.cacheReadInputTokens)
    const cacheWrite = nonNegative(usage.cacheCreationInputTokens)
    inputTokens += fresh + cacheRead + cacheWrite
    cachedInputTokens += cacheRead
    cacheWriteTokens += cacheWrite
    outputTokens += nonNegative(usage.outputTokens)
    reasoningTokens += nonNegative(usage.thinkingTokens)
    modelCost += nonNegative(usage.costUSD)
  }
  const costUsd = nonNegative(message.total_cost_usd) || modelCost
  return makeTokenBreakdown({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens, costUsd })
}

function contextCategories(raw: SDKControlGetContextUsageResponse["categories"] | undefined): ContextCategory[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((cat) => cat && typeof cat.name === "string" && typeof cat.tokens === "number" && cat.tokens > 0 && VALID_KINDS.has(cat.kind as ContextCategoryKind))
    .map((cat) => ({
      ...(typeof cat.id === "string" && cat.id ? { id: cat.id } : {}),
      name: cat.name,
      tokens: cat.tokens,
      kind: cat.kind as ContextCategoryKind,
    }))
}

function lastFromApiUsage(api: SDKControlGetContextUsageResponse["apiUsage"] | undefined): ContextTokenBreakdown | undefined {
  if (!api) return undefined
  // Anthropic's API reports uncached input separately from cache reads/writes; normalize to total input.
  const fresh = nonNegative(api.input_tokens)
  const cacheRead = nonNegative(api.cache_read_input_tokens)
  const cacheWrite = nonNegative(api.cache_creation_input_tokens)
  return makeTokenBreakdown({
    inputTokens: fresh + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: nonNegative(api.output_tokens),
  })
}
