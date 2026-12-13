import type { QrMatrix } from "@comet/protocol"

// ISO/IEC 18004 Byte mode, EC Level M, Versions 1..10.
interface VersionSpec {
  readonly version: number
  readonly dataCodewords: number
  readonly ecPerBlock: number
  readonly group1Blocks: number
  readonly group1Data: number
  readonly group2Blocks: number
  readonly group2Data: number
  readonly align: readonly number[]
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 16, ecPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0, align: [] },
  { version: 2, dataCodewords: 28, ecPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0, align: [6, 18] },
  { version: 3, dataCodewords: 44, ecPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0, align: [6, 22] },
  { version: 4, dataCodewords: 64, ecPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0, align: [6, 26] },
  { version: 5, dataCodewords: 86, ecPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0, align: [6, 30] },
  { version: 6, dataCodewords: 108, ecPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0, align: [6, 34] },
  { version: 7, dataCodewords: 124, ecPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0, align: [6, 22, 38] },
  { version: 8, dataCodewords: 154, ecPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39, align: [6, 24, 42] },
  { version: 9, dataCodewords: 182, ecPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37, align: [6, 26, 46] },
  { version: 10, dataCodewords: 216, ecPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44, align: [6, 28, 50] },
]

// GF(256) with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x
  GF_EXP[i + 255] = x
  GF_LOG[x] = i
  x = x & 0x80 ? ((x << 1) ^ 0x11d) & 0xff : (x << 1) & 0xff
}

const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!)

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!
      next[j + 1]! ^= gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount)
  const buf = new Uint8Array(data.length + ecCount)
  buf.set(data)
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i]!
    if (coef === 0) continue
    for (let j = 0; j < gen.length; j++) buf[i + j]! ^= gfMul(gen[j]!, coef)
  }
  return buf.slice(data.length)
}

function encodeDataBits(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalBits = spec.dataCodewords * 8
  const bits: number[] = []
  const push = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  // Byte mode indicator (0100) + 8-bit count for V1..V9 or 16-bit count for V10+.
  push(0b0100, 4)
  push(bytes.length, spec.version >= 10 ? 16 : 8)
  for (const byte of bytes) push(byte, 8)
  const terminator = Math.min(4, totalBits - bits.length)
  push(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)
  const padBytes = [0xec, 0x11]
  for (let i = 0; bits.length < totalBits; i++) push(padBytes[i % 2]!, 8)

  const out = new Uint8Array(spec.dataCodewords)
  for (let i = 0; i < spec.dataCodewords; i++) {
    let byte = 0
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!
    out[i] = byte
  }
  return out
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): number[] {
  const blocks: { data: Uint8Array; ec: Uint8Array }[] = []
  let offset = 0
  const pushBlocks = (count: number, size: number) => {
    for (let i = 0; i < count; i++) {
      const slice = data.slice(offset, offset + size)
      offset += size
      blocks.push({ data: slice, ec: rsRemainder(slice, spec.ecPerBlock) })
    }
  }
  pushBlocks(spec.group1Blocks, spec.group1Data)
  pushBlocks(spec.group2Blocks, spec.group2Data)

  const out: number[] = []
  const maxData = Math.max(spec.group1Data, spec.group2Data)
  for (let i = 0; i < maxData; i++) {
    for (const block of blocks) if (i < block.data.length) out.push(block.data[i]!)
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of blocks) out.push(block.ec[i]!)
  }
  return out
}

function buildFunctionGrid(size: number, spec: VersionSpec) {
  const modules = new Uint8Array(size * size)
  const reserved = new Uint8Array(size * size)
  const set = (r: number, c: number, dark: boolean) => {
    modules[r * size + c] = dark ? 1 : 0
    reserved[r * size + c] = 1
  }
  const finder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        set(r, c, inBox && (border || inner))
      }
    }
  }
  finder(0, 0)
  finder(0, size - 7)
  finder(size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  set(size - 8, 8, true)

  const first = spec.align[0]
  const last = spec.align[spec.align.length - 1]
  for (const r0 of spec.align) {
    for (const c0 of spec.align) {
      if ((r0 === first && c0 === first) || (r0 === first && c0 === last) || (r0 === last && c0 === first)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          set(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format info cells around finders; filled once mask is chosen.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8 * size + i] = 1
      reserved[i * size + 8] = 1
    }
  }
  for (let i = 0; i < 8; i++) reserved[8 * size + (size - 1 - i)] = 1
  for (let i = 0; i < 7; i++) reserved[(size - 1 - i) * size + 8] = 1

  if (spec.version >= 7) {
    const bits = bchEncode(spec.version, 18, 0x1f25, 6)
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((bits >>> i) & 1)
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      set(a, b, bit)
      set(b, a, bit)
    }
  }
  return { modules, reserved }
}

