import { afterEach, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder } from "../../test-support"
import { userMcpServers, waitForMcpServers } from "./user-mcp"

const NEVER = new Promise<never>(() => {})
const servers: { stop: () => void }[] = []
afterEach(() => servers.splice(0).forEach((server) => server.stop()))

/** agy's language server, answering each call for MCP states with the next of `answers`, then with the last. */
function languageServer(answers: readonly (() => Response)[]) {
  const calls: unknown[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      calls.push({ path: new URL(request.url).pathname, protocol: request.headers.get("Connect-Protocol-Version"), body: await request.text() })
      return answers[Math.min(calls.length, answers.length) - 1]!()
    },
  })
  servers.push(server)
  const log = join(tempFolder("antigravity-mcp"), "agy.log")
  writeFileSync(log, `I0101 10:00:00.000000 1 server.go:123] Language server listening on random port at ${server.port} for HTTP\n`)
  return { log, calls }
}

const states = (...pairs: [string, string][]) => () => Response.json({ states: pairs.map(([serverName, status]) => ({ spec: { serverName }, status: `MCP_SERVER_STATUS_${status}` })) })

test("lists the user's MCP servers that are not turned off", () => {
  const home = tempFolder("antigravity-mcp")
  expect(userMcpServers(home)).toEqual([])
  mkdirSync(join(home, "config"))
  writeFileSync(join(home, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { github: { command: "gh" }, linear: { url: "x", disabled: true }, sentry: { disabled: false } } }))
  expect(userMcpServers(home)).toEqual(["github", "sentry"])
  writeFileSync(join(home, "config", "mcp_config.json"), "{")
  expect(userMcpServers(home)).toEqual([])
})

test("waits until agy has loaded or failed each server, counting one it has not listed as loading", async () => {
  const agy = languageServer([states(["github", "PENDING"]), states(["github", "READY"]), states(["github", "READY"], ["sentry", "ERROR"])])
  await waitForMcpServers(agy.log, ["github", "sentry"], NEVER)
  expect(agy.calls).toHaveLength(3)
  expect(agy.calls[0]).toEqual({ path: "/exa.language_server_pb.LanguageServerService/GetMcpServerStates", protocol: "1", body: "{}" })
})

test("does not wait on an answer it does not know, a failed call or a log without the port", async () => {
  const unknown = languageServer([states(["github", "SOMETHING_NEW"])])
  await waitForMcpServers(unknown.log, ["github"], NEVER)
  expect(unknown.calls).toHaveLength(1)

  const failed = languageServer([() => new Response("no", { status: 500 })])
  await waitForMcpServers(failed.log, ["github"], NEVER)
  expect(failed.calls).toHaveLength(1)

  const shapeless = languageServer([() => Response.json({ servers: [] })])
  await waitForMcpServers(shapeless.log, ["github"], NEVER)
  expect(shapeless.calls).toHaveLength(1)

  const log = join(tempFolder("antigravity-mcp"), "agy.log")
  writeFileSync(log, "I0101 started\n")
  await waitForMcpServers(log, ["github"], NEVER)
  await waitForMcpServers(join(log, "missing"), ["github"], NEVER)
})

test("stops waiting at its limit, and once the process ends", async () => {
  const loading = languageServer([states(["github", "PENDING"])])
  await waitForMcpServers(loading.log, ["github"], NEVER, 50)
  expect(loading.calls.length).toBeGreaterThan(0)

  let end = () => {}
  const ended = new Promise<void>((resolve) => (end = resolve))
  const waiting = waitForMcpServers(loading.log, ["github"], ended)
  end()
  await waiting
})
