import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

const CORE_SRC = resolve(import.meta.dir, "..")
const LEAF_HELPERS = new Set(["environment", "text", "errors", "data-files"])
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

function relativeImports(file: string): string[] {
  const source = readFileSync(file, "utf8")
  const specifiers: string[] = []
  const staticImport = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm
  const dynamicImport = /\bimport\(\s*["']([^"']+)["']\s*\)/g
  for (const pattern of [staticImport, dynamicImport]) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1]
      if (spec?.startsWith(".")) specifiers.push(spec)
    }
  }
  return specifiers
}

function isTestFile(file: string): boolean {
  const base = file.split(sep).pop() ?? ""
  return base.endsWith(".test.ts") || base.startsWith("test-")
}

test("leaf utilities have no relative imports", () => {
  const violations = [...LEAF_HELPERS].flatMap((helper) => relativeImports(join(CORE_SRC, `${helper}.ts`)).map((spec) => `${helper}.ts -> ${spec}`))
  expect(violations).toEqual([])
})

test("legacy core/src/agents and core/src/window directories have been removed", () => {
  expect(existsSync(join(CORE_SRC, "agents"))).toBe(false)
  expect(existsSync(join(CORE_SRC, "window"))).toBe(false)
})

test("core/src/platform imports only sibling modules and leaf utilities", () => {
  const platformDir = join(CORE_SRC, "platform")
  const violations: string[] = []
  for (const file of walkTs(platformDir)) {
    const testOnly = isTestFile(file)
    for (const spec of relativeImports(file)) {
      const rel = relative(CORE_SRC, resolve(dirname(file), spec)).replace(/\.ts$/, "")
      const ok = rel.startsWith(`platform${sep}`) || LEAF_HELPERS.has(rel) || (testOnly && rel === "test-support")
      if (!ok) violations.push(`${relative(CORE_SRC, file)} -> ${spec} (${rel})`)
    }
  }
  expect(violations).toEqual([])
})

test("core/src/drivers depend strictly on platform, Engine SPI/primitives, and own files", () => {
  const driversDir = join(CORE_SRC, "drivers")
  const violations: string[] = []
  for (const entry of readdirSync(driversDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const driver = entry.name
    const driverPrefix = `drivers${sep}${driver}${sep}`
    for (const file of walkTs(join(driversDir, driver))) {
      const testOnly = isTestFile(file)
      for (const spec of relativeImports(file)) {
        const resolved = resolve(dirname(file), spec)
        const rel = relative(CORE_SRC, resolved).replace(/\.ts$/, "")
        const inOwnDriver = `${rel}${sep}`.startsWith(driverPrefix) || rel === `drivers${sep}${driver}`
        const inPlatform = rel.startsWith(`platform${sep}`)
        const inEngine = rel.startsWith(`engine${sep}`) && (testOnly || ALLOWED_ENGINE_PROD.has(rel.slice(`engine${sep}`.length)))
        const ok = inOwnDriver || inPlatform || inEngine || LEAF_HELPERS.has(rel) || (testOnly && rel === "test-support")
        if (!ok) violations.push(`${relative(CORE_SRC, file)} -> ${spec} (${rel})`)
      }
    }
  }
  expect(violations).toEqual([])
})

test("core/src/engine never depends on desktop, window, plugins, server, cli, or clients", () => {
  const engineDir = join(CORE_SRC, "engine")
  const forbidden = new Set(["desktop", "window", "plugins", "server", "cli", "clients"])
  const violations: string[] = []
  for (const file of walkTs(engineDir)) {
    for (const spec of relativeImports(file)) {
      const rel = relative(CORE_SRC, resolve(dirname(file), spec)).replace(/\.ts$/, "")
      const top = rel.split(sep)[0] ?? ""
      if (forbidden.has(top)) violations.push(`${relative(CORE_SRC, file)} -> ${spec} (${rel})`)
    }
  }
  expect(violations).toEqual([])
})

test("core/src/desktop non-test modules never import drivers directly, and clients.ts stays UI-agnostic", () => {
  const desktopDir = join(CORE_SRC, "desktop")
  const violations: string[] = []
  for (const file of walkTs(desktopDir)) {
    if (isTestFile(file)) continue
    for (const spec of relativeImports(file)) {
      const rel = relative(CORE_SRC, resolve(dirname(file), spec)).replace(/\.ts$/, "")
      if (rel.startsWith(`drivers${sep}`) || rel === "drivers") {
        violations.push(`${relative(CORE_SRC, file)} -> ${spec} (${rel})`)
      }
    }
  }
  for (const spec of relativeImports(join(CORE_SRC, "clients.ts"))) {
    const rel = relative(CORE_SRC, resolve(CORE_SRC, spec)).replace(/\.ts$/, "")
    if (rel === "desktop" || rel.startsWith(`desktop${sep}`) || rel === "thread-rows") {
      violations.push(`clients.ts -> ${spec} (${rel})`)
    }
  }
  expect(violations).toEqual([])
})

const WIRE_TEST_DIR = resolve(CORE_SRC, "..", "test", "wire")
const ALLOWED_WIRE_PACKAGES = new Set(["@comet/protocol", "bun:test"])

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