function bchEncode(data: number, totalBits: number, poly: number, dataBits: number): number {
  let rem = data << (totalBits - dataBits)
  const msb = totalBits - dataBits
  for (let i = dataBits - 1; i >= 0; i--) {
    if ((rem >>> (i + msb)) & 1) rem ^= poly << i
  }
  return (data << msb) | rem
}

function writeFormat(grid: Uint8Array, size: number, mask: number) {
  // EC Level M indicator = 00.
  const bits = bchEncode(mask, 15, 0x537, 5) ^ 0x5412
  for (let i = 0; i <= 5; i++) grid[8 * size + i] = (bits >>> (14 - i)) & 1
  grid[8 * size + 7] = (bits >>> 8) & 1
  grid[8 * size + 8] = (bits >>> 7) & 1
  grid[7 * size + 8] = (bits >>> 6) & 1
  for (let i = 0; i < 6; i++) grid[(5 - i) * size + 8] = (bits >>> (5 - i)) & 1

  for (let i = 0; i < 7; i++) grid[(size - 1 - i) * size + 8] = (bits >>> (14 - i)) & 1
  for (let i = 0; i < 8; i++) grid[8 * size + (size - 8 + i)] = (bits >>> (7 - i)) & 1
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

function penaltyScore(grid: Uint8Array, size: number): number {
  let score = 0
  const at = (r: number, c: number) => grid[r * size + c]!
  for (let line = 0; line < size; line++) {
    let runH = 1, runV = 1
    for (let i = 1; i < size; i++) {
      if (at(line, i) === at(line, i - 1)) runH++
      else { if (runH >= 5) score += runH - 2; runH = 1 }
      if (at(i, line) === at(i - 1, line)) runV++
      else { if (runV >= 5) score += runV - 2; runV = 1 }
    }
    if (runH >= 5) score += runH - 2
    if (runV >= 5) score += runV - 2
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3
    }
  }
  const matchesFinder = (get: (k: number) => number, start: number) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
    return p1.every((b, k) => get(start + k) === b) || p2.every((b, k) => get(start + k) === b)
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matchesFinder((k) => at(r, k), c)) score += 40
      if (matchesFinder((k) => at(k, r), c)) score += 40
    }
  }
  let dark = 0
  for (const v of grid) dark += v
  const percent = (dark * 100) / (size * size)
  score += Math.min(Math.abs(Math.floor(percent / 5) * 5 - 50), Math.abs(Math.ceil(percent / 5) * 5 - 50)) * 2
  return score
}

export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSIONS.find((v) => {
    const headerBits = 4 + (v.version >= 10 ? 16 : 8)
    return headerBits + bytes.length * 8 <= v.dataCodewords * 8
  })
  if (!spec) throw new Error("Pairing URI is too long for QR version 10.")

  const size = 17 + spec.version * 4
  const { modules, reserved } = buildFunctionGrid(size, spec)
  const codewords = interleaveCodewords(encodeDataBits(bytes, spec), spec)

  // Place data zig-zag bottom-to-top, right-to-left, skipping column 6.
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const up = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step
      for (const c of [right, right - 1]) {
        if (reserved[r * size + c]) continue
        const bit = bitIndex < totalBits ? (codewords[bitIndex >> 3]! >>> (7 - (bitIndex & 7))) & 1 : 0
        modules[r * size + c] = bit
        bitIndex++
      }
    }
  }

  let bestGrid = modules
  let bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < MASK_FNS.length; mask++) {
    const fn = MASK_FNS[mask]!
    const candidate = new Uint8Array(modules)
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r * size + c] && fn(r, c)) candidate[r * size + c]! ^= 1
      }
    }
    writeFormat(candidate, size, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestGrid = candidate
    }
  }

  let out = ""
  for (const bit of bestGrid) out += bit ? "1" : "0"
  return { size, modules: out }
}
