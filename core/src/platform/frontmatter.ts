import { stringField } from "./text"

export function skillFrontmatter(raw: string): { readonly name?: string; readonly description?: string } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!match) return {}
  try { const fields = Bun.YAML.parse(match[1]!); return { name: stringField(fields, "name"), description: stringField(fields, "description") } } catch { return {} }
}
