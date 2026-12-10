export const firstLine = (text: string) => text.trim().split("\n")[0]!.trim()

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const CHARACTER_WINDOW = 32

export function textStart(text: string, limit: number): string {
  if (text.length <= limit) return text
  const from = Math.max(0, limit - CHARACTER_WINDOW)
  let end = from
  for (const { index } of graphemes.segment(text.slice(from, limit + CHARACTER_WINDOW))) {
    if (from + index > limit) break
    end = from + index
  }
  if (end === from && from > 0) end = isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit
  return text.slice(0, end)
}

export function textEnd(text: string, limit: number): string {
  if (text.length <= limit) return text
  const start = text.length - limit
  return text.slice(isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start)
}

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff
