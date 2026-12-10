export const firstLine = (text: string) => text.trim().split("\n")[0]!.trim()
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
export const trimString = (value: unknown): string | undefined => (typeof value === "string" ? value.trim() || undefined : undefined)
export const stringField = (obj: unknown, key: string): string | undefined => (isRecord(obj) ? trimString(obj[key]) : undefined)
export const truncate = (text: string, limit: number) => (text.length > limit ? `${textStart(text, limit)}…` : text)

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
  if (end === from && from > 0) end = text.charCodeAt(limit - 1) >= 0xd800 && text.charCodeAt(limit - 1) <= 0xdbff ? limit - 1 : limit
  return text.slice(0, end)
}

export function textEnd(text: string, limit: number): string {
  if (text.length <= limit) return text
  const start = text.length - limit
  return text.slice(text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff ? start + 1 : start)
}
