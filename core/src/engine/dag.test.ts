import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

const CORE_SRC = resolve(import.meta.dir, "..")
const WIRE_TEST_DIR = resolve(CORE_SRC, "..", "test", "wire")

const ALLOWED_ROOT_PROD = new Set(["main.ts", "server.ts", "cli.ts"])
const ALLOWED_ROOT_TEST = new Set(["main.test.ts", "server.test.ts", "cli.test.ts", "test-support.ts"])
const ALLOWED_TOP_DIRS = new Set(["platform", "drivers", "engine", "delegate", "visuals", "plugins", "desktop"])
const ALLOWED_WIRE_PACKAGES = new Set(["@comet/protocol", "bun:test"])

/** What only the desktop window has. The engine is keyed by thread and project, so a client with no tabs can use it. */
const DESKTOP_NAMES = ["tabId", "TabInfo", "PaneWidths", "PluginLayout", "ThreadRows"]
/** Claude Code's native types. Only its driver reads them. */
const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk"

const LEAF_PLATFORM = new Set(["errors", "text", "environment", "data-files", "shell", "handlers", "clients", "images"])
const ALLOWED_ENGINE_PROD = new Set([
  "driver",
  "requests",
  "steers",
  "stopping",
  "silence",
  "steps",
  "subagents",
  "turn-items",
  "usage",
])

function walkTs(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkTs(full))
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full)
  }
  return files
}

function moduleImports(file: string): string[] {
  const source = readFileSync(file, "utf8")
  const specifiers: string[] = []
  const staticImport = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm
  const dynamicImport = /\bimport\(\s*["']([^"']+)["']\s*\)/g
  for (const pattern of [staticImport, dynamicImport]) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1]
      if (spec) specifiers.push(spec)
    }
  }
  return specifiers
}

function relativeImports(file: string): string[] {
  return moduleImports(file).filter((spec) => spec.startsWith("."))
}

function isTestFile(file: string): boolean {
  const base = file.split(sep).pop() ?? ""
  return base.endsWith(".test.ts") || base.startsWith("test-")
}

/** Resolves a relative import to a path relative to `core/src` (without `.ts`). */
function resolveSrcRel(fromFile: string, spec: string): string {
  const raw = resolve(dirname(fromFile), spec)
  return relative(CORE_SRC, raw).replaceAll(sep, "/").replace(/\.ts$/, "")
}

/** Resolves a relative import to a concrete `.ts` file inside `core/src` for cycle tracing. */
function resolveSrcFile(fromFile: string, spec: string): string | undefined {
  const raw = resolve(dirname(fromFile), spec)
  const target = existsSync(`${raw}.ts`) ? `${raw}.ts` : existsSync(join(raw, "index.ts")) ? join(raw, "index.ts") : undefined
  if (!target || !target.startsWith(`${CORE_SRC}${sep}`)) return undefined
  return relative(CORE_SRC, target).replaceAll(sep, "/")
}

const inLayer = (rel: string, layer: string) => rel === layer || rel.startsWith(`${layer}/`)

function checkLayer(dir: string, check: (file: string, relFile: string, targetRel: string, testOnly: boolean) => boolean): string[] {
  const baseDir = join(CORE_SRC, dir)
  const violations: string[] = []
  for (const file of walkTs(baseDir)) {
    const testOnly = isTestFile(file)
    const relFile = relative(CORE_SRC, file).replaceAll(sep, "/")
    for (const spec of relativeImports(file)) {
      const targetRel = resolveSrcRel(file, spec)
      if (!check(file, relFile, targetRel, testOnly)) {
        violations.push(`${relFile} -> ${spec} (${targetRel})`)
      }
    }
  }
  return violations
}

test("core/src root contains only allowed entrypoints, test-support, and canonical layer folders", () => {
  const unexpectedFiles: string[] = []
  const unexpectedDirs: string[] = []
  for (const entry of readdirSync(CORE_SRC, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ALLOWED_TOP_DIRS.has(entry.name)) unexpectedDirs.push(entry.name)
    } else if (entry.isFile()) {
      if (!ALLOWED_ROOT_PROD.has(entry.name) && !ALLOWED_ROOT_TEST.has(entry.name)) unexpectedFiles.push(entry.name)
    }
  }
  expect(unexpectedDirs).toEqual([])
  expect(unexpectedFiles).toEqual([])
  expect(existsSync(join(CORE_SRC, "agents"))).toBe(false)
  expect(existsSync(join(CORE_SRC, "window"))).toBe(false)
  expect(existsSync(join(CORE_SRC, "tools"))).toBe(false)
})

