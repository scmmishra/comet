import { expect, test } from "bun:test"
import type { TerminalHost } from "@comet/protocol"
import { readHost } from "./host"

const HOST: TerminalHost = { colors: { foreground: "#EEEEEE", background: "#102030", palette: Array(16).fill("#000000") }, cell: { width: 14, height: 30 }, dark: true }

test("reads a client's colours, cell size and theme", () => {
  expect(readHost(HOST)).toEqual({ foreground: [0xee, 0xee, 0xee], background: [0x10, 0x20, 0x30], palette: Array(16).fill([0, 0, 0]), cell: { width: 14, height: 30 }, dark: true })
})

test("refuses a host in another shape", () => {
  const refused = (host: unknown) => () => readHost(host as TerminalHost)
  expect(refused({ ...HOST, colors: { ...HOST.colors, palette: Array(15).fill("#000000") } })).toThrow("colours")
  expect(refused({ ...HOST, colors: { ...HOST.colors, background: "red" } })).toThrow("colours")
  expect(refused({ ...HOST, colors: undefined })).toThrow("colours")
  expect(refused({ ...HOST, cell: { width: 0, height: 30 } })).toThrow("cell size")
  expect(refused({ ...HOST, cell: { width: 14.5, height: 30 } })).toThrow("cell size")
  expect(refused({ ...HOST, dark: "yes" })).toThrow("dark")
})
