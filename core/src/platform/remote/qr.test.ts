import { expect, test } from "bun:test"
import type { QrMatrix } from "@comet/protocol"
import { encodeQr } from "./qr"

const bitAt = (qr: QrMatrix, r: number, c: number) => qr.modules[r * qr.size + c] === "1"

const expectFinder = (qr: QrMatrix, r0: number, c0: number) => {
  for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
    expect(bitAt(qr, r0 + r, c0 + c)).toBe(r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4))
  }
}

const expectAlignment = (qr: QrMatrix, r0: number, c0: number) => {
  for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) expect(bitAt(qr, r0 + dr, c0 + dc)).toBe(Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
}

const MASK_FNS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (_r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

const BLOCK_SPEC: Record<number, readonly [number, number, number, number]> = {
  1: [1, 16, 0, 0], 2: [1, 28, 0, 0], 3: [1, 44, 0, 0], 4: [2, 32, 0, 0], 5: [2, 43, 0, 0],
  6: [4, 27, 0, 0], 7: [4, 31, 0, 0], 8: [2, 38, 2, 39], 9: [3, 36, 2, 37], 10: [4, 43, 1, 44],
}

// Independently extracts both format copies, verifies BCH(15,5) + timing modules, unmasks zig-zag data, and decodes UTF-8.
function decodeDataPayload(qr: QrMatrix): string {
  const version = (qr.size - 17) / 4
  for (let i = 8; i < qr.size - 8; i++) {
    expect(bitAt(qr, 6, i)).toBe(i % 2 === 0)
    expect(bitAt(qr, i, 6)).toBe(i % 2 === 0)
  }
  let format1 = 0, format2 = 0
  for (let i = 0; i <= 5; i++) format1 = (format1 << 1) | (bitAt(qr, 8, i) ? 1 : 0)
  for (const [r, c] of [[8, 7], [8, 8], [7, 8]] as const) format1 = (format1 << 1) | (bitAt(qr, r, c) ? 1 : 0)
  for (let i = 5; i >= 0; i--) format1 = (format1 << 1) | (bitAt(qr, i, 8) ? 1 : 0)
  for (let i = 0; i < 7; i++) format2 = (format2 << 1) | (bitAt(qr, qr.size - 1 - i, 8) ? 1 : 0)
  for (let i = 0; i < 8; i++) format2 = (format2 << 1) | (bitAt(qr, 8, qr.size - 8 + i) ? 1 : 0)
  expect(format1).toBe(format2)

  const unmasked = format1 ^ 0x5412, mask = (unmasked >>> 10) & 7
  expect((unmasked >>> 13) & 3).toBe(0)
  let rem = mask << 10
  for (let i = 4; i >= 0; i--) if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i
  expect(format1).toBe(((mask << 10) | rem) ^ 0x5412)

  const maskFn = MASK_FNS[mask]!, res = new Uint8Array(qr.size * qr.size)
  const mark = (r0: number, c0: number, r1: number, c1: number) => { for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) res[r * qr.size + c] = 1 }
  mark(0, 0, 9, 9); mark(0, qr.size - 8, 9, qr.size); mark(qr.size - 8, 0, qr.size, 9)
  for (let i = 8; i < qr.size - 8; i++) res[6 * qr.size + i] = res[i * qr.size + 6] = 1
  const align = version === 1 ? [] : version < 7 ? [6, qr.size - 7] : [6, (qr.size - 1) / 2, qr.size - 7], last = align.at(-1)
  for (const r0 of align) for (const c0 of align) if (!((r0 === 6 && (c0 === 6 || c0 === last)) || (r0 === last && c0 === 6))) mark(r0 - 2, c0 - 2, r0 + 3, c0 + 3)
  if (version >= 7) { mark(0, qr.size - 11, 6, qr.size - 8); mark(qr.size - 11, 0, qr.size - 8, 6) }

  const bits: number[] = []
  for (let right = qr.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0, up = ((right + 1) & 2) === 0; step < qr.size; step++) {
      const r = up ? qr.size - 1 - step : step
      for (const c of [right, right - 1]) if (!res[r * qr.size + c]) bits.push((bitAt(qr, r, c) ? 1 : 0) ^ (maskFn(r, c) ? 1 : 0))
    }
  }
  const [g1, d1, g2, d2] = BLOCK_SPEC[version]!, blockCounts = [...Array<number>(g1).fill(d1), ...Array<number>(g2).fill(d2)], blocks = blockCounts.map(() => [] as number[])
  for (let col = 0, cwPos = 0; col < Math.max(d1, d2); col++) for (let b = 0; b < blockCounts.length; b++) if (col < blockCounts[b]!) {
    let cw = 0
    for (let i = 0; i < 8; i++) cw = (cw << 1) | bits[cwPos * 8 + i]!
    blocks[b]!.push(cw); cwPos++
  }
  const dataBits = blocks.flat().flatMap((cw) => Array.from({ length: 8 }, (_, b) => (cw >>> (7 - b)) & 1))
  let cursor = 0
  const take = (w: number) => { let v = 0; for (let i = 0; i < w; i++) v = (v << 1) | dataBits[cursor++]!; return v }
  expect(take(4)).toBe(0b0100)
  return new TextDecoder().decode(Uint8Array.from({ length: take(version >= 10 ? 16 : 8) }, () => take(8)))
}

function readVersionBlock(qr: QrMatrix, topRight: boolean): number {
  let bits = 0
  for (let i = 17; i >= 0; i--) bits = (bits << 1) | ((topRight ? bitAt(qr, Math.floor(i / 3), qr.size - 11 + (i % 3)) : bitAt(qr, qr.size - 11 + (i % 3), Math.floor(i / 3))) ? 1 : 0)
  return bits
}

test("encodes finder, timing, dark module, and decodable payloads across versions", () => {
  const small = encodeQr("hello")
  expect(small.size).toBe(21); expect(small.modules.length).toBe(21 * 21)
  expectFinder(small, 0, 0); expectFinder(small, 0, small.size - 7); expectFinder(small, small.size - 7, 0)
  expect(bitAt(small, small.size - 8, 8)).toBe(true)
  expect(decodeDataPayload(small)).toBe("hello")

  const uri = "comet://pair?host=shivams-mac.tailnet-1234.ts.net&ip=100.88.1.9&port=7420&code=ABCD-EFGH", qr = encodeQr(uri)
  expect(qr).toEqual(encodeQr(uri)); expect(decodeDataPayload(qr)).toBe(uri)

  // Version 7 checks alignment patterns on timing lines and standard BCH version block 0x07C94.
  const v7Payload = "p".repeat(107), v7 = encodeQr(v7Payload)
  expect(v7.size).toBe(45)
  for (const [r, c] of [[6, 22], [22, 6], [22, 22], [38, 38]] as const) expectAlignment(v7, r, c)
  expect(readVersionBlock(v7, true)).toBe(0x07c94); expect(readVersionBlock(v7, false)).toBe(0x07c94); expect(decodeDataPayload(v7)).toBe(v7Payload)

  // Version 10-M fits up to 213 bytes (16-bit byte length) and rejects oversized payloads cleanly.
  const v10Payload = "a".repeat(213), v10 = encodeQr(v10Payload)
  expect(v10.size).toBe(57); expectAlignment(v10, 6, 28); expectAlignment(v10, 28, 6)
  expect(readVersionBlock(v10, true) >>> 12).toBe(10); expect(readVersionBlock(v10, true)).toBe(readVersionBlock(v10, false))
  expect(decodeDataPayload(v10)).toBe(v10Payload)
  expect(() => encodeQr("a".repeat(214))).toThrow()
})
