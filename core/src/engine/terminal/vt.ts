import { TERMINAL_SNAPSHOT } from "@comet/protocol"
import { dlopen, FFIType, type Pointer, suffix } from "bun:ffi"
import { existsSync } from "node:fs"
import { join } from "node:path"

// `vt/build.sh core` links it in the repo, and the app's build copies it beside the core's source.
const LIBRARY = join(import.meta.dir, "../../../../vt/lib", `libcomet-vt.${suffix}`)
const ANSWER_ROOM = 4096

export interface Size { readonly cols: number; readonly rows: number }
export type Rgb = readonly [number, number, number]
export interface Host {
  readonly foreground: Rgb
  readonly background: Rgb
  readonly palette: readonly Rgb[]
  readonly cell: { readonly width: number; readonly height: number }
  readonly dark: boolean
}

const open = () => {
  if (!existsSync(LIBRARY)) throw new Error(`Comet's terminal library is missing at ${LIBRARY}. Run vt/build.sh core.`)
  return dlopen(LIBRARY, {
    comet_vt_new: { args: [FFIType.u16, FFIType.u16], returns: FFIType.ptr },
    comet_vt_free: { args: [FFIType.ptr], returns: FFIType.void },
    comet_vt_write: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.u64 },
    comet_vt_take: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.u64 },
    comet_vt_resize: { args: [FFIType.ptr, FFIType.u16, FFIType.u16], returns: FFIType.bool },
    comet_vt_set_host: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.bool], returns: FFIType.void },
    comet_vt_clear: { args: [FFIType.ptr], returns: FFIType.u64 },
    comet_vt_snapshot: { args: [FFIType.ptr], returns: FFIType.u64 },
    comet_vt_copy_made: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
    comet_vt_text: { args: [FFIType.ptr, FFIType.bool], returns: FFIType.u64 },
    comet_vt_snapshot_format: { args: [], returns: FFIType.cstring },
  }).symbols
}
let library: ReturnType<typeof open> | undefined

// The feature a client lists to read this core's snapshots. With no library, the core makes no snapshots to read.
export function snapshotFeature(): string | undefined {
  try {
    library ??= open()
  } catch {
    return undefined
  }
  return `${TERMINAL_SNAPSHOT}:${library.comet_vt_snapshot_format()}`
}

// One terminal of libghostty-vt, through the shim in vt/comet-vt.c, which keeps it as the app keeps its own.
export class Vt {
  private handle: Pointer | null
  private readonly room = new Uint8Array(ANSWER_ROOM)

  constructor({ cols, rows }: Size) {
    library ??= open()
    this.handle = library.comet_vt_new(cols, rows) as Pointer | null
    if (!this.handle) throw new Error("Comet could not make a terminal screen.")
  }

  // The bytes it answers, if the output asked it anything.
  write(bytes: Uint8Array): Uint8Array {
    if (!this.handle || !bytes.byteLength) return EMPTY
    let waiting = Number(library!.comet_vt_write(this.handle, bytes, bytes.byteLength))
    if (!waiting) return EMPTY
    const answers = new Uint8Array(waiting)
    for (let at = 0; waiting > 0;) {
      const taken = Number(library!.comet_vt_take(this.handle, this.room, this.room.byteLength))
      answers.set(this.room.subarray(0, taken), at)
      at += taken
      waiting -= taken
    }
    return answers
  }

  resize({ cols, rows }: Size) {
    if (this.handle && cols > 0 && rows > 0) library!.comet_vt_resize(this.handle, cols, rows)
  }

  setHost({ foreground, background, palette, cell, dark }: Host) {
    if (!this.handle) return
    const rgb = Uint8Array.from([foreground, background, ...palette].flat())
    library!.comet_vt_set_host(this.handle, rgb, cell.width, cell.height, dark)
  }

  // Clears it as the app's Clear does, and returns the bytes it took, so every other screen takes the same clear.
  clear(): Uint8Array {
    return this.handle ? this.made(library!.comet_vt_clear(this.handle)) : EMPTY
  }

  // Its whole state, which a client restores to show the terminal as this screen has it.
  snapshot(): Uint8Array {
    return this.handle ? this.made(library!.comet_vt_snapshot(this.handle)) : EMPTY
  }

  // The bytes that draw its active screen on a blank terminal, for a client that cannot read its snapshots.
  escapes(): Uint8Array {
    return this.handle ? this.made(library!.comet_vt_text(this.handle, true)) : EMPTY
  }

  private made(length: number | bigint): Uint8Array {
    const made = new Uint8Array(Number(length))
    library!.comet_vt_copy_made(this.handle!, made)
    return made
  }

  dispose() {
    if (!this.handle) return
    library!.comet_vt_free(this.handle)
    this.handle = null
  }
}

const EMPTY = new Uint8Array()
