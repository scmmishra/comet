import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { signIn, signOut, storedAuth } from "./auth"
import { memoryCredentials, type McpCredentials } from "./credentials"

const MCP = "https://mcp.test/mcp"

interface Seen {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: string
}

type Route = (request: Seen) => Response | Promise<Response>

function fakeFetch(routes: Record<string, Route>) {
  const seen: Seen[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted()
    const url = String(input)
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" }
    seen.push(request)
    const route = routes[url.split("?")[0]!]
    return route ? route(request) : new Response("Not found", { status: 404 })
  }) as typeof fetch
  return { fetch: impl, seen, find: (url: string) => seen.filter((request) => request.url === url) }
}

const unauthorized = (header?: string): Route => () => new Response("", { status: 401, headers: header ? { "www-authenticate": header } : {} })

const tokenRoute = (answer: Record<string, unknown> = { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, token_type: "Bearer" }): Route => () => Response.json(answer)

const registerRoute = (answer: Record<string, unknown> = { client_id: "client-1" }): Route => () => Response.json(answer, { status: 201 })

function answerBrowser(query: (params: URLSearchParams) => Record<string, string>) {
  const links: URL[] = []
  const browsed: Promise<string>[] = []
  const open = (link: string) => {
    const url = new URL(link)
    links.push(url)
    const callback = new URL(url.searchParams.get("redirect_uri")!)
    for (const [key, value] of Object.entries(query(url.searchParams))) callback.searchParams.set(key, value)
    browsed.push(globalThis.fetch(callback).then((response) => response.text()))
  }
  return { open, links, browsed }
}

const approve = answerBrowserWith((params) => ({ code: "code-1", state: params.get("state")! }))

function answerBrowserWith(query: (params: URLSearchParams) => Record<string, string>) {
  return () => answerBrowser(query)
}

