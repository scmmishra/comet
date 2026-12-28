import { Database } from "bun:sqlite"
import { expect, setSystemTime, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { useTempHome } from "../../test-support"
import { sessionLog } from "./home"
import { QUOTA_REACHED, SIGNATURE_REJECTED, STOPPED_BY_ERROR, VERIFY_ACCOUNT, watchCompaction, watchPrompt, watchReply } from "./prompt-outcome"

useTempHome()

const USER_STEP = 14
const REPLY_STEP = 15
const ERROR_STEP = 17
const CHECKPOINT_STEP = 23
const DONE = 3
const SIGNATURE_LINE = "INVALID_ARGUMENT (code 400): invalid_request_error: messages.1.content.0: Invalid `signature` in `thinking` block"
const REPLY = `\n⚠ ${SIGNATURE_LINE}\n`

const field = (tag: number, text: string) => {
  const bytes = new TextEncoder().encode(text)
  const length = bytes.length < 128 ? [bytes.length] : [(bytes.length & 0x7f) | 0x80, bytes.length >> 7]
  return new Uint8Array([tag, ...length, ...bytes])
}

function errorPayload(line: string, trace = "HTTP 400 Bad Request\n{\n  \"error\": { \"code\": 400 }\n}\ngoroutine 1 [running]:\nmain.main()") {
  return new Uint8Array([...field(0x0a, "Agent execution terminated due to error."), ...field(0x12, line), ...field(0x1a, trace)])
}

let sessions = 0
function sessionWith(steps: [number, Uint8Array][] = []) {
  const id = `s-${++sessions}`
  mkdirSync(dirname(sessionLog(id)), { recursive: true })
  const log = new Database(sessionLog(id))
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `step_payload` blob, PRIMARY KEY (`idx`))")
  log.close()
  add(id, steps)
  return id
}

function add(id: string, steps: [number, Uint8Array][]) {
  const log = new Database(sessionLog(id))
  const next = log.query<{ idx: number | null }, []>("SELECT max(idx) AS idx FROM steps").get()?.idx ?? -1
  steps.forEach(([type, payload], index) => log.query("INSERT INTO steps VALUES (?, ?, ?)").run(next + 1 + index, type, payload))
  log.close()
}

const plain = (text: string) => new TextEncoder().encode(text)

test("fails a turn whose prompt added an error step, and knows the reply that repeats it", () => {
  const id = sessionWith([[USER_STEP, plain("hi")], [15, plain("thinking")]])
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("again")], [ERROR_STEP, errorPayload(SIGNATURE_LINE)]])
  expect(SIGNATURE_LINE.length).toBeGreaterThan(64)
  const failure = check()!
  expect(failure.message).toBe(SIGNATURE_REJECTED)
  expect(failure.repeats?.(REPLY)).toBe(true)
  expect(failure.repeats?.(`I looked at it.${REPLY}`)).toBe(false)
  expect(failure.repeats?.("⚠ something else")).toBe(false)
  expect(failure.repeats?.(`> ${SIGNATURE_LINE}`)).toBe(false)
})

test("reads the message of an error, without the stack trace, else says only that it stopped", () => {
  const cases: [string, string][] = [
    ["UNAVAILABLE (code 503): The model is overloaded. Try again later.", "The model is overloaded. Try again later."],
    ["Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED", "Too many requests"],
    ["RESOURCE_EXHAUSTED (code 429): quota [reason:QUOTA_EXHAUSTED quotaResetDelay:1h]", `${QUOTA_REACHED} It resets in 1h.`],
    ["Something broke", STOPPED_BY_ERROR],
  ]
  for (const [line, message] of cases) {
    const id = sessionWith()
    const check = watchPrompt(id)
    add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload(line)]])
    expect(check()?.message).toBe(message)
  }
})

function quotaMessage(line: string) {
  const id = sessionWith()
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload(line)]])
  return check()?.message
}

