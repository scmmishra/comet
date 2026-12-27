import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { connectStdioMcp, McpAuthError } from "../../src/engine/mcp/client"
import { isHttpServer, mcpConfigPath, targetOf } from "../../src/engine/mcp/config"
import { McpGateway, RETRY_WAIT_MS, type McpUser } from "../../src/engine/mcp/gateway"
import { fakeMcpServer, tempFolder, useTempHome } from "../../src/test-support"
import { createRng } from "./prng"

const NAMES = ["local", "remote"] as const
type Name = (typeof NAMES)[number]

useTempHome()
const project = tempFolder("gw-model"), worktree = tempFolder("gw-model-tree")

// A URL runs once for all of its users, and a command once in each folder.
const placeOf = (target: string, dir: string) => (target.startsWith("https:") ? target : `${target} in ${dir}`)

function model(seed: number) {
  const rng = createRng(seed), server = fakeMcpServer(), places: string[] = [], versions = { local: 1, remote: 1 }
  const targetFor = (name: Name) => (name === "local" ? `local-mcp-${versions.local}` : `https://remote.test/${versions.remote}`)
  const configure = () => writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { local: { command: targetFor("local") }, remote: { url: targetFor("remote") } } }))
  const state = { now: 0, mode: "up" as "up" | "down" | "sign-in", asked: false }
  const holders = new Map<string, Set<McpUser>>(), failures = new Map<string, number>()
  const wrong: string[] = []

  const hold = (user: McpUser, name: Name) => {
    const place = placeOf(targetFor(name), typeof user === "string" ? user : user.dir)
    for (const [other, users] of holders) if (other !== place && other.includes(name)) users.delete(user)
    holders.set(place, (holders.get(place) ?? new Set()).add(user))
    letGo()
    return place
  }
  const letGo = () => { for (const [place, users] of holders) if (!users.size) { holders.delete(place); failures.delete(place) } }

  const gateway = new McpGateway({
    autoImport: false,
    now: () => state.now,
    connect: async (entry, cwd, options) => {
      const place = placeOf(targetOf(entry), cwd), failedAt = failures.get(place)
      if (!state.asked && failedAt !== undefined && state.now - failedAt < RETRY_WAIT_MS) wrong.push(`${place} failed at ${failedAt} and was tried again at ${state.now}`)
      const failed = () => { if (!options?.signal?.aborted) failures.set(place, state.now); return new Error(`Failed at ${state.now}`) }
      if (state.mode === "down") throw failed()
      if (state.mode === "sign-in" && isHttpServer(entry)) { failures.set(place, Infinity); throw new McpAuthError("Sign in.") }
      failures.delete(place)
      return connectStdioMcp({ command: "fake" }, cwd, { ...options, launch: () => (places.push(place), server.launch(cwd)) }).catch(() => { throw failed() })
    },
  })
  return { rng, server, places, versions, targetFor, configure, state, holders, failures, wrong, gateway, hold, letGo }
}

test("property: a server has one connection at most, comes back after a crash, and is never sent a call twice", async () => {
  const seen = { answered: 0, refused: 0, cut: 0, crashed: 0 }
  for (let seed = 1; seed <= 300; seed++) {
    const { rng, server, places, versions, targetFor, configure, state, holders, failures, wrong, gateway, hold, letGo } = model(seed)
    let users: McpUser[] = [project, { settings: project, dir: worktree }, { settings: project, dir: project }]
    const live = () => server.processes.map((process, i) => ({ process, place: places[i]! })).filter(({ process }) => process.live)
    let ids = 0
    const settle = () => Bun.sleep(0)
    configure()

    for (let step = 0; step < 40; step++) {
      const user = rng.pick(users), name = rng.pick(NAMES)
      switch (rng.int(0, 9)) {
        case 0:
        case 1:
        case 2: {
          const place = hold(user, name), failedAt = failures.get(place), running = live().find((p) => p.place === place)?.process
          const works = running ? running.ready : (state.mode === "up" && !server.slow && (failedAt === undefined || state.now - failedAt >= RETRY_WAIT_MS))
          const outcome = gateway.call(user, name, "ping", { id: ids++ }, new AbortController().signal).then(() => "answered", (error: Error) => {
            const at = /^Failed at (\d+)$/.exec(error.message)?.[1]
            if (at !== undefined) seen.refused++
            if (at !== undefined && state.now - Number(at) >= RETRY_WAIT_MS) wrong.push(`${error.message}, told at ${state.now}`)
            if (error.message === "MCP error -32000: Connection closed") seen.cut++
            return error.message
          })
          if (!works || server.holds) break
          const said = await outcome
          if (said === "answered") seen.answered++
          expect({ seed, step, said }).toEqual({ seed, step, said: "answered" })
          break
        }
        case 3: {
          const up = live()
          if (!up.length) break
          seen.crashed++
          rng.pick(up).process.crash()
          break
        }
        case 4:
          state.now += rng.pick([1, 10_000, RETRY_WAIT_MS - 1, RETRY_WAIT_MS])
          break
        case 5:
          if (rng.bool(0.4)) { versions[name]++; configure() }
          break
        case 6:
          gateway.release(user)
          for (const held of holders.values()) held.delete(user)
          letGo()
          // A released lease never comes back, and a project's next tab does.
          if (typeof user !== "string") users = users.map((u) => (u === user ? { ...user } : u))
          break
        case 7:
          state.mode = rng.pick(["up", "up", "down", "sign-in"])
          server.slow = rng.bool(0.3)
          server.holds = rng.bool(0.3)
          break
        case 8:
          state.asked = true
          if (rng.bool()) { for (const each of NAMES) hold(project, each); void gateway.read(project, () => {}) }
          else { if (!holders.has(placeOf(targetFor("remote"), ""))) hold(homedir(), "remote"); void gateway.start("remote", { url: `https://remote.test/${versions.remote}` }) }
          state.asked = false
          break
        case 9:
          if (rng.bool()) { for (const { process } of live()) process.wake(); break }
          gateway.forget(name)
          for (const [place, held] of holders) if (place.includes(name)) held.clear()
          letGo()
          break
      }
      await settle()

      const running = live().map((p) => p.place)
      expect({ seed, step, twice: running.filter((place, i) => running.indexOf(place) !== i) }).toEqual({ seed, step, twice: [] })
      expect({ seed, step, unheld: running.filter((place) => !holders.has(place)) }).toEqual({ seed, step, unheld: [] })
      const sent = server.processes.flatMap((p) => p.calls.map((args) => (args as { id: number }).id))
      expect({ seed, step, sent: sent.length }).toEqual({ seed, step, sent: new Set(sent).size })
      expect({ seed, step, wrong }).toEqual({ seed, step, wrong: [] })
    }
    gateway.close()
    await settle()
    expect({ seed, left: live().length }).toEqual({ seed, left: 0 })
  }
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(50)
}, 60_000)
