import { randomBytes } from "node:crypto"
import { buildDiscoveryUrls, extractWWWAuthenticateParams, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js"
import { z } from "zod"
import { untilAborted, withTimeout } from "../../platform/abort"
import { parseJson } from "../../platform/data-files"
import { isRecord } from "../../platform/text"
import { INITIALIZE_PARAMS, type HttpAuth } from "./client"
import { TOKEN_AUTH, type CredentialStore, type McpCredentials, type TokenAuth } from "./credentials"

const SIGN_IN_TIMEOUT_MS = 10 * 60_000, REFRESH_MARGIN_MS = 60_000, REFRESH_TIMEOUT_MS = 30_000, REVOKE_TIMEOUT_MS = 10_000, CALLBACK_PATH = "/callback"
const trimSlash = (text: string) => text.replace(/\/+$/, "")
const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"
const isSecureUrl = (raw: string): boolean => {
  if (!URL.canParse(raw)) return false
  const parsed = new URL(raw)
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback(parsed.hostname))
}

function isAllowedResource(serverUrl: string, configuredResource: string): boolean {
  if (!isSecureUrl(configuredResource)) return false
  const requested = new URL(serverUrl), configured = new URL(configuredResource)
  if (configured.hash || configured.username || configured.password || requested.origin !== configured.origin) return false
  if (configured.search && configured.search !== requested.search) return false
  const requestedPath = requested.pathname.endsWith("/") ? requested.pathname : `${requested.pathname}/`
  const configuredPath = configured.pathname.endsWith("/") ? configured.pathname : `${configured.pathname}/`
  return requestedPath.startsWith(configuredPath)
}

// A client on another machine catches the browser's answer itself, so it may only name a page on its own machine or a Comet link.
export function isAllowedRedirectUri(raw: string): boolean {
  if (!URL.canParse(raw)) return false
  const parsed = new URL(raw)
  if (parsed.protocol === "comet:") return true
  return parsed.protocol === "http:" && isLoopback(parsed.hostname) && !parsed.username && !parsed.password && !parsed.hash
}

export type SignInOptions = {
  readonly open: (link: string) => void
  readonly signal: AbortSignal
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  /** The client catches the browser's answer at this address and hands its code over through `code`. */
  readonly redirectUri?: string
  readonly onState?: (state: string) => void
  readonly code?: Promise<string>
}
class OAuthError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

const SecureUrl = z.string().refine(isSecureUrl), NonEmpty = z.string().min(1)
const ResourceMeta = z.object({ authorization_servers: z.array(SecureUrl).min(1), resource: NonEmpty.optional(), scopes_supported: z.array(z.unknown()).optional() })
const ServerMeta = z.object({ authorization_endpoint: SecureUrl, token_endpoint: SecureUrl, registration_endpoint: SecureUrl.optional(), revocation_endpoint: SecureUrl.optional() })
const ClientReg = z.object({ client_id: NonEmpty, client_secret: NonEmpty.optional().catch(undefined), token_endpoint_auth_method: z.unknown().optional() })
const TokenRes = z.object({ access_token: NonEmpty, token_type: z.string().optional(), refresh_token: NonEmpty.optional().catch(undefined), expires_in: z.number().positive().optional().catch(undefined) })

export async function signIn(url: string, store: CredentialStore, options: SignInOptions): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch, { signal } = options
  if (options.redirectUri !== undefined && !isAllowedRedirectUri(options.redirectUri)) throw new Error("Comet allows sign-in redirects only to localhost or a comet:// link.")
  if (options.redirectUri !== undefined && !options.code) throw new Error("A sign-in with a client redirect needs the client's answer.")
  const discovery = await discover(url, fetchImpl, signal)
  if (!discovery.registration_endpoint) throw new Error(`${new URL(url).host} does not let Comet register as a client, so Comet cannot sign in to it.`)
  const state = randomBytes(16).toString("base64url")
  const callback = options.redirectUri !== undefined ? { redirectUri: options.redirectUri, code: options.code!, stop: () => undefined } : listen(state)
  options.onState?.(state)
  try {
    const regRes = await fetchImpl(discovery.registration_endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ client_name: "Comet", redirect_uris: [callback.redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }), signal })
    const reg = ClientReg.safeParse(await readJson(regRes, "register Comet as a client"))
    if (!reg.success) throw new Error("The authorization server registered Comet without a client id.")
    // RFC 7591 makes client_secret_basic the default method for a client with a secret.
    const tokenAuth = reg.data.token_endpoint_auth_method ?? (reg.data.client_secret ? "client_secret_basic" : "none")
    if (!TOKEN_AUTH.includes(tokenAuth as TokenAuth)) throw new Error(`The authorization server wants token auth method ${String(tokenAuth)}, which Comet does not support.`)
    const client = { clientId: reg.data.client_id, ...(reg.data.client_secret ? { clientSecret: reg.data.client_secret } : {}), tokenAuth: tokenAuth as TokenAuth }
    const { authorizationUrl, codeVerifier } = await startAuthorization(discovery.issuer, { metadata: { ...discovery, response_types_supported: ["code"] }, clientInformation: { client_id: client.clientId }, redirectUrl: callback.redirectUri, scope: discovery.scope, state, resource: discovery.resource })
    options.open(authorizationUrl.href)
    const code = await withTimeout(untilAborted(callback.code, signal, "Sign-in"), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS, () => new Error("Sign-in timed out waiting for the browser."))
    const credentials = { ...client, tokenEndpoint: discovery.token_endpoint, ...(discovery.revocation_endpoint ? { revocationEndpoint: discovery.revocation_endpoint } : {}), resource: discovery.resource }
    const tokens = await requestTokens(credentials, { grant_type: "authorization_code", code, redirect_uri: callback.redirectUri, code_verifier: codeVerifier, resource: discovery.resource }, fetchImpl, signal)
    await store.set(url, { ...credentials, ...tokens })
  } finally { callback.stop() }
}

