import { stringField } from "../../platform/text"

export function skillDescription(raw: string): string {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!match) return ""
  try { return stringField(Bun.YAML.parse(match[1]!), "description") ?? "" } catch { return "" }
}
