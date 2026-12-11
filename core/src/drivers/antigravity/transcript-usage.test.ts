import { expect, test } from "bun:test"
import { appendFileSync, chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { TranscriptUsageReader } from "./brain"

test("returns undefined when the transcript file is missing", async () => {
  const reader = new TranscriptUsageReader(join(tempFolder("agy-usage-missing"), "transcript.jsonl"))
  expect(await reader.read()).toBeUndefined()
})

test("reads PLANNER_RESPONSE token counts incrementally, handles partial lines, and resets on truncation", async () => {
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

  expect(await reader.read()).toEqual({
    model: "gemini-4-neon-high",
    last: { inputTokens: 20_000, outputTokens: 400 },
    total: { inputTokens: 20_000, outputTokens: 400 },
  })

  appendFileSync(path, '5000,"cache_read_tokens":15000,"output_tokens":300,"model":"gemini-4-neon-high"}\n')
  expect(await reader.read()).toEqual({
    model: "gemini-4-neon-high",
    last: { inputTokens: 20_000, cachedInputTokens: 15_000, outputTokens: 300 },
    total: { inputTokens: 40_000, cachedInputTokens: 15_000, outputTokens: 700 },
  })

  reader.clearLast()
  expect(await reader.read()).toEqual({
    model: "gemini-4-neon-high",
    total: { inputTokens: 40_000, cachedInputTokens: 15_000, outputTokens: 700 },
  })

  writeFileSync(path, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 1_000, cache_read_tokens: 500, output_tokens: 100 }) + "\n")
  expect(await reader.read()).toEqual({
    model: "gemini-4",
    last: { inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 100 },
    total: { inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 100 },
  })
})

test("streams >64 KiB chunks with split UTF-8 characters, serializes concurrent reads, and honors clearLast mid-read", async () => {
  const path = join(tempFolder("agy-usage-chunk"), "transcript.jsonl")
  const reader = new TranscriptUsageReader(path)

  // Place a 4-byte UTF-8 sequence across the 65,536-byte chunk boundary.
  const lineStart = '{"type":"USER_INPUT","content":"'
  const padBytes = 65_534 - Buffer.byteLength(lineStart, "utf8")
  const bigUserLine = `${lineStart}${"a".repeat(padBytes)}🚀"}\n`
  const plannerLine = JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 500, cache_read_tokens: 500, output_tokens: 50 }) + "\n"
  writeFileSync(path, bigUserLine + plannerLine + '{"type":"PLANNER_RESPONSE","input_tokens":100')

  const [first, second] = await Promise.all([reader.read(), reader.read()])
  expect(first).toEqual({
    model: "gemini-4",
    last: { inputTokens: 1_000, cachedInputTokens: 500, outputTokens: 50 },
    total: { inputTokens: 1_000, cachedInputTokens: 500, outputTokens: 50 },
  })
  expect(second).toEqual(first)

  appendFileSync(path, ',"cache_read_tokens":0,"output_tokens":20,"model":"gemini-4"}\n')
  const reading = reader.read()
  reader.clearLast()
  expect(await reading).toEqual({
    model: "gemini-4",
    total: { inputTokens: 1_100, cachedInputTokens: 500, outputTokens: 70 },
  })
})

test("tolerates unreadable transcript files and handles >256 KiB single lines cleanly", async () => {
  const path = join(tempFolder("agy-usage-err"), "transcript.jsonl")
  const reader = new TranscriptUsageReader(path)

  const huge = JSON.stringify({ type: "USER_INPUT", content: "x".repeat(260 * 1024) })
  const planner = JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 400, cache_read_tokens: 100, output_tokens: 40 })
  writeFileSync(path, `${huge}\n${planner}\n`)
  expect(await reader.read()).toEqual({
    model: "gemini-4",
    last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40 },
    total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40 },
  })

  chmodSync(path, 0o000)
  try {
    await expect(reader.read()).resolves.toEqual({
      model: "gemini-4",
      last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40 },
      total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 40 },
    })
  } finally {
    chmodSync(path, 0o644)
  }
})