test("signIn discovers through WWW-Authenticate, registers, runs PKCE, and stores tokens", async () => {
  const fake = fakeFetch({
    [MCP]: unauthorized('Bearer error="invalid_token", resource_metadata="https://mcp.test/custom-prm", scope="read write"'),
    "https://mcp.test/custom-prm": () => Response.json({ resource: "https://mcp.test/mcp", authorization_servers: ["https://auth.test/tenant"], scopes_supported: ["ignored"] }),
    "https://auth.test/.well-known/openid-configuration/tenant": () =>
      Response.json({
        issuer: "https://auth.test/tenant",
        authorization_endpoint: "https://auth.test/tenant/authorize",
        token_endpoint: "https://auth.test/tenant/token",
        registration_endpoint: "https://auth.test/tenant/register",
        revocation_endpoint: "https://auth.test/tenant/revoke",
      }),
    "https://auth.test/tenant/register": registerRoute({ client_id: "client-1", client_secret: "secret-1", token_endpoint_auth_method: "client_secret_post" }),
    "https://auth.test/tenant/token": tokenRoute(),
  })
  const browser = approve()
  const store = memoryCredentials()
  const before = Date.now()
  await signIn(MCP, store, { open: browser.open, signal: new AbortController().signal, fetch: fake.fetch })
  expect(await browser.browsed[0]).toContain("Signed in")

  expect(fake.find(MCP)[0]!.body).toContain('"method":"initialize"')
  expect(fake.find("https://auth.test/.well-known/oauth-authorization-server/tenant")).toHaveLength(1)
  const registration = JSON.parse(fake.find("https://auth.test/tenant/register")[0]!.body)
  const link = browser.links[0]!
  expect(registration).toEqual({
    client_name: "Comet",
    redirect_uris: [link.searchParams.get("redirect_uri")],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  })
  expect(link.origin + link.pathname).toBe("https://auth.test/tenant/authorize")
  expect(link.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  expect(Object.fromEntries([...link.searchParams].filter(([key]) => !["redirect_uri", "state", "code_challenge"].includes(key)))).toEqual({
    response_type: "code",
    client_id: "client-1",
    code_challenge_method: "S256",
    resource: MCP,
    scope: "read write",
  })

  const exchange = new URLSearchParams(fake.find("https://auth.test/tenant/token")[0]!.body)
  expect(exchange.get("grant_type")).toBe("authorization_code")
  expect(exchange.get("code")).toBe("code-1")
  expect(exchange.get("resource")).toBe(MCP)
  expect(exchange.get("client_id")).toBe("client-1")
  expect(exchange.get("client_secret")).toBe("secret-1")
  expect(exchange.get("redirect_uri")).toBe(link.searchParams.get("redirect_uri"))
  expect(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url")).toBe(link.searchParams.get("code_challenge")!)

  const stored = await store.get(MCP)
  expect(stored).toMatchObject({
    clientId: "client-1",
    clientSecret: "secret-1",
    tokenAuth: "client_secret_post",
    tokenEndpoint: "https://auth.test/tenant/token",
    revocationEndpoint: "https://auth.test/tenant/revoke",
    resource: MCP,
    accessToken: "access-1",
    refreshToken: "refresh-1",
  })
  expect(stored!.expiresAt!).toBeGreaterThanOrEqual(before + 3_600_000)

  await expect(globalThis.fetch(link.searchParams.get("redirect_uri")!)).rejects.toThrow()
})

test("signIn falls back to well-known resource metadata, scopes_supported, and basic client auth", async () => {
  const fake = fakeFetch({
    [MCP]: unauthorized("Bearer"),
    "https://mcp.test/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource: MCP, authorization_servers: ["https://auth.test"], scopes_supported: ["a", "b"] }),
    "https://auth.test/.well-known/oauth-authorization-server": () =>
      Response.json({ authorization_endpoint: "https://auth.test/authorize", token_endpoint: "https://auth.test/token", registration_endpoint: "https://auth.test/register" }),
    "https://auth.test/register": registerRoute({ client_id: "id:1", client_secret: "s&2" }),
    "https://auth.test/token": tokenRoute({ access_token: "access-1" }),
  })
  const browser = approve()
  const store = memoryCredentials()
  await signIn(MCP, store, { open: browser.open, signal: new AbortController().signal, fetch: fake.fetch })

  expect(browser.links[0]!.searchParams.get("scope")).toBe("a b")
  const token = fake.find("https://auth.test/token")[0]!
  expect(token.headers.get("authorization")).toBe(`Basic ${Buffer.from("id%3A1:s%262").toString("base64")}`)
  expect(new URLSearchParams(token.body).has("client_id")).toBe(false)
  expect(await store.get(MCP)).toEqual({ clientId: "id:1", clientSecret: "s&2", tokenAuth: "client_secret_basic", tokenEndpoint: "https://auth.test/token", resource: MCP, accessToken: "access-1" })
})

test("signIn falls back to the 2025-03-26 endpoints when no metadata answers", async () => {
  const fake = fakeFetch({
    [`${MCP}#frag`]: unauthorized(),
    "https://mcp.test/register": registerRoute(),
    "https://mcp.test/token": tokenRoute(),
  })
  const browser = approve()
  const store = memoryCredentials()
  await signIn(`${MCP}#frag`, store, { open: browser.open, signal: new AbortController().signal, fetch: fake.fetch })
  expect(fake.seen.map((request) => request.url)).toEqual([
    `${MCP}#frag`,
    "https://mcp.test/.well-known/oauth-protected-resource/mcp",
    "https://mcp.test/.well-known/oauth-protected-resource",
    "https://mcp.test/.well-known/oauth-authorization-server",
    "https://mcp.test/.well-known/openid-configuration",
    "https://mcp.test/register",
    "https://mcp.test/token",
  ])
  expect(browser.links[0]!.origin + browser.links[0]!.pathname).toBe("https://mcp.test/authorize")
  expect(browser.links[0]!.searchParams.get("resource")).toBe(MCP)
  expect(browser.links[0]!.searchParams.has("scope")).toBe(false)
  expect((await store.get(`${MCP}#frag`))!.resource).toBe(MCP)
})

test("signIn refuses a server without dynamic client registration", async () => {
  const fake = fakeFetch({
    [MCP]: unauthorized(),
    "https://mcp.test/.well-known/oauth-authorization-server": () => Response.json({ authorization_endpoint: "https://mcp.test/authorize", token_endpoint: "https://mcp.test/token" }),
  })
  let opened = false
  await expect(signIn(MCP, memoryCredentials(), { open: () => (opened = true), signal: new AbortController().signal, fetch: fake.fetch })).rejects.toThrow(
    "mcp.test does not let Comet register as a client, so Comet cannot sign in to it.",
  )
  expect(opened).toBe(false)
})

test("signIn rejects bad metadata with a clear error", async () => {
  const fake = fakeFetch({
    [MCP]: unauthorized(),
    "https://mcp.test/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource: MCP, authorization_servers: "nope" }),
  })
  await expect(signIn(MCP, memoryCredentials(), { open: () => {}, signal: new AbortController().signal, fetch: fake.fetch })).rejects.toThrow(/names no valid authorization server/)
})

function legacyRoutes(token: Route = tokenRoute()) {
  return fakeFetch({ [MCP]: unauthorized(), "https://mcp.test/register": registerRoute(), "https://mcp.test/token": token })
}

test("signIn ignores a callback with the wrong state, and takes the real answer that follows", async () => {
  const store = memoryCredentials(), fake = legacyRoutes(), stray: { status: number; text: string }[] = []
  const answered = async (link: string) => {
    const { searchParams } = new URL(link), callback = searchParams.get("redirect_uri")!
    for (const query of ["code=forged&state=forged", "error=access_denied&state=forged", "code=forged", ""]) {
      const answer = await globalThis.fetch(`${callback}?${query}`)
      stray.push({ status: answer.status, text: await answer.text() })
    }
    return (await globalThis.fetch(`${callback}?code=code-1&state=${searchParams.get("state")}`)).text()
  }
  let real: Promise<string> | undefined
  await signIn(MCP, store, { open: (link) => { real = answered(link) }, signal: new AbortController().signal, fetch: fake.fetch, timeoutMs: 5_000 })
  expect(await real).toContain("Signed in")
  expect(stray).toEqual(Array.from({ length: 4 }, () => ({ status: 404, text: "Not found" })))
  expect(new URLSearchParams(fake.find("https://mcp.test/token")[0]!.body).get("code")).toBe("code-1")
  expect((await store.get(MCP))!.accessToken).toBe("access-1")
})

test("signIn that hears only a wrong state times out", async () => {
  const wrongState = answerBrowser(() => ({ code: "code-1", state: "forged" })), fake = legacyRoutes()
  await expect(signIn(MCP, memoryCredentials(), { open: wrongState.open, signal: new AbortController().signal, fetch: fake.fetch, timeoutMs: 100 })).rejects.toThrow(/timed out/)
  expect(await wrongState.browsed[0]).toBe("Not found")
  expect(fake.find("https://mcp.test/token")).toEqual([])
})

test("signIn rejects an answer with an error or no code, and a failed token exchange", async () => {
  const store = memoryCredentials()
  const denied = answerBrowser((params) => ({ error: "access_denied", error_description: "The user said no.", state: params.get("state")! }))
  await expect(signIn(MCP, store, { open: denied.open, signal: new AbortController().signal, fetch: legacyRoutes().fetch })).rejects.toThrow("The user said no.")
  expect(await denied.browsed[0]).toContain("Sign-in failed")

  const empty = answerBrowser((params) => ({ state: params.get("state")! }))
  await expect(signIn(MCP, store, { open: empty.open, signal: new AbortController().signal, fetch: legacyRoutes().fetch })).rejects.toThrow("The sign-in answer had no authorization code.")

  const badCode = legacyRoutes(() => Response.json({ error: "invalid_grant", error_description: "Code expired." }, { status: 400 }))
  await expect(signIn(MCP, store, { open: approve().open, signal: new AbortController().signal, fetch: badCode.fetch })).rejects.toThrow("Code expired.")
  expect(await store.get(MCP)).toBeUndefined()
})

test("signIn stops waiting and frees the port on abort or timeout", async () => {
  const abort = new AbortController()
  let redirect = ""
  const pending = signIn(MCP, memoryCredentials(), {
    open: (link) => {
      redirect = new URL(link).searchParams.get("redirect_uri")!
      abort.abort()
    },
    signal: abort.signal,
    fetch: legacyRoutes().fetch,
  })
  await expect(pending).rejects.toThrow()
  expect(redirect).not.toBe("")
  await expect(globalThis.fetch(redirect)).rejects.toThrow()

  await expect(signIn(MCP, memoryCredentials(), { open: () => {}, signal: new AbortController().signal, fetch: legacyRoutes().fetch, timeoutMs: 20 })).rejects.toThrow(/timed out/)
})

const saved: McpCredentials = {
  clientId: "client-1",
  tokenAuth: "none",
  tokenEndpoint: "https://auth.test/token",
  revocationEndpoint: "https://auth.test/revoke",
  resource: MCP,
  accessToken: "access-1",
  refreshToken: "refresh-1",
}

test("storedAuth refreshes an expiring token once, keeps the refresh token, and drops rejected credentials", async () => {
  const store = memoryCredentials()
  const fake = fakeFetch({ "https://auth.test/token": tokenRoute({ access_token: "access-2", expires_in: 60 }) })
  const auth = storedAuth(MCP, store, fake.fetch)
  expect(await auth.token()).toBeUndefined()

  await store.set(MCP, { ...saved, expiresAt: Date.now() + 30_000 })
  expect(await Promise.all([auth.token(), auth.refresh(), auth.token()])).toEqual(["access-2", "access-2", "access-2"])
  expect(fake.seen).toHaveLength(1)
  const body = new URLSearchParams(fake.seen[0]!.body)
  expect(Object.fromEntries(body)).toEqual({ grant_type: "refresh_token", refresh_token: "refresh-1", resource: MCP, client_id: "client-1" })
  expect(await store.get(MCP)).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-1" })

  await store.set(MCP, { ...saved, expiresAt: Date.now() + 3_600_000 })
  expect(await auth.token()).toBe("access-1")

  const rejected = fakeFetch({ "https://auth.test/token": () => Response.json({ error: "invalid_grant" }, { status: 400 }) })
  expect(await storedAuth(MCP, store, rejected.fetch).refresh()).toBeUndefined()
  expect(await store.get(MCP)).toBeUndefined()

  const { refreshToken: _, ...withoutRefresh } = saved
  await store.set(MCP, withoutRefresh)
  expect(await storedAuth(MCP, store, fake.fetch).refresh()).toBeUndefined()
  expect(await store.get(MCP)).toBeUndefined()

  await store.set(MCP, saved)
  const offline = (async () => {
    throw new TypeError("fetch failed")
  }) as unknown as typeof fetch
  await expect(storedAuth(MCP, store, offline).refresh()).rejects.toThrow("fetch failed")
  expect(await store.get(MCP)).toEqual(saved)
})

test("signOut revokes the refresh token, ignores a failed revocation, and deletes the credentials", async () => {
  const store = memoryCredentials()
  await store.set(MCP, saved)
  const fake = fakeFetch({ "https://auth.test/revoke": () => new Response(null, { status: 503 }) })
  await signOut(MCP, store, fake.fetch)
  expect(Object.fromEntries(new URLSearchParams(fake.seen[0]!.body))).toEqual({ token: "refresh-1", token_type_hint: "refresh_token", client_id: "client-1" })
  expect(await store.get(MCP)).toBeUndefined()
  await signOut(MCP, store, fake.fetch)
  expect(fake.seen).toHaveLength(1)
})

test("signIn validates protected resource origin/path and rejects remote plain-http URLs while allowing loopback http", async () => {
  for (const [resource, allowed] of [
    ["https://mcp.test/mcp", true],
    ["https://mcp.test", true],
    ["https://other.test/mcp", false],
    ["https://mcp.test/mcp2", false],
    ["https://mcp.test/mcp/sub", false],
    ["https://mcp.test/mcp#frag", false],
    ["not-a-url", false],
    ["", false],
  ] as const) {
    const fake = fakeFetch({
      [MCP]: unauthorized(),
      "https://mcp.test/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource, authorization_servers: ["https://auth.test"] }),
      "https://auth.test/.well-known/oauth-authorization-server": () =>
        Response.json({ authorization_endpoint: "https://auth.test/authorize", token_endpoint: "https://auth.test/token", registration_endpoint: "https://auth.test/register" }),
      "https://auth.test/register": registerRoute(),
      "https://auth.test/token": tokenRoute(),
    })
    const run = signIn(MCP, memoryCredentials(), { open: approve().open, signal: new AbortController().signal, fetch: fake.fetch })
    if (allowed) await expect(run).resolves.toBeUndefined()
    else await expect(run).rejects.toThrow()
  }

  const httpPrm = fakeFetch({
    [MCP]: unauthorized(),
    "https://mcp.test/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource: MCP, authorization_servers: ["http://auth.test"] }),
  })
  await expect(signIn(MCP, memoryCredentials(), { open: () => {}, signal: new AbortController().signal, fetch: httpPrm.fetch })).rejects.toThrow()

  const httpToken = fakeFetch({
    [MCP]: unauthorized(),
    "https://mcp.test/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource: MCP, authorization_servers: ["https://auth.test"] }),
    "https://auth.test/.well-known/oauth-authorization-server": () =>
      Response.json({ authorization_endpoint: "https://auth.test/authorize", token_endpoint: "http://auth.test/token", registration_endpoint: "https://auth.test/register" }),
  })
  await expect(signIn(MCP, memoryCredentials(), { open: () => {}, signal: new AbortController().signal, fetch: httpToken.fetch })).rejects.toThrow()

  await expect(signIn("http://remote.test/mcp", memoryCredentials(), { open: () => {}, signal: new AbortController().signal, fetch: fakeFetch({}).fetch })).rejects.toThrow(/https:\/\//)

  const localUrl = "http://127.0.0.1:8787/mcp"
  const localFake = fakeFetch({
    [localUrl]: unauthorized(),
    "http://127.0.0.1:8787/.well-known/oauth-protected-resource/mcp": () => Response.json({ resource: localUrl, authorization_servers: ["http://localhost:8788"] }),
    "http://localhost:8788/.well-known/oauth-authorization-server": () =>
      Response.json({ authorization_endpoint: "http://localhost:8788/authorize", token_endpoint: "http://localhost:8788/token", registration_endpoint: "http://localhost:8788/register" }),
    "http://localhost:8788/register": registerRoute(),
    "http://localhost:8788/token": tokenRoute(),
  })
  await expect(signIn(localUrl, memoryCredentials(), { open: approve().open, signal: new AbortController().signal, fetch: localFake.fetch })).resolves.toBeUndefined()
})

test("storedAuth preserves credentials rotated by another instance and recovers after a hung token endpoint times out", async () => {
  const store = memoryCredentials()
  await store.set(MCP, saved)
  const racedFetch = (async () => {
    await store.set(MCP, { ...saved, accessToken: "rotated-access", refreshToken: "rotated-refresh" })
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  }) as unknown as typeof fetch
  expect(await storedAuth(MCP, store, racedFetch).refresh()).toBe("rotated-access")
  expect((await store.get(MCP))?.refreshToken).toBe("rotated-refresh")

  await store.set(MCP, saved)
  let calls = 0
  const hungSignals: (AbortSignal | null | undefined)[] = []
  const hungThenOk = (async (_url: string | URL | Request, init?: RequestInit) => {
    hungSignals.push(init?.signal)
    if (calls++ === 0) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")), { once: true })
      })
    }
    return Response.json({ access_token: "access-after-timeout", expires_in: 3600, token_type: "Bearer" })
  }) as unknown as typeof fetch

  const auth = storedAuth(MCP, store, hungThenOk, 20)
  await expect(auth.refresh()).rejects.toThrow("Refreshing the MCP sign-in timed out.")
  expect(hungSignals[0]?.aborted).toBe(true)
  expect(await store.get(MCP)).toEqual(saved)
  expect(await auth.refresh()).toBe("access-after-timeout")
})

