// The kinds below 5 are PTY frames (`pty-frame.ts`).
export const DEFLATED_JSON = 5
const HEADER_BYTES = 5

export interface DeflatedFrame {
  /** The bytes of the JSON once inflated, so a client can refuse a frame, or make room for it, before it inflates it. */
  readonly size: number
  /** Raw deflate, with no zlib or gzip header. */
  readonly data: Uint8Array
}

export function encodeDeflatedFrame({ size, data }: DeflatedFrame): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + data.byteLength)
  out[0] = DEFLATED_JSON
  new DataView(out.buffer).setUint32(1, size, false)
  out.set(data, HEADER_BYTES)
  return out
}

export function decodeDeflatedFrame(frame: Uint8Array): DeflatedFrame {
  if (frame.byteLength <= HEADER_BYTES) throw new Error(`Truncated deflated frame (${frame.byteLength} bytes)`)
  if (frame[0] !== DEFLATED_JSON) throw new Error(`Not a deflated frame: kind ${frame[0]}`)
  return { size: new DataView(frame.buffer, frame.byteOffset).getUint32(1, false), data: frame.subarray(HEADER_BYTES) }
}
