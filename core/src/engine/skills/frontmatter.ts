export function skillDescription(raw: string): string {
  const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  const open = /^---\r?\n/.exec(clean)
  if (!open) return ""
  const afterOpen = clean.slice(open[0].length)
  const close = /\r?\n---(?:\r?\n|$)/.exec(afterOpen)
  if (!close) return ""
  return parseFrontmatter(afterOpen.slice(0, close.index)).get("description")?.trim() ?? ""
}

function parseFrontmatter(frontmatter: string): Map<string, string> {
  const fields = new Map<string, string>()
  const lines = frontmatter.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim() || /^\s*#/.test(line)) {
      i++
      continue
    }
    const keyMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!keyMatch) {
      i++
      continue
    }
    const key = keyMatch[1]!
    const rest = keyMatch[2]!.trim()
    const blockMatch = /^([|>])([-+]?)$/.exec(rest)

    if (blockMatch) {
      const folded = blockMatch[1] === ">"
      const chomp = blockMatch[2]
      i++
      const collected: { indent: number; text: string }[] = []
      while (i < lines.length) {
        const next = lines[i]!
        if (!next.trim()) {
          collected.push({ indent: Infinity, text: "" })
          i++
          continue
        }
        const indent = /^(\s*)/.exec(next)![1]!.length
        if (indent === 0) break
        collected.push({ indent, text: next })
        i++
      }
      const minIndent = collected.reduce((min, item) => (item.text ? Math.min(min, item.indent) : min), Infinity)
      const unindented = collected.map((item) => (item.text ? item.text.slice(minIndent === Infinity ? 0 : minIndent) : ""))
      while (unindented.length && unindented.at(-1) === "" && chomp === "-") unindented.pop()
      fields.set(key, folded ? foldBlock(unindented) : unindented.join("\n").trim())
      continue
    }

    if (!rest) {
      i++
      const parts: string[] = []
      while (i < lines.length) {
        const next = lines[i]!
        if (!next.trim()) {
          i++
          continue
        }
        if (/^\S/.test(next)) break
        parts.push(next.trim())
        i++
      }
      fields.set(key, parts.join(" "))
      continue
    }

    fields.set(key, unquoteYaml(rest))
    i++
  }
  return fields
}

function foldBlock(lines: readonly string[]): string {
  const paragraphs: string[] = []
  let current: string[] = []
  for (const line of lines) {
    if (!line.trim()) {
      if (current.length) {
        paragraphs.push(current.join(" "))
        current = []
      }
    } else {
      current.push(line.trim())
    }
  }
  if (current.length) paragraphs.push(current.join(" "))
  return paragraphs.join("\n\n").trim()
}

function unquoteYaml(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\n", "\n")
      .replaceAll("\\t", "\t")
      .replaceAll("\\\\", "\\")
  }
  return value
}