test("says when the quota resets, from the first place the error says it", () => {
  const captured =
    "Error 429, Message: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:QUOTA_EXHAUSTED]]"
  expect(quotaMessage(captured)).toBe(`${QUOTA_REACHED} It resets in 4m42s.`)
  const details = (metadata: string) =>
    `Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[${metadata}] reason:QUOTA_EXHAUSTED]]`
  expect(quotaMessage(details("quotaResetDelay:3600s quotaResetTimeStamp:soon"))).toBe(`${QUOTA_REACHED} It resets in 1h.`)
  expect(quotaMessage(details("quotaResetTimeStamp:soon"))).toBe(`${QUOTA_REACHED} It resets in 42s.`)
  setSystemTime(new Date("2026-11-25T10:00:00Z"))
  try {
    expect(quotaMessage(details("quotaResetDelay:3600s quotaResetTimeStamp:2026-11-25T12:30:05.2Z"))).toBe(`${QUOTA_REACHED} It resets in 2h30m6s.`)
    expect(quotaMessage(details("quotaResetDelay:90.5s quotaResetTimeStamp:2026-11-09T01:05:00Z"))).toBe(`${QUOTA_REACHED} It resets in 1m31s.`)
    expect(quotaMessage(details("quotaResetDelay:90.5s quotaResetTimeStamp:2026-11-25T10:00:00Z"))).toBe(`${QUOTA_REACHED} It resets in 1m31s.`)
  } finally {
    setSystemTime()
  }
  expect(quotaMessage("Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [reason:QUOTA_EXHAUSTED]")).toBe(QUOTA_REACHED)
  expect(quotaMessage(details("quotaResetDelay:0s"))).toBe(QUOTA_REACHED)
})

test("says when to try again after a rate limit, from the delay the error gives", () => {
  const retry = (delay: string) => `Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:${delay}]]`
  const cases: [string, string][] = [
    [`Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED, ${retry("42s")}`, "Too many requests. Try again in 42s."],
    [`Error 400, Message: Slow down., Status: RESOURCE_EXHAUSTED, ${retry("42s")}`, "Slow down. Try again in 42s."],
    [`Error 503, Message: Overloaded, Status: UNAVAILABLE, ${retry("42s")}`, "Overloaded"],
    ["Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED", "Too many requests"],
  ]
  for (const [line, message] of cases) expect(messageOf(errorPayload(line))).toBe(message)
  expect(messageOf(errorPayload("RESOURCE_EXHAUSTED (code 429): Slow down.", `HTTP 429\n{"error": {"details": [{"retryDelay": "1m30s"}]}}`))).toBe("Slow down. Try again in 1m30s.")
})

test("reads a 404 after the model replied in the turn as passing, worth one prompt to go on", () => {
  const line = "NOT_FOUND (code 404): Requested entity was not found."
  const id = sessionWith([[REPLY_STEP, plain("an earlier turn's reply")]])
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload(line)]])
  expect(check()).toMatchObject({ message: "Requested entity was not found." })
  expect(check()?.resumeWith).toBeUndefined()
  add(id, [[REPLY_STEP, plain("Looking.")], [ERROR_STEP, errorPayload(line)]])
  expect(check()).toMatchObject({ message: "Requested entity was not found.", resumeWith: "continue" })
  add(id, [[REPLY_STEP, plain("Looking.")], [ERROR_STEP, errorPayload("Error 404, Message: Not found, Status: NOT_FOUND")]])
  expect(check()?.resumeWith).toBe("continue")
  add(id, [[REPLY_STEP, plain("Looking.")], [ERROR_STEP, errorPayload("UNAVAILABLE (code 503): Overloaded")]])
  expect(check()?.resumeWith).toBeUndefined()
})

test("reads a 400 invalid argument after the model replied in the turn as passing, but not a 400 rate limit", () => {
  const line = "INVALID_ARGUMENT (code 400): Request contains an invalid argument."
  const id = sessionWith()
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload(line)]])
  expect(check()?.resumeWith).toBeUndefined()
  add(id, [[REPLY_STEP, plain("Searching.")], [ERROR_STEP, errorPayload(line)]])
  expect(check()).toMatchObject({ message: "Request contains an invalid argument.", resumeWith: "continue" })
  add(id, [[REPLY_STEP, plain("Searching.")], [ERROR_STEP, errorPayload("Error 400, Message: Slow down., Status: RESOURCE_EXHAUSTED")]])
  expect(check()?.resumeWith).toBeUndefined()
  add(id, [[REPLY_STEP, plain("Searching.")], [ERROR_STEP, errorPayload(SIGNATURE_LINE)]])
  expect(check()).toMatchObject({ message: SIGNATURE_REJECTED })
  expect(check()?.resumeWith).toBeUndefined()
})

