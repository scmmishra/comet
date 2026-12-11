import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type CoreReady } from "@comet/protocol"
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, until } from "./test-support"

async function start() {
  const dir = tempFolder("main")
  const project = join(dir, "project")
  mkdirSync(project)
  const { COMET_TOKEN: _, ...inherited } = process.env
  const env = { ...inherited, HOME: dir, COMET_HOME: join(dir, "comet"), SHELL: "/bin/sh" }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const errors = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  let line = ""
  while (!line.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) throw new Error("The core printed no ready line.")
    line += new TextDecoder().decode(value)
  }
  return { child, project, errors, ready: JSON.parse(line) as CoreReady }
}

describe.skipIf(process.platform !== "darwin")("macOS main env isolation", () => {
  test("the core makes its token, tells it only in its ready line, and no process it starts gets it", async () => {
  const { child, project, errors, ready } = await start()
  // Comparisons print only true or false, so a failure never prints a token.
  expect(/^[0-9a-f]{48}$/.test(ready.token)).toBe(true)
  const url = `http://127.0.0.1:${ready.port}/`
  expect((await fetch(`${url}?token=wrong`)).status).toBe(403)
  expect((await fetch(url)).status).toBe(403)

  const ws = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${ready.token}`)
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)))
  ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION, appVersion: "test" }))
  const report = join(project, "report")
  const script = join(project, "look.sh")
  writeFileSync(join(project, "token"), ready.token)
  writeFileSync(script, `name=absent; value=absent; core=absent
[ -n "\${COMET_TOKEN+x}" ] && name=present
env | grep -qF "$(cat token)" && value=present
ps -E -ww -o command= -p ${child.pid} | grep -qF "$(cat token)" && core=present
echo $name $value $core > report.tmp; mv report.tmp report
`)
  ws.send(JSON.stringify({ type: "commands.save", project, name: "Look", processes: [{ name: "", command: "sh look.sh" }], replacing: [] }))
  const saved = await new Promise<readonly { id: string }[]>((resolve) => {
    ws.onmessage = ({ data }) => {
      if (typeof data !== "string") return
      const message = JSON.parse(data)
      if (message.type === "project" && message.part === "commands") resolve(message.value)
    }
  })
  ws.send(JSON.stringify({ type: "commands.run", project, ids: saved.map((command) => command.id) }))
  await until(() => Bun.file(report).size > 0)
  expect(readFileSync(report, "utf8").trim()).toBe("absent absent absent")
  ws.close()
  child.stdin.end()
  await child.exited
  expect((await errors).includes(ready.token)).toBe(false)
  }, 20_000)
})
