import { randomBytes } from "node:crypto"
import { buildDiscoveryUrls, extractWWWAuthenticateParams, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js"
import { z } from "zod"
import { untilAborted, withTimeout } from "../../platform/abort"
import { parseJson } from "../../platform/data-files"
import { isRecord } from "../../platform/text"
import { INITIALIZE_PARAMS, type HttpAuth } from "./client"
import { TOKEN_AUTH, type CredentialStore, type McpCredentials, type TokenAuth } from "./credentials"

const SIGN_IN_TIMEOUT_MS = 10 * 60_000, REFRESH_MARGIN_MS = 60_000, CALLBACK_PATH = "/callback"
const trimSlash = (text: string) => text.replace(/\/+$/, "")

export type SignInOptions = { readonly open: (link: string) => void; readonly signal: AbortSignal; readonly fetch?: typeof fetch; readonly timeoutMs?: number }
class OAuthError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

const HttpUrl = z.string().refine((s) => URL.canParse(s) && /^https?:$/.test(new URL(s).protocol)), NonEmpty = z.string().min(1)
const ResourceMeta = z.object({ authorization_servers: z.array(HttpUrl).min(1), resource: NonEmpty.optional().catch(undefined), scopes_supported: z.array(z.unknown()).optional() })
const ServerMeta = z.object({ authorization_endpoint: HttpUrl, token_endpoint: HttpUrl, registration_endpoint: HttpUrl.optional(), revocation_endpoint: HttpUrl.optional() })
const ClientReg = z.object({ client_id: NonEmpty, client_secret: NonEmpty.optional().catch(undefined), token_endpoint_auth_method: z.unknown().optional() })
const TokenRes = z.object({ access_token: NonEmpty, token_type: z.string().optional(), refresh_token: NonEmpty.optional().catch(undefined), expires_in: z.number().positive().optional().catch(undefined) })

export async function signIn(url: string, store: CredentialStore, options: SignInOptions): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch, { signal } = options
  const discovery = await discover(url, fetchImpl, signal)
  if (!discovery.registration_endpoint) throw new Error(`${new URL(url).host} does not let Comet register as a client, so Comet cannot sign in to it.`)
  const state = randomBytes(16).toString("base64url"), callback = listen(state)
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
  if (creds?.revocationEndpoint) await postForm(creds.revocationEndpoint, creds, { token: creds.refreshToken ?? creds.accessToken, token_type_hint: creds.refreshToken ? "refresh_token" : "access_token" }, fetchImpl).then((r) => r.body?.cancel()).catch(() => undefined)
  await store.delete(url)
}

const refreshes = new WeakMap<CredentialStore, Map<string, Promise<string | undefined>>>()

export function storedAuth(url: string, store: CredentialStore, fetchImpl: typeof fetch = globalThis.fetch): HttpAuth {
  const doRefresh = async (): Promise<string | undefined> => {
    const creds = await store.get(url)
    if (!creds?.refreshToken) return creds ? (await store.delete(url), undefined) : undefined
    try {
      const tokens = await requestTokens(creds, { grant_type: "refresh_token", refresh_token: creds.refreshToken, resource: creds.resource }, fetchImpl)
      const { expiresAt: _, ...rest } = creds
      await store.set(url, { ...rest, ...tokens, refreshToken: tokens.refreshToken ?? creds.refreshToken })
      return tokens.accessToken
    } catch (error) {
      if (error instanceof OAuthError && (error.status === 400 || error.status === 401)) return await store.delete(url), undefined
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
  const server = new URL(url)
  const probe = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE_PARAMS }), signal })
  await probe.body?.cancel().catch(() => undefined)
  const challenge = extractWWWAuthenticateParams(probe)
  const prmUrls = [...(challenge.resourceMetadataUrl ? [challenge.resourceMetadataUrl.href] : []), ...(server.pathname !== "/" ? [`${server.origin}/.well-known/oauth-protected-resource${trimSlash(server.pathname)}`] : []), `${server.origin}/.well-known/oauth-protected-resource`]
  const prm = await firstJson(prmUrls, ResourceMeta, (u) => `${u} names no valid authorization server.`, fetchImpl, signal)
  const issuer = prm?.authorization_servers[0] ?? server.origin, base = trimSlash(issuer)
  // MCP 2025-03-26 servers without metadata serve OAuth at fixed paths under the issuer.
  const meta = (await firstJson(buildDiscoveryUrls(issuer).map((d) => d.url.href), ServerMeta, (u, e) => `${u} has no valid ${String(e.issues[0]?.path[0] ?? "metadata")}.`, fetchImpl, signal)) ?? { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` }
  const prmScopes = (prm?.scopes_supported ?? []).filter((s): s is string => typeof s === "string")
  const scope = challenge.scope ?? (prmScopes.length ? prmScopes.join(" ") : undefined)
  return { ...meta, issuer, resource: prm?.resource ?? Object.assign(new URL(url), { hash: "" }).href, ...(scope ? { scope } : {}) }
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

function listen(state: string) {
  const code = Promise.withResolvers<string>()
  code.promise.catch(() => undefined)
  let settled = false
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const { pathname, searchParams: params } = new URL(request.url)
      if (pathname !== CALLBACK_PATH || settled) return new Response("Not found", { status: 404 })
      settled = true
      const error = params.get("error"), received = params.get("code")
      if (params.get("state") !== state) code.reject(new Error("The sign-in answer did not match Comet's request."))
      else if (error) code.reject(new Error(params.get("error_description") || error))
      else if (!received) code.reject(new Error("The sign-in answer had no authorization code."))
      else { code.resolve(received); return page("Signed in. You can close this window and return to Comet.") }
      return page("Sign-in failed. You can close this window and return to Comet.")
    },
  })
  // A forced stop would cut off the page the browser is still loading.
  return { redirectUri: `http://127.0.0.1:${server.port}${CALLBACK_PATH}`, code: code.promise, stop: () => void server.stop() }
}
const page = (msg: string) => new Response(`<!doctype html><meta charset="utf-8"><title>Comet</title><p>${msg}</p>`, { headers: { "content-type": "text/html; charset=utf-8" } })
