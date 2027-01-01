import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import type { PlanUsage } from "@comet/protocol"
import type { DriverReading } from "../../engine/driver"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { EXECUTABLE, markInstalled, runtimeFolder } from "./home"
import { Usage, usageFromOutput } from "./runtime"

useTempHome()
const saved = process.env.COMET_ANTIGRAVITY
afterAll(() => {
  if (saved === undefined) delete process.env.COMET_ANTIGRAVITY
  else process.env.COMET_ANTIGRAVITY = saved
})

const folder = tempFolder("antigravity-usage")
const runs = join(folder, "runs")

function fakeAgy(answer: { stdout?: string; stderr?: string; code?: number }) {
  const program = join(folder, "agy")
  const out = join(folder, "stdout")
  const err = join(folder, "stderr")
  writeFileSync(out, answer.stdout ?? "")
  writeFileSync(err, answer.stderr ?? "")
  writeFileSync(program, `#!/bin/sh\necho "$@ $AGY_CLI_DISABLE_AUTO_UPDATE" >> '${runs}'\ncat '${out}'\ncat '${err}' >&2\nexit ${answer.code ?? 0}\n`, { mode: 0o755 })
  process.env.COMET_ANTIGRAVITY = program
}

const ranTimes = () => {
  try {
    return readFileSync(runs, "utf8").split("\n").filter(Boolean).length
  } catch {
    return 0
  }
}

const output = (status = "SUCCESS") =>
  JSON.stringify({
    status,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-09T10:00:00Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.4, reset_time: "2026-12-03T15:30:00Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  })

const reading: PlanUsage = {
  windows: [
    { id: "gemini-5h", label: "Gemini Models · Session", percent: 60, resetsAt: "2026-12-03T15:30:00.000Z" },
    { id: "gemini-weekly", label: "Gemini Models · This week", percent: 25, resetsAt: "2026-12-09T10:00:00.000Z" },
    { id: "3p-weekly", label: "Claude and GPT models · This week", percent: 0 },
  ],
}

beforeEach(() => writeFileSync(runs, ""))
afterEach(() => setSystemTime())

const laterMinute = () => setSystemTime(new Date(Date.now() + 61_000))

test("reads each group's windows, the session first, with no reset for a window that has not started", () => {
  expect(usageFromOutput(output())).toEqual({ usage: reading })
})

test("has no reading from output agy did not finish, or that is not JSON", () => {
  expect(usageFromOutput(output("ERROR"))).toBeUndefined()
  expect(usageFromOutput("Quota: 40%")).toBeUndefined()
  expect(usageFromOutput(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }))).toEqual({ usage: undefined })
})

test("runs agy usage at most once a minute, with agy's updates off", async () => {
  fakeAgy({ stdout: output() })
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  await usage.refresh()
  await usage.refresh()
  expect(published).toEqual([{ usage: reading }, { usage: reading }])
  expect(readFileSync(runs, "utf8")).toBe("usage --json true\n")
})

test("keeps the last reading when a read fails", async () => {
  fakeAgy({ stdout: output() })
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  await usage.refresh()
  fakeAgy({ stderr: "Error: could not reach Google", code: 1 })
  laterMinute()
  await usage.refresh()
  expect(published).toEqual([{ usage: reading }, { usage: reading }])
  expect(ranTimes()).toBe(2)
})

test("says agy could not read plan usage when a read fails with no reading to keep", async () => {
  fakeAgy({ stderr: "Error: could not reach Google", code: 1 })
  const published: DriverReading[] = []
  await new Usage((reading) => void published.push(reading)).refresh()
  expect(published).toEqual([{ usage: undefined, usageProblem: "agy could not read your plan usage." }])
})

