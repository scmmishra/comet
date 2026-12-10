export interface ParsedSkill {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
  readonly body: string
}

export function parseSkillFile(raw: string, fallbackName: string): ParsedSkill {
  const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  const openMatch = /^---\r?\n/.exec(clean)
  if (!openMatch) {
    return { name: fallbackName, description: "", body: clean.trim() }
  }

  const afterOpen = clean.slice(openMatch[0].length)
  const closeMatch = /\r?\n---(?:\r?\n|$)/.exec(afterOpen)
  const emptyClose = afterOpen.startsWith("---") && (afterOpen.length === 3 || afterOpen[3] === "\n" || afterOpen[3] === "\r")
  if (!closeMatch && !emptyClose) {
    return { name: fallbackName, description: "", body: clean.trim() }
  }

  const frontmatter = emptyClose ? "" : afterOpen.slice(0, closeMatch!.index)
  const body = emptyClose ? afterOpen.replace(/^---(?:\r?\n)?/, "").trim() : afterOpen.slice(closeMatch!.index + closeMatch![0].length).trim()
  const fields = parseFrontmatter(frontmatter)

  const name = fields.get("name")?.trim() || fallbackName
  const description = fields.get("description")?.trim() ?? ""
  const argumentHint = (fields.get("argument-hint") ?? fields.get("argumentHint"))?.trim() || undefined

  return {
    name,
    description,
    ...(argumentHint ? { argumentHint } : {}),
    body,
  }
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