test("storedAuth clears legacy non-loopback http:// token endpoints cleanly while keeping loopback http://", async () => {
  const store = memoryCredentials()
  const fake = fakeFetch({ "http://127.0.0.1:8788/token": tokenRoute({ access_token: "local-fresh", expires_in: 3600 }) })
  await store.set(MCP, { ...saved, tokenEndpoint: "http://auth.test/token", expiresAt: Date.now() - 1000 })

  const auth = storedAuth(MCP, store, fake.fetch)
  expect(await auth.token()).toBeUndefined()
  expect(fake.seen).toHaveLength(0)
  expect(await store.get(MCP)).toBeUndefined()

  const localMcp = "http://127.0.0.1:8787/mcp"
  await store.set(localMcp, { ...saved, tokenEndpoint: "http://127.0.0.1:8788/token", resource: localMcp, expiresAt: Date.now() - 1000 })
  expect(await storedAuth(localMcp, store, fake.fetch).token()).toBe("local-fresh")
  expect(fake.seen).toHaveLength(1)
})

async function clientRedirectSignIn(redirectUri: string) {
  const fake = legacyRoutes()
  const store = memoryCredentials()
  const code = Promise.withResolvers<string>()
  const states: string[] = []
  const links: URL[] = []
  await signIn(MCP, store, {
    open: (link) => { links.push(new URL(link)); code.resolve("client-code") },
    onState: (state) => states.push(state),
    redirectUri,
    code: code.promise,
    signal: new AbortController().signal,
    fetch: fake.fetch,
  })
  return { fake, store, states, links }
}