export async function signOut(url: string, store: CredentialStore, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
  const creds = await store.get(url)
  if (creds?.revocationEndpoint && isSecureUrl(creds.revocationEndpoint)) {
    await postForm(creds.revocationEndpoint, creds, { token: creds.refreshToken ?? creds.accessToken, token_type_hint: creds.refreshToken ? "refresh_token" : "access_token" }, fetchImpl, AbortSignal.timeout(REVOKE_TIMEOUT_MS)).then((r) => r.body?.cancel()).catch(() => undefined)
  }
  await store.delete(url)
}

const refreshes = new WeakMap<CredentialStore, Map<string, Promise<string | undefined>>>()

export function storedAuth(url: string, store: CredentialStore, fetchImpl: typeof fetch = globalThis.fetch, refreshTimeoutMs = REFRESH_TIMEOUT_MS): HttpAuth {
  const doRefresh = async (): Promise<string | undefined> => {
    const creds = await store.get(url)
    if (!creds?.refreshToken) return creds ? (await store.delete(url), undefined) : undefined
    if (!isSecureUrl(creds.tokenEndpoint)) return await store.delete(url), undefined
    try {
      const abort = new AbortController()
      const tokens = await withTimeout(
        requestTokens(creds, { grant_type: "refresh_token", refresh_token: creds.refreshToken, resource: creds.resource }, fetchImpl, abort.signal),
        refreshTimeoutMs,
        () => { const err = new Error("Refreshing the MCP sign-in timed out."); abort.abort(err); return err },
      )
      const { expiresAt: _, ...rest } = creds
      await store.set(url, { ...rest, ...tokens, refreshToken: tokens.refreshToken ?? creds.refreshToken })
      return tokens.accessToken
    } catch (error) {
      if (error instanceof OAuthError && (error.status === 400 || error.status === 401)) {
        // Another Comet instance sharing mcp-sign-ins.json may have already rotated this refresh token.
        const latest = await store.get(url)
        if (latest && (latest.refreshToken !== creds.refreshToken || latest.accessToken !== creds.accessToken)) return latest.accessToken
        return await store.delete(url), undefined
      }
      throw error
    }
  }
  const refresh = () => {
    const running = refreshes.get(store) ?? refreshes.set(store, new Map()).get(store)!
    const pending = running.get(url) ?? doRefresh().finally(() => running.delete(url))
    return running.set(url, pending), pending
  }
  return { token: async () => { const c = await store.get(url); return !c ? undefined : c.expiresAt !== undefined && c.expiresAt - Date.now() < REFRESH_MARGIN_MS && c.refreshToken ? refresh() : c.accessToken }, refresh }
}