test("reads a 404 on work after the prompt as passing when the model replied anywhere in the turn, as T3 Code reads the whole turn", () => {
  const line = "NOT_FOUND (code 404): Requested entity was not found."
  const id = sessionWith([[REPLY_STEP, plain("an earlier turn's reply")]])
  const turn = watchPrompt(id)
  add(id, [[USER_STEP, plain("sleep, then tell me")], [REPLY_STEP, plain("Started it.")]])
  const after = watchPrompt(id, turn)
  add(id, [[ERROR_STEP, errorPayload(line)]])
  expect(after()).toMatchObject({ message: "Requested entity was not found.", resumeWith: "continue" })
  expect(watchPrompt(id)()).toBeUndefined()
  const alone = watchPrompt(id)
  add(id, [[ERROR_STEP, errorPayload(line)]])
  expect(alone()?.resumeWith).toBeUndefined()
})

const INFO = { "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "cloudcode-pa.googleapis.com", reason: "VALIDATION_REQUIRED" }

function verificationPayload(url: string | undefined, compact = false, change: { error?: object; info?: object } = {}) {
  const response = {
    error: {
      code: 403,
      details: [{ "@type": "type.googleapis.com/google.rpc.Help", links: [] }, null, { ...INFO, metadata: { validation_url: url }, ...change.info }],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
      ...change.error,
    },
  }
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2)
  return errorPayload("PERMISSION_DENIED (code 403): Verify your account to continue.", `HTTP 403 Forbidden\n\n${body}\ngoroutine 1 [running]:\nmain.main()`)
}

function messageOf(payload: Uint8Array) {
  const id = sessionWith()
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, payload]])
  return check()?.message
}

function jsonQuotaPayload(metadata: Record<string, string>, compact: boolean) {
  const response = {
    error: {
      code: 429,
      details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "cloudcode-pa.googleapis.com", metadata, reason: "QUOTA_EXHAUSTED" },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  }
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2)
  return errorPayload("RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.", `HTTP 429 Too Many Requests\n\n${body}\n`)
}

test("reads a quota error and its reset from the HTTP JSON body", () => {
  for (const compact of [false, true]) {
    setSystemTime(new Date("2026-11-09T00:05:00Z"))
    try {
      expect(messageOf(jsonQuotaPayload({ quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" }, compact))).toBe(`${QUOTA_REACHED} It resets in 1h.`)
    } finally {
      setSystemTime()
    }
    expect(messageOf(jsonQuotaPayload({ quotaResetDelay: "90s" }, compact))).toBe(`${QUOTA_REACHED} It resets in 1m30s.`)
    expect(messageOf(jsonQuotaPayload({}, compact))).toBe(`${QUOTA_REACHED} It resets in 42s.`)
  }
})

const longLink = (length: number) => {
  const start = "https://accounts.google.com/signin/continue?plt="
  return start + "a".repeat(length - start.length)
}

test("links to Google's account check when a turn needs it, and only to a link on accounts.google.com", () => {
  const cases: [string | undefined, boolean, boolean][] = [
    ["https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn", false, true],
    ["https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn", true, true],
    [undefined, false, false],
    ["https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture", false, false],
    ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
    ["https://accounts.google.com/v3/signin/continue?plt=fixture#frag", true, false],
    ["https://accounts.google.com/logout?continue=https://example.invalid", true, false],
    ["http://accounts.google.com/v3/signin/continue?plt=fixture", true, false],
    [longLink(4096), true, true],
    [longLink(4097), true, false],
  ]
  for (const [url, compact, linked] of cases) {
    const id = sessionWith()
    const check = watchPrompt(id)
    add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, verificationPayload(url, compact)]])
    expect(check()?.message).toBe(linked ? `${VERIFY_ACCOUNT}\n${url}` : VERIFY_ACCOUNT)
  }
  const id = sessionWith()
  const check = watchPrompt(id)
  add(id, [[USER_STEP, plain("hi")], [15, verificationPayload(cases[0]![0])]])
  expect(check()).toBeUndefined()
})

test("asks for the account check only for Google's 403 that names it, else reads the error line", () => {
  const url = "https://accounts.google.com/v3/signin/continue?plt=fixture"
  const line = "Verify your account to continue."
  const others: { error?: object; info?: object }[] = [
    { error: { code: 400 } },
    { error: { status: "UNAUTHENTICATED" } },
    { error: { details: "none" } },
    { info: { "@type": "type.googleapis.com/google.rpc.Help" } },
    { info: { domain: "googleapis.com" } },
    { info: { reason: "RATE_LIMIT_EXCEEDED" } },
  ]
  for (const change of others) expect(messageOf(verificationPayload(url, true, change))).toBe(line)
  expect(messageOf(verificationPayload(url, true, { info: { metadata: undefined } }))).toBe(VERIFY_ACCOUNT)
  expect(messageOf(verificationPayload(url, true, { error: { message: 'Say "}" to continue' } }))).toBe(`${VERIFY_ACCOUNT}\n${url}`)
  const cut = (trace: string) => errorPayload(`PERMISSION_DENIED (code 403): ${line}`, trace)
  expect(messageOf(cut('HTTP 403 Forbidden\n{"error": {"code": 403, "status": "PERMISSION_DENIED", "details": ['))).toBe(line)
  expect(messageOf(cut('HTTP 403 Forbidden\n{"error": {"code": 403,}}'))).toBe(line)
  expect(messageOf(cut('HTTP 403 Forbidden\n{"error": null}'))).toBe(line)
})

test("reads the message of an HTTP error, and of the one error a match may not run past", () => {
  const badGateway = new Uint8Array([...errorPayload("Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []"), ...plain("\nThe model is currently unreachable.")])
  const twoErrors = errorPayload("Error 500, Message: First, Status: unknown, Details: []\nError 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED, Details: []")
  const cases: [Uint8Array, string][] = [
    [badGateway, "Bad Gateway: Failed to connect to backend API"],
    [twoErrors, "Too many requests"],
  ]
  for (const [payload, message] of cases) {
    const id = sessionWith()
    const check = watchPrompt(id)
    add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, payload]])
    expect(check()?.message).toBe(message)
  }
})