test("core/src/platform imports only sibling platform modules, and leaf helpers have zero relative imports", () => {
  const leafViolations = [...LEAF_PLATFORM].flatMap((helper) =>
    relativeImports(join(CORE_SRC, "platform", `${helper}.ts`)).map((spec) => `platform/${helper}.ts -> ${spec}`),
  )
  expect(leafViolations).toEqual([])

  const violations = checkLayer("platform", (_file, _relFile, targetRel, testOnly) => {
    return inLayer(targetRel, "platform") || (testOnly && targetRel === "test-support")
  })
  expect(violations).toEqual([])
})

test("core/src/drivers depend strictly on platform, Engine SPI/primitives, and own driver files", () => {
  const driversDir = join(CORE_SRC, "drivers")
  const violations: string[] = []
  for (const entry of readdirSync(driversDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const driver = entry.name
    const driverPrefix = `drivers/${driver}`
    for (const file of walkTs(join(driversDir, driver))) {
      const testOnly = isTestFile(file)
      const relFile = relative(CORE_SRC, file).replaceAll(sep, "/")
      for (const spec of relativeImports(file)) {
        const targetRel = resolveSrcRel(file, spec)
        const ok =
          inLayer(targetRel, driverPrefix) ||
          inLayer(targetRel, "platform") ||
          (targetRel.startsWith("engine/") && (testOnly || ALLOWED_ENGINE_PROD.has(targetRel.slice("engine/".length)))) ||
          (testOnly && targetRel === "test-support")
        if (!ok) violations.push(`${relFile} -> ${spec} (${targetRel})`)
      }
    }
  }
  expect(violations).toEqual([])
})

test("core/src/engine uses an exhaustive allowlist and sub-package DAG with zero @comet/plugin or UI/feature imports", () => {
  const pluginViolations: string[] = []
  for (const file of walkTs(join(CORE_SRC, "engine"))) {
    if (moduleImports(file).includes("@comet/plugin")) {
      pluginViolations.push(relative(CORE_SRC, file).replaceAll(sep, "/"))
    }
  }
  expect(pluginViolations).toEqual([])

  const violations = checkLayer("engine", (_file, relFile, targetRel, testOnly) => {
    if (testOnly && targetRel === "test-support") return true
    if (inLayer(targetRel, "platform")) return true
    if (!testOnly && relFile === "engine/registry.ts" && targetRel === "../package.json") {
      return true
    }
    if (!inLayer(targetRel, "engine")) return false
    if (testOnly) return true

    if (relFile.startsWith("engine/mcp/")) {
      return targetRel === "engine/driver" || inLayer(targetRel, "engine/mcp")
    }
    if (relFile.startsWith("engine/terminal/")) {
      return inLayer(targetRel, "engine/terminal")
    }
    if (relFile.startsWith("engine/git/")) {
      return targetRel === "engine/mcp/tool" || inLayer(targetRel, "engine/git")
    }
    if (relFile.startsWith("engine/skills/")) {
      return targetRel === "engine/mcp/tool" || inLayer(targetRel, "engine/skills")
    }
    if (relFile.startsWith("engine/project/")) {
      return inLayer(targetRel, "engine/git") || inLayer(targetRel, "engine/project")
    }
    return true
  })
  expect(violations).toEqual([])
})

test("core/src/engine production modules name nothing that only the desktop window has", () => {
  const named = new RegExp(`\\b(?:${DESKTOP_NAMES.join("|")})\\b`)
  const violations: string[] = []
  for (const file of walkTs(join(CORE_SRC, "engine"))) {
    if (isTestFile(file)) continue
    const relFile = relative(CORE_SRC, file).replaceAll(sep, "/")
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        const name = named.exec(line)?.[0]
        if (name) violations.push(`${relFile}:${index + 1} names ${name}`)
      })
  }
  expect(violations).toEqual([])
})

test("only core/src/drivers/claude imports the Claude Agent SDK", () => {
  const violations: string[] = []
  for (const file of walkTs(CORE_SRC)) {
    const relFile = relative(CORE_SRC, file).replaceAll(sep, "/")
    if (inLayer(relFile, "drivers/claude")) continue
    for (const spec of moduleImports(file)) {
      if (spec === CLAUDE_SDK || spec.startsWith(`${CLAUDE_SDK}/`)) violations.push(`${relFile} -> ${spec}`)
    }
  }
  expect(violations).toEqual([])
})

