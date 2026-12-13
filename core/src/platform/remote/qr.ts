import type { QrMatrix } from "@comet/protocol"

// ISO/IEC 18004 Byte mode, EC Level M, Versions 1..10: [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data].
const SPECS: readonly (readonly [number, number, number, number, number])[] = [
  [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
]

const GF_EXP = new Uint8Array(512), GF_LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++, x = x & 0x80 ? ((x << 1) ^ 0x11d) & 0xff : (x << 1) & 0xff) GF_EXP[i] = GF_EXP[i + 255] = x, GF_LOG[x] = i
const gfMul = (a: number, b: number) => (a && b ? GF_EXP[GF_LOG[a]! + GF_LOG[b]!]! : 0)

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = new Uint8Array([1])
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(gen.length + 1)
    for (let j = 0; j < gen.length; j++) { next[j]! ^= gen[j]!; next[j + 1]! ^= gfMul(gen[j]!, GF_EXP[i]!) }
    gen = next
  }
  const buf = new Uint8Array(data.length + ecCount)
  buf.set(data)
  for (let i = 0; i < data.length; i++) if (buf[i]) for (let j = 0, c = buf[i]!; j < gen.length; j++) buf[i + j]! ^= gfMul(gen[j]!, c)
  return buf.subarray(data.length)
}

function encodeDataBits(bytes: Uint8Array, dataCw: number, version: number): Uint8Array {
  const out = new Uint8Array(dataCw)
  let bitPos = 0
  const push = (v: number, w: number) => { for (let i = w - 1; i >= 0; i--, bitPos++) if ((v >>> i) & 1) out[bitPos >> 3]! |= 1 << (7 - (bitPos & 7)) }
  push(0b0100, 4); push(bytes.length, version >= 10 ? 16 : 8)
  for (const byte of bytes) push(byte, 8)
  bitPos = Math.min(dataCw * 8, bitPos + 4)
  for (let i = 0, bytePos = (bitPos + 7) >> 3; bytePos < dataCw; bytePos++, i++) out[bytePos] = i & 1 ? 0x11 : 0xec
  return out
}

function interleave(data: Uint8Array, [ecPerBlock, g1b, g1d, g2b, g2d]: readonly [number, number, number, number, number]): number[] {
  const blocks: { data: Uint8Array; ec: Uint8Array }[] = []
  for (let offset = 0, g = 0; g < 2; g++) {
    const [count, size] = g ? [g2b, g2d] : [g1b, g1d]
    for (let i = 0; i < count; i++, offset += size) { const s = data.subarray(offset, offset + size); blocks.push({ data: s, ec: rsRemainder(s, ecPerBlock) }) }
  }
  const out: number[] = []
  for (let i = 0; i < Math.max(g1d, g2d); i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!)
  for (let i = 0; i < ecPerBlock; i++) for (const b of blocks) out.push(b.ec[i]!)
  return out
}

function bchEncode(data: number, totalBits: number, poly: number, dataBits: number): number {
  const msb = totalBits - dataBits
  let rem = data << msb
  for (let i = dataBits - 1; i >= 0; i--) if ((rem >>> (i + msb)) & 1) rem ^= poly << i
  return (data << msb) | rem
}

function buildFunctionGrid(size: number, version: number) {
  const modules = new Uint8Array(size * size), reserved = new Uint8Array(size * size)
  const set = (r: number, c: number, dark: boolean) => { modules[r * size + c] = dark ? 1 : 0; reserved[r * size + c] = 1 }
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const r = r0 + dr, c = c0 + dc
      if (r >= 0 && r < size && c >= 0 && c < size) set(r, c, dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)))
    }
  }
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
  set(size - 8, 8, true)
  const align = version === 1 ? [] : version < 7 ? [6, size - 7] : [6, (size - 1) / 2, size - 7], last = align.at(-1)
  for (const r0 of align) for (const c0 of align) {
    if (!((r0 === 6 && (c0 === 6 || c0 === last)) || (r0 === last && c0 === 6))) {
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
    }
  }
  for (let i = 0; i <= 8; i++) if (i !== 6) reserved[8 * size + i] = reserved[i * size + 8] = 1
  for (let i = 0; i < 8; i++) reserved[8 * size + (size - 1 - i)] = 1
  for (let i = 0; i < 7; i++) reserved[(size - 1 - i) * size + 8] = 1
  if (version >= 7) {
    for (let i = 0, bits = bchEncode(version, 18, 0x1f25, 6); i < 18; i++) {
      const a = Math.floor(i / 3), b = size - 11 + (i % 3), bit = Boolean((bits >>> i) & 1)
      set(a, b, bit); set(b, a, bit)
    }
  }
  return { modules, reserved }
}

