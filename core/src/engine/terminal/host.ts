import type { TerminalHost } from "@comet/protocol"
import type { Host, Rgb } from "./vt"

const NAMED = 16
const MAX_CELL = 0xffff
const HEX = /^#[0-9a-f]{6}$/i

// What a client's terminals draw with, as the core's screens answer with it. A client sends it, so each part is
// checked here, where it enters.
export function readHost({ colors, cell, dark }: TerminalHost): Host {
  const named = Array.isArray(colors?.palette) && colors.palette.length === NAMED
  if (!named || ![colors.foreground, colors.background, ...colors.palette].every((c) => typeof c === "string" && HEX.test(c))) {
    throw new Error("The terminal colours are not the 18 #rrggbb colours Comet reads.")
  }
  if (![cell?.width, cell?.height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_CELL)) {
    throw new Error("The terminal cell size is not a width and a height in whole pixels.")
  }
  if (typeof dark !== "boolean") throw new Error("The terminal host does not say whether its theme is dark.")
  return { foreground: rgb(colors.foreground), background: rgb(colors.background), palette: colors.palette.map(rgb), cell: { width: cell.width, height: cell.height }, dark }
}

const rgb = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
