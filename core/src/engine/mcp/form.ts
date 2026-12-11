import type { McpServerForm } from "@comet/protocol"
import { isHttpServer, type McpServerEntry } from "./config"

export class McpFormError extends Error {
  constructor(message: string) { super(message); this.name = "McpFormError" }
}

const formatLines = (record: Readonly<Record<string, string>> | undefined, sep: string) => Object.entries(record ?? {}).map(([k, v]) => `${k}${sep}${v}`).join("\n")
const quoteWord = (word: string) => (word && /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)

export const formOf = (entry: McpServerEntry): McpServerForm =>
  isHttpServer(entry)
    ? { kind: "url", url: entry.url, headers: formatLines(entry.headers, ": ") }
    : { kind: "command", command: [entry.command, ...(entry.args ?? [])].map(quoteWord).join(" "), env: formatLines(entry.env, "=") }

export function entryOf(form: McpServerForm): McpServerEntry {
  if (form.kind === "url") {
    const url = form.url.trim()
    let parsed: URL
    try { parsed = new URL(url) } catch { throw new McpFormError(`${url || "An empty URL"} is not a URL.`) }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new McpFormError("The URL must start with https:// or http://.")
    const headers = parseLines(form.headers, ":", "header", (name) => { try { new Headers([[name, ""]]) } catch { throw new McpFormError(`${name} is not a valid header name.`) } })
    return { url, ...(Object.keys(headers).length ? { headers } : {}) }
  }
  const [command, ...args] = splitWords(form.command)
  if (!command) throw new McpFormError("Type the command that starts the server.")
  const env = parseLines(form.env, "=", "variable")
  return { command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) }
}

function parseLines(text: string, sep: string, what: string, check?: (key: string) => void): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const at = line.indexOf(sep), key = at > 0 ? line.slice(0, at).trim() : ""
    if (!key) throw new McpFormError(`Write each ${what} as ${sep === "=" ? "NAME=value" : "Name: value"}, one a line.`)
    check?.(key)
    out[key] = line.slice(at + 1).trim()
  }
  return out
}

// Splits a command line the way a shell would for plain words, quotes and backslashes. It expands nothing.
export function splitWords(line: string): string[] {
  const words: string[] = []
  let word = "", started = false, quote: "'" | '"' | undefined
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = undefined
      else if (c === "\\" && quote === '"' && (line[i + 1] === '"' || line[i + 1] === "\\")) word += line[++i]
      else word += c
    } else if (c === "'" || c === '"') { quote = c; started = true }
    else if (c === "\\" && i + 1 < line.length) { word += line[++i]; started = true }
    else if (/\s/.test(c)) { if (started) words.push(word); word = ""; started = false }
    else { word += c; started = true }
  }
  if (quote) throw new McpFormError(`The command has a ${quote} with no closing ${quote}.`)
  if (started) words.push(word)
  return words
}