test("drops the reading once agy is signed out, and says to sign in", async () => {
  fakeAgy({ stdout: output() })
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  await usage.refresh()
  fakeAgy({ stderr: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.", code: 1 })
  laterMinute()
  await usage.refresh()
  expect(published).toEqual([{ usage: reading }, { usage: undefined, usageProblem: "Sign in to Antigravity to see your plan usage." }])
})

test("clears the reading at once on a sign-out, says nothing when there is none, and reads again without the minute's wait", async () => {
  fakeAgy({ stdout: output() })
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  usage.clear()
  expect(published).toEqual([])
  await usage.refresh()
  usage.clear()
  usage.clear()
  expect(published).toEqual([{ usage: reading }, { usage: undefined, usageProblem: undefined }])
  await usage.refresh()
  expect(published.at(-1)).toEqual({ usage: reading })
  expect(ranTimes()).toBe(2)
})

test("says an agy older than the usage command cannot show usage", async () => {
  fakeAgy({ stderr: 'error: unexpected argument "usage"', code: 2 })
  const published: DriverReading[] = []
  await new Usage((reading) => void published.push(reading)).refresh()
  expect(published).toEqual([{ usage: undefined, usageProblem: "Plan usage needs agy 1.5.22 or newer." }])

  delete process.env.COMET_ANTIGRAVITY
  mkdirSync(runtimeFolder("1.5.21"), { recursive: true })
  writeFileSync(join(runtimeFolder("1.5.21"), EXECUTABLE), `#!/bin/sh\necho ran >> '${runs}'\n`, { mode: 0o755 })
  markInstalled("1.5.21")
  writeFileSync(runs, "")
  await new Usage((reading) => void published.push(reading)).refresh()
  expect(published.at(-1)).toEqual({ usage: undefined, usageProblem: "Plan usage needs agy 1.5.22 or newer, and this one is 1.5.21." })
  expect(ranTimes()).toBe(0)
})

test("reports no usageProblem when no Antigravity runtime is installed", async () => {
  process.env.COMET_ANTIGRAVITY = "/nonexistent/agy"
  const published: DriverReading[] = []
  await new Usage((reading) => void published.push(reading)).refresh()
  expect(published).toEqual([{ usage: undefined, usageProblem: undefined }])
})

test("stops polling after sign-out or unsupported usage error until reset", async () => {
  for (const stderr of [
    "Error: Please sign in to view account usage.",
    'error: unexpected argument "usage"',
  ]) {
    writeFileSync(runs, "")
    fakeAgy({ stderr, code: 1 })
    const usage = new Usage(() => {})
    await usage.refresh()
    expect(ranTimes()).toBe(1)
    laterMinute()
    await usage.refresh()
    expect(ranTimes()).toBe(1)

    usage.reset()
    laterMinute()
    await usage.refresh()
    expect(ranTimes()).toBe(2)
  }
})

test("drops in-flight usage reads after stop and ignores stale stop signals after reset", async () => {
  const folder2 = tempFolder("antigravity-usage-race")
  const gate = join(folder2, "go")
  const program = join(folder2, "agy")
  writeFileSync(program, `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.02; done\necho '${output()}'\n`, { mode: 0o755 })
  process.env.COMET_ANTIGRAVITY = program
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  const inFlight = usage.refresh()
  await Bun.sleep(50)
  usage.stop()
  writeFileSync(gate, "")
  await inFlight
  expect(published).toEqual([])

  const gate2 = join(folder2, "go2")
  writeFileSync(program, `#!/bin/sh\nwhile [ ! -e '${gate2}' ]; do sleep 0.02; done\necho 'Error: Please sign in' >&2\nexit 1\n`, { mode: 0o755 })
  usage.reset()
  const staleStop = usage.refresh()
  await Bun.sleep(50)
  usage.reset()
  writeFileSync(gate2, "")
  await staleStop
  writeFileSync(program, `#!/bin/sh\necho '${output()}'\n`, { mode: 0o755 })
  laterMinute()
  await usage.refresh()
  expect(published.at(-1)).toEqual({ usage: reading })
})

test("retries after sign-in backoff expires and recovers once signed in, or immediately when the resolved runtime changes", async () => {
  writeFileSync(runs, "")
  fakeAgy({ stderr: "Error: Please sign in to view account usage.", code: 1 })
  const published: DriverReading[] = []
  const usage = new Usage((reading) => void published.push(reading))
  await usage.refresh()
  expect(ranTimes()).toBe(1)
  expect(published.at(-1)?.usageProblem).toBe("Sign in to Antigravity to see your plan usage.")

  laterMinute()
  await usage.refresh()
  expect(ranTimes()).toBe(1)

  fakeAgy({ stdout: output() })
  setSystemTime(new Date(Date.now() + 16 * 60_000))
  await usage.refresh()
  expect(ranTimes()).toBe(2)
  expect(published.at(-1)).toEqual({ usage: reading })

  // Switching to a different resolved runtime clears the stop backoff immediately.
  const folderOld = tempFolder("antigravity-usage-old")
  const oldAgy = join(folderOld, "agy-old")
  const newAgy = join(folderOld, "agy-new")
  const runs2 = join(folderOld, "runs2")
  writeFileSync(oldAgy, `#!/bin/sh\necho old >> '${runs2}'\necho 'error: unexpected argument "usage"' >&2\nexit 2\n`, { mode: 0o755 })
  writeFileSync(newAgy, `#!/bin/sh\necho new >> '${runs2}'\necho '${output()}'\n`, { mode: 0o755 })
  process.env.COMET_ANTIGRAVITY = oldAgy
  const published2: DriverReading[] = []
  const usage2 = new Usage((reading) => void published2.push(reading))
  await usage2.refresh()
  expect(readFileSync(runs2, "utf8")).toBe("old\n")
  laterMinute()
  await usage2.refresh()
  expect(readFileSync(runs2, "utf8")).toBe("old\n")

  process.env.COMET_ANTIGRAVITY = newAgy
  await usage2.refresh()
  expect(readFileSync(runs2, "utf8")).toBe("old\nnew\n")
  expect(published2.at(-1)).toEqual({ usage: reading })
})
