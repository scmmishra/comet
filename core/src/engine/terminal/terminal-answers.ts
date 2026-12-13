import type { TerminalHost } from "@comet/protocol"
import { Terminal } from "@xterm/headless"

export interface Size { readonly cols: number; readonly rows: number }
type Rgb = readonly [number, number, number]

const BEL = 0x07, ESC = 0x1b, BACKSLASH = 0x5c, OSC = 0x5d, SEMICOLON = 0x3b
const ST = "\x1b\\"
const HELD = new Uint8Array([ESC])
const FOREGROUND = 256, BACKGROUND = 257, CURSOR = 258
const DYNAMIC: Record<number, number> = { 10: FOREGROUND, 11: BACKGROUND, 12: CURSOR }
const ANSWERED = new Set(["4", "10", "11", "12"])
const LONGEST_ASKING = 2
const PALETTE = 16
// Past this much unparsed output the core drops output rather than hold it, and answers from a screen that may be off.
const BEHIND = 1024 * 1024
const HEX = /^#[0-9a-f]{6}$/i
// The app's emulator, alacritty_terminal 0.26, gave these answers before the core did, and programs may rely on them.
const PRIMARY_ATTRIBUTES = "\x1b[?6c"
const SECONDARY_ATTRIBUTES = "\x1b[>0;2600;1c"

// A program asks its terminal questions, such as where the cursor is. The core answers them for every terminal, so a
// program gets its answer whether or not a client draws the terminal.
export class TerminalAnswers {
  private readonly term: Terminal
  private readonly colors = new Map<number, Rgb>()
  // The parser reports no terminator, and a colour answer must end the way its question did. A write ends at the
  // terminator of each OSC that may ask for a colour, and this lists those still to parse. The parser ends an OSC at the
  // ESC of its ST, so such an ESC that ends a read waits for the next one.
  private readonly ends: string[] = []
  private held = false
  private escaped = false
  // The OSC being read: its number so far, then whether it may ask for a colour once the number ends.
  private osc: { number: string; asks?: boolean } | undefined
  private unparsed = 0

  constructor(size: Size, private readonly host: () => TerminalHost | undefined, answer: (reply: string) => void) {
    // xterm passes a size question to no handler unless a window option allows it.
    this.term = new Terminal({ ...size, scrollback: 0, allowProposedApi: true, windowOptions: { getWinSizePixels: true, getWinSizeChars: true } })
    this.term.onData(answer)
    const parser = this.term.parser
    parser.registerCsiHandler({ final: "c" }, (params) => (params[0] ?? 0) === 0 && (answer(PRIMARY_ATTRIBUTES), true))
    parser.registerCsiHandler({ prefix: ">", final: "c" }, (params) => (params[0] ?? 0) === 0 && (answer(SECONDARY_ATTRIBUTES), true))
    parser.registerCsiHandler({ final: "n" }, (params) => params[0] === 6 && (answer(this.position()), true))
    // The app's emulator left these unanswered, and xterm would answer them.
    parser.registerCsiHandler({ prefix: "?", final: "n" }, () => true)
    parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true)
    parser.registerCsiHandler({ final: "t" }, (params) => { const reply = this.size(params[0]); if (reply === undefined) return false; if (reply) answer(reply); return true })
    parser.registerOscHandler(4, (data) => { this.indexed(data, answer); return true })
    for (const code of [10, 11, 12]) parser.registerOscHandler(code, (data) => { this.dynamic(code, data, answer); return true })
    parser.registerOscHandler(104, (data) => { this.resetIndexed(data); return true })
    for (const code of [110, 111, 112]) parser.registerOscHandler(code, () => { this.colors.delete(DYNAMIC[code - 100]!); return true })
  }

  write(read: Uint8Array) {
    if (!read.byteLength) return
    const bytes = this.held ? Buffer.concat([HELD, read]) : read
    this.held = false
    let start = 0
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]!, osc = this.osc
      // An ESC ends an OSC. With a backslash it is the ST that ends a question, and with a bracket it starts an OSC.
      if (this.escaped) {
        this.escaped = byte === ESC
        if (osc) {
          this.osc = undefined
          if (byte === BACKSLASH && osc.asks) { this.piece(bytes.subarray(start, i + 1), ST); start = i + 1 }
        }
        if (byte === OSC) this.osc = { number: "" }
        continue
      }
      if (byte === ESC) { this.escaped = true; continue }
      if (!osc) continue
      if (osc.asks === undefined && byte >= 0x30 && byte <= 0x39) {
        // A number longer than any question's can never ask one, and must not grow without end.
        if (osc.number.length < LONGEST_ASKING) osc.number += String.fromCharCode(byte)
        else osc.asks = false
        continue
      }
      osc.asks ??= byte === SEMICOLON && ANSWERED.has(osc.number)
      if (byte !== BEL) continue
      this.osc = undefined
      if (osc.asks) { this.piece(bytes.subarray(start, i + 1), "\x07"); start = i + 1 }
    }
    let end = bytes.length
    if (this.escaped && this.osc?.asks) { this.held = true; this.escaped = false; end-- }
    if (start < end) this.piece(bytes.subarray(start, end), "")
  }

  resize({ cols, rows }: Size) { if (cols > 0 && rows > 0) this.term.resize(cols, rows) }
  dispose() { this.term.dispose() }

  private piece(bytes: Uint8Array, end: string) {
    if (this.unparsed > BEHIND) return
    this.ends.push(end)
    this.unparsed += bytes.byteLength
    this.term.write(bytes, () => { this.ends.shift(); this.unparsed -= bytes.byteLength })
  }

  private end() { return this.ends[0] || "\x07" }

  // xterm reports one column past the edge while a line waits to wrap. The app's emulator reported the last column.
  private position() {
    const buffer = this.term.buffer.active
    return `\x1b[${buffer.cursorY + 1};${Math.min(buffer.cursorX, this.term.cols - 1) + 1}R`
  }

  // undefined leaves the question to xterm. An empty answer means the core knows no answer, and stays silent.
  private size(kind: number | number[] | undefined) {
    if (kind === 18) return `\x1b[8;${this.term.rows};${this.term.cols}t`
    if (kind !== 14) return undefined
    const cell = this.host()?.cell
    return cell ? `\x1b[4;${this.term.rows * cell.height};${this.term.cols * cell.width}t` : ""
  }

  private indexed(data: string, answer: (reply: string) => void) {
    const parts = data.split(";")
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const index = Number(parts[i]), spec = parts[i + 1]!
      if (!/^\d+$/.test(parts[i]!) || index > 255) continue
      if (spec === "?") { const rgb = this.color(index); if (rgb) answer(report(`4;${index}`, rgb, this.end())) }
      else { const rgb = parseColor(spec); if (rgb) this.colors.set(index, rgb) }
    }
  }

  private dynamic(code: number, data: string, answer: (reply: string) => void) {
    if (!data) return
    for (const spec of data.split(";")) {
      const index = DYNAMIC[code]
      if (index === undefined) return
      if (spec === "?") { const rgb = this.color(index); if (rgb) answer(report(`${code}`, rgb, this.end())) }
      else { const rgb = parseColor(spec); if (rgb) this.colors.set(index, rgb) }
      code++
    }
  }

  private resetIndexed(data: string) {
    if (!data) { for (let i = 0; i < 256; i++) this.colors.delete(i); return }
    for (const part of data.split(";")) if (/^\d+$/.test(part)) this.colors.delete(Number(part))
  }

  // A colour the program set comes first, then the app's theme. The cursor takes the theme's text colour.
  private color(index: number): Rgb | undefined {
    const set = this.colors.get(index)
    if (set) return set
    if (index >= PALETTE && index < 256) return xterm(index)
    const theme = this.host()?.colors
    if (!theme) return undefined
    const hex = index < PALETTE ? theme.palette[index] : index === BACKGROUND ? theme.background : theme.foreground
    return hex ? parseColor(hex) : undefined
  }
}

