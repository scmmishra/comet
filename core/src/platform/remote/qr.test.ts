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

function expectAlignment(qr: { readonly size: number; readonly modules: string }, r0: number, c0: number) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      expect(bitAt(qr, r0 + dr, c0 + dc)).toBe(Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
    }
  }
}

const ALIGN: Record<number, readonly number[]> = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
}

const MASK_FNS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

const BLOCK_SPEC: Record<number, { readonly g1: number; readonly d1: number; readonly g2: number; readonly d2: number }> = {
  1: { g1: 1, d1: 16, g2: 0, d2: 0 },
  2: { g1: 1, d1: 28, g2: 0, d2: 0 },
  3: { g1: 1, d1: 44, g2: 0, d2: 0 },
  4: { g1: 2, d1: 32, g2: 0, d2: 0 },
  5: { g1: 2, d1: 43, g2: 0, d2: 0 },
  6: { g1: 4, d1: 27, g2: 0, d2: 0 },
  7: { g1: 4, d1: 31, g2: 0, d2: 0 },
  8: { g1: 2, d1: 38, g2: 2, d2: 39 },
  9: { g1: 3, d1: 36, g2: 2, d2: 37 },
  10: { g1: 4, d1: 43, g2: 1, d2: 44 },
}

// Independently extracts format bits, unmasks data modules in ISO zig-zag order, de-interleaves blocks, and decodes the Byte-mode UTF-8 payload.
function decodeDataPayload(qr: { readonly size: number; readonly modules: string }): string {
  const version = (qr.size - 17) / 4
  let format = 0
  for (let i = 0; i <= 5; i++) format = (format << 1) | (bitAt(qr, 8, i) ? 1 : 0)
  format = (format << 1) | (bitAt(qr, 8, 7) ? 1 : 0)
  format = (format << 1) | (bitAt(qr, 8, 8) ? 1 : 0)
  format = (format << 1) | (bitAt(qr, 7, 8) ? 1 : 0)
  for (let i = 5; i >= 0; i--) format = (format << 1) | (bitAt(qr, i, 8) ? 1 : 0)
  const unmaskedFormat = format ^ 0x5412
  expect((unmaskedFormat >>> 13) & 3).toBe(0) // EC Level M
  const mask = (unmaskedFormat >>> 10) & 7
  const maskFn = MASK_FNS[mask]!

  const align = ALIGN[version] ?? []
  const reserved = new Set<string>()
  const reserve = (r: number, c: number) => reserved.add(`${r},${c}`)
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) reserve(r, c)
  }
  for (let r = 0; r < 9; r++) {
    for (let c = qr.size - 8; c < qr.size; c++) reserve(r, c)
  }
  for (let r = qr.size - 8; r < qr.size; r++) {
    for (let c = 0; c < 9; c++) reserve(r, c)
  }
  for (let i = 8; i < qr.size - 8; i++) {
    reserve(6, i)
    reserve(i, 6)
  }
  const first = align[0]
  const last = align[align.length - 1]
  for (const r0 of align) {
    for (const c0 of align) {
      if ((r0 === first && c0 === first) || (r0 === first && c0 === last) || (r0 === last && c0 === first)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) reserve(r0 + dr, c0 + dc)
      }
    }
  }
  if (version >= 7) {
    for (let a = 0; a < 6; a++) {
      for (let b = qr.size - 11; b < qr.size - 8; b++) {
        reserve(a, b)
        reserve(b, a)
      }
    }
  }

  const bits: number[] = []
  for (let right = qr.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const up = ((right + 1) & 2) === 0
    for (let step = 0; step < qr.size; step++) {
      const r = up ? qr.size - 1 - step : step
      for (const c of [right, right - 1]) {
        if (reserved.has(`${r},${c}`)) continue
        const bit = (bitAt(qr, r, c) ? 1 : 0) ^ (maskFn(r, c) ? 1 : 0)
        bits.push(bit)
      }
    }
  }

  // Reassemble codewords from bit stream and de-interleave data blocks before reading payload.
  const bSpec = BLOCK_SPEC[version]!
  const totalDataCw = bSpec.g1 * bSpec.d1 + bSpec.g2 * bSpec.d2
  const interleavedCw: number[] = []
  for (let i = 0; i < totalDataCw; i++) {
    let cw = 0
    for (let b = 0; b < 8; b++) cw = (cw << 1) | bits[i * 8 + b]!
    interleavedCw.push(cw)
  }
  const blockCounts = [...Array<number>(bSpec.g1).fill(bSpec.d1), ...Array<number>(bSpec.g2).fill(bSpec.d2)]
  const blocks = blockCounts.map(() => [] as number[])
  let cwPos = 0
  const maxD = Math.max(bSpec.d1, bSpec.d2)
  for (let col = 0; col < maxD; col++) {
    for (let b = 0; b < blockCounts.length; b++) {
      if (col < blockCounts[b]!) blocks[b]!.push(interleavedCw[cwPos++]!)
    }
  }
  const dataBits: number[] = []
  for (const cw of blocks.flat()) {
    for (let b = 7; b >= 0; b--) dataBits.push((cw >>> b) & 1)
  }

  let cursor = 0
  const take = (width: number) => {
    let val = 0
    for (let i = 0; i < width; i++) val = (val << 1) | dataBits[cursor++]!
    return val
  }
  expect(take(4)).toBe(0b0100)
  const count = take(version >= 10 ? 16 : 8)
  const bytes = new Uint8Array(count)
  for (let i = 0; i < count; i++) bytes[i] = take(8)
  return new TextDecoder().decode(bytes)
}

