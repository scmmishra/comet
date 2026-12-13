import { TERMINAL_SNAPSHOT } from "@comet/protocol"
import { dlopen, FFIType, type Pointer, suffix } from "bun:ffi"
import { join } from "node:path"

// A client that draws nothing still reads a terminal's snapshot as the app does, through the library the app links.
const LIBRARY = join(import.meta.dir, "../../../vt/lib", `libcomet-vt.${suffix}`)

let library: ReturnType<typeof open> | undefined
const open = () => dlopen(LIBRARY, {
  comet_vt_new: { args: [FFIType.u16, FFIType.u16], returns: FFIType.ptr },
  comet_vt_free: { args: [FFIType.ptr], returns: FFIType.void },
  comet_vt_restore: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.bool },
  comet_vt_text: { args: [FFIType.ptr, FFIType.bool], returns: FFIType.u64 },
  comet_vt_copy_made: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
  comet_vt_snapshot_format: { args: [], returns: FFIType.cstring },
}).symbols

// What a client lists in its hello to read the snapshots this library writes.
export function snapshotFeature(): string {
  library ??= open()
  return `${TERMINAL_SNAPSHOT}:${library.comet_vt_snapshot_format()}`
}

// The text of the screen and history a snapshot holds, or undefined if it does not decode. A snapshot takes the size
// of the screen that restores it, so `size` is the one the client opened the terminal at.
export function snapshotText(snapshot: Uint8Array, size: { readonly cols: number; readonly rows: number }): string | undefined {
  library ??= open()
  const vt = library.comet_vt_new(size.cols, size.rows) as Pointer | null
  if (!vt) throw new Error("Comet could not make a terminal screen.")
  try {
    if (!snapshot.byteLength || !library.comet_vt_restore(vt, snapshot, snapshot.byteLength)) return undefined
    const text = new Uint8Array(Number(library.comet_vt_text(vt, false)))
    library.comet_vt_copy_made(vt, text)
    return new TextDecoder().decode(text)
  } finally {
    library.comet_vt_free(vt)
  }
}
