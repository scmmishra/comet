import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tempFolder } from "../test-support"
import { parseCommandLine } from "./command-line"

const cwd = tempFolder("command-line")
for (const dir of ["repo", "test", "my code", "src"]) mkdirSync(join(cwd, dir))
writeFileSync(join(cwd, "src", "app.ts"), "")
const parse = (...args: string[]) => parseCommandLine(args, cwd)
const at = (dir: string) => join(cwd, dir)

test("opens the folder it is given, and takes the rest as a message", () => {
  const cases: [string[], string, string?][] = [
    [[], cwd],
    [[""], cwd],
    [["."], cwd],
    [["repo"], at("repo")],
    [["./repo/"], at("repo")],
    [[at("my code")], at("my code")],
    [["repo", "Fix the tests"], at("repo"), "Fix the tests"],
    [["./repo", "Fix", "the", "tests"], at("repo"), "Fix the tests"],
    [["my code", "continue"], at("my code"), "continue"],
    [[".", "continue"], cwd, "continue"],
    [["./repo", "/review"], at("repo"), "/review"],
    [["./repo", "plugin", "list"], at("repo"), "plugin list"],
    [["Fix the tests"], cwd, "Fix the tests"],
    [["fix", "the", "tests"], cwd, "fix the tests"],
    [["test", "the", "login"], cwd, "test the login"],
    [["test", "fails"], cwd, "test fails"],
    [["why", "does", "ls", "-la", "--help", "fail"], cwd, "why does ls -la --help fail"],
    [["/review"], cwd, "/review"],
    [["/review", "src/app.ts"], cwd, "/review src/app.ts"],
    [["/review src/app.ts"], cwd, "/review src/app.ts"],
    [["src/app.ts", "is", "broken"], cwd, "src/app.ts is broken"],
    [[`${at("src/app.ts")} is broken`], cwd, `${at("src/app.ts")} is broken`],
    [["@src/new.ts", "explain"], cwd, "@src/new.ts explain"],
    [["https://github.com/a/b/issues/1", "fix", "this"], cwd, "https://github.com/a/b/issues/1 fix this"],
    [["修复测试"], cwd, "修复测试"],
    [["the core stops"], cwd, "the core stops"],
    [["long ".repeat(500).trim()], cwd, "long ".repeat(500).trim()],
    [["x".repeat(300) + "!"], cwd, "x".repeat(300) + "!"],
    [["~"], homedir()],
    [["~/", "Fix the tests"], homedir(), "Fix the tests"],
    [["src/app.ts", "is broken here"], cwd, "src/app.ts is broken here"],
    [["repo", ""], at("repo")],
    [["", "repo", " "], at("repo")],
    [["", "Fix the tests"], cwd, "Fix the tests"],
    [["test", "", "the", "login"], cwd, "test the login"],
    [["repo", "Fix the tests", "now"], at("repo"), "Fix the tests now"],
  ]
  for (const [args, folder, message] of cases) expect({ args, ...parse(...args) }).toEqual({ args, do: "open", folder, ...(message ? { message } : {}) })
})

test("takes a likely mistake for one", () => {
  for (const args of [["/no/such/repo"], ["~/code/rpeo"], ["~/code/rpeo", "Fix the tests"], ["./rpeo"], ["code/rpeo", "Fix the tests"], [at("my cdoe/repo")], ["src/app.ts"], ["./rpeo", "--help"]]) expect(() => parse(...args)).toThrow(`There is no folder at ${args[0]}.`)
  for (const args of [["plugins"], ["rpeo"], ["plugins", "--help"], ["rpeo", "Fix the tests"], ["fix", ""], ["rpeo", "--bogus", "Fix the tests"], ["fix", "--help", "me"]]) expect(() => parse(...args)).toThrow(`Comet has no command ${args[0]}`)
  for (const args of [["-x"], ["--bogus"], ["-"], ["- fix this"], ["repo", "--bogus"], ["./repo", "--bogus", "Fix the tests"], ["repo", "--bogus", "Fix the tests"], ["repo", "--bogus", "fix", "it"], [" --bogus"]]) expect(() => parse(...args)).toThrow("Comet has no option")
  for (const args of [["core", "bogus"], ["plugin", "toString"], ["restore", "-x"]]) expect(() => parse(...args)).toThrow(`comet ${args[0]} has no command ${args[1]}.`)
  for (const args of [["core", "stop", "-x"], ["core", "stop", "now"], ["plugin", "list", "--bogus"], ["restore", "undo", "--force"], ["plugin", "list", "demo"], ["restore", "list", "~/repo"]]) expect(() => parse(...args)).toThrow(`${args[1]} takes no ${args[2]}.`)
  expect(() => parse("plugin", "on", "demo", "~/repo")).toThrow("on takes no ~/repo.")
  expect(() => parse("restore", "undo", "abc", "~/repo", "now")).toThrow("undo takes no ~/repo now.")
  for (const [command, what] of [["add", "what to install"], ["remove", "the plugin to remove"], ["on", "the plugin to turn on"], ["off", "the plugin to turn off"], ["set", "the plugin whose settings to show or set"]] as const) {
    expect(() => parse("plugin", command)).toThrow(`Name ${what}.`)
    expect(() => parse("plugin", command, "")).toThrow(`Name ${what}.`)
  }
  for (const args of [["--project"], ["--project", ""], ["--project", "--everywhere"]]) expect(() => parse("plugin", "on", "demo", ...args)).toThrow("Name the folder after --project.")
})

test("reads a command's words, options and project, and takes a setting's value as it is", () => {
  expect(parse("core", "stop", "--when-idle")).toMatchObject({ do: "core", command: "stop", words: [], options: ["--when-idle"] })
  expect(parse("plugin", "on", "--project", "/x", "demo")).toMatchObject({ do: "plugin", command: "on", words: ["demo"], project: "/x" })
  expect(parse("plugin", "set", "demo", "offset", "-5", "--help")).toMatchObject({ command: "set", words: ["demo", "offset", "-5", "--help"], options: [] })
  expect(parse("plugin", "set", "demo", "--help").do).toBe("help")
  expect(parse("plugin", "update", "a", "b", "c")).toMatchObject({ command: "update", words: ["a", "b", "c"] })
  for (const args of [["plugin", "update"], ["plugin", "link"], ["restore", "undo"]]) expect(parse(...args)).toMatchObject({ command: args[1], words: [] })
  for (const args of [["repo", "--help", "Fix the tests"], ["repo", "--help"]]) expect(parse(...args).do).toBe("help")
})
