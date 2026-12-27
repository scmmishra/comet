import { negotiateProtocol, PROTOCOL_FEATURES, type ClientMessage, type Welcome } from "@comet/protocol"
import { homedir, hostname } from "node:os"
import { instanceName } from "./data-files"

export const HANDSHAKE_TIMEOUT_MS = 5_000
export const CLOSE_INCOMPATIBLE = 4000
export const CLOSE_NO_HELLO = 4001
export const CLOSE_CORE_STOPPED = 4002
export const CORE_STOPPED = "Core stopped"
export const NO_HELLO = "Expected hello handshake"
// A close reason holds at most 123 bytes, so the full reason travels in the welcome.
export const INCOMPATIBLE = "Incompatible protocol version"
const HELLO_FIRST = "Expected hello handshake before other messages."

export interface CoreVersions {
  readonly min: number
  readonly max: number
  readonly coreVersion: string
}

export interface HelloAnswer {
  readonly welcome: Welcome
  readonly close?: { readonly code: number; readonly reason: string }
  readonly features?: readonly string[]
  readonly appVersion?: string
}

type Hello = Extract<ClientMessage, { type: "hello" }>

const isHello = (message: unknown): message is Hello => {
  if (typeof message !== "object" || message === null) return false
  const m = message as Record<string, unknown>
  return m.type === "hello" && typeof m.protocol === "number" && typeof m.minProtocol === "number" && typeof m.appVersion === "string"
}

const parse = (raw: string | undefined) => {
  if (raw === undefined) return undefined
  try { return JSON.parse(raw) as unknown } catch { return undefined }
}

// `raw` is undefined for a binary frame, which can never be a hello.
export function answerHello(raw: string | undefined, { min, max, coreVersion }: CoreVersions): HelloAnswer {
  const versions = { type: "welcome", protocol: max, minProtocol: min, maxProtocol: max, coreVersion } as const
  const message = parse(raw)
  if (!isHello(message)) return { welcome: { ...versions, ok: false, reason: HELLO_FIRST }, close: { code: CLOSE_NO_HELLO, reason: NO_HELLO } }
  const result = negotiateProtocol({ min, max }, { min: message.minProtocol, max: message.protocol })
  if (!result.ok) return { welcome: { ...versions, ok: false, reason: result.reason }, close: { code: CLOSE_INCOMPATIBLE, reason: INCOMPATIBLE } }
  const uid = typeof process.getuid === "function" ? { uid: process.getuid() } : {}
  const features = Array.isArray(message.features) ? message.features.filter((f): f is string => typeof f === "string") : []
  return { welcome: { ...versions, ok: true, protocol: result.protocol, features: PROTOCOL_FEATURES, home: homedir(), hostname: hostname(), ...uid, instance: instanceName() }, features, appVersion: message.appVersion }
}
