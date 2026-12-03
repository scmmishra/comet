import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { API_VERSION, readManifest } from "./manifest"

const folderWith = (pkg: unknown) => {
  const folder = tempFolder("manifest")
  writeFileSync(join(folder, "package.json"), typeof pkg === "string" ? pkg : JSON.stringify(pkg))
  return folder
}

test("reads the comet field with the package's version and description", () => {
  const folder = folderWith({ name: "comet-plugin-reviews", version: "1.2.0", description: "PRs to review", comet: { name: "reviews", title: "PR Reviews", api: "^0.2.0" } })
  expect(readManifest(folder)).toEqual({ name: "reviews", title: "PR Reviews", api: "^0.2.0", settings: [], version: "1.2.0", description: "PRs to review" })
})

test("a folder without a package.json or a comet field has no manifest", () => {
  expect(readManifest(tempFolder("manifest"))).toBeUndefined()
  expect(readManifest(folderWith({ name: "plain" }))).toBeUndefined()
})

test("refuses a broken manifest", () => {
  expect(() => readManifest(folderWith("{"))).toThrow("is not valid JSON")
  expect(() => readManifest(folderWith({ comet: "reviews" }))).toThrow("must be an object")
  expect(() => readManifest(folderWith({ comet: null }))).toThrow("must be an object")
  expect(() => readManifest(folderWith({ comet: { name: "Reviews" } }))).toThrow("must have a name")
  // A name that is not text would read as the word "null" if it were turned into text.
  expect(() => readManifest(folderWith({ comet: { name: null } }))).toThrow("must have a name")
  expect(() => readManifest(folderWith({ comet: { name: "reviews", title: 5 } }))).toThrow("comet title in")
  expect(() => readManifest(folderWith({ comet: { name: "reviews", api: 1 } }))).toThrow(`such as "^${API_VERSION}"`)
})

test("leaves out a title, an api, a version or a description that is empty or not text", () => {
  const folder = folderWith({ version: 5, description: 5, comet: { name: "reviews", title: "", api: "" } })
  expect(readManifest(folder)).toEqual({ name: "reviews", settings: [] })
})

test("reads the settings a plugin asks for, and refuses one it cannot use", () => {
  const settings = [
    { key: "repo", title: "Repository", type: "string", required: true, default: "chatwoot/chatwoot" },
    // Text may span lines, unlike a string.
    { key: "notes", title: "Notes", type: "text", description: "Shown under the thread", default: "one\ntwo" },
    { key: "drafts", title: "Show drafts", type: "boolean", default: false },
    { key: "sort", title: "Sort", type: "select", options: ["updated", "created"], default: "updated" },
  ]
  expect(readManifest(folderWith({ comet: { name: "reviews", settings } }))?.settings).toEqual(settings as never)
  // What says nothing is left out: an empty description, required false, and options on a setting that is not a select.
  const plain = { key: "repo", title: "Repository", type: "string", description: "", required: false, options: ["a"] }
  expect(readManifest(folderWith({ comet: { name: "reviews", settings: [plain] } }))?.settings).toEqual([{ key: "repo", title: "Repository", type: "string" }])
  const broken = (setting: unknown) => () => readManifest(folderWith({ comet: { name: "reviews", settings: [setting] } }))
  expect(() => readManifest(folderWith({ comet: { name: "reviews", settings: {} } }))).toThrow("must be a list")
  expect(broken(null)).toThrow("must each be an object")
  expect(broken("repo")).toThrow("must each be an object")
  expect(broken({ key: "has space", title: "T", type: "string" })).toThrow("need a key")
  // A key that is not text would pass the pattern once turned into text.
  expect(broken({ key: ["repo"], title: "T", type: "string" })).toThrow("need a key")
  expect(broken({ key: "repo", type: "string" })).toThrow("need a title for repo")
  expect(broken({ key: "repo", title: 5, type: "string" })).toThrow("need a title for repo")
  expect(broken({ key: "repo", title: "T", type: "number" })).toThrow("a type of string, text, boolean, select")
  expect(broken({ key: "repo", title: "T", type: "string", description: 5 })).toThrow("describe repo with a string")
  expect(broken({ key: "repo", title: "T", type: "string", required: "yes" })).toThrow("mark repo required with true or false")
  expect(broken({ key: "sort", title: "T", type: "select" })).toThrow("list the options of sort")
  expect(broken({ key: "sort", title: "T", type: "select", options: [] })).toThrow("list the options of sort")
  expect(broken({ key: "sort", title: "T", type: "select", options: [1] })).toThrow("list the options of sort")
  expect(broken({ key: "on", title: "T", type: "boolean", default: "yes" })).toThrow("a default that is true or false")
  expect(broken({ key: "sort", title: "T", type: "select", options: ["a"], default: "b" })).toThrow("a default that is one of a")
  expect(broken({ key: "notes", title: "T", type: "text", default: 5 })).toThrow("a default that is text")
  expect(broken({ key: "repo", title: "T", type: "string", default: "a\nb" })).toThrow("a default that is one line")
  expect(() => readManifest(folderWith({ comet: { name: "reviews", settings: [settings[0], settings[0]] } }))).toThrow("name repo twice")
})
