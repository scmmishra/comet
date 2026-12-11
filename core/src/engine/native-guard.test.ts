import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"

// The app is a thin client of a core that may run as another user or on another Mac. Only the files below may reach the app's own disk, dialogs, processes or network.
const NATIVE_SRC = resolve(import.meta.dir, "..", "..", "..", "native", "src")

export type NativeRule = "disk-io" | "os-dialog" | "subprocess" | "direct-tcp" | "local-host-probe" | "local-home-env"

export interface Violation {
  readonly file: string
  readonly rule: NativeRule
  readonly line: number
  readonly text: string
}

interface RuleSpec {
  readonly pattern: RegExp
  readonly allow: ReadonlySet<string>
}

export const NATIVE_RULES: Readonly<Record<NativeRule, RuleSpec>> = {
  "disk-io": {
    pattern: /\b(?:std::fs|fs::|File::open|File::create|OpenOptions::new|DirBuilder::new|read_dir|read_to_string)\b|\.(?:is_file|is_dir|exists|metadata|read_link)\s*\(/,
    allow: new Set([
      "instance.rs", // the app's own instance folder and its lock
      "appearance.rs", // the app's saved theme, read before the core answers
      "window_frame.rs", // the window's saved frame, read before the core answers
      "panes.rs", // pane widths kept per device
      "composer.rs", // images the user picks or drops on this Mac
      "attachments.rs", // reads a picked or dropped image before it goes to the core
      "ids.rs", // the device id kept on this Mac
      "scenes.rs", // headless scenes read their data file
      "core.rs", // finds and starts the local core
      "opening.rs", // reads and removes a device-local launch prompt written by bin/comet
    ]),
  },
  "os-dialog": {
    pattern: /\btx\.(?:open_folder|open_file)\s*\(/,
    allow: new Set([
      "composer.rs", // picks images on this Mac to attach
      "folder_picker.rs", // falls back to the system picker when the core is local
    ]),
  },
  "subprocess": {
    pattern: /\b(?:std::process::Command|Command::new)\b/,
    allow: new Set([
      "core.rs", // starts the local core
    ]),
  },
  "direct-tcp": {
    pattern: /\b(?:TcpStream|TcpListener)\b/,
    allow: new Set([
      "oauth.rs", // the loopback redirect for an MCP sign-in runs in the user's browser on this Mac
    ]),
  },
  "local-host-probe": {
    pattern: /\b(?:gethostname|ImageCache::file)\b/,
    allow: new Set(),
  },
  "local-home-env": {
    pattern: /\b(?:var_os|var)\s*\(\s*"HOME"\s*\)/,
    allow: new Set([
      "instance.rs", // the app's own instance folder
      "core.rs", // finds the local core's socket
    ]),
  },
}

const CFG_TEST = /^#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/
const INNER_CFG_TEST = /^#\s*!\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/
const IDENT = /[A-Za-z0-9_]/

const blank = (text: string) => text.replace(/[^\n]/g, " ")

// Each lexer step returns the index just past the token, so callers can copy or blank it.
function lineCommentEnd(s: string, i: number): number {
  const nl = s.indexOf("\n", i)
  return nl < 0 ? s.length : nl
}

function blockCommentEnd(s: string, i: number): number {
  let depth = 0
  let j = i
  while (j < s.length) {
    if (s.startsWith("/*", j)) { depth++; j += 2; continue }
    if (s.startsWith("*/", j)) { depth--; j += 2; if (depth === 0) return j; continue }
    j++
  }
  return s.length
}

function stringEnd(s: string, i: number): number {
  let j = i + 1
  while (j < s.length) {
    if (s[j] === "\\") { j += 2; continue }
    if (s[j] === '"') return j + 1
    j++
  }
  return s.length
}

// r"..", r#".."#, br"..": returns the end, or -1 when the `r` starts no raw string.
function rawStringEnd(s: string, i: number): number {
  let j = i + 1
  let hashes = 0
  while (s[j] === "#") { hashes++; j++ }
  if (s[j] !== '"') return -1
  const close = '"' + "#".repeat(hashes)
  const end = s.indexOf(close, j + 1)
  return end < 0 ? s.length : end + close.length
}

// A quote starts a char literal ('a', '\n', '{') or a lifetime ('a). Returns -1 for a lifetime.
function charEnd(s: string, i: number): number {
  if (s[i + 1] === "\\") {
    const end = s.indexOf("'", i + 2)
    return end < 0 ? s.length : end + 1
  }
  const width = (s.codePointAt(i + 1) ?? 0) > 0xffff ? 2 : 1
  return s[i + 1 + width] === "'" ? i + 2 + width : -1
}

// Returns the end of the literal or comment that starts at i, or -1 if none starts there.
function skipLiteral(s: string, i: number): number {
  if (s.startsWith("//", i)) return lineCommentEnd(s, i)
  if (s.startsWith("/*", i)) return blockCommentEnd(s, i)
  const c = s[i]
  if (c === '"') return stringEnd(s, i)
  if (c === "'") return charEnd(s, i)
  const prevIsIdent = i > 0 && IDENT.test(s[i - 1]!)
  if (!prevIsIdent && c === "r") return rawStringEnd(s, i)
  if (!prevIsIdent && c === "b" && s[i + 1] === "r") return rawStringEnd(s, i + 1)
  return -1
}

// Finds where the item after a `#[cfg(test)]` ends: a `;` or `,` at its own level, the close of its
// outermost `{}` block, or the bracket that closes the block holding it. Angle brackets count only for
// the `,` of a field, so `HashMap<K, V>` is one type while `a < b;` still ends at its `;`.
function itemEnd(s: string, i: number): number {
  let depth = 0
  let angles = 0
  let j = i
  while (j < s.length) {
    const lit = skipLiteral(s, j)
    if (lit >= 0) { j = lit; continue }
    const c = s[j]!
    if (c === "(" || c === "[" || c === "{") depth++
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return j
      depth--
      if (depth === 0 && c === "}") {
        let k = j + 1
        while (k < s.length && /\s/.test(s[k]!)) k++
        return s[k] === ";" ? k + 1 : j + 1
      }
    } else if (depth === 0) {
      if (c === ";") return j + 1
      if (c === "<") angles++
      else if (c === ">" && s[j - 1] !== "-" && s[j - 1] !== "=") angles = Math.max(0, angles - 1)
      else if (c === "," && angles === 0) return j + 1
    }
    j++
  }
  return s.length
}

// Finds the bracket that closes the block an inner `#![cfg(test)]` sits in, or the end of the file.
function enclosingEnd(s: string, i: number): number {
  let depth = 0
  let j = i
  while (j < s.length) {
    const lit = skipLiteral(s, j)
    if (lit >= 0) { j = lit; continue }
    const c = s[j]!
    if (c === "(" || c === "[" || c === "{") depth++
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return j
      depth--
    }
    j++
  }
  return s.length
}