function readVersionBlock(qr: { readonly size: number; readonly modules: string }, topRight: boolean): number {
  let bits = 0
  for (let i = 17; i >= 0; i--) {
    const a = Math.floor(i / 3)
    const b = qr.size - 11 + (i % 3)
    const dark = topRight ? bitAt(qr, a, b) : bitAt(qr, b, a)
    bits = (bits << 1) | (dark ? 1 : 0)
  }
  return bits
}

test("encodes finder, timing, dark module, and decodable payloads across versions", () => {
  const small = encodeQr("hello")
  expect(small.size).toBe(21)
  expect(small.modules.length).toBe(21 * 21)
  expectFinder(small, 0, 0)
  expectFinder(small, 0, small.size - 7)
  expectFinder(small, small.size - 7, 0)
  expect(bitAt(small, small.size - 8, 8)).toBe(true)
  for (let i = 8; i < small.size - 8; i++) {
    expect(bitAt(small, 6, i)).toBe(i % 2 === 0)
    expect(bitAt(small, i, 6)).toBe(i % 2 === 0)
  }
  expect(decodeDataPayload(small)).toBe("hello")

  const uri = "comet://pair?host=shivams-mac.tailnet-1234.ts.net&ip=100.88.1.9&port=7420&code=ABCD-EFGH"
  const qr = encodeQr(uri)
  expect(qr).toEqual(encodeQr(uri))
  expect(decodeDataPayload(qr)).toBe(uri)

  // Version 7 checks alignment patterns on timing lines and standard BCH version block 0x07C94.
  const v7Payload = "p".repeat(107)
  const v7 = encodeQr(v7Payload)
  expect(v7.size).toBe(45)
  expectAlignment(v7, 6, 22)
  expectAlignment(v7, 22, 6)
  expectAlignment(v7, 22, 22)
  expectAlignment(v7, 38, 38)
  expect(readVersionBlock(v7, true)).toBe(0x07c94)
  expect(readVersionBlock(v7, false)).toBe(0x07c94)
  expect(decodeDataPayload(v7)).toBe(v7Payload)

  // Version 10-M fits up to 213 bytes (16-bit byte length) and rejects oversized payloads cleanly.
  const v10Payload = "a".repeat(213)
  const v10 = encodeQr(v10Payload)
  expect(v10.size).toBe(57)
  expectAlignment(v10, 6, 28)
  expectAlignment(v10, 28, 6)
  expect(readVersionBlock(v10, true) >>> 12).toBe(10)
  expect(readVersionBlock(v10, true)).toBe(readVersionBlock(v10, false))
  expect(decodeDataPayload(v10)).toBe(v10Payload)
  expect(() => encodeQr("a".repeat(214))).toThrow()
})
