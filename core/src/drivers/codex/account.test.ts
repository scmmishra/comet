import { expect, test } from "bun:test"
import { until } from "../../test-support"
import { signInWithChatGpt } from "./account"
import { AppServer } from "./server"
import { fakeAppServer } from "./test-app-server"

const PAGE = "https://auth.openai.com/oauth/authorize?state=s"
const STARTED = { type: "chatgpt", loginId: "login-1", authUrl: PAGE }

function signIn(options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  const codex = fakeAppServer()
  const opened: string[] = []
  const run = (answer: unknown = STARTED) => {
    codex.answer("account/login/start", answer)
    return signInWithChatGpt(new AppServer(codex.launch), { open: (link) => void opened.push(link), signal: options.signal ?? new AbortController().signal, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) })
  }
  return { codex, opened, run }
}

test("opens ChatGPT's sign-in page, and ends once Codex says this sign-in worked", async () => {
  const { codex, opened, run } = signIn()
  let done = false
  const signedIn = run().then(() => (done = true))
  await until(() => opened.length === 1)
  expect(codex.sent("account/login/start")).toEqual([{ type: "chatgpt" }])
  expect(opened).toEqual([PAGE])
  // Another sign-in's end is not this one's.
  codex.notify("account/login/completed", { loginId: "login-0", success: true })
  await Bun.sleep(5)
  expect(done).toBe(false)
  codex.notify("account/login/completed", { loginId: "login-1", success: true, error: null })
  await signedIn
  expect(codex.sent("account/login/cancel")).toEqual([])
})

test("hears an end that Codex sends before its answer to the start", async () => {
  const { codex, run } = signIn()
  await run(() => {
    codex.notify("account/login/completed", { loginId: "login-1", success: true })
    return STARTED
  })
})

test("says why the sign-in failed", async () => {
  const { codex, run } = signIn()
  await expect(
    run(() => {
      codex.notify("account/login/completed", { loginId: "login-1", success: false, error: "Login was not approved." })
      return STARTED
    }),
  ).rejects.toThrow("Codex could not sign you in to ChatGPT: Login was not approved. Start sign-in again.")
})

test("opens no page that is not a web page", async () => {
  const { opened, run } = signIn()
  await expect(run({ ...STARTED, authUrl: "file:///etc/passwd" })).rejects.toThrow("Codex gave no sign-in page Comet can open. Start sign-in again.")
  expect(opened).toEqual([])
})

test("asks Codex to stop waiting when the user stops the sign-in, or when it times out", async () => {
  const stop = new AbortController()
  const stopped = signIn({ signal: stop.signal })
  const waiting = stopped.run()
  await until(() => stopped.opened.length === 1)
  stop.abort()
  await expect(waiting).rejects.toThrow()
  await until(() => stopped.codex.sent("account/login/cancel").length === 1)
  expect(stopped.codex.sent("account/login/cancel")).toEqual([{ loginId: "login-1" }])

  const slow = signIn({ timeoutMs: 10 })
  await expect(slow.run()).rejects.toThrow("ChatGPT sign-in timed out. Start sign-in again.")
  await until(() => slow.codex.sent("account/login/cancel").length === 1)
})

test("ends the sign-in when Codex's app-server ends, without starting another to cancel it", async () => {
  const { codex, opened, run } = signIn()
  const waiting = run()
  await until(() => opened.length === 1)
  codex.hangUp()
  await expect(waiting).rejects.toThrow()
  await Bun.sleep(5)
  expect(codex.launches).toBe(1)
  expect(codex.sent("account/login/cancel")).toEqual([])
})
