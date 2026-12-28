import type { TerminalHost } from "@comet/protocol"
import { expect, test } from "bun:test"
import { type Host, readHost, Vt } from "./vt"

const encoder = new TextEncoder(), decoder = new TextDecoder()
const palette = Array.from({ length: 16 }, (_, i) => `#${i.toString(16).padStart(2, "0").repeat(3)}`)
const WIRE_HOST: TerminalHost = { colors: { foreground: "#1c1d20", background: "#ffffff", palette }, cell: { width: 14, height: 30 }, dark: false }
const HOST: Host = readHost(WIRE_HOST)

function screen(cols = 20, rows = 3) {
  const vt = new Vt({ cols, rows })
  return { vt, ask: (output: string) => decoder.decode(vt.write(encoder.encode(output))) }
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
  vt.setHost(readHost({ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, background: "#000000" } }))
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

const lines = (output: string, { cols = 20, rows = 3, take = 100 } = {}) => {
  const { vt } = screen(cols, rows)
  vt.write(encoder.encode(output))
  const text = vt.lines(take)
  vt.dispose()
  return text
}

test("lines are the rows as text, with each style whole and no named colour turned into a fixed one", () => {
  expect(lines("one\r\n\r\ntwo\r\nthree\r\n")).toBe("one\n\ntwo\nthree")
  expect(lines("")).toBe("")
  expect(lines("a\x1b[1;31mred\x1b[0m b\x1b[92;48;5;200mx\x1b[0;38;2;1;2;3my\x1b[0m")).toBe("a\x1b[0;1;38;5;1mred\x1b[0m b\x1b[0;38;5;10;48;5;200mx\x1b[0;38;2;1;2;3my\x1b[0m")
  expect(lines("\x1b[2;3;4:3;7;9mall\x1b[0m")).toBe("\x1b[0;2;3;7;9;4:3mall\x1b[0m")
  expect(lines("abcdefgh", { cols: 5 }), "a wrapped line is a line for each row").toBe("abcde\nfgh")
  expect(lines("日本\x1b[8Gx")).toBe("日本   x")
})

test("lines hold spaces where the screen is blank, without the style beside them, and a background where it was erased with one", () => {
  expect(lines("\x1b[4;41ma\x1b[5Gb\x1b[0m")).toBe("\x1b[0;4;48;5;1ma\x1b[0m   \x1b[0;4;48;5;1mb\x1b[0m")
  expect(lines("\x1b[44mhi\x1b[K\x1b[0m\r\nnext", { cols: 6 })).toBe("\x1b[0;48;5;4mhi    \x1b[0m\nnext")
})

test("lines leave out links, titles, modes and where the cursor is", () => {
  expect(lines("\x1b]2;title\x07\x1b[?2004h\x1b[?25l\x1b[2;3r\x1b[H\x1b]8;id=1;https://comet.test/m\x1b\\link\x1b]8;;\x1b\\ after\x1b[1;1H")).toBe("link after")
})

test("the last lines keep a style that started above the cut, and no line leaves its style to the next", () => {
  const styled = "\x1b[32m" + Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\r\n")
  expect(lines(styled, { take: 3 })).toBe([6, 7, 8].map((i) => `\x1b[0;38;5;2mline ${i}\x1b[0m`).join("\n"))
  expect(lines(styled, { take: 9 }).split("\n")).toHaveLength(9)
})

test("lines show the screen in use, and a disposed screen has none", () => {
  const { vt } = screen()
  vt.write(encoder.encode("shell\x1b[?1049h\x1b[Heditor"))
  expect(vt.lines(100)).toBe("editor")
  vt.write(encoder.encode("\x1b[?1049l"))
  expect(vt.lines(100)).toBe("shell")
  vt.dispose()
  expect(vt.lines(100)).toBe("")
})

test("readHost parses valid hosts and refuses invalid shapes", () => {
  const parsed = readHost({ colors: { foreground: "#EEEEEE", background: "#102030", palette: Array(16).fill("#000000") }, cell: { width: 14, height: 30 }, dark: true })
  expect([...parsed.rgb.slice(0, 6)]).toEqual([0xee, 0xee, 0xee, 0x10, 0x20, 0x30])
  expect(parsed.rgb.length).toBe(54)
  expect(parsed.cell).toEqual({ width: 14, height: 30 })
  expect(parsed.dark).toBe(true)
  expect(readHost({ ...WIRE_HOST, cell: { width: 1, height: 0xffff } }).cell).toEqual({ width: 1, height: 0xffff })
  expect([...readHost({ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, foreground: "#aBcDeF" } }).rgb.slice(0, 3)]).toEqual([0xab, 0xcd, 0xef])
  expect(readHost({ ...WIRE_HOST, dark: false }).dark).toBe(false)
  const bad: [unknown, string][] = [
    [{ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, palette: Array(15).fill("#000000") } }, "colours"],
    [{ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, palette: Array(17).fill("#000000") } }, "colours"],
    [{ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, background: "red" } }, "colours"],
    [{ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, foreground: "#12345g" } }, "colours"],
    [{ ...WIRE_HOST, colors: { ...WIRE_HOST.colors, foreground: "#1234567" } }, "colours"],
    [{ ...WIRE_HOST, colors: undefined }, "colours"],
    [{ ...WIRE_HOST, cell: { width: 0, height: 30 } }, "cell size"],
    [{ ...WIRE_HOST, cell: { width: 14.5, height: 30 } }, "cell size"],
    [{ ...WIRE_HOST, cell: { width: 14, height: 0x10000 } }, "cell size"],
    [{ ...WIRE_HOST, cell: { width: -1, height: 30 } }, "cell size"],
    [{ ...WIRE_HOST, cell: { width: 14 } }, "cell size"],
    [{ ...WIRE_HOST, dark: "yes" }, "dark"],
    [{ ...WIRE_HOST, dark: undefined }, "dark"],
  ]
  for (const [host, msg] of bad) expect(() => readHost(host as TerminalHost)).toThrow(msg)
})
