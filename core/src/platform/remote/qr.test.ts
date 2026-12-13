import { expect, test } from "bun:test"
import { encodeQr } from "./qr"

const bitAt = (qr: { readonly size: number; readonly modules: string }, r: number, c: number) => qr.modules[r * qr.size + c] === "1"

function expectFinder(qr: { readonly size: number; readonly modules: string }, r0: number, c0: number) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const border = r === 0 || r === 6 || c === 0 || c === 6
      const center = r >= 2 && r <= 4 && c >= 2 && c <= 4
      expect(bitAt(qr, r0 + r, c0 + c)).toBe(border || center)
    }
  }
}

test("encodes finder, timing, dark module, and exact dimensions across versions", () => {
  const small = encodeQr("hello")
  expect(small.size).toBe(21)
  expect(small.modules.length).toBe(21 * 21)
  expectFinder(small, 0, 0)
  expectFinder(small, 0, small.size - 7)
  expectFinder(small, small.size - 7, 0)
  // Dark module at (4*version + 9, 8) -> (size - 8, 8).
  expect(bitAt(small, small.size - 8, 8)).toBe(true)
  for (let i = 8; i < small.size - 8; i++) {
    expect(bitAt(small, 6, i)).toBe(i % 2 === 0)
    expect(bitAt(small, i, 6)).toBe(i % 2 === 0)
  }

  // Deterministic and scales smoothly for a realistic Tailscale pairing URI (V4/V5).
  const uri = "comet://pair?host=shivams-mac.tailnet-1234.ts.net&ip=100.88.1.9&port=7420&code=ABCD-EFGH"
  const qr = encodeQr(uri)
  expect(qr).toEqual(encodeQr(uri))
  expect(qr.size).toBeGreaterThanOrEqual(29)
  expect(qr.modules.length).toBe(qr.size * qr.size)
  expectFinder(qr, 0, 0)
  expectFinder(qr, 0, qr.size - 7)
  expectFinder(qr, qr.size - 7, 0)

  // Version 10-M fits up to 213 bytes and rejects oversized payloads cleanly.
  const v10 = encodeQr("a".repeat(213))
  expect(v10.size).toBe(57)
  expect(() => encodeQr("a".repeat(214))).toThrow()
})