export function validHost(value: unknown): value is TerminalHost {
  if (typeof value !== "object" || value === null) return false
  const { colors, cell } = value as Record<string, unknown>
  if (typeof colors !== "object" || colors === null || typeof cell !== "object" || cell === null) return false
  const { foreground, background, palette } = colors as Record<string, unknown>
  const { width, height } = cell as Record<string, unknown>
  const hex = (v: unknown) => typeof v === "string" && HEX.test(v)
  const pixels = (v: unknown) => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536
  return hex(foreground) && hex(background) && Array.isArray(palette) && palette.length === PALETTE && palette.every(hex) && pixels(width) && pixels(height)
}

const report = (prefix: string, [r, g, b]: Rgb, end: string) => {
  const twice = (v: number) => v.toString(16).padStart(2, "0").repeat(2)
  return `\x1b]${prefix};rgb:${twice(r)}/${twice(g)}/${twice(b)}${end}`
}

// The forms X11 reads: rgb:r/g/b with 1 to 4 hex digits a part, and #rgb with 1 to 4 digits a part.
export function parseColor(spec: string): Rgb | undefined {
  const rgb = /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i.exec(spec)
  if (rgb) return [rgb[1]!, rgb[2]!, rgb[3]!].map((part) => Math.floor((255 * parseInt(part, 16)) / (16 ** part.length - 1))) as unknown as Rgb
  const hash = /^#((?:[0-9a-f]{3}){1,4})$/i.exec(spec)
  if (!hash) return undefined
  const digits = hash[1]!, n = digits.length / 3
  return [0, 1, 2].map((i) => parseInt(digits.slice(i * n, i * n + n).padEnd(2, "0").slice(0, 2), 16)) as unknown as Rgb
}

function xterm(index: number): Rgb {
  if (index >= 232) { const v = 8 + (index - 232) * 10; return [v, v, v] }
  const n = index - PALETTE, level = (v: number) => (v === 0 ? 0 : 55 + v * 40)
  return [level(Math.floor(n / 36)), level(Math.floor(n / 6) % 6), level(n % 6)]
}
