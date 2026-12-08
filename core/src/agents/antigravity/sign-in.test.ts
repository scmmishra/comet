import { expect, jest, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { until, useTempHome } from "../../test-support"
import { START_TIMEOUT_MS } from "../acp/connection"
import { fakeAcpAgent, FAKE_OPTIONS } from "../acp/test-agent"
import { APP_DATA, geminiHome } from "./home"
import { signInWithGoogle } from "./sign-in"
import { BROWSER_COMMAND, signInLink } from "./sign-in-link"

useTempHome()

const LINK = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&response_type=code&state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A40123%2F"
/** The line the browser helper prints on the agent's stderr. */
const PRINTED = `COMET_ANTIGRAVITY_SIGN_IN ${LINK}`
const CONNECT = { clientInfo: { name: "fake-client", version: "1.0.0" }, authMethod: "fake-auth" }
/** What a sign-in that nobody watches is given. */
const OPTIONS = { connect: CONNECT, cwd: "/tmp", open: () => {}, learn: () => {}, learnModes: () => {}, learnCommands: () => {}, hint: () => {}, signal: new AbortController().signal }

test("reads Google's sign-in link back to this Mac, and refuses any other", () => {
  expect(signInLink(PRINTED)).toBe(LINK)
  expect(signInLink(`${PRINTED}\r`)).toBe(LINK)
  const refused = [
    LINK.replace("accounts.google.com", "evil.example"),
    LINK.replace("127.0.0.1%3A40123", "example.com%3A40123"),
    LINK.replace("40123", "80"),
    LINK.replace("response_type=code", "response_type=token"),
    `${LINK}&state=again`,
    `${LINK}#fragment`,
    LINK.replace("state=abc", "state="),
  ]
  expect(refused.map((link) => signInLink(`COMET_ANTIGRAVITY_SIGN_IN ${link}`))).toEqual(refused.map(() => undefined))
  expect(signInLink("Starting the server")).toBeUndefined()
})

test("the browser helper prints the link it is given on stderr as a line Comet reads, and opens nothing", () => {
  // BROWSER may list several commands split at colons, so a colon would cut the command.
  expect(BROWSER_COMMAND).not.toContain(":")
  const printed = Bun.spawnSync(["/bin/sh", "-c", BROWSER_COMMAND.replace("%s", LINK)], { stdout: "pipe", stderr: "pipe" })
  expect(printed.exitCode).toBe(0)
  expect(printed.stdout.toString()).toBe("")
  expect(signInLink(printed.stderr.toString())).toBe(LINK)
})

test("opens the link the agent prints once, and is done when a session opens", async () => {
  const opened: string[] = []
  const learned: unknown[] = []
  const linkOpened = Promise.withResolvers<void>()
  const agent = fakeAcpAgent({
    // The agent answers once the user has signed in, after the link opened.
    authenticate: async () => {
      agent.printError(PRINTED)
      agent.printError(PRINTED)
      await linkOpened.promise
      return {}
    },
  })
  const open = (link: string) => {
    opened.push(link)
    linkOpened.resolve()
  }
  await signInWithGoogle(agent.process, { connect: CONNECT, cwd: "/tmp/sign-in", open, learn: (options, fresh) => void learned.push([options, fresh]), learnModes: () => {}, learnCommands: () => {}, hint: () => {}, signal: new AbortController().signal })
  expect(opened).toEqual([LINK])
  expect(agent.sent("authenticate")).toEqual([{ methodId: "fake-auth" }])
  expect(agent.sent("session/new")).toEqual([{ cwd: "/tmp/sign-in", mcpServers: [] }])
  expect(learned[0]).toEqual([FAKE_OPTIONS, true])
  expect(await agent.process.exited).toBe(1)
})

test("keeps the commands the signed-in session offers, so the / list has them before the first message", async () => {
  const learned: unknown[] = []
  const agent = fakeAcpAgent({
    "session/new": () => {
      agent.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact the conversation" }] }, "s1")
      return { sessionId: "s1", configOptions: [] }
    },
  })
  await signInWithGoogle(agent.process, { ...OPTIONS, cwd: "/tmp/sign-in", learnCommands: (dir, commands) => void learned.push([dir, commands]) })
  expect(learned).toEqual([["/tmp/sign-in", [{ name: "compact", description: "Compact the conversation" }]]])
})

test("selects each other model once to learn its thinking levels, then selects the default again", async () => {
  const [model, thinking] = FAKE_OPTIONS
  // agy lists thinking levels only for the selected model, and Claude Sonnet has none.
  const selected = (value: string) => [{ ...model!, currentValue: value }, ...(value === "gemini-pro" ? [thinking!] : [])]
  const agent = fakeAcpAgent({ "session/set_config_option": ({ value }) => ({ configOptions: selected(value) }) })
  const learned: [unknown, boolean][] = []
  await signInWithGoogle(agent.process, { ...OPTIONS, learn: (options, opened) => void learned.push([options, opened]) })
  expect(agent.sent("session/set_config_option")).toEqual([
    { sessionId: "s1", configId: "model", value: "claude-sonnet" },
    { sessionId: "s1", configId: "model", value: "gemini-pro" },
  ])
  expect(learned).toEqual([
    [FAKE_OPTIONS, true],
    [selected("claude-sonnet"), false],
    [selected("gemini-pro"), false],
  ])
})

test("removes the files agy kept for the sign-in's session once its process ends", async () => {
  const id = "0b6f7c1e-8a2d-4c3b-9e1f-2a3b4c5d6e7f"
  const log = join(geminiHome(), APP_DATA, "conversations", `${id}.db`)
  mkdirSync(join(log, ".."), { recursive: true })
  writeFileSync(log, "")
  const agent = fakeAcpAgent({ "session/new": () => ({ sessionId: id, configOptions: [] }) })
  await signInWithGoogle(agent.process, OPTIONS)
  expect(existsSync(log)).toBe(false)
})

test("learns the modes the signed-in account offers", async () => {
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept edits" }] }
  const agent = fakeAcpAgent({ "session/new": () => ({ sessionId: "s1", configOptions: [], modes }) })
  const learned: (readonly string[])[] = []
  await signInWithGoogle(agent.process, { ...OPTIONS, learnModes: (ids) => void learned.push(ids) })
  expect(learned).toEqual([["default", "accept-edits"]])
})

test("refuses every permission the agent asks for while the user signs in", async () => {
  let answer: unknown
  const agent = fakeAcpAgent({
    authenticate: async () => {
      answer = await agent.request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run ls" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] })
      return {}
    },
  })
  await signInWithGoogle(agent.process, OPTIONS)
  expect(answer).toEqual({ outcome: { outcome: "cancelled" } })
})

test("says so when the account has no plan, and gives up after the timeout", async () => {
  const options = OPTIONS
  const refused = fakeAcpAgent({ "session/new": () => Promise.reject({ code: -32603, message: "SUBSCRIPTION_REQUIRED: no plan" }) })
  await expect(signInWithGoogle(refused.process, options)).rejects.toThrow("This Google account has no plan that includes Antigravity.")
  const waiting = fakeAcpAgent({ authenticate: () => new Promise(() => {}) })
  await expect(signInWithGoogle(waiting.process, { ...options, timeoutMs: 20 })).rejects.toThrow("Google sign-in timed out. Start sign-in again.")
  expect(await waiting.process.exited).toBe(1)
})

test("says plainly when Google was not approved, and when the account's models did not load", async () => {
  const denied = fakeAcpAgent({ authenticate: () => Promise.reject({ code: -32603, message: "OAuth error: access_denied" }) })
  await expect(signInWithGoogle(denied.process, OPTIONS)).rejects.toThrow("Google sign-in was not approved. Start sign-in again.")
  const noModels = fakeAcpAgent({ "session/new": () => Promise.reject({ code: -32603, message: "internal error" }) })
  await expect(signInWithGoogle(noModels.process, OPTIONS)).rejects.toThrow("Antigravity signed you in, but could not load your account's models. Start sign-in again.")
})

test("hints that it still waits for Google until the agent prints the link", async () => {
  const hints: string[] = []
  const linked = Promise.withResolvers<void>()
  const agent = fakeAcpAgent({
    authenticate: async () => {
      await until(() => hints.length === 1)
      agent.printError(PRINTED)
      await linked.promise
      return {}
    },
  })
  const open = () => linked.resolve()
  await signInWithGoogle(agent.process, { ...OPTIONS, open, hint: (message) => void hints.push(message), hintMs: 0 })
  expect(hints).toEqual(["Still waiting for Google after 30 seconds. Check this Mac's network connection."])
  // Once the link opened, the hint is not given again.
  const quick = fakeAcpAgent()
  const none: string[] = []
  await signInWithGoogle(quick.process, { ...OPTIONS, hint: (message) => void none.push(message) })
  expect(none).toEqual([])
})

test("says to start sign-in again when the agent does not answer as it starts", async () => {
  const silent = fakeAcpAgent({ initialize: () => new Promise(() => {}) })
  // The bound starts with the call, so the clock is fake from before it.
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    const signingIn = signInWithGoogle(silent.process, OPTIONS).catch((error: Error) => (failure = error))
    jest.advanceTimersByTime(START_TIMEOUT_MS)
    await signingIn
  } finally {
    jest.useRealTimers()
  }
  expect(failure?.message).toBe("The agent did not answer initialize in 90 seconds, so Comet stopped it. Start sign-in again.")
})

test("stops when the user stops it, and ends the agent's process", async () => {
  const stop = new AbortController()
  const opened: string[] = []
  const waiting = fakeAcpAgent({
    authenticate: () => {
      waiting.printError(PRINTED)
      return new Promise(() => {})
    },
  })
  const signingIn = signInWithGoogle(waiting.process, { ...OPTIONS, open: (link) => void opened.push(link), signal: stop.signal })
  await until(() => opened.length === 1)
  stop.abort()
  await expect(signingIn).rejects.toThrow("Cancelled.")
  expect(await waiting.process.exited).toBe(1)
})
