import { TERMINAL_SNAPSHOT, type TerminalHost } from "@comet/protocol"
import { dlopen, FFIType, type Pointer, suffix } from "bun:ffi"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { CORE_ROOT } from "../../platform/core-files"

// `vt/build.sh core` links it in the repo, and the app's build copies it beside the compiled core.
const LIBRARY = join(CORE_ROOT, "vt/lib", `libcomet-vt.${suffix}`)
const HEX = /^#[0-9a-f]{6}$/i
const EMPTY = new Uint8Array()
const PLAIN = "\x1b[0m"
// What Ghostty writes in a row for another terminal to draw: a whole style from a reset on, an erase of cells that have
// only a background with a step over them, a step over blank cells, and a link.
const DRAWN = /\x1b\[0m(?:\x1b\[[\d:;]+m)*|\x1b\[(\d+)X\x1b\[\d+C|\x1b\[(\d+)C|\x1b\]8;[^\x1b]*\x1b\\|\r/g
const decoder = new TextDecoder()
// It starts at the time, so a rev from another screen or another core never fits.
let revs = Date.now()

export interface Size { readonly cols: number; readonly rows: number }
export interface Host { readonly rgb: Uint8Array; readonly cell: { readonly width: number; readonly height: number }; readonly dark: boolean }

export function readHost({ colors, cell, dark }: TerminalHost): Host {
  const hexes = Array.isArray(colors?.palette) && colors.palette.length === 16 ? [colors.foreground, colors.background, ...colors.palette] : undefined
  if (!hexes || !hexes.every((c) => typeof c === "string" && HEX.test(c)))
    throw new Error("The terminal colours are not the 18 #rrggbb colours Comet reads.")
  if (![cell?.width, cell?.height].every((n) => Number.isInteger(n) && n > 0 && n <= 0xffff))
    throw new Error("The terminal cell size is not a width and a height in whole pixels.")
  if (typeof dark !== "boolean") throw new Error("The terminal host does not say whether its theme is dark.")
  const rgb = new Uint8Array(54)
  hexes.forEach((h, i) => { rgb[3 * i] = parseInt(h.slice(1, 3), 16); rgb[3 * i + 1] = parseInt(h.slice(3, 5), 16); rgb[3 * i + 2] = parseInt(h.slice(5, 7), 16) })
  return { rgb, cell: { width: cell.width, height: cell.height }, dark }
}

function toLines(drawn: string) {
  let style = PLAIN
  return drawn.replace(DRAWN, (code, erased?: string, stepped?: string) => {
    if (erased) return " ".repeat(+erased)
    if (stepped) return style === PLAIN ? " ".repeat(+stepped) : PLAIN + " ".repeat(+stepped) + style
    return code.endsWith("m") ? (style = code.replaceAll("m\x1b[", ";")) : ""
  })
}

const open = () => {
  if (!existsSync(LIBRARY)) throw new Error(`Comet's terminal library is missing at ${LIBRARY}. Run vt/build.sh core.`)
  return dlopen(LIBRARY, {
    comet_vt_new: { args: [FFIType.u16, FFIType.u16], returns: FFIType.ptr },
    comet_vt_free: { args: [FFIType.ptr], returns: FFIType.void },
    comet_vt_write: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.u64 },
    comet_vt_take: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    comet_vt_resize: { args: [FFIType.ptr, FFIType.u16, FFIType.u16], returns: FFIType.bool },
    comet_vt_set_host: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.bool], returns: FFIType.void },
    comet_vt_clear: { args: [FFIType.ptr], returns: FFIType.u64 },
    comet_vt_snapshot: { args: [FFIType.ptr], returns: FFIType.u64 },
    comet_vt_copy_made: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    comet_vt_text: { args: [FFIType.ptr, FFIType.bool], returns: FFIType.u64 },
    comet_vt_rows: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u64 },
    comet_vt_snapshot_format: { args: [], returns: FFIType.cstring },
  }).symbols
}
let library: ReturnType<typeof open> | undefined

export function snapshotFeature(): string | undefined {
  try { library ??= open() } catch { return undefined }
  return `${TERMINAL_SNAPSHOT}:${library.comet_vt_snapshot_format()}`
}

export class Vt {
  private handle: Pointer | null
  // Another number each time the screen may show something else.
  rev = ++revs

  constructor({ cols, rows }: Size) {
    library ??= open()
    this.handle = library.comet_vt_new(cols, rows) as Pointer | null
    if (!this.handle) throw new Error("Comet could not make a terminal screen.")
  }

  write(bytes: Uint8Array): Uint8Array {
    if (!this.handle || !bytes.byteLength) return EMPTY
    this.rev = ++revs
    const len = Number(library!.comet_vt_write(this.handle, bytes, bytes.byteLength))
    if (!len) return EMPTY
    const out = new Uint8Array(len)
    library!.comet_vt_take(this.handle, out)
    return out
  }

  resize({ cols, rows }: Size) { if (this.handle && cols > 0 && rows > 0) { this.rev = ++revs; library!.comet_vt_resize(this.handle, cols, rows) } }
  setHost({ rgb, cell, dark }: Host) { if (this.handle) library!.comet_vt_set_host(this.handle, rgb, cell.width, cell.height, dark) }
  clear(): Uint8Array { this.rev = ++revs; return this.handle ? this.made(library!.comet_vt_clear(this.handle)) : EMPTY }
  snapshot(): Uint8Array { return this.handle ? this.made(library!.comet_vt_snapshot(this.handle)) : EMPTY }
  escapes(): Uint8Array { return this.handle ? this.made(library!.comet_vt_text(this.handle, true)) : EMPTY }
  lines(last: number): string { return this.handle ? toLines(decoder.decode(this.made(library!.comet_vt_rows(this.handle, last)))) : "" }

  private made(length: number | bigint): Uint8Array {
    const out = new Uint8Array(Number(length))
    library!.comet_vt_copy_made(this.handle!, out)
    return out
  }

  dispose() { if (this.handle) { library!.comet_vt_free(this.handle); this.handle = null } }
}
