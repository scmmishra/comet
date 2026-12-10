import { expect, test } from "bun:test"
import { entryOf, formOf, McpFormError, splitWords } from "./form"

test("a command line splits like a shell's words and comes back the same", () => {
  expect(splitWords(`npx -y "@scope/server name" 'it'\\''s' a\\ b ""`)).toEqual(["npx", "-y", "@scope/server name", "it's", "a b", ""])
  const entry = { command: "npx", args: ["-y", "@scope/server name", "it's", ""], env: { TOKEN: "a=b", EMPTY: "" } }
  const form = formOf(entry)
  expect(form).toEqual({ kind: "command", command: `npx -y '@scope/server name' 'it'\\''s' ''`, env: "TOKEN=a=b\nEMPTY=" })
  expect(entryOf(form)).toEqual(entry)
})

test("a URL form keeps its headers, one a line", () => {
  const entry = { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer a:b", "X-Team": "web" } }
  const form = formOf(entry)
  expect(form).toEqual({ kind: "url", url: entry.url, headers: "Authorization: Bearer a:b\nX-Team: web" })
  expect(entryOf({ kind: "url", url: entry.url, headers: "\n  Authorization: Bearer a:b\nX-Team: web\n\n" })).toEqual(entry)
  expect(entryOf({ kind: "url", url: " https://x.example/mcp ", headers: "" })).toEqual({ url: "https://x.example/mcp" })
})

test("a form that cannot become a server says what to fix", () => {
  const fails = (form: Parameters<typeof entryOf>[0], message: string) => {
    expect(() => entryOf(form)).toThrow(McpFormError)
    expect(() => entryOf(form)).toThrow(message)
  }
  fails({ kind: "command", command: "  ", env: "" }, "Type the command")
  fails({ kind: "command", command: `npx "open`, env: "" }, `no closing "`)
  fails({ kind: "command", command: "npx", env: "=value" }, "NAME=value")
  fails({ kind: "url", url: "mcp.example.com", headers: "" }, "is not a URL")
  fails({ kind: "url", url: "ftp://mcp.example.com", headers: "" }, "https://")
  fails({ kind: "url", url: "https://mcp.example.com", headers: "Bearer abc" }, "Name: value")
  fails({ kind: "url", url: "https://mcp.example.com", headers: "Bad Name: x" }, "not a valid header name")
})
