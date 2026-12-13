import { expect, test } from "bun:test"
import { type Host, Vt } from "./vt"

const encoder = new TextEncoder(), decoder = new TextDecoder()
const palette = Array.from({ length: 16 }, (_, i) => [i, i, i] as const)
const HOST: Host = { foreground: [0x1c, 0x1d, 0x20], background: [0xff, 0xff, 0xff], palette, cell: { width: 14, height: 30 }, dark: false }

function screen(cols = 20, rows = 3) {
  const vt = new Vt({ cols, rows })
  const ask = (output: string) => decoder.decode(vt.write(encoder.encode(output)))
  return { vt, ask }
}

test("answers where the cursor is and what the terminal is", () => {
  const { vt, ask } = screen()
  expect(ask("hi\r\nnext\x1b[6n")).toBe("\x1b[2;5R")
  expect(ask("\x1b[c\x1b[>c\x1b[5n")).toBe("\x1b[?62;22c\x1b[>1;10;0c\x1b[0n")
  expect(ask("plain output")).toBe("")
  vt.dispose()
})

test("answers colours and sizes from the host it is given, and the program's own colours once it sets them", () => {
  const { vt, ask } = screen()
  expect(ask("\x1b]11;?\x07\x1b[?996n"), "no host, no guess").toBe("")
  vt.setHost(HOST)
  expect(ask("\x1b]11;?\x07")).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07")
  expect(ask("\x1b]10;?\x1b\\")).toBe("\x1b]10;rgb:1c1c/1d1d/2020\x1b\\")
  expect(ask("\x1b]4;3;?\x07")).toBe("\x1b]4;3;rgb:0303/0303/0303\x07")
  expect(ask("\x1b]11;#102030\x07\x1b]11;?\x07")).toBe("\x1b]11;rgb:1010/2020/3030\x07")
  vt.setHost({ ...HOST, background: [0, 0, 0] })
  expect(ask("\x1b]11;?\x07"), "a colour the program set stays").toBe("\x1b]11;rgb:1010/2020/3030\x07")
  expect(ask("\x1b[14t\x1b[18t")).toBe("\x1b[4;90;280t\x1b[8;3;20t")
  expect(ask("\x1b[?996n")).toBe("\x1b[?997;2n")
  vt.dispose()
})

test("a resize changes what it answers, and a disposed screen answers nothing", () => {
  const { vt, ask } = screen()
  vt.resize({ cols: 30, rows: 7 })
  expect(ask("\x1b[18t")).toBe("\x1b[8;7;30t")
  vt.resize({ cols: 0, rows: 7 })
  expect(ask("\x1b[18t")).toBe("\x1b[8;7;30t")
  vt.dispose()
  vt.dispose()
  expect(ask("\x1b[6n")).toBe("")
})

test("hands over answers longer than the room it takes them in", () => {
  const { vt, ask } = screen()
  expect(ask("\x1b[6n".repeat(2000))).toBe("\x1b[1;1R".repeat(2000))
  vt.dispose()
})

test("a clear scrolls away every row above the cursor's line, wrapped parts and all, and keeps an unfinished sequence", () => {
  const cleared = (cols: number, output: string) => {
    const { vt } = screen(cols, 4)
    vt.write(encoder.encode(output))
    const bytes = decoder.decode(vt.clear())
    vt.dispose()
    return bytes
  }
  expect(cleared(20, "only")).toBe("\x18\x1b[3J")
  expect(cleared(20, "a\r\nb\r\nc")).toBe("\x18\x1b[2S\x1b[2A\x1b[3J")
  expect(cleared(5, "one\r\nabcdefgh")).toBe("\x18\x1b[1S\x1b[1A\x1b[3J")
  expect(cleared(20, "x\r\ny\x1b]0;half")).toBe("\x18\x1b[1S\x1b[1A\x1b[3J\x1b]0;half")
})

test("a client that cannot read snapshots gets bytes that draw the screen in use on a blank one, without the palette", () => {
  const blank = "\x1b[?1049l\x1b[H\x1b[2J\x1b[3J"
  const { vt } = screen(20, 3)
  vt.setHost(HOST)
  vt.write(encoder.encode("\x1b[31mred\x1b[0m\r\nplain"))
  const primary = decoder.decode(vt.escapes())
  expect(primary.startsWith(blank)).toBe(true)
  expect(primary).toContain("red")
  expect(primary).toContain("plain")
  expect(primary).toContain("\x1b[0m")
  expect(primary).not.toContain("\x1b]4;")
  vt.write(encoder.encode("\x1b[?1049h\x1b[Hfull"))
  const full = decoder.decode(vt.escapes())
  expect(full.indexOf("\x1b[?1049h", blank.length)).toBeGreaterThan(0)
  expect(full.indexOf("\x1b[?1049h", blank.length)).toBeLessThan(full.indexOf("full"))
  expect(full).not.toContain("plain")
  vt.dispose()
  expect(vt.escapes().byteLength).toBe(0)
  expect(vt.snapshot().byteLength).toBe(0)
})
