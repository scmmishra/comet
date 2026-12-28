import { afterEach, expect, test } from "bun:test"
import type { CoreMessage } from "@comet/protocol"
import { chmodSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

// Stands in for `npx skills`, which refuses anything named ghost.
const FAKE_NPX = `#!/bin/sh
case "$*" in
  *ghost*) echo "No repo named ghost." >&2; exit 1;;
  *" ls "*) echo '[{"name":"pdf","path":"/none","agents":["Codex"]}]';;
esac
`

async function startWorld(servers: Record<string, unknown> = {}) {
  const made = (world = await startWireWorld())
  writeFileSync(join(made.home, "npx"), FAKE_NPX)
  chmodSync(join(made.home, "npx"), 0o755)
  writeFileSync(join(made.home, ".profile"), `export PATH="${made.home}:$PATH"\n`)
  rmSync(join(made.cometHome, "shell-environment.json"), { force: true })
  writeFileSync(join(made.cometHome, "mcp.json"), JSON.stringify({ autoImport: false, mcpServers: servers }))
  await made.restart()
  return made
}
const answersOf = (c: ReferenceWireClient) => c.received.filter((m) => "reqId" in m)
const errorsOf = (c: ReferenceWireClient) => c.received.flatMap((m) => (m.type === "error" ? [m] : []))

test("a change to the skills, the MCP servers or a project's commands ends with done, after the new list", async () => {
  const { repoDir } = await startWorld({ gh: { command: "comet-no-such-server" } })
  const [asker, other] = [await world!.connect(), await world!.connect()]
  const before = (id: string) => asker.received.slice(0, asker.received.findIndex((m) => m.type === "done" && m.reqId === id))
  const listed = async (message: Record<string, unknown>, type: CoreMessage["type"]) => {
    const from = asker.received.length, answer = await asker.request(message, 15_000)
    if (answer.type !== "done") throw new Error(`${String(message.type)} answered ${answer.type}`)
    return before(answer.reqId).slice(from).findLast((m) => m.type === type)
  }
  expect(await listed({ type: "skill.add", source: "owner/repo" }, "skills")).toMatchObject({ skills: [{ name: "pdf", agents: ["codex"] }] })
  expect(await listed({ type: "skill.link", name: "pdf", source: "owner/repo", agent: "codex" }, "skills")).toBeDefined()
  expect(await listed({ type: "skill.remove", names: ["pdf"] }, "skills")).toBeDefined()
  expect(await listed({ type: "skills.update" }, "skills")).toBeDefined()

  expect(await listed({ type: "mcp.server.start", name: "gh" }, "mcp.servers")).toMatchObject({ servers: [{ name: "gh", status: "failed" }] })
  expect(await listed({ type: "mcp.server.enable", name: "gh", enabled: false }, "mcp.servers")).toMatchObject({ servers: [{ name: "gh", enabled: false }] })
  expect(await listed({ type: "mcp.server.signOut", name: "gh" }, "mcp.servers")).toBeDefined()
  expect(await listed({ type: "mcp.server.cancel", name: "gh" }, "mcp.servers")).toBeDefined()
  expect(await listed({ type: "mcp.server.remove", name: "gh" }, "mcp.servers")).toMatchObject({ servers: [] })

  const saved = await listed({ type: "commands.save", project: repoDir, name: "Dev", processes: [{ name: "dev", command: "bun dev" }], replacing: [] }, "project")
  if (saved?.type !== "project" || saved.part !== "commands") throw new Error("the commands did not come before done")
  expect(saved.value.map((c) => c.name)).toEqual(["Dev"])
  expect(await listed({ type: "commands.remove", project: repoDir, ids: saved.value.map((c) => c.id) }, "project")).toMatchObject({ part: "commands", value: [] })
  expect(answersOf(other)).toEqual([])
}, 60_000)

test("a refused change to a settings list answers only the client that asked, once, with its request", async () => {
  const { repoDir } = await startWorld()
  const [asker, other] = [await world!.connect(), await world!.connect()]
  const refused = [
    [{ type: "skill.add", source: "ghost" }, "Comet could not install ghost", "No repo named ghost."],
    [{ type: "skill.link", name: "pdf", source: "ghost", agent: "codex" }, "Comet could not add pdf to Codex", "No repo named ghost."],
    [{ type: "skill.remove", names: ["ghost"] }, "Comet could not remove ghost", "No repo named ghost."],
    [{ type: "skills.update", source: "ghost" }, "Comet could not update the skills from ghost", "No repo named ghost."],
    [{ type: "mcp.server.remove", name: "ghost" }, "Comet could not remove ghost", 'Comet has no MCP server named "ghost".'],
    [{ type: "mcp.server.enable", name: "ghost", enabled: true }, "Comet could not turn ghost on", undefined],
    [{ type: "mcp.server.signOut", name: "ghost" }, "Comet could not sign out of ghost", 'Comet has no MCP server named "ghost".'],
    [{ type: "mcp.server.start", name: "ghost" }, "Comet could not start ghost", 'Comet has no MCP server named "ghost".'],
    [{ type: "commands.save", project: repoDir, name: "", processes: [], replacing: [] }, "Enter a name.", undefined],
    [{ type: "commands.save", project: repoDir, name: "Dev", processes: [{ id: "gone", name: "", command: "bun dev" }], replacing: ["gone"] }, "This command was deleted or changed somewhere else", undefined],
  ] as const
  for (const [message, words] of refused) await expect(asker.request(message, 15_000)).rejects.toThrow(words)
  await other.waitFor(() => other.received.some((m) => m.type === "mcp.servers"), 5000, "the servers, sent after a refusal")
  expect(errorsOf(asker).map((m) => [m.message, m.reqId])).toEqual(refused.map(([, words], i) => [expect.stringContaining(words), `req-${i + 1}`]))
  for (const [i, [, , detail]] of refused.entries()) if (detail) expect(errorsOf(asker)[i]?.detail).toBe(detail)
  expect(answersOf(asker)).toHaveLength(refused.length)
  expect(errorsOf(other)).toEqual([])
}, 60_000)

test("a saved MCP server answers the form that asked, with its request, and so does a refused one", async () => {
  await startWorld()
  const [asker, other] = [await world!.connect(), await world!.connect()]
  const save = (command: string) => asker.request({ type: "mcp.server.save", name: "gh", form: { kind: "command", command, env: "TOKEN=1" } })
  expect(await save("comet-no-such-server")).toEqual({ type: "mcp.server.saved", reqId: "req-1" })
  await other.waitFor(() => other.received.some((m) => m.type === "mcp.servers" && m.servers[0]?.name === "gh"), 5000, "the new server")
  expect(await save("")).toEqual({ type: "mcp.server.saved", error: "Type the command that starts the server.", reqId: "req-2" })
  expect([answersOf(asker).length, answersOf(other).length]).toEqual([2, 0])
}, 30_000)
