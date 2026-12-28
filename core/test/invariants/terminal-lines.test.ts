import { expect, test } from "bun:test"
import { Vt } from "../../src/engine/terminal/vt"
import { snapshotText } from "../wire/screen"
import { createRng, type Rng } from "./prng"

const WIDTH = 24, HEIGHT = 6
const STYLE = /\x1b\[0(?:;[\d:]+)*m/g
const TEXT = ["a", "m", "word", " ", "  ", "[0m", "日本", "é", "👩‍💻", "e\u0301", "\t", "\r", "\n", "\r\n", "\r\n", "\x07", "\x9b", "\u009b31m", "\x7f", "\0"]

const trimmed = (text: string) => text.split("\n").map((row) => row.trimEnd()).join("\n").trimEnd()

const escape = (rng: Rng): string => {
  const n = () => rng.int(0, 30)
  return rng.pick([
    () => `\x1b[${Array.from({ length: rng.int(0, 3) }, () => rng.pick([0, 1, 2, 3, 4, "4:3", 5, 7, 8, 9, 21, 31, 42, 53, 95, 104, "38;5;9", "48;5;200", "38;2;1;2;3", "48;2;9;8;7", "58;5;1"])).join(";")}m`,
    () => `\x1b[${n()}${rng.pick([..."ABCDGXPLM@STEFb"])}`, () => `\x1b[${n()};${n()}${rng.pick(["H", "r"])}`, () => `\x1b[${rng.int(0, 3)}${rng.pick(["J", "K"])}`,
    () => `\x1b[?${rng.pick([6, 7, 25, 47, 1049, 2004, 2026])}${rng.pick(["h", "l"])}`,
    () => `\x1b]8;${rng.pick(["", "id=7"])};${rng.pick(["", "https://comet.test/m?a=1"])}${rng.pick(["\x07", "\x1b\\"])}`,
    () => rng.pick(["\x1b]2;title\x07", "\x1b]7;file:///tmp\x07", "\x1b(0", "\x1b(B", "\x1b7", "\x1b8", "\x1bM", "\x1bc", "\x1b[>1u", "\x1b#8", "\x1b[", "\x1bP"]),
  ])()
}

test("whatever a program prints, lines hold its text and no code but styles, each line ends its own, and the last lines are the same however many are read", () => {
  const rng = createRng(53), encoder = new TextEncoder()
  for (let run = 0; run < 400; run++) {
    const vt = new Vt({ cols: WIDTH, rows: HEIGHT })
    for (let i = rng.int(1, 60); i > 0; i--) vt.write(encoder.encode(rng.bool(0.6) ? rng.pick(TEXT) : escape(rng)))
    const all = vt.lines(10_000), rows = all.split("\n")
    // Ghostty puts a DEL in a cell of its own, and every screen shows it there.
    expect(all.replace(STYLE, "").replace(/[\n\x7f]/g, "")).not.toMatch(/\p{Cc}/u)
    expect(trimmed(all.replace(STYLE, ""))).toBe(trimmed(snapshotText(vt.snapshot(), { cols: WIDTH, rows: HEIGHT })!))
    for (const row of rows) {
      const styles = row.match(STYLE) ?? []
      expect(styles.at(-1) ?? "\x1b[0m", JSON.stringify(row)).toBe("\x1b[0m")
      expect(Bun.stringWidth(row), JSON.stringify(row)).toBeLessThanOrEqual(WIDTH)
    }
    for (const take of [HEIGHT, HEIGHT + 2]) expect(all.endsWith(vt.lines(take)), JSON.stringify([all, vt.lines(take)])).toBe(true)
    vt.dispose()
  }
})
