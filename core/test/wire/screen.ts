import { TERMINAL_SNAPSHOT } from "@comet/protocol"
import { dlopen, FFIType, type Pointer, suffix } from "bun:ffi"
import { join } from "node:path"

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

export const snapshotFeature = () => `${TERMINAL_SNAPSHOT}:${(library ??= open()).comet_vt_snapshot_format()}`

export function snapshotText(snapshot: Uint8Array, size: { readonly cols: number; readonly rows: number }): string | undefined {
  const lib = (library ??= open())
  const vt = lib.comet_vt_new(size.cols, size.rows) as Pointer | null
  if (!vt) throw new Error("Comet could not make a terminal screen.")
  try {
    if (!snapshot.byteLength || !lib.comet_vt_restore(vt, snapshot, snapshot.byteLength)) return undefined
    const text = new Uint8Array(Number(lib.comet_vt_text(vt, false)))
    lib.comet_vt_copy_made(vt, text)
    return new TextDecoder().decode(text)
  } finally {
    lib.comet_vt_free(vt)
  }
}
