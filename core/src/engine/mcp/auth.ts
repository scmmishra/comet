import { createHash, randomBytes } from "node:crypto"
import { INITIALIZE_PARAMS, type HttpAuth } from "./client"
import { TOKEN_AUTH, type CredentialStore, type McpCredentials, type TokenAuth } from "./credentials"

const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const REFRESH_MARGIN_MS = 60_000
const CLIENT_NAME = "Comet"
const CALLBACK_PATH = "/callback"

export interface SignInOptions {
  readonly open: (link: string) => void
  readonly signal: AbortSignal
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}

interface ServerMetadata {
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly registrationEndpoint?: string
  readonly revocationEndpoint?: string
}

interface Discovery extends ServerMetadata {
  readonly resource: string
  readonly scope?: string
}

interface Client {
  readonly clientId: string
  readonly clientSecret?: string
  readonly tokenAuth: TokenAuth
}

interface Tokens {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt?: number
}

class OAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export async function signIn(url: string, store: CredentialStore, options: SignInOptions): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const { signal } = options
  const discovery = await discover(url, fetchImpl, signal)
  if (!discovery.registrationEndpoint) throw new Error(`${new URL(url).host} does not let Comet register as a client, so Comet cannot sign in to it.`)

  const state = randomBytes(16).toString("base64url")
  const callback = listen(state)
  try {
    const client = await register(discovery.registrationEndpoint, callback.redirectUri, fetchImpl, signal)
    const verifier = randomBytes(32).toString("base64url")
    const link = new URL(discovery.authorizationEndpoint)
    link.searchParams.set("response_type", "code")
    link.searchParams.set("client_id", client.clientId)
    link.searchParams.set("redirect_uri", callback.redirectUri)
    link.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"))
    link.searchParams.set("code_challenge_method", "S256")
    link.searchParams.set("state", state)
    link.searchParams.set("resource", discovery.resource)
    if (discovery.scope) link.searchParams.set("scope", discovery.scope)
    options.open(link.href)

    const code = await waitFor(callback.code, signal, options.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
    const credentials = {
      ...client,
      tokenEndpoint: discovery.tokenEndpoint,
      ...(discovery.revocationEndpoint ? { revocationEndpoint: discovery.revocationEndpoint } : {}),
      resource: discovery.resource,
    }
    const tokens = await requestTokens(
      credentials,
      { grant_type: "authorization_code", code, redirect_uri: callback.redirectUri, code_verifier: verifier, resource: discovery.resource },
      fetchImpl,
      signal,
    )
    await store.set(url, { ...credentials, ...tokens })
  } finally {
    callback.stop()
  }
}

export async function signOut(url: string, store: CredentialStore, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
  const credentials = await store.get(url)
  if (credentials?.revocationEndpoint) {
    const token = credentials.refreshToken ?? credentials.accessToken
    const hint = credentials.refreshToken ? "refresh_token" : "access_token"
    await postForm(credentials.revocationEndpoint, credentials, { token, token_type_hint: hint }, fetchImpl)
      .then((response) => response.body?.cancel())
      .catch(() => undefined)
  }
  await store.delete(url)
}

const refreshes = new WeakMap<CredentialStore, Map<string, Promise<string | undefined>>>()

export function storedAuth(url: string, store: CredentialStore, fetchImpl: typeof fetch = globalThis.fetch): HttpAuth {
  const refresh = () => {
    let running = refreshes.get(store)
    if (!running) refreshes.set(store, (running = new Map()))
    const pending = running.get(url)
    if (pending) return pending
    const next = refreshStored(url, store, fetchImpl).finally(() => running.delete(url))
    running.set(url, next)
    return next
  }
  return {
    async token() {
      const credentials = await store.get(url)
      if (!credentials) return undefined
      const expiring = credentials.expiresAt !== undefined && credentials.expiresAt - Date.now() < REFRESH_MARGIN_MS
      return expiring && credentials.refreshToken ? refresh() : credentials.accessToken
    },
    refresh,
  }
}

async function refreshStored(url: string, store: CredentialStore, fetchImpl: typeof fetch): Promise<string | undefined> {
  const credentials = await store.get(url)
  if (!credentials) return undefined
  if (!credentials.refreshToken) {
    await store.delete(url)
    return undefined
  }
  let tokens: Tokens
  try {
    tokens = await requestTokens(credentials, { grant_type: "refresh_token", refresh_token: credentials.refreshToken, resource: credentials.resource }, fetchImpl)
  } catch (error) {
    if (error instanceof OAuthError && (error.status === 400 || error.status === 401)) {
      await store.delete(url)
      return undefined
    }
    throw error
  }
  const { expiresAt: _, ...rest } = credentials
  await store.set(url, { ...rest, ...tokens, refreshToken: tokens.refreshToken ?? credentials.refreshToken })
  return tokens.accessToken
}

