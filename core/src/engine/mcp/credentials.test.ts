import { expect, test } from "bun:test"
import { keychainCredentials, memoryCredentials, type McpCredentials, type SecurityRunner } from "./credentials"

const credentials: McpCredentials = { clientId: "c", tokenEndpoint: "https://auth.test/token", resource: "https://mcp.test/mcp", accessToken: "a", refreshToken: "r", expiresAt: 5 }

test("memory credentials keep values per URL", async () => {
  const store = memoryCredentials()
  await store.set("https://mcp.test/mcp", credentials)
  expect(await store.get("https://mcp.test/mcp")).toEqual(credentials)
  expect(await store.get("https://other.test")).toBeUndefined()
  await store.delete("https://mcp.test/mcp")
  expect(await store.get("https://mcp.test/mcp")).toBeUndefined()
})

test("keychain credentials write through stdin, read with -w, cache, and treat exit 44 as missing", async () => {
  const items = new Map<string, string>()
  const calls: { args: readonly string[]; input?: string }[] = []
  const runner: SecurityRunner = async (args, input) => {
    calls.push({ args, input })
    if (args[0] === "-i") {
      const match = /^add-generic-password -U -a "((?:[^"\\]|\\.)*)" -s "Comet MCP sign-in" -X "([0-9a-f]+)"\n$/.exec(input ?? "")
      if (!match) return { code: 1, stdout: "", stderr: "bad command" }
      items.set(match[1]!.replace(/\\(.)/g, "$1"), Buffer.from(match[2]!, "hex").toString())
      return { code: 0, stdout: "", stderr: "" }
    }
    const account = args[args.indexOf("-a") + 1]!
    if (args[0] === "find-generic-password") {
      const value = items.get(account)
      return value === undefined ? { code: 44, stdout: "", stderr: "not found" } : { code: 0, stdout: `${value}\n`, stderr: "" }
    }
    if (args[0] === "delete-generic-password") {
      return items.delete(account) ? { code: 0, stdout: "", stderr: "" } : { code: 44, stdout: "", stderr: "not found" }
    }
    return { code: 1, stdout: "", stderr: "unexpected" }
  }

  const url = 'https://mcp.test/a"b\\c'
  const writer = keychainCredentials(runner)
  expect(await writer.get(url)).toBeUndefined()
  await writer.set(url, credentials)
  expect(calls.at(-1)!.args).toEqual(["-i"])
  expect(calls.at(-1)!.input).not.toContain("accessToken")
  expect(calls.flatMap((call) => call.args).join(" ")).not.toContain(Buffer.from(JSON.stringify(credentials)).toString("base64"))

  const reader = keychainCredentials(runner)
  expect(await reader.get(url)).toEqual(credentials)
  const reads = calls.length
  expect(await reader.get(url)).toEqual(credentials)
  expect(calls.length).toBe(reads)

  await reader.delete(url)
  await reader.delete(url)
  expect(await reader.get(url)).toBeUndefined()
  expect(await keychainCredentials(runner).get(url)).toBeUndefined()

  items.set("https://broken.test", "not base64 json")
  expect(await keychainCredentials(runner).get("https://broken.test")).toBeUndefined()
  await expect(keychainCredentials(async () => ({ code: 1, stdout: "", stderr: "locked" })).get(url)).rejects.toThrow(/locked/)
  await expect(writer.set("https://mcp.test/\nx", credentials)).rejects.toThrow(/control characters/)
})
