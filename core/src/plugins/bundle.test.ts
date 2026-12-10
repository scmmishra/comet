import { expect, test } from "bun:test"
import { rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { useTempHome } from "../test-support"
import { bundlePlugin } from "./bundle"
import { installPlugin } from "./test-plugins"

useTempHome()

const plugin = (text: string) => `
import { definePlugin, Text } from "@comet/plugin"
export default definePlugin((comet) => comet.card("note", { title: "Note", view: () => <Text>${text}</Text> }))
`

test("builds a plugin once, and again only when one of its files changes or its bundle is gone", async () => {
  installPlugin("note", plugin("first"))
  const entry = join(process.env.COMET_HOME!, "plugins", "note", "index.tsx")
  const bundle = await bundlePlugin("note", entry)
  expect(await Bun.file(bundle).text()).toContain("first")
  const built = statSync(bundle).mtimeMs

  expect(await bundlePlugin("note", entry)).toBe(bundle)
  expect(statSync(bundle).mtimeMs).toBe(built)

  writeFileSync(entry, plugin("second"))
  // An edit within the same millisecond would keep the file's time, so the test moves it on.
  utimesSync(entry, new Date(), new Date(Date.now() + 1000))
  await bundlePlugin("note", entry)
  expect(await Bun.file(bundle).text()).toContain("second")

  rmSync(bundle)
  await bundlePlugin("note", entry)
  expect(await Bun.file(bundle).text()).toContain("second")
})

test("builds again when a file changes only its size, or only its time", async () => {
  installPlugin("note", plugin("first"))
  const entry = join(process.env.COMET_HOME!, "plugins", "note", "index.tsx")
  // Whole seconds, so a time set back matches the one the build saw.
  const at = new Date(2026, 0, 1)
  utimesSync(entry, at, at)
  const bundle = await bundlePlugin("note", entry)

  writeFileSync(entry, plugin("third"))
  utimesSync(entry, at, new Date(2026, 0, 2))
  await bundlePlugin("note", entry)
  expect(await Bun.file(bundle).text()).toContain("third")

  writeFileSync(entry, plugin("a longer text"))
  utimesSync(entry, at, new Date(2026, 0, 2))
  await bundlePlugin("note", entry)
  expect(await Bun.file(bundle).text()).toContain("a longer text")
})

test("builds again from another module under the same name", async () => {
  installPlugin("note", plugin("first"))
  installPlugin("other", plugin("relocated note"))
  await bundlePlugin("note", join(process.env.COMET_HOME!, "plugins", "note", "index.tsx"))
  const bundle = await bundlePlugin("note", join(process.env.COMET_HOME!, "plugins", "other", "index.tsx"))
  expect(await Bun.file(bundle).text()).toContain("relocated note")
})

test("builds a plugin written in TypeScript, and fails once a file it imports is gone", async () => {
  installPlugin(
    "typed",
    `import { definePlugin, Text } from "@comet/plugin"
import { label } from "./label"
const title: string = "Typed"
export default definePlugin((comet) => comet.card("note", { title, view: () => <Text>{label}</Text> }))
`,
  )
  const folder = join(process.env.COMET_HOME!, "plugins", "typed")
  writeFileSync(join(folder, "label.ts"), `export const label: string = "from a file"\n`)
  const bundle = await bundlePlugin("typed", join(folder, "index.tsx"))
  expect(await Bun.file(bundle).text()).toContain("from a file")

  rmSync(join(folder, "label.ts"))
  await expect(bundlePlugin("typed", join(folder, "index.tsx"))).rejects.toThrow(/^Comet could not build the plugin typed: .*\.\/label/s)
})

test("serializes concurrent bundlePlugin builds for the same plugin without corrupting outputs", async () => {
  installPlugin("concurrent", plugin("concurrent-build"))
  const entry = join(process.env.COMET_HOME!, "plugins", "concurrent", "index.tsx")
  const [one, two, three] = await Promise.all([
    bundlePlugin("concurrent", entry),
    bundlePlugin("concurrent", entry),
    bundlePlugin("concurrent", entry),
  ])
  expect(one).toBe(two)
  expect(two).toBe(three)
  expect(await Bun.file(one).text()).toContain("concurrent-build")
})