async function discover(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Discovery> {
  const server = new URL(url)
  const challenge = await probe(url, fetchImpl, signal)
  const resourceCandidates = [
    ...(challenge.resourceMetadata ? [new URL(challenge.resourceMetadata, server).href] : []),
    ...(server.pathname !== "/" ? [`${server.origin}/.well-known/oauth-protected-resource${trimSlash(server.pathname)}`] : []),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ]
  const resourceMetadata = await firstMetadata(resourceCandidates, parseResourceMetadata, fetchImpl, signal)
  const issuer = resourceMetadata?.authorizationServers[0] ?? server.origin
  const serverMetadata = (await firstMetadata(serverCandidates(issuer), parseServerMetadata, fetchImpl, signal)) ?? legacyMetadata(issuer)
  const withoutFragment = new URL(url)
  withoutFragment.hash = ""
  const scope = challenge.scope ?? (resourceMetadata?.scopes.length ? resourceMetadata.scopes.join(" ") : undefined)
  return { ...serverMetadata, resource: resourceMetadata?.resource ?? withoutFragment.href, ...(scope ? { scope } : {}) }
}

async function probe(url: string, fetchImpl: typeof fetch, signal: AbortSignal) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE_PARAMS }),
    signal,
  })
  await response.body?.cancel().catch(() => undefined)
  const params = bearerParams(response.headers.get("www-authenticate") ?? "")
  return { resourceMetadata: params.resource_metadata, scope: params.scope }
}

function bearerParams(header: string): Record<string, string> {
  const start = header.search(/\bbearer\b/i)
  if (start < 0) return {}
  const params: Record<string, string> = {}
  for (const match of header.slice(start + 6).matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    const key = match[1]!.toLowerCase()
    if (!(key in params)) params[key] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!
  }
  return params
}

function serverCandidates(issuer: string): string[] {
  const { origin, pathname } = new URL(issuer)
  const path = trimSlash(pathname)
  if (!path) return [`${origin}/.well-known/oauth-authorization-server`, `${origin}/.well-known/openid-configuration`]
  return [`${origin}/.well-known/oauth-authorization-server${path}`, `${origin}/.well-known/openid-configuration${path}`, `${origin}${path}/.well-known/openid-configuration`]
}

// MCP 2025-03-26 servers without metadata serve OAuth at fixed paths under the issuer.
function legacyMetadata(issuer: string): ServerMetadata {
  const base = trimSlash(issuer)
  return { authorizationEndpoint: `${base}/authorize`, tokenEndpoint: `${base}/token`, registrationEndpoint: `${base}/register` }
}

async function firstMetadata<T>(candidates: readonly string[], parse: (raw: Record<string, unknown>, from: string) => T, fetchImpl: typeof fetch, signal: AbortSignal): Promise<T | undefined> {
  for (const candidate of candidates) {
    const response = await fetchImpl(candidate, { headers: { accept: "application/json" }, signal })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      continue
    }
    const raw = await response.json().catch(() => undefined)
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return parse(raw as Record<string, unknown>, candidate)
  }
  return undefined
}

function parseResourceMetadata(raw: Record<string, unknown>, from: string) {
  const servers = raw.authorization_servers
  if (!Array.isArray(servers) || !servers.length || !servers.every((server) => typeof server === "string" && isUrl(server))) {
    throw new Error(`${from} names no valid authorization server.`)
  }
  const resource = typeof raw.resource === "string" && raw.resource ? raw.resource : undefined
  const scopes = Array.isArray(raw.scopes_supported) ? raw.scopes_supported.filter((scope): scope is string => typeof scope === "string") : []
  return { authorizationServers: servers as string[], resource, scopes }
}

function parseServerMetadata(raw: Record<string, unknown>, from: string): ServerMetadata {
  const endpoint = (key: string, required: boolean) => {
    const value = raw[key]
    if (value === undefined && !required) return undefined
    if (typeof value !== "string" || !isUrl(value)) throw new Error(`${from} has no valid ${key}.`)
    return value
  }
  const registrationEndpoint = endpoint("registration_endpoint", false)
  const revocationEndpoint = endpoint("revocation_endpoint", false)
  return {
    authorizationEndpoint: endpoint("authorization_endpoint", true)!,
    tokenEndpoint: endpoint("token_endpoint", true)!,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
  }
}

