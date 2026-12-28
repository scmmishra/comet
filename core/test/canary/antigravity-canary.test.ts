import { afterEach, expect, test } from "bun:test"
import type { ThreadEvent, ThreadItem } from "@comet/protocol"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { removeSessionFiles } from "../../src/drivers/antigravity/brain"
import { APP_DATA, brainFolder, commandsPath, geminiHome, modelsPath, sessionLog } from "../../src/drivers/antigravity/home"
import { ModelCache } from "../../src/drivers/antigravity/models"
import type { AvailableCommand } from "../../src/drivers/antigravity/protocol"
import { askPathRuntime, launch, missingProblem, resolveRuntime } from "../../src/drivers/antigravity/runtime"
import { AntigravitySession, antigravityHooks } from "../../src/drivers/antigravity/session"
import { CommandCache } from "../../src/drivers/antigravity/skills"
import { NULL_PRESENTER } from "../../src/engine/driver"
import { skillFrontmatter } from "../../src/platform/frontmatter"
import { gitRepo, tempFolder, until, useTempHome } from "../../src/test-support"

const LIVE = process.env.COMET_LIVE_CANARY === "1", live = test.skipIf(!LIVE)
// Comet's own agy is in the home that each case replaces.
if (LIVE) await askPathRuntime()
const runtime = LIVE ? resolveRuntime() : undefined
const open: AntigravitySession[] = []
afterEach(() => open.splice(0).forEach((session) => session.close()))

const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const skill = (folder: string, name: string, description: string) => put(join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nReply with OK.\n`)

/** A session of the installed agy in a home of its own. Its config folders are real ones, so Comet links none of the user's there. */
function session(dir: string, idleMs?: number) {
  if (!runtime) throw new Error(missingProblem())
  useTempHome()
  for (const folder of [join(geminiHome(), "config", "skills"), join(geminiHome(), APP_DATA, "skills")]) skill(folder, "comet-own", "Keeps this folder")
  for (const file of ["AGENTS.md", "GEMINI.md", "config/skills.json"]) put(join(geminiHome(), file), "{}\n")
  const events: ThreadEvent[] = [], seen = { id: "", exits: 0, listed: [] as readonly AvailableCommand[] }
  const host = { coreVersion: "0.0.0", publish: () => {}, compactIdle: () => false, presenter: NULL_PRESENTER }
  const agent = new AntigravitySession(dir, (event) => {
    events.push(event)
    if (event.kind === "item" && event.item.type === "permission" && !event.item.answered) { const { requestId } = event.item; queueMicrotask(() => agent.answerPermission(requestId, "allow")) }
  }, { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, onSessionId: (id) => void (seen.id = id) }, {
    ...antigravityHooks(host, new ModelCache(modelsPath), { clear: () => {} }), learnCommands: (_, listed) => void (seen.listed = listed), ...(idleMs ? { idleMs } : {}),
    launch: (folder) => { const process = launch(runtime, folder); void process.exited.then(() => seen.exits++); return process },
  })
  open.push(agent)
  const said = () => events.flatMap((event) => (event.kind === "item" && event.item.type === "text" && event.item.done ? [event.item.text] : [])).join("\n")
  return { seen, events, said, turn: async (text: string) => { agent.send(text); await until(() => !agent.busy, 120_000) } }
}

/** The subagents' own steps, each as it was last. */
const subagentSteps = (events: readonly ThreadEvent[]) => [...new Map(events.flatMap((event): readonly ThreadItem[] => (event.kind === "subagent.items" ? event.items : event.kind === "subagent" ? event.subagent.items : [])).map((item) => [item.id, item])).values()]

live("agy's skills come from the files Comet names", async () => {
  const repo = gitRepo({ "app/a.txt": "one\n" }).dir, app = join(repo, "app"), agy = session(app)
  const at = (level: string) => [".agent", ".agents", "_agent", "_agents"].map((name) => join(level, name, "skills"))
  const folders = [...at(repo), ...at(app), join(app, "listed"), join(geminiHome(), APP_DATA, "skills"), join(geminiHome(), "config", "skills")]
  folders.forEach((folder, i) => { if (i) for (const place of [i - 1, i]) skill(folders[place]!, `comet-pair-${i}`, `From ${folders[place]}`) })
  put(join(app, ".agents", "skills.json"), JSON.stringify({ entries: [{ path: "listed" }] }))
  await agy.turn("Reply only OK.")
  const cache = new CommandCache(commandsPath)
  await cache.learn(app, agy.seen.listed)
  const placed = (await cache.of(app)).filter((found) => found.path)
  expect(placed.map((found) => skillFrontmatter(readFileSync(found.path!, "utf8")).description)).toEqual(placed.map((found) => found.description))
  expect(placed.filter((found) => found.name.startsWith("comet-pair-"))).toHaveLength(folders.length - 1)
}, 120_000)

live("each command of a subagent shows how it ended, also one it put in the background", async () => {
  const agy = session(gitRepo({ "a.txt": "one\n" }).dir)
  await agy.turn("Call invoke_subagent once, with a subagent that can run shell commands. Its task, word for word: \"Use run_command three times, one call after another: `echo comet-out`, then `ls /comet-none`, then `sleep 6; echo comet-late; exit 3` with WaitMsBeforeAsync 500. When the last command has finished, reply DONE.\" Run no command yourself. When it reports, reply OK.")
  const ended = subagentSteps(agy.events).flatMap((item) => (item.type === "tool" && item.name === "Bash" ? [[item.summary, item.result?.isError, item.result?.output.includes("comet-")]] : []))
  expect(ended).toEqual([["echo comet-out", false, true], ["ls /comet-none", true, true], ["sleep 6; echo comet-late; exit 3", true, true]])
  // agy also sends the thread each command of a subagent that asks the user.
  expect(agy.events.flatMap((event) => (event.kind === "item" && event.item.type === "tool" && event.item.name === "Bash" ? [event.item.summary] : []))).toEqual([])
}, 180_000)

live("an idle agy closes and its conversation goes on, a command holds it, and its files go when it is deleted", async () => {
  const agy = session(gitRepo({ "a.txt": "one\n" }).dir, 6_000)
  await agy.turn("Remember the word PLUM. Reply only OK.")
  const { id } = agy.seen
  await until(() => agy.seen.exits === 1, 20_000)
  await agy.turn("Which word? Reply only with it.")
  expect([agy.seen.id, agy.said().includes("PLUM")]).toEqual([id, true])
  await agy.turn("Call run_command once with CommandLine `sleep 30; echo comet-late`, IsDaemon true and WaitMsBeforeAsync 500. Then reply only STARTED.")
  await Bun.sleep(15_000)
  expect(agy.seen.exits).toBe(1)
  await until(() => agy.seen.exits === 2, 60_000)
  expect(agy.said()).toContain("comet-late")

  expect([sessionLog(id), brainFolder(id)].every(existsSync)).toBe(true)
  await removeSessionFiles(id)
  const left = Bun.spawnSync(["find", geminiHome(), "-name", `*${id}*`]).stdout.toString()
  expect(left).toBe("")
}, 240_000)
