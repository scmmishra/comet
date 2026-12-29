import { expect, test } from "bun:test"
import { DEFLATED_JSON, decodeDeflatedFrame, encodeDeflatedFrame } from "./deflated-frame"
import { PTY_INPUT, PTY_OUTPUT, PTY_REPLAY, PTY_TAKEN } from "./pty-frame"

test("a deflated frame is its kind, the size of its JSON and the deflated bytes", () => {
  const frame = encodeDeflatedFrame({ size: 0x01020304, data: new Uint8Array([9, 8]) })
  expect(frame).toEqual(new Uint8Array([5, 1, 2, 3, 4, 9, 8]))
  expect(decodeDeflatedFrame(frame)).toEqual({ size: 0x01020304, data: new Uint8Array([9, 8]) })
  // The frame may be a view into a larger buffer.
  expect(decodeDeflatedFrame(new Uint8Array([0, 0, ...frame]).subarray(2))).toEqual({ size: 0x01020304, data: new Uint8Array([9, 8]) })
})

test("no PTY frame reads as a deflated frame", () => {
  expect([PTY_OUTPUT, PTY_INPUT, PTY_TAKEN, PTY_REPLAY]).not.toContain(DEFLATED_JSON)
  expect(() => decodeDeflatedFrame(new Uint8Array([PTY_OUTPUT, 1, 0x61, 0, 0, 0]))).toThrow("Not a deflated frame")
  expect(() => decodeDeflatedFrame(new Uint8Array([DEFLATED_JSON, 0, 0, 0, 1]))).toThrow("Truncated")
})
