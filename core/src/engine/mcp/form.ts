import type { McpServerForm } from "@comet/protocol"
import { isHttpServer, type McpServerEntry } from "./config"

export class McpFormError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpFormError"
  }
}

export function formOf(entry: McpServerEntry): McpServerForm {
  if (isHttpServer(entry)) {
    return { kind: "url", url: entry.url, headers: Object.entries(entry.headers ?? {}).map(([name, value]) => `${name}: ${value}`).join("\n") }
  }
  return {
    kind: "command",
    command: [entry.command, ...(entry.args ?? [])].map(quoteWord).join(" "),
    env: Object.entries(entry.env ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"),
  }
}

export function entryOf(form: McpServerForm): McpServerEntry {
  if (form.kind === "url") {
    const url = form.url.trim()
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new McpFormError(`${url || "An empty URL"} is not a URL.`)
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new McpFormError("The URL must start with https:// or http://.")
    const headers = lines(form.headers, ":", "header", (name) => {
      try {
        new Headers([[name, ""]])
      } catch {
        throw new McpFormError(`${name} is not a valid header name.`)
      }
    })
    return { url, ...(Object.keys(headers).length ? { headers } : {}) }
  }
  const [command, ...args] = splitWords(form.command)
  if (!command) throw new McpFormError("Type the command that starts the server.")
  const env = lines(form.env, "=", "variable", () => undefined)
  return { command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) }
}

function lines(text: string, separator: string, what: string, check: (key: string) => void): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const at = line.indexOf(separator)
    const key = at > 0 ? line.slice(0, at).trim() : ""
    if (!key) throw new McpFormError(`Write each ${what} as ${separator === "=" ? "NAME=value" : "Name: value"}, one a line.`)
    check(key)
    out[key] = line.slice(at + 1).trim()
  }
  return out
}

// Splits a command line the way a shell would for plain words, quotes and backslashes. It expands nothing.
export function splitWords(line: string): string[] {
  const words: string[] = []
  let word = ""
  let started = false
  let quote: "'" | '"' | undefined
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = undefined
      else if (c === "\\" && quote === '"' && (line[i + 1] === '"' || line[i + 1] === "\\")) word += line[++i]
      else word += c
    } else if (c === "'" || c === '"') {
      quote = c
      started = true
    } else if (c === "\\" && i + 1 < line.length) {
      word += line[++i]
      started = true
    } else if (/\s/.test(c)) {
      if (started) words.push(word)
      word = ""
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (quote) throw new McpFormError(`The command has a ${quote} with no closing ${quote}.`)
  if (started) words.push(word)
  return words
}

function quoteWord(word: string): string {
  if (word && /^[\w@%+=:,./-]+$/.test(word)) return word
  return `'${word.replaceAll("'", `'\\''`)}'`
}