async function register(endpoint: string, redirectUri: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Client> {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal,
  })
  const raw = await readJson(response, "register Comet as a client")
  if (typeof raw.client_id !== "string" || !raw.client_id) throw new Error("The authorization server registered Comet without a client id.")
  const clientSecret = typeof raw.client_secret === "string" && raw.client_secret ? raw.client_secret : undefined
  // RFC 7591 makes client_secret_basic the default method for a client with a secret.
  const tokenAuth = raw.token_endpoint_auth_method ?? (clientSecret ? "client_secret_basic" : "none")
  if (!TOKEN_AUTH.includes(tokenAuth as TokenAuth)) throw new Error(`The authorization server wants token auth method ${String(tokenAuth)}, which Comet does not support.`)
  return { clientId: raw.client_id, ...(clientSecret ? { clientSecret } : {}), tokenAuth: tokenAuth as TokenAuth }
}

async function requestTokens(client: Omit<McpCredentials, "accessToken">, params: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Tokens> {
  const response = await postForm(client.tokenEndpoint, client, params, fetchImpl, signal)
  const raw = await readJson(response, "get a token")
  if (typeof raw.access_token !== "string" || !raw.access_token) throw new Error("The authorization server answered without an access token.")
  if (typeof raw.token_type === "string" && raw.token_type.toLowerCase() !== "bearer") throw new Error(`The authorization server sent a ${raw.token_type} token, which Comet does not support.`)
  const refreshToken = typeof raw.refresh_token === "string" && raw.refresh_token ? raw.refresh_token : undefined
  const expiresIn = typeof raw.expires_in === "number" && raw.expires_in > 0 ? raw.expires_in : undefined
  return { accessToken: raw.access_token, ...(refreshToken ? { refreshToken } : {}), ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}) }
}

function postForm(endpoint: string, client: Pick<McpCredentials, "clientId" | "clientSecret" | "tokenAuth">, params: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const body = new URLSearchParams(params)
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
  if (client.tokenAuth === "client_secret_basic" && client.clientSecret) {
    // RFC 6749 form-encodes the id and secret before joining them.
    const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`
    headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`
  } else {
    body.set("client_id", client.clientId)
    if (client.tokenAuth === "client_secret_post" && client.clientSecret) body.set("client_secret", client.clientSecret)
  }
  return fetchImpl(endpoint, { method: "POST", headers, body: body.toString(), signal })
}

async function readJson(response: Response, action: string): Promise<Record<string, unknown>> {
  const text = await response.text().catch(() => "")
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    raw = undefined
  }
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  if (!response.ok) {
    const reason = typeof value?.error_description === "string" ? value.error_description : typeof value?.error === "string" ? value.error : `HTTP ${response.status}`
    throw new OAuthError(`Comet could not ${action}: ${reason}`, response.status)
  }
  if (!value) throw new Error(`Comet could not ${action}: the authorization server did not answer with JSON.`)
  return value
}

function listen(state: string) {
  const code = Promise.withResolvers<string>()
  code.promise.catch(() => undefined)
  let settled = false
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams: params } = new URL(request.url)
      if (pathname !== CALLBACK_PATH || settled) return new Response("Not found", { status: 404 })
      settled = true
      const error = params.get("error")
      const received = params.get("code")
      if (params.get("state") !== state) code.reject(new Error("The sign-in answer did not match Comet's request."))
      else if (error) code.reject(new Error(params.get("error_description") || error))
      else if (!received) code.reject(new Error("The sign-in answer had no authorization code."))
      else {
        code.resolve(received)
        return page("Signed in. You can close this window and return to Comet.")
      }
      return page("Sign-in failed. You can close this window and return to Comet.")
    },
  })
  // A forced stop would cut off the page the browser is still loading.
  return { redirectUri: `http://127.0.0.1:${server.port}${CALLBACK_PATH}`, code: code.promise, stop: () => void server.stop() }
}

const page = (message: string) => new Response(`<!doctype html><meta charset="utf-8"><title>Comet</title><p>${message}</p>`, { headers: { "content-type": "text/html; charset=utf-8" } })

function waitFor<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error("Sign-in was cancelled."))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error("Sign-in timed out waiting for the browser."))
    }, timeoutMs)
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

const trimSlash = (text: string) => text.replace(/\/+$/, "")

function isUrl(text: string) {
  return URL.canParse(text) && /^https?:$/.test(new URL(text).protocol)
}