test("leaves a turn whose prompt added no error step, even when an earlier one ended with one", () => {
  const id = sessionWith([[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload(SIGNATURE_LINE)]])
  const check = watchPrompt(id)
  expect(check()).toBeUndefined()
  add(id, [[USER_STEP, plain("again")], [15, plain("Done.")]])
  expect(check()).toBeUndefined()
})

test("reads every step of a log the prompt created", () => {
  const id = "s-new"
  const check = watchPrompt(id)
  const log = new Database(sessionLog(id), { create: true })
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `step_payload` blob, PRIMARY KEY (`idx`))")
  log.query("INSERT INTO steps VALUES (0, ?, ?)").run(ERROR_STEP, errorPayload("UNAVAILABLE (code 503): Overloaded"))
  log.close()
  expect(check()?.message).toBe("Overloaded")
})

test("checks nothing when the log is missing or cannot be read", () => {
  expect(watchPrompt("missing")()).toBeUndefined()
  const id = "broken"
  writeFileSync(sessionLog(id), "not a database")
  expect(watchPrompt(id)()).toBeUndefined()
  expect(watchPrompt("../escape")()).toBeUndefined()
})

test("reads a refusal as a used-up quota, with the reset an error step gives, even with no log to read", () => {
  const id = sessionWith()
  const check = watchPrompt(id)
  expect(check("refusal")?.message).toBe(QUOTA_REACHED)
  expect(check("end_turn")).toBeUndefined()
  add(id, [[USER_STEP, plain("hi")], [ERROR_STEP, errorPayload("RESOURCE_EXHAUSTED (code 429): Out of quota [retryDelay:42s]")]])
  expect(check("refusal")?.message).toBe(`${QUOTA_REACHED} It resets in 42s.`)
  expect(watchPrompt("missing")("refusal")?.message).toBe(QUOTA_REACHED)
  expect(watchPrompt("../escape")("refusal")?.message).toBe(QUOTA_REACHED)
})

test("reads a log the CLI has not made its steps in yet", () => {
  const id = "no-steps"
  new Database(sessionLog(id), { create: true }).close()
  const check = watchPrompt(id)
  expect(watchReply(id)()).toBe(false)
  const log = new Database(sessionLog(id))
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `step_payload` blob, PRIMARY KEY (`idx`))")
  log.query("INSERT INTO steps VALUES (0, ?, ?)").run(ERROR_STEP, errorPayload("UNAVAILABLE (code 503): Overloaded"))
  log.close()
  expect(check()?.message).toBe("Overloaded")
})