// Blanks comments and test-only items, and keeps every newline so line numbers still match the source.
export function stripTestCode(source: string): string {
  let out = ""
  let i = 0
  while (i < source.length) {
    if (source.startsWith("//", i) || source.startsWith("/*", i)) {
      const end = skipLiteral(source, i)
      out += blank(source.slice(i, end))
      i = end
      continue
    }
    const lit = skipLiteral(source, i)
    if (lit >= 0) {
      out += source.slice(i, lit)
      i = lit
      continue
    }
    if (source[i] === "#") {
      const rest = source.slice(i, i + 64)
      const inner = INNER_CFG_TEST.exec(rest)
      if (inner) {
        const end = enclosingEnd(source, i + inner[0].length)
        out += blank(source.slice(i, end))
        i = end
        continue
      }
      const outer = CFG_TEST.exec(rest)
      if (outer) {
        const end = itemEnd(source, i + outer[0].length)
        out += blank(source.slice(i, end))
        i = end
        continue
      }
    }
    out += source[i]
    i++
  }
  return out
}

export function findNativeViolations(files: ReadonlyMap<string, string>): readonly Violation[] {
  const violations: Violation[] = []
  for (const [file, source] of files) {
    if (!file.endsWith(".rs")) continue
    const lines = stripTestCode(source).split("\n")
    for (const [rule, spec] of Object.entries(NATIVE_RULES) as [NativeRule, RuleSpec][]) {
      if (spec.allow.has(file)) continue
      lines.forEach((text, index) => {
        if (spec.pattern.test(text)) violations.push({ file, rule, line: index + 1, text: text.trim() })
      })
    }
  }
  return violations
}

function readNativeSources(): Map<string, string> {
  const files = new Map<string, string>()
  for (const rel of readdirSync(NATIVE_SRC, { recursive: true }) as string[]) {
    if (!rel.endsWith(".rs")) continue
    files.set(rel.split(sep).join("/"), readFileSync(join(NATIVE_SRC, rel), "utf8"))
  }
  return files
}

const rulesOf = (violations: readonly Violation[]) => violations.map(({ file, rule }) => ({ file, rule }))

