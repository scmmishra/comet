import { expect, test } from "bun:test"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { TranscriptUsageReader } from "./transcript-usage"

test("returns undefined when the transcript file is missing", () => {
  const reader = new TranscriptUsageReader(join(tempFolder("agy-usage-missing"), "transcript.jsonl"))
  expect(reader.read()).toBeUndefined()
})

test("reads PLANNER_RESPONSE token counts incrementally, handles partial lines, and resets on truncation", () => {
  const path = join(tempFolder("agy-usage"), "transcript.jsonl")
  const reader = new TranscriptUsageReader(path)

  writeFileSync(
    path,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Hi" }),
      "not json",
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 400 }),
      '{"type":"PLANNER_RESPONSE","input_tokens":',
    ].join("\n"),
  )

  expect(reader.read()).toEqual({
    model: "gemini-4-neon-high",
    last: { inputTokens: 20_000, outputTokens: 400 },
    total: { inputTokens: 20_000, outputTokens: 400 },
  })

  appendFileSync(path, '5000,"cache_read_tokens":15000,"output_tokens":300,"model":"gemini-4-neon-high"}\n')
  expect(reader.read()).toEqual({
    model: "gemini-4-neon-high",
    last: { inputTokens: 20_000, cachedInputTokens: 15_000, outputTokens: 300 },
    total: { inputTokens: 40_000, cachedInputTokens: 15_000, outputTokens: 700 },
  })

  reader.clearLast()
  expect(reader.read()).toEqual({
    model: "gemini-4-neon-high",
    total: { inputTokens: 40_000, cachedInputTokens: 15_000, outputTokens: 700 },
  })

  writeFileSync(path, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 1_000, cache_read_tokens: 500, output_tokens: 100 }) + "\n")
  expect(reader.read()).toEqual({
    model: "gemini-4",
    last: { inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 100 },
    total: { inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 100 },
  })
})
