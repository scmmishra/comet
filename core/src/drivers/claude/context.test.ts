import { expect, test } from "bun:test"
import type { Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { readContext, sessionTotalFromResult } from "./context"

function queryWith(response: object): Query {
  return { getContextUsage: async () => response } as unknown as Query
}

test("minimal getContextUsage response omits optional breakdown fields", async () => {
  const reading = await readContext(queryWith({ percentage: 10, totalTokens: 20_000, maxTokens: 200_000 }))
  expect(reading).toEqual({ percent: 10, tokens: 20_000, maxTokens: 200_000 })
  expect("model" in reading).toBe(false)
  expect("categories" in reading).toBe(false)
  expect("last" in reading).toBe(false)
  expect("total" in reading).toBe(false)
})

test("full getContextUsage response normalizes apiUsage cache counts, categories, thresholds, and total", async () => {
  const total = { inputTokens: 80_000, cachedInputTokens: 60_000, outputTokens: 3_000, costUsd: 0.35 }
  const reading = await readContext(
    queryWith({
      percentage: 38,
      totalTokens: 76_000,
      maxTokens: 200_000,
      model: "claude-opus-4-6",
      autoCompactThreshold: 167_000,
      isAutoCompactEnabled: true,
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 6_000, color: "#888", kind: "used" },
        { id: "messages", name: "Messages", tokens: 70_000, color: "#6ea8fe", kind: "used" },
        { id: "skills", name: "Skills", tokens: 0, color: "#aaa", kind: "used" },
        { name: "Unknown", tokens: 500, color: "#aaa", kind: "mystery" },
        { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, color: "#666", kind: "buffer" },
      ],
      apiUsage: {
        input_tokens: 4_000,
        cache_read_input_tokens: 24_000,
        cache_creation_input_tokens: 2_000,
        output_tokens: 1_250,
      },
    }),
    total,
  )
  expect(reading).toEqual({
    percent: 38,
    tokens: 76_000,
    maxTokens: 200_000,
    model: "claude-opus-4-6",
    autoCompactThreshold: 167_000,
    autoCompactEnabled: true,
    categories: [
      { id: "system_prompt", name: "System prompt", tokens: 6_000, kind: "used" },
      { id: "messages", name: "Messages", tokens: 70_000, kind: "used" },
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
    ],
    last: {
      inputTokens: 30_000,
      cachedInputTokens: 24_000,
      cacheWriteTokens: 2_000,
      outputTokens: 1_250,
    },
    total,
  })
})

test("sessionTotalFromResult sums modelUsage across models and ignores zeroed error results", () => {
  const zeroed = {
    type: "result",
    subtype: "error_during_execution",
    total_cost_usd: 0,
    modelUsage: {
      "claude-opus-4-6": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0, contextWindow: 200_000, maxOutputTokens: 16_384 },
    },
  } as unknown as SDKResultMessage
  expect(sessionTotalFromResult(zeroed)).toBeUndefined()

  const multi = {
    type: "result",
    subtype: "success",
    total_cost_usd: 0.48,
    modelUsage: {
      "claude-opus-4-6": { inputTokens: 2_000, cacheReadInputTokens: 40_000, cacheCreationInputTokens: 3_000, outputTokens: 1_500, thinkingTokens: 600, costUSD: 0.4 },
      "claude-haiku-4-5": { inputTokens: 1_000, cacheReadInputTokens: 5_000, cacheCreationInputTokens: 0, outputTokens: 300, costUSD: 0.08 },
    },
  } as unknown as SDKResultMessage
  expect(sessionTotalFromResult(multi)).toEqual({
    inputTokens: 51_000,
    cachedInputTokens: 45_000,
    cacheWriteTokens: 3_000,
    outputTokens: 1_800,
    reasoningTokens: 600,
    costUsd: 0.48,
  })
})
