import { expect, test } from "bun:test"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import type { SecurityRunner } from "../../platform/keychain"
import { keychainCredentials, memoryCredentials, type McpCredentials } from "./credentials"

useTempHome()

const credentials: McpCredentials = { clientId: "c", tokenEndpoint: "https://auth.test/token", resource: "https://mcp.test/mcp", accessToken: "a", refreshToken: "r", expiresAt: 5 }

test("memory credentials keep values per URL", async () => {
  const store = memoryCredentials()
  await store.set("https://mcp.test/mcp", credentials)
  expect(await store.get("https://mcp.test/mcp")).toEqual(credentials)
  expect(await store.get("https://other.test")).toBeUndefined()
  await store.delete("https://mcp.test/mcp")
  expect(await store.get("https://mcp.test/mcp")).toBeUndefined()
})

function fakeKeychain() {
  const items = new Map<string, string>()
  const calls: { args: readonly string[]; input?: string }[] = []
  const runner: SecurityRunner = async (args, input) => {
    calls.push({ args, input })
    if (args[0] === "-i") {
      const match = /^add-generic-password -U -a "comet" -s "Comet MCP sign-in key" -X "([0-9a-f]+)"\n$/.exec(input ?? "")
      if (!match) return { code: 1, stdout: "", stderr: "bad command" }
      items.set("comet", Buffer.from(match[1]!, "hex").toString())
      return { code: 0, stdout: "", stderr: "" }
    }
    if (args[0] === "find-generic-password") {
      const value = items.get(args[args.indexOf("-a") + 1]!)
      return value === undefined ? { code: 44, stdout: "", stderr: "not found" } : { code: 0, stdout: `${value}\n`, stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected" }
  }
  return { items, calls, runner }
}

test("Keychain credentials keep a key in the Keychain and seal each sign-in with it, whatever its size", async () => {
  const path = join(tempFolder("sign-ins"), "mcp-sign-ins.json")
  const keychain = fakeKeychain()
  const url = "https://mcp.test/mcp"
  const long = { ...credentials, accessToken: "a".repeat(20_000), refreshToken: "r".repeat(20_000) }
  const writer = keychainCredentials(keychain.runner, path)
  expect(await writer.get(url)).toBeUndefined()
  expect(keychain.calls).toEqual([])
  await Promise.all([writer.set(url, long), writer.set("https://other.test", credentials)])
  expect(keychain.calls.filter((call) => call.args[0] === "-i")).toHaveLength(1)
  expect(keychain.calls.every((call) => (call.input ?? "").length < 200)).toBe(true)
  const file = readFileSync(path, "utf8")
  expect(file).not.toContain("aaaa")
  expect(statSync(path).mode & 0o777).toBe(0o600)

  const reader = keychainCredentials(keychain.runner, path)
  expect(await reader.get(url)).toEqual(long)
  expect(await reader.get("https://other.test")).toEqual(credentials)
  const reads = keychain.calls.length
  expect(await reader.get(url)).toEqual(long)
  expect(keychain.calls.length).toBe(reads)

  await reader.delete(url)
  expect(await keychainCredentials(keychain.runner, path).get(url)).toBeUndefined()
  expect(await keychainCredentials(keychain.runner, path).get("https://other.test")).toEqual(credentials)
})

test("a sign-in sealed for one URL, or with another key, does not open", async () => {
  const path = join(tempFolder("sign-ins"), "mcp-sign-ins.json")
  const keychain = fakeKeychain()
  await keychainCredentials(keychain.runner, path).set("https://a.test", credentials)
  const sealed = JSON.parse(readFileSync(path, "utf8"))
  writeFileSync(path, JSON.stringify({ "https://b.test": sealed["https://a.test"], "https://c.test": { iv: "x" } }))
  const reader = keychainCredentials(keychain.runner, path)
  expect(await reader.get("https://b.test")).toBeUndefined()
  expect(await reader.get("https://c.test")).toBeUndefined()

  writeFileSync(path, JSON.stringify(sealed))
  keychain.items.clear()
  const fresh = keychainCredentials(keychain.runner, path)
  expect(await fresh.get("https://a.test")).toBeUndefined()
  await fresh.set("https://d.test", credentials)
  expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toEqual(["https://d.test"])
})

test("a locked Keychain fails the read, and the next read asks again", async () => {
  const path = join(tempFolder("sign-ins"), "mcp-sign-ins.json")
  const keychain = fakeKeychain()
  await keychainCredentials(keychain.runner, path).set("https://a.test", credentials)
  let locked = true
  const store = keychainCredentials(async (args, input) => (locked ? { code: 1, stdout: "", stderr: "locked" } : keychain.runner(args, input)), path)
  await expect(store.get("https://a.test")).rejects.toThrow(/locked/)
  locked = false
  expect(await store.get("https://a.test")).toEqual(credentials)
})

test("a failed Keychain save does not wedge later sign-ins, and instances reload external writes without extra Keychain reads", async () => {
  const path = join(tempFolder("sign-ins"), "mcp-sign-ins.json")
  const keychain = fakeKeychain()
  let denySave = true
  const runner: SecurityRunner = async (args, input) => {
    if (args[0] === "-i" && denySave) return { code: 1, stdout: "", stderr: "user denied" }
    return keychain.runner(args, input)
  }

  const appA = keychainCredentials(runner, path)
  await expect(appA.set("https://a.test", credentials)).rejects.toThrow(/user denied/)
  denySave = false
  await appA.set("https://a.test", credentials)
  expect(await appA.get("https://a.test")).toEqual(credentials)

  const appB = keychainCredentials(runner, path)
  expect(await appB.get("https://a.test")).toEqual(credentials)
  const callsBeforeExternalWrite = keychain.calls.length

  const rotated = { ...credentials, accessToken: "a2", refreshToken: "r2" }
  await appB.set("https://a.test", rotated)
  expect(await appA.get("https://a.test")).toEqual(rotated)
  expect(await appA.get("https://a.test")).toEqual(rotated)
  expect(keychain.calls.length).toBe(callsBeforeExternalWrite)
})

test("opens a file and a Keychain key that an earlier Comet wrote", async () => {
  const path = join(tempFolder("sign-ins"), "mcp-sign-ins.json"), keychain = fakeKeychain()
  keychain.items.set("comet", Buffer.alloc(32, 5).toString("base64"))
  writeFileSync(path, JSON.stringify({
    "https://a.test": {
      iv: "yWFnAzUcahHp3hjx",
      data: "poAmnw4jnMWmhjD2NfkAfFwb1AhkSToLbPaDy5h2/RVl2usLgsKPj67n7aUZHZ1TjV5PMZvg7njukmE5/jtIbIPZ+XRY8ksGmYHOHScm3Xy/cq3DSTx5dDsh2EYKpTB8NBDFM8j0kPdch21FcrWn3HbdrE6Va9GJp1NunIh8BFHxhlYqTzYkibuWzKgBChs=",
      tag: "TgedBQMEBWIFirG/0OKCZA==",
    },
  }))
  expect(await keychainCredentials(keychain.runner, path).get("https://a.test")).toEqual(credentials)
})