test("core/src feature layers (delegate, visuals, plugins) depend downward without cross-feature imports", () => {
  const delegateViolations = checkLayer("delegate", (_file, _relFile, targetRel, testOnly) => {
    return inLayer(targetRel, "platform") || inLayer(targetRel, "engine") || inLayer(targetRel, "delegate") || (testOnly && targetRel === "test-support")
  })
  const visualsViolations = checkLayer("visuals", (_file, _relFile, targetRel, testOnly) => {
    return (
      inLayer(targetRel, "platform") ||
      targetRel === "engine/mcp/tool" ||
      inLayer(targetRel, "visuals") ||
      (testOnly && targetRel === "test-support")
    )
  })
  const pluginsViolations = checkLayer("plugins", (_file, _relFile, targetRel, testOnly) => {
    return inLayer(targetRel, "platform") || inLayer(targetRel, "engine") || inLayer(targetRel, "plugins") || (testOnly && targetRel === "test-support")
  })
  expect(delegateViolations).toEqual([])
  expect(visualsViolations).toEqual([])
  expect(pluginsViolations).toEqual([])
})

test("core/src/desktop non-test modules stay within platform, engine, feature layers, and desktop", () => {
  const violations = checkLayer("desktop", (_file, _relFile, targetRel, testOnly) => {
    if (testOnly) return true
    return (
      inLayer(targetRel, "platform") ||
      inLayer(targetRel, "engine") ||
      inLayer(targetRel, "delegate") ||
      inLayer(targetRel, "visuals") ||
      inLayer(targetRel, "plugins") ||
      inLayer(targetRel, "desktop")
    )
  })
  expect(violations).toEqual([])
})

test("core/src production modules form an acyclic graph at both file and layer-folder levels", () => {
  const prodFiles = walkTs(CORE_SRC).filter((file) => !isTestFile(file) && !file.endsWith(".d.ts"))
  const fileGraph = new Map<string, string[]>()
  const folderEdges = new Map<string, Set<string>>()
  const topLayers = new Set(["platform", "drivers", "engine", "delegate", "visuals", "plugins", "desktop"])
  for (const layer of topLayers) folderEdges.set(layer, new Set())

  for (const file of prodFiles) {
    const fromFile = relative(CORE_SRC, file).replaceAll(sep, "/")
    const deps: string[] = []
    for (const spec of relativeImports(file)) {
      const toFile = resolveSrcFile(file, spec)
      if (!toFile) continue
      deps.push(toFile)
      const fromFolder = fromFile.split("/")[0] ?? ""
      const toFolder = toFile.split("/")[0] ?? ""
      if (fromFolder !== toFolder && topLayers.has(fromFolder) && topLayers.has(toFolder)) {
        folderEdges.get(fromFolder)!.add(toFolder)
      }
    }
    fileGraph.set(fromFile, deps)
  }

  const findCycles = (graph: ReadonlyMap<string, Iterable<string>>) => {
    const state = new Map<string, 1 | 2>()
    const cycles: string[] = []
    const visit = (node: string, stack: string[]) => {
      state.set(node, 1)
      stack.push(node)
      for (const next of graph.get(node) ?? []) {
        const mark = state.get(next)
        if (mark === 1) cycles.push([...stack.slice(stack.indexOf(next)), next].join(" -> "))
        else if (!mark) visit(next, stack)
      }
      stack.pop()
      state.set(node, 2)
    }
    for (const node of graph.keys()) if (!state.get(node)) visit(node, [])
    return cycles
  }

  expect(findCycles(fileGraph)).toEqual([])
  expect(findCycles(folderEdges)).toEqual([])
})

test("core/test/wire stays strictly black-box and never imports core/src", () => {
  if (!existsSync(WIRE_TEST_DIR)) return
  const violations: string[] = []
  for (const file of walkTs(WIRE_TEST_DIR)) {
    for (const spec of moduleImports(file)) {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec)
        const inWire = target === WIRE_TEST_DIR || target.startsWith(`${WIRE_TEST_DIR}${sep}`)
        const inSrc = target === CORE_SRC || target.startsWith(`${CORE_SRC}${sep}`)
        if (inSrc || !inWire) violations.push(`${relative(WIRE_TEST_DIR, file)} -> ${spec}`)
      } else if (!spec.startsWith("node:") && !ALLOWED_WIRE_PACKAGES.has(spec)) {
        violations.push(`${relative(WIRE_TEST_DIR, file)} -> ${spec}`)
      }
    }
  }
  expect(violations).toEqual([])
})