test("finds a finished reply only when it is the last step since the prompt", () => {
  const id = "replies"
  const log = new Database(sessionLog((sessionWith(), id)))
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `status` integer, `step_payload` blob, PRIMARY KEY (`idx`))")
  const step = (type: number, status: number | null) => log.query("INSERT INTO steps (step_type, status) VALUES (?, ?)").run(type, status)
  step(REPLY_STEP, DONE)
  const replied = watchReply(id)
  expect(replied()).toBe(false)
  step(USER_STEP, DONE)
  expect(replied()).toBe(false)
  step(REPLY_STEP, 2)
  expect(replied()).toBe(false)
  step(REPLY_STEP, DONE)
  expect(replied()).toBe(true)
  step(ERROR_STEP, DONE)
  expect(replied()).toBe(false)
  log.close()
})

test("finds no finished reply in a log that is missing, unreadable or has no statuses", () => {
  expect(watchReply("missing")()).toBe(false)
  expect(watchReply("../escape")()).toBe(false)
  const id = sessionWith()
  const replied = watchReply(id)
  add(id, [[REPLY_STEP, plain("done")]])
  expect(replied()).toBe(false)
  writeFileSync(sessionLog("corrupt"), "garbage")
  expect(watchReply("corrupt")()).toBe(false)
})

test("detects a finished CHECKPOINT step added since the turn began, even when later steps follow it", () => {
  const id = "compactions"
  const log = new Database(sessionLog((sessionWith(), id)))
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `status` integer, `step_payload` blob, PRIMARY KEY (`idx`))")
  const step = (type: number, status: number | null) => log.query("INSERT INTO steps (step_type, status) VALUES (?, ?)").run(type, status)
  step(CHECKPOINT_STEP, DONE)
  const check = watchCompaction(id)
  expect(check()).toEqual({ compacted: false, readable: true })
  step(USER_STEP, DONE)
  step(CHECKPOINT_STEP, 2)
  expect(check()).toEqual({ compacted: false, readable: true })
  step(CHECKPOINT_STEP, DONE)
  step(REPLY_STEP, DONE)
  expect(check()).toEqual({ compacted: true, stepIndex: 4 })
  log.close()
})

test("reports unreadable compaction log when missing, invalid, or without a status column", () => {
  expect(watchCompaction("missing")()).toEqual({ compacted: false, readable: false })
  expect(watchCompaction("../escape")()).toEqual({ compacted: false, readable: false })
  const id = sessionWith()
  const check = watchCompaction(id)
  add(id, [[CHECKPOINT_STEP, plain("summary")]])
  expect(check()).toEqual({ compacted: false, readable: false })
  writeFileSync(sessionLog("corrupt-cp"), "garbage")
  expect(watchCompaction("corrupt-cp")()).toEqual({ compacted: false, readable: false })
})

test("waits briefly with a bounded busy timeout when locked, and recovers on commit", () => {
  const id = "bounded-lock"
  const log = new Database(sessionLog((sessionWith(), id)))
  log.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `status` integer, `step_payload` blob, PRIMARY KEY (`idx`))")
  log.query("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(USER_STEP, DONE, null)

  const check = watchPrompt(id)
  const replied = watchReply(id)
  const compact = watchCompaction(id)

  log.exec("BEGIN EXCLUSIVE")
  const t0 = performance.now()
  expect(check()).toBeUndefined()
  const singleElapsed = performance.now() - t0
  expect(singleElapsed).toBeGreaterThanOrEqual(10)
  // The lock is held until the COMMIT below, so a read that came back at all did not wait for it. The limits only leave room for a busy machine.
  expect(singleElapsed).toBeLessThan(1000)
  expect(replied()).toBe(false)
  expect(compact()).toEqual({ compacted: false, readable: false })
  expect(performance.now() - t0).toBeLessThan(3000)
  log.exec("COMMIT")

  log.query("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(CHECKPOINT_STEP, DONE, null)
  log.query("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(REPLY_STEP, DONE, null)
  expect(compact()).toEqual({ compacted: true, stepIndex: 2 })
  expect(replied()).toBe(true)

  log.query("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(ERROR_STEP, DONE, errorPayload(SIGNATURE_LINE))
  expect(check()?.message).toBe(SIGNATURE_REJECTED)
  log.close()
})
