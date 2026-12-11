const encoder = new TextEncoder()
// A leading byte-order mark is part of an id, so the decoder must keep it.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export const PTY_OUTPUT = 1
export const PTY_INPUT = 2
export const PTY_TAKEN = 3
export const PTY_REPLAY = 4

export type PtyFrame =
  | { readonly type: "terminal.output"; readonly id: string; readonly data: Uint8Array }
  | { readonly type: "terminal.input"; readonly id: string; readonly data: Uint8Array }
  | { readonly type: "terminal.taken"; readonly id: string; readonly bytes: number }
  | { readonly type: "terminal.replay"; readonly id: string; readonly data: Uint8Array }

function encodeFrame(kind: number, id: string, payload: Uint8Array): Uint8Array {
  const idBytes = encoder.encode(id)
  if (idBytes.byteLength === 0 || idBytes.byteLength > 255) {
    throw new Error(`Invalid PTY terminal id length: ${idBytes.byteLength}`)
  }
  const out = new Uint8Array(2 + idBytes.byteLength + payload.byteLength)
  out[0] = kind
  out[1] = idBytes.byteLength
  out.set(idBytes, 2)
  out.set(payload, 2 + idBytes.byteLength)
  return out
}

export function encodePtyOutput(id: string, data: Uint8Array): Uint8Array {
  return encodeFrame(PTY_OUTPUT, id, data)
}

export function encodePtyReplay(id: string, data: Uint8Array): Uint8Array {
  return encodeFrame(PTY_REPLAY, id, data)
}

export function encodePtyInput(id: string, data: Uint8Array | string): Uint8Array {
  return encodeFrame(PTY_INPUT, id, typeof data === "string" ? encoder.encode(data) : data)
}

export function encodePtyTaken(id: string, bytes: number): Uint8Array {
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > 0xffff_ffff) {
    throw new Error(`Invalid PTY taken byte count: ${bytes}`)
  }
  const payload = new Uint8Array(4)
  new DataView(payload.buffer).setUint32(0, bytes, false)
  return encodeFrame(PTY_TAKEN, id, payload)
}

export function decodePtyFrame(frame: Uint8Array): PtyFrame {
  if (frame.byteLength < 2) throw new Error(`Truncated PTY frame (${frame.byteLength} bytes)`)
  const kind = frame[0]!
  const idLen = frame[1]!
  if (idLen === 0 || 2 + idLen > frame.byteLength) {
    throw new Error(`Invalid PTY frame id length ${idLen} for ${frame.byteLength}-byte frame`)
  }
  const id = decoder.decode(frame.subarray(2, 2 + idLen))
  const payload = frame.subarray(2 + idLen)
  switch (kind) {
    case PTY_OUTPUT:
      return { type: "terminal.output", id, data: payload }
    case PTY_INPUT:
      return { type: "terminal.input", id, data: payload }
    case PTY_TAKEN: {
      if (payload.byteLength !== 4) {
        throw new Error(`Invalid terminal.taken payload length ${payload.byteLength}`)
      }
      const bytes = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, false)
      return { type: "terminal.taken", id, bytes }
    }
    case PTY_REPLAY:
      return { type: "terminal.replay", id, data: payload }
    default:
      throw new Error(`Unknown PTY binary frame kind: ${kind}`)
  }
}