test("signIn with a client redirect registers that address, hands over the state, and exchanges the client's code", async () => {
  for (const redirectUri of ["http://127.0.0.1:43210/callback", "comet://oauth/callback"]) {
    const { fake, store, states, links } = await clientRedirectSignIn(redirectUri)
    expect(states).toHaveLength(1)
    expect(states[0]).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(links).toHaveLength(1)
    const link = links[0]!
    expect(link.searchParams.get("redirect_uri")).toBe(redirectUri)
    expect(link.searchParams.get("state")).toBe(states[0]!)
    expect(JSON.parse(fake.find("https://mcp.test/register")[0]!.body).redirect_uris).toEqual([redirectUri])

    const exchange = new URLSearchParams(fake.find("https://mcp.test/token")[0]!.body)
    expect(exchange.get("grant_type")).toBe("authorization_code")
    expect(exchange.get("code")).toBe("client-code")
    expect(exchange.get("redirect_uri")).toBe(redirectUri)
    expect(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url")).toBe(link.searchParams.get("code_challenge")!)
    expect(await store.get(MCP)).toMatchObject({ clientId: "client-1", accessToken: "access-1", refreshToken: "refresh-1", tokenEndpoint: "https://mcp.test/token" })
  }
})

test("signIn with a client redirect fails when the client's answer fails", async () => {
  const store = memoryCredentials()
  const code = Promise.withResolvers<string>()
  const run = signIn(MCP, store, { open: () => code.reject(new Error("access_denied")), redirectUri: "comet://oauth/callback", code: code.promise, signal: new AbortController().signal, fetch: legacyRoutes().fetch })
  await expect(run).rejects.toThrow("access_denied")
  expect(await store.get(MCP)).toBeUndefined()
})

test("signIn refuses a client redirect off this machine before it asks any server", async () => {
  for (const redirectUri of ["https://evil.example/cb", "http://example.com/cb", "http://user@127.0.0.1:8080/cb", "http://127.0.0.1:8080/cb#frag", "javascript:alert(1)", "not a url"]) {
    const fake = legacyRoutes()
    let opened = false, stated = false
    const run = signIn(MCP, memoryCredentials(), { open: () => (opened = true), onState: () => (stated = true), redirectUri, code: Promise.resolve("code-1"), signal: new AbortController().signal, fetch: fake.fetch })
    await expect(run).rejects.toThrow("Comet allows sign-in redirects only to localhost or a comet:// link.")
    expect(fake.seen).toEqual([])
    expect([opened, stated]).toEqual([false, false])
  }
  for (const redirectUri of ["http://localhost:1/cb", "http://[::1]:1/cb"]) {
    await expect(signIn(MCP, memoryCredentials(), { open: () => {}, redirectUri, code: Promise.resolve("code-1"), signal: new AbortController().signal, fetch: legacyRoutes().fetch })).resolves.toBeUndefined()
  }
})

test("signIn with a client redirect needs the client's answer", async () => {
  const fake = legacyRoutes()
  await expect(signIn(MCP, memoryCredentials(), { open: () => {}, redirectUri: "comet://oauth/callback", signal: new AbortController().signal, fetch: fake.fetch })).rejects.toThrow(
    "A sign-in with a client redirect needs the client's answer.",
  )
  expect(fake.seen).toEqual([])
})