describe("native guard", () => {
  test("native/src reaches no disk, dialog, process, socket or local host outside its allowlist", () => {
    expect(findNativeViolations(readNativeSources())).toEqual([])
  })

  test("every allowlisted file exists and still needs its exception", () => {
    for (const [rule, spec] of Object.entries(NATIVE_RULES)) {
      for (const file of spec.allow) {
        const path = join(NATIVE_SRC, file)
        expect({ rule, file, exists: existsSync(path) }).toEqual({ rule, file, exists: true })
        expect({ rule, file, matches: spec.pattern.test(stripTestCode(readFileSync(path, "utf8"))) }).toEqual({ rule, file, matches: true })
      }
    }
  })

  test.each([
    ["panel.rs", "fn load() -> String { std::fs::read_to_string(\"/etc/hosts\").unwrap() }", "disk-io"],
    ["panel.rs", "fn here(path: &Path) -> bool { path.is_dir() }", "disk-io"],
    ["shell.rs", "fn run() { Command::new(\"open\").spawn().ok(); }", "subprocess"],
    ["tabs.rs", "fn pick(tx: &Tx) { tx.open_folder(\"Open\"); }", "os-dialog"],
    ["mcp_settings.rs", "fn dial() { let _ = std::net::TcpStream::connect(\"127.0.0.1:80\"); }", "direct-tcp"],
    ["images.rs", "fn load(p: &str) -> Image { ImageCache::file(p) }", "local-host-probe"],
    ["terminal/links.rs", "fn host(buf: &mut [u8]) { unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) }; }", "local-host-probe"],
    ["format.rs", "fn home() -> Option<OsString> { std::env::var_os(\"HOME\") }", "local-home-env"],
  ] as const)("a deliberate violation in %s fails the guard", (file, code, rule) => {
    expect(rulesOf(findNativeViolations(new Map([[file, `use std::path::Path;\n\n${code}\n`]])))).toEqual([{ file, rule }])
  })

  test("a violation is reported with its line", () => {
    const source = "fn a() {}\n// std::fs in a comment\nfn b() { std::fs::write(\"x\", \"y\").ok(); }\n"
    expect(findNativeViolations(new Map([["tabs.rs", source]]))).toEqual([{ file: "tabs.rs", rule: "disk-io", line: 3, text: "fn b() { std::fs::write(\"x\", \"y\").ok(); }" }])
  })

  test("comments, nested comments and test-only items are ignored", () => {
    const source = [
      "/* outer /* std::fs::read(\"a\") */ still a comment Command::new */",
      "// TcpStream::connect(\"x\")",
      "#[cfg(test)]",
      "use std::fs;",
      "#[cfg(test)] socket_stream!(std::net::TcpStream);",
      "struct Paths {",
      "    #[cfg(test)] home: Option<PathBuf>,",
      "    #[cfg(test)]",
      "    cache: HashMap<String, std::fs::File>,",
      "    name: String,",
      "}",
      "#[cfg(test)]",
      "fn helper() -> bool { let s = \"}\"; let c = '}'; Path::new(s).exists() && c == '{' }",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      "    fn reads() { let _ = std::fs::read_to_string(\"/tmp/x\"); let _ = Command::new(\"ls\"); }",
      "    fn lifetimes<'a>(s: &'a str) -> &'a str { s }",
      "    const RAW: &str = r#\"a } \" { b\"#;",
      "}",
    ].join("\n")
    expect(findNativeViolations(new Map([["tabs.rs", source]]))).toEqual([])
    const stripped = stripTestCode(source)
    expect(stripped.split("\n")).toHaveLength(source.split("\n").length)
    expect(stripped).toContain("name: String,")
    expect(stripped).toContain("struct Paths {")
    expect(stripped).not.toContain("home:")
    expect(stripped).not.toContain("cache:")
  })

  test("code after a test-only item is still checked", () => {
    const cases = [
      "#[cfg(test)]\nmod tests {\n    fn t() { let c = '{'; }\n}\nfn live() { std::fs::read(\"x\").ok(); }\n",
      "#[cfg(test)]\nfn helper() { /* } */ }\nfn live() { std::fs::read(\"x\").ok(); }\n",
      "#[cfg(test)]\nuse std::net::TcpStream;\nfn live() { std::fs::read(\"x\").ok(); }\n",
      "struct S {\n    #[cfg(test)] home: Option<PathBuf>,\n    live: bool,\n}\nfn live() { std::fs::read(\"x\").ok(); }\n",
      "fn f() {\n    #[cfg(test)]\n    let x = 1;\n    std::fs::read(\"x\").ok();\n}\n",
    ]
    for (const source of cases) {
      expect(rulesOf(findNativeViolations(new Map([["tabs.rs", source]])))).toEqual([{ file: "tabs.rs", rule: "disk-io" }])
    }
  })

  test("an inner #![cfg(test)] hides the rest of its module", () => {
    const source = "mod tests {\n    #![cfg(test)]\n    fn t() { std::fs::read(\"x\").ok(); }\n}\nfn live() { Command::new(\"ls\"); }\n"
    expect(rulesOf(findNativeViolations(new Map([["tabs.rs", source]])))).toEqual([{ file: "tabs.rs", rule: "subprocess" }])
  })

  test("only .rs files are checked", () => {
    expect(findNativeViolations(new Map([["notes.md", "std::fs::read_to_string"]]))).toEqual([])
  })
})