async function discover(url: string, fetchImpl: typeof fetch, signal: AbortSignal) {
  if (!isSecureUrl(url)) throw new Error("Comet signs in only to https:// MCP servers (or http:// on localhost).")
  const server = new URL(url), defaultResource = Object.assign(new URL(url), { hash: "" }).href
  const probe = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE_PARAMS }), signal })
  await probe.body?.cancel().catch(() => undefined)
  const challenge = extractWWWAuthenticateParams(probe)
  const prmUrls = [
    ...(challenge.resourceMetadataUrl && isSecureUrl(challenge.resourceMetadataUrl.href) ? [challenge.resourceMetadataUrl.href] : []),
    ...(server.pathname !== "/" ? [`${server.origin}/.well-known/oauth-protected-resource${trimSlash(server.pathname)}`] : []),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ]
  const prm = await firstJson(prmUrls, ResourceMeta, (u) => `${u} names no valid authorization server.`, fetchImpl, signal)
  if (prm?.resource !== undefined && !isAllowedResource(defaultResource, prm.resource)) {
    throw new Error(`Protected resource metadata names "${prm.resource}", which does not match ${server.origin}.`)
  }
  const issuer = prm?.authorization_servers[0] ?? server.origin, base = trimSlash(issuer)
  // MCP 2025-03-26 servers without metadata serve OAuth at fixed paths under the issuer.
  const meta = (await firstJson(buildDiscoveryUrls(issuer).map((d) => d.url.href), ServerMeta, (u, e) => `${u} has no valid ${String(e.issues[0]?.path[0] ?? "metadata")}.`, fetchImpl, signal)) ?? { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` }
  const prmScopes = (prm?.scopes_supported ?? []).filter((s): s is string => typeof s === "string")
  const scope = challenge.scope ?? (prmScopes.length ? prmScopes.join(" ") : undefined)
  return { ...meta, issuer, resource: prm?.resource ?? defaultResource, ...(scope ? { scope } : {}) }
}

async function firstJson<T>(urls: readonly string[], schema: z.ZodType<T>, onBad: (from: string, err: z.ZodError) => string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<T | undefined> {
  for (const candidate of urls) {
    const res = await fetchImpl(candidate, { headers: { accept: "application/json" }, signal })
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); continue }
    const raw = await res.json().catch(() => undefined)
    if (!isRecord(raw)) continue
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new Error(onBad(candidate, parsed.error))
    return parsed.data
  }
}

async function requestTokens(client: Omit<McpCredentials, "accessToken">, params: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const parsed = TokenRes.safeParse(await readJson(await postForm(client.tokenEndpoint, client, params, fetchImpl, signal), "get a token"))
  if (!parsed.success) throw new Error("The authorization server answered without an access token.")
  if (parsed.data.token_type && parsed.data.token_type.toLowerCase() !== "bearer") throw new Error(`The authorization server sent a ${parsed.data.token_type} token, which Comet does not support.`)
  return { accessToken: parsed.data.access_token, ...(parsed.data.refresh_token ? { refreshToken: parsed.data.refresh_token } : {}), ...(parsed.data.expires_in ? { expiresAt: Date.now() + parsed.data.expires_in * 1000 } : {}) }
}

function postForm(endpoint: string, client: Pick<McpCredentials, "clientId" | "clientSecret" | "tokenAuth">, params: Record<string, string>, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const body = new URLSearchParams(params), headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
  if (client.tokenAuth === "client_secret_basic" && client.clientSecret) {
    // RFC 6749 form-encodes the id and secret before joining them.
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString("base64")}`
  } else {
    body.set("client_id", client.clientId)
    if (client.tokenAuth === "client_secret_post" && client.clientSecret) body.set("client_secret", client.clientSecret)
  }
  return fetchImpl(endpoint, { method: "POST", headers, body: body.toString(), signal })
}

async function readJson(response: Response, action: string): Promise<Record<string, unknown>> {
  const parsed = parseJson(await response.text().catch(() => "")), value = isRecord(parsed) ? parsed : undefined
  if (!response.ok) throw new OAuthError(`Comet could not ${action}: ${typeof value?.error_description === "string" ? value.error_description : typeof value?.error === "string" ? value.error : `HTTP ${response.status}`}`, response.status)
  if (!value) throw new Error(`Comet could not ${action}: the authorization server did not answer with JSON.`)
  return value
}

export type SignInAnswer = { readonly state: string | null; readonly code?: string | null; readonly error?: string | null }

/** Whether the answer is to this sign-in. A wrong state leaves the sign-in waiting, so a stale or forged answer cannot end it. */
export function takeAnswer(waiting: Pick<PromiseWithResolvers<string>, "resolve" | "reject">, state: string | undefined, answer: SignInAnswer): boolean {
  if (state === undefined || answer.state !== state) return false
  if (answer.error) waiting.reject(new Error(answer.error))
  else if (answer.code) waiting.resolve(answer.code)
  else waiting.reject(new Error("The sign-in answer had no authorization code."))
  return true
}

function listen(state: string) {
  const code = Promise.withResolvers<string>()
  code.promise.catch(() => undefined)
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const { pathname, searchParams: params } = new URL(request.url), error = params.get("error")
      const answer = { state: params.get("state"), code: params.get("code"), error: error && (params.get("error_description") || error) }
      if (pathname !== CALLBACK_PATH || !takeAnswer(code, state, answer)) return new Response("Not found", { status: 404 })
      return page(`${answer.code && !error ? "Signed in" : "Sign-in failed"}. You can close this window and return to Comet.`)
    },
  })
  // A forced stop would cut off the page the browser is still loading.
  return { redirectUri: `http://127.0.0.1:${server.port}${CALLBACK_PATH}`, code: code.promise, stop: () => void server.stop() }
}
const page = (msg: string) => new Response(`<!doctype html><meta charset="utf-8"><title>Comet</title><p>${msg}</p>`, { headers: { "content-type": "text/html; charset=utf-8" } })