function writeFormat(grid: Uint8Array, size: number, mask: number) {
  const bits = bchEncode(mask, 15, 0x537, 5) ^ 0x5412
  for (let i = 0; i < 15; i++) {
    const b = (bits >>> (14 - i)) & 1
    grid[(i <= 7 ? 8 : i === 8 ? 7 : 14 - i) * size + (i < 6 ? i : i === 6 ? 7 : 8)] = b
    grid[(i < 7 ? size - 1 - i : 8) * size + (i < 7 ? 8 : size - 15 + i)] = b
  }
}

const MASKS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (_r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

function penaltyScore(grid: Uint8Array, size: number): number {
  let score = 0, dark = 0
  const at = (r: number, c: number) => grid[r * size + c]!
  for (let i = 0; i < size; i++) {
    let runH = 1, runV = 1, winH = at(i, 0), winV = at(0, i)
    for (let j = 1; j < size; j++) {
      const h = at(i, j), v = at(j, i)
      runH = h === at(i, j - 1) ? runH + 1 : (score += runH >= 5 ? runH - 2 : 0, 1)
      runV = v === at(j - 1, i) ? runV + 1 : (score += runV >= 5 ? runV - 2 : 0, 1)
      winH = ((winH << 1) | h) & 0x7ff; winV = ((winV << 1) | v) & 0x7ff
      if (j >= 10 && (winH === 0b10111010000 || winH === 0b00001011101)) score += 40
      if (j >= 10 && (winV === 0b10111010000 || winV === 0b00001011101)) score += 40
      if (i < size - 1 && h === at(i, j - 1) && h === at(i + 1, j - 1) && h === at(i + 1, j)) score += 3
    }
    if (runH >= 5) score += runH - 2
    if (runV >= 5) score += runV - 2
  }
  for (const v of grid) dark += v
  return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10
}

export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const idx = SPECS.findIndex(([, g1b, g1d, g2b, g2d], i) => (i + 1 >= 10 ? 20 : 12) + bytes.length * 8 <= (g1b * g1d + g2b * g2d) * 8)
  if (idx < 0) throw new Error("Pairing URI is too long for QR version 10.")

  const spec = SPECS[idx]!, version = idx + 1, size = 17 + version * 4, dataCw = spec[1] * spec[2] + spec[3] * spec[4]
  const { modules, reserved } = buildFunctionGrid(size, version), codewords = interleave(encodeDataBits(bytes, dataCw, version), spec)
  // Place data zig-zag bottom-to-top, right-to-left, skipping column 6.
  for (let right = size - 1, bit = 0, total = codewords.length * 8; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0, up = ((right + 1) & 2) === 0; step < size; step++) {
      const r = up ? size - 1 - step : step
      for (const c of [right, right - 1]) {
        if (!reserved[r * size + c]) modules[r * size + c] = bit < total ? (codewords[bit >> 3]! >>> (7 - (bit++ & 7))) & 1 : (bit++, 0)
      }
    }
  }
  let best = modules, bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < MASKS.length; mask++) {
    const fn = MASKS[mask]!, cand = new Uint8Array(modules)
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!reserved[r * size + c] && fn(r, c)) cand[r * size + c]! ^= 1
    writeFormat(cand, size, mask)
    const score = penaltyScore(cand, size)
    if (score < bestScore) { bestScore = score; best = cand }
  }
  let out = ""
  for (const bit of best) out += bit ? "1" : "0"
  return { size, modules: out }
}
