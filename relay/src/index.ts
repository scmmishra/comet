import { p256 } from "@noble/curves/nist.js"

const APNS = "https://api.push.apple.com/3/device/"
const APNS_TIMEOUT_MS = 8_000
const EXPIRES_AFTER_S = 60 * 60
// Apple takes a token for an hour, and refuses one renewed more often than every 20 minutes.
const TOKEN_LIFE_S = 45 * 60
const MAX_REQUEST_BYTES = 3 * 1024
const DEVICE_TOKEN = /^[0-9a-fA-F]{64,200}$/
const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/
const BASE64 = /^(?=.)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const DEAD_TOKEN_REASONS = ["BadDeviceToken", "DeviceTokenNotForTopic"]

export interface Env {
  readonly APNS_KEY: string
  readonly APNS_KEY_ID: string
  readonly APNS_TEAM_ID: string
  readonly APNS_TOPIC: string
  readonly LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

export interface Deps {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  readonly now: () => number
}

interface Push {
  readonly token: string
  readonly tabId: string
  readonly box: string
  readonly silent?: boolean
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env, { fetch: (url, init) => fetch(url, init), now: Date.now }),
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/push") return failure(404, "NotFound")
  // The limit comes before the body is read, so a request that is refused counts too.
  const { success } = await env.LIMIT.limit({ key: network(request.headers.get("cf-connecting-ip") ?? "") })
  if (!success) return failure(503, "RateLimited")
  // A web page can send any visitor's browser here with a plain-text body and no preflight. JSON needs one, which gets a 404.
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return failure(400, "BadRequest")
  const push = parse(await start(request))
  if (!push) return failure(400, "BadRequest")

  const now = Math.floor(deps.now() / 1000)
  const bearer = await providerToken(env, now).catch(() => undefined)
  if (!bearer) return failure(503, "BadRelayKey")
  let response: Response
  try {
    response = await deps.fetch(APNS + push.token, {
      method: "POST",
      headers: {
        authorization: `bearer ${bearer}`,
        "apns-topic": env.APNS_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(now + EXPIRES_AFTER_S),
        "apns-collapse-id": push.tabId,
      },
      body: JSON.stringify(payload(push)),
      signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
    })
  } catch {
    return failure(503, "Unreachable")
  }
  if (response.status === 200) return Response.json({ ok: true })
  const { reason = "Unknown" } = (await response.json().catch(() => ({}))) as { reason?: string }
  if (response.status === 410 || (response.status === 400 && DEAD_TOKEN_REASONS.includes(reason))) return failure(410, reason)
  // The relay makes every header and the payload's frame itself. So any other refusal is the relay's own fault, such as a
  // wrong key, and the notice must wait for its repair and not be given up.
  return failure(503, reason)
}

/** The body, or nothing if it is longer than a push can be. It stops reading there, whatever the request says of its length. */
async function start(request: Request): Promise<string | undefined> {
  const decoder = new TextDecoder()
  let size = 0, text = ""
  for await (const chunk of request.body ?? []) {
    if ((size += chunk.length) > MAX_REQUEST_BYTES) return
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

const failure = (status: number, error: string) => Response.json({ error }, { status })

/** One customer holds a whole IPv6 /64, so its addresses share one limit. */
export function network(ip: string): string {
  if (!ip.includes(":")) return ip
  const [head = "", tail] = ip.split("::"), groups = (part: string) => (part ? part.split(":") : [])
  const start = groups(head), end = groups(tail ?? "")
  const zeros = tail === undefined ? [] : Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0")
  return [...start, ...zeros, ...end].slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "").toLowerCase()).join(":")
}

function parse(text: string | undefined): Push | undefined {
  if (text === undefined) return
  let body: Partial<Record<keyof Push, unknown>> | null
  try {
    body = JSON.parse(text)
  } catch {
    return
  }
  const { token, tabId, box, silent } = body ?? {}
  if (typeof token !== "string" || !DEVICE_TOKEN.test(token)) return
  if (typeof tabId !== "string" || !TAB_ID.test(tabId)) return
  if (typeof box !== "string" || !BASE64.test(box)) return
  if (silent !== undefined && typeof silent !== "boolean") return
  return { token, tabId, box, silent }
}

const payload = ({ tabId, box, silent }: Push) => ({
  aps: {
    alert: { title: "Comet", body: "Open Comet to see it" },
    "mutable-content": 1,
    "thread-id": tabId,
    ...(silent ? {} : { sound: "default" }),
  },
  tabId,
  box,
})

let latest: { readonly iat: number; readonly token: string } | undefined

// Apple limits how often a team's token may change, and a Worker's isolates share no state. So each isolate must
// make the same token: the time is rounded, and the signature is deterministic (RFC 6979), which WebCrypto's is not.
async function providerToken(env: Env, now: number): Promise<string> {
  const iat = now - (now % TOKEN_LIFE_S)
  if (latest?.iat === iat) return latest.token
  const encode = (part: object) => base64url(JSON.stringify(part))
  const unsigned = `${encode({ alg: "ES256", kid: env.APNS_KEY_ID })}.${encode({ iss: env.APNS_TEAM_ID, iat })}`
  // `sign` hashes the message with SHA-256 and returns `r‖s`, as ES256 needs.
  const signature = p256.sign(new TextEncoder().encode(unsigned), await privateScalar(env.APNS_KEY))
  const token = `${unsigned}.${base64url(String.fromCharCode(...signature))}`
  latest = { iat, token }
  return token
}

async function privateScalar(pem: string): Promise<Uint8Array> {
  const der = bytes(pem.replace(/-----[^-]+-----|\s/g, ""))
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])
  const { d } = await crypto.subtle.exportKey("jwk", key)
  return bytes(d!.replaceAll("-", "+").replaceAll("_", "/"))
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
const base64url = (binary: string) => btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
