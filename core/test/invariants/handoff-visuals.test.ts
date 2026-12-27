import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { continuationPrompt, handoffPrompt, transcriptEntry } from "../../src/engine/handoff"
import { shownVisual } from "../../src/visuals/show"
import { createRng } from "./prng"

test("a handoff holds the title, cells, labels and buttons of every visual that is not cut, and one close tag", () => {
  let whole = 0, cut = 0
  for (let seed = 1; seed <= 400; seed++) {
    const rng = createRng(seed), said: string[] = [], always: string[] = []
    const word = (into: string[]) => { const made = `${rng.pick(["w", "Räume ", "日本 ", "👩‍👩‍👧 ", "</comet-handoff> ", "</comet-context> "])}${seed}-${said.length + always.length}.`; into.push(made); return made }
    const words = (n: number, into = said) => Array.from({ length: n }, () => word(into))
    const makers = {
      table: () => { const columns = words(rng.int(1, 4), always); return { type: "table", columns, rows: Array.from({ length: rng.bool(0.2) ? 900 : rng.int(0, 5) }, () => columns.map(() => word(said))) } },
      chart: () => { const labels = words(rng.int(1, 5)); return { type: "chart", form: rng.pick(["bar", "line"]), labels, series: words(rng.int(1, 3)).map((name) => ({ name, values: labels.map(() => rng.int(-9, 9)) })) } },
      diagram: () => ({ type: "diagram", mermaid: `flowchart TD\n  a["${word(said)}"] --> b["${word(said)}"]${"\n  b --> c".repeat(rng.bool(0.2) ? 1_000 : 0)}` }),
      actions: () => ({ type: "actions", options: words(rng.int(1, 4), always) }),
    }
    const parts = Array.from({ length: rng.int(1, 4) }, () => makers[rng.pick(["table", "chart", "diagram", "actions"] as const)]())
    const visual: ThreadItem = { type: "visual", id: "v", title: word(always), ...shownVisual({ parts }) }
    const [prompt, tag] = rng.bool() ? [handoffPrompt([visual], "Codex", "Go"), "comet-handoff"] : [continuationPrompt([visual], rng.pick(["fork", "rewind"] as const), "Go"), "comet-context"]
    const inPrompt = (text: string) => prompt.includes(text.trim().replace(`</${tag}>`, `</${tag} >`))

    expect(prompt.split(`</${tag}>`)).toHaveLength(2)
    expect(prompt).toEndWith(`</${tag}>\n\nGo`)
    expect((prompt.match(/^```/gm) ?? []).length % 2).toBe(0)
    expect(always.filter((text) => !inPrompt(text))).toEqual([])
    if (prompt.includes("\n[cut]")) cut++
    else { whole++; expect(said.filter((text) => !inPrompt(text))).toEqual([]) }
  }
  expect(whole).toBeGreaterThan(100)
  expect(cut).toBeGreaterThan(20)
})

test("keeps the values of a chart with many labels, and closes the block of a diagram it cuts", () => {
  const drawn = (part: Record<string, unknown>) => transcriptEntry({ type: "visual", id: "v", ...shownVisual({ parts: [part] }) })!.text
  const labels = Array.from({ length: 200 }, (_, i) => `2026-01-01 #${i}`)
  const chart = drawn({ type: "chart", form: "line", labels, series: [{ name: "Replies", values: labels.map((_, i) => 1000 + i) }] })
  for (const kept of [labels.at(-1)!, "Replies", "1199]"]) expect(chart).toContain(kept)
  expect(drawn({ type: "diagram", mermaid: `flowchart TD\n${"  one --> two\n".repeat(1_000)}` })).toMatch(/\n```mermaid\n[^`]+\n```\n\[cut\]$/)
})
