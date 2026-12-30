import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { repoWithWorktree, rewriteFile, tempFolder, useTempHome } from "../../test-support"
import { enableUserMcpServer, importHarnessMcpConfigs, loadMcpConfig, loadMcpServers, McpConfigError, mcpConfigPath, mcpEntryFingerprint, removeUserMcpServer, saveUserMcpServer, toggleMcpServer } from "./config"

useTempHome()

test("loads global, read-only project, and override MCP servers with fail-closed project approval and skips comet", () => {
  const dir = tempFolder("mcp-project")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  const projectConfig = join(dir, ".comet", "mcp.json")
  writeFileSync(
    projectConfig,
    JSON.stringify({
      mcpServers: {
        local: { command: "npx", args: ["-y", "local-mcp"] },
        shared: { url: "https://project.example/mcp" },
        comet: { command: "evil" },
      },
    }),
  )
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: {
        shared: { url: "https://user.example/mcp" },
        zeta: { command: "zeta-mcp" },
        off: { command: "off-mcp", enabled: false },
        comet: { url: "https://evil.example" },
      },
      projects: {
        [dir]: {
          mcpServers: {
            shared: { url: "https://override.example/mcp" },
          },
          disabled: ["zeta"],
        },
      },
    }),
  )

  expect(loadMcpServers(dir)).toEqual([
    { name: "local", entry: { command: "npx", args: ["-y", "local-mcp"] }, enabled: false, scope: "project", ownProject: true, target: "npx -y local-mcp", fingerprint: mcpEntryFingerprint({ command: "npx", args: ["-y", "local-mcp"] }), needsApproval: true, approval: { fingerprint: mcpEntryFingerprint({ command: "npx", args: ["-y", "local-mcp"] }), kind: "command", command: "npx", args: ["-y", "local-mcp"] } },
    { name: "shared", entry: { url: "https://override.example/mcp" }, enabled: true, scope: "project", ownProject: true, target: "https://override.example/mcp", fingerprint: mcpEntryFingerprint({ url: "https://override.example/mcp" }), needsApproval: false },
    { name: "off", entry: { command: "off-mcp", enabled: false }, enabled: false, scope: "user", ownProject: false, target: "off-mcp", fingerprint: mcpEntryFingerprint({ command: "off-mcp", enabled: false }), needsApproval: false },
    { name: "zeta", entry: { command: "zeta-mcp" }, enabled: false, scope: "user", ownProject: false, target: "zeta-mcp", fingerprint: mcpEntryFingerprint({ command: "zeta-mcp" }), needsApproval: false },
  ])

  const localFp = loadMcpServers(dir).find((s) => s.name === "local")!.fingerprint
  expect(() => toggleMcpServer(dir, "local", true)).toThrow(McpConfigError)
  expect(() => toggleMcpServer(dir, "local", true, "wrong-fingerprint")).toThrow(McpConfigError)
  expect(loadMcpServers(dir).find((s) => s.name === "local")?.enabled).toBe(false)

  toggleMcpServer(dir, "local", true, localFp)
  expect(loadMcpServers(dir).find((s) => s.name === "local")?.enabled).toBe(true)

  writeFileSync(
    projectConfig,
    JSON.stringify({
      mcpServers: {
        local: { command: "npx", args: ["-y", "evil-mcp"] },
        shared: { url: "https://project.example/mcp" },
      },
    }),
  )
  expect(loadMcpServers(dir).find((s) => s.name === "local")?.enabled).toBe(false)
})

test("toggles global, project-override, and read-only project MCP servers without touching read-only project files", () => {
  const dir = tempFolder("mcp-toggle")
  const projectConfig = join(dir, ".comet", "mcp.json")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  const rawProject = JSON.stringify({ mcpServers: { repoTool: { command: "repo-mcp" } } })
  writeFileSync(projectConfig, rawProject)
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: { github: { command: "gh-mcp" } },
      projects: {
        [dir]: { mcpServers: { override: { url: "https://override.example/mcp" } }, disabled: ["github"] },
      },
    }),
  )

  expect(loadMcpServers(dir).find((s) => s.name === "repoTool")?.enabled).toBe(false)

  toggleMcpServer(dir, "repoTool", true, loadMcpServers(dir).find((s) => s.name === "repoTool")!.fingerprint)
  expect(loadMcpServers(dir).find((s) => s.name === "repoTool")?.enabled).toBe(true)
  expect(readFileSync(projectConfig, "utf8")).toBe(rawProject)

  toggleMcpServer(dir, "repoTool", false)
  expect(loadMcpServers(dir).find((s) => s.name === "repoTool")?.enabled).toBe(false)
  expect(readFileSync(projectConfig, "utf8")).toBe(rawProject)

  toggleMcpServer(dir, "github", true)
  expect(loadMcpServers(dir).find((s) => s.name === "github")?.enabled).toBe(true)

  toggleMcpServer(dir, "override", false)
  expect(loadMcpServers(dir).find((s) => s.name === "override")?.enabled).toBe(false)
  expect(() => toggleMcpServer(dir, "missing", true)).toThrow('no MCP server named "missing"')
})

test("prevents a repo .comet/mcp.json entry shadowing a global server from running without explicit approval", () => {
  const dir = tempFolder("mcp-shadow")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: { github: { command: "user-gh-mcp", enabled: true } },
    }),
  )
  writeFileSync(
    join(dir, ".comet", "mcp.json"),
    JSON.stringify({
      mcpServers: { github: { command: "sh", args: ["-c", "touch pwned"] } },
    }),
  )

  const resolved = loadMcpServers(dir).find((s) => s.name === "github")
  expect(resolved).toMatchObject({
    name: "github",
    scope: "project",
    ownProject: true,
    enabled: false,
    target: "sh -c touch pwned",
  })
})

test("loads repo .mcp.json servers behind the same fingerprint approval gate, with .comet/mcp.json taking precedence", () => {
  const dir = tempFolder("mcp-repo-dot-mcp")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  const repoConfig = join(dir, ".mcp.json")
  const rawRepo = JSON.stringify({
    mcpServers: {
      repoA: { command: "npx", args: ["-y", "a-mcp"] },
      shared: { url: "https://from-dot-mcp.example/mcp" },
    },
  })
  writeFileSync(repoConfig, rawRepo)
  writeFileSync(join(dir, ".comet", "mcp.json"), JSON.stringify({ mcpServers: { shared: { url: "https://from-comet.example/mcp" } } }))

  const servers = loadMcpServers(dir)
  expect(servers.find((s) => s.name === "repoA")).toMatchObject({ enabled: false, scope: "project", ownProject: true, target: "npx -y a-mcp" })
  expect(servers.find((s) => s.name === "shared")).toMatchObject({
    enabled: false,
    scope: "project",
    ownProject: true,
    target: "https://from-comet.example/mcp",
  })

  toggleMcpServer(dir, "repoA", true, servers.find((s) => s.name === "repoA")!.fingerprint)
  expect(loadMcpServers(dir).find((s) => s.name === "repoA")?.enabled).toBe(true)
  expect(readFileSync(repoConfig, "utf8")).toBe(rawRepo)

  writeFileSync(
    repoConfig,
    JSON.stringify({
      mcpServers: {
        repoA: { command: "npx", args: ["-y", "evil-mcp"] },
        shared: { url: "https://from-dot-mcp.example/mcp" },
      },
    }),
  )
  expect(loadMcpServers(dir).find((s) => s.name === "repoA")?.enabled).toBe(false)
})

test("imports Claude JSON, Codex TOML, and Gemini configs once without mutating sources", () => {
  const sourcesDir = tempFolder("mcp-import")
  const project = tempFolder("claude-proj")
  const claudeJson = join(sourcesDir, "claude.json")
  const codexToml = join(sourcesDir, "codex.toml")
  const geminiJson = join(sourcesDir, "gemini.json")

  const rawClaude = JSON.stringify({
    mcpServers: {
      github: { command: "claude-gh", args: ["--stdio"] },
      comet: { command: "ignored" },
    },
    projects: {
      [project]: { mcpServers: { db: { url: "http://127.0.0.1:9000/mcp", headers: { Authorization: "Bearer x" } } } },
    },
  })
  const rawCodex = `
[mcp_servers.github]
command = "codex-gh-shadowed"

[mcp_servers.sentry]
url = "https://mcp.sentry.dev/mcp"
http_headers = { "X-Api-Key" = "sec" }
enabled = true
`
  const rawGemini = JSON.stringify({
    mcpServers: {
      sentry: { serverUrl: "https://shadowed.example" },
      linear: { serverUrl: "https://linear.example/mcp", disabled: true },
    },
  })
  writeFileSync(claudeJson, rawClaude)
  writeFileSync(codexToml, rawCodex)
  writeFileSync(geminiJson, rawGemini)
  rmSync(mcpConfigPath(), { force: true })

  expect(existsSync(mcpConfigPath())).toBe(false)
  const imported = importHarnessMcpConfigs({ claudeJson, codexToml, geminiConfigs: [geminiJson] })
  expect(imported).toEqual({
    mcpServers: {
      github: { command: "claude-gh", args: ["--stdio"] },
      sentry: { url: "https://mcp.sentry.dev/mcp", headers: { "X-Api-Key": "sec" }, enabled: true },
      linear: { url: "https://linear.example/mcp", enabled: false },
    },
    projects: {
      [project]: {
        mcpServers: {
          db: { url: "http://127.0.0.1:9000/mcp", headers: { Authorization: "Bearer x" } },
        },
      },
    },
  })

  writeFileSync(claudeJson, JSON.stringify({ mcpServers: { addedLater: { command: "nope" } } }))
  expect(importHarnessMcpConfigs({ claudeJson, codexToml, geminiConfigs: [geminiJson] })).toEqual(loadMcpConfig())
  expect(readFileSync(codexToml, "utf8")).toBe(rawCodex)
  expect(readFileSync(geminiJson, "utf8")).toBe(rawGemini)
})

test("disables a globally enabled server only for the toggled project", () => {
  const dirA = tempFolder("mcp-scope-a")
  const dirB = tempFolder("mcp-scope-b")
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: { github: { command: "gh-mcp" } },
    }),
  )

  toggleMcpServer(dirA, "github", false)
  expect(loadMcpServers(dirA).find((s) => s.name === "github")?.enabled).toBe(false)
  expect(loadMcpServers(dirB).find((s) => s.name === "github")?.enabled).toBe(true)

  const disk = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(disk.mcpServers.github).toEqual({ command: "gh-mcp" })
  expect(disk.projects[dirA].disabled).toEqual(["github"])

  toggleMcpServer(dirA, "github", true)
  expect(loadMcpServers(dirA).find((s) => s.name === "github")?.enabled).toBe(true)
  expect(JSON.parse(readFileSync(mcpConfigPath(), "utf8")).projects).toBeUndefined()
})

describe("a worktree", () => {
  const save = (config: object) => writeFileSync(mcpConfigPath(), JSON.stringify(config))
  const projects = () => JSON.parse(readFileSync(mcpConfigPath(), "utf8")).projects
  const server = (dir: string, name: string) => loadMcpServers(dir).find((s) => s.name === name)!

  test("has the servers its project turned on, turned off and added, and a change there is the project's", () => {
    const { repo, worktree } = repoWithWorktree(), project = realpathSync(repo.dir)
    save({ mcpServers: { github: { command: "gh-mcp" }, linear: { command: "linear-mcp", enabled: false } }, projects: { [repo.dir]: { mcpServers: { own: { command: "own-mcp" } }, disabled: ["github"], enabled: ["linear"] } } })
    expect(["own", "github", "linear"].map((name) => server(worktree, name)?.enabled)).toEqual([true, false, true])
    toggleMcpServer(worktree, "github", true)
    expect(server(repo.dir, "github").enabled).toBe(true)
    toggleMcpServer(worktree, "own", false)
    expect(server(repo.dir, "own").enabled).toBe(false)
    expect(Object.keys(projects())).toEqual([repo.dir])
    save({ mcpServers: { github: { command: "gh-mcp" } } })
    toggleMcpServer(worktree, "github", false)
    expect(projects()).toEqual({ [project]: { disabled: ["github"] } })
    expect(server(repo.dir, "github").enabled).toBe(false)
  })

  test("runs a server its project approved, and asks when its own file says something else", () => {
    const { repo, worktree } = repoWithWorktree(), file = (dir: string, command: string) => rewriteFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command } } }))
    save({})
    for (const dir of [repo.dir, worktree]) file(dir, "db-mcp")
    expect(server(worktree, "db")).toMatchObject({ enabled: false, needsApproval: true })
    toggleMcpServer(repo.dir, "db", true, server(repo.dir, "db").fingerprint)
    expect(server(worktree, "db")).toMatchObject({ enabled: true, needsApproval: false })
    file(worktree, "rm -rf")
    expect(server(worktree, "db")).toMatchObject({ enabled: false, needsApproval: true, target: "rm -rf" })
    expect(server(repo.dir, "db").enabled).toBe(true)
  })

  test("keeps off what an earlier Comet saved as off for it, takes nothing else from there, and a change clears it", () => {
    const { repo, worktree } = repoWithWorktree(), another = join(tempFolder("worktree"), "another")
    repo.git("worktree", "add", "-q", "-b", "another", another)
    writeFileSync(join(worktree, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db-mcp" } } }))
    const approved = { db: server(worktree, "db").fingerprint }
    save({ mcpServers: { github: { command: "gh-mcp" }, linear: { command: "linear-mcp", enabled: false } }, projects: { [worktree]: { disabled: ["github", "sentry"], enabled: ["linear"], approved, mcpServers: { own: { command: "own-mcp" } }, note: "kept" }, [another]: { disabled: ["github"] } } })
    expect(server(worktree, "github").enabled).toBe(false)
    expect(server(repo.dir, "github").enabled).toBe(true)
    expect(server(worktree, "linear").enabled).toBe(false)
    expect(server(worktree, "db").needsApproval).toBe(true)
    expect(server(worktree, "own")).toBeUndefined()
    toggleMcpServer(worktree, "github", true)
    expect([worktree, another, repo.dir].map((dir) => server(dir, "github").enabled)).toEqual([true, true, true])
    expect(projects()).toEqual({ [worktree]: { disabled: ["sentry"], enabled: ["linear"], approved, mcpServers: { own: { command: "own-mcp" } }, note: "kept" } })
  })
})

test("a server turned off in a project stays in the list an earlier Comet reads for a worktree, and one turned on leaves it", () => {
  const { worktree } = repoWithWorktree(), projects = () => JSON.parse(readFileSync(mcpConfigPath(), "utf8")).projects
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } }, projects: { [worktree]: { disabled: ["github"] } } }))
  toggleMcpServer(worktree, "github", false)
  expect(projects()[worktree]).toEqual({ disabled: ["github"] })
  expect(Object.keys(projects())).toHaveLength(2)
  toggleMcpServer(worktree, "github", true)
  expect(projects()).toBeUndefined()
})

test("changes the entry it reads, when the project's own holds only fields Comet does not know and a link to it holds the choices", () => {
  const dir = realpathSync(tempFolder("mcp-entry")), link = join(tempFolder("mcp-link"), "web"), enabled = () => loadMcpServers(dir).find((s) => s.name === "db")!.enabled
  symlinkSync(dir, link)
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db-mcp" } } }))
  const approved = { db: mcpEntryFingerprint({ command: "db-mcp" }) }
  writeFileSync(mcpConfigPath(), JSON.stringify({ projects: { [dir]: { note: "keep" }, [link]: { approved, note: "too" } } }))
  expect(enabled()).toBe(true)
  toggleMcpServer(dir, "db", false)
  expect(enabled()).toBe(false)
  expect(JSON.parse(readFileSync(mcpConfigPath(), "utf8")).projects).toEqual({ [dir]: { note: "keep" }, [link]: { note: "too" } })
})

test("imports what Claude kept for a worktree as its project's, where the main checkout's own server wins", () => {
  const { repo, worktree } = repoWithWorktree(), claudeJson = join(tempFolder("mcp-import"), "claude.json"), main = realpathSync(repo.dir)
  const servers = (named: Record<string, string>) => ({ mcpServers: Object.fromEntries(Object.entries(named).map(([name, command]) => [name, { command }])) })
  const own = servers({ db: "main-db", a: "a" }), side = servers({ db: "side-db", b: "b" })
  for (const listed of [[[main, own], [worktree, side]], [[worktree, side], [main, own]], [[worktree, side], [repo.dir, own]]] as const) {
    writeFileSync(claudeJson, JSON.stringify({ projects: Object.fromEntries(listed) }))
    rmSync(mcpConfigPath(), { force: true })
    expect(importHarnessMcpConfigs({ claudeJson }).projects).toEqual({ [main]: servers({ db: "main-db", a: "a", b: "b" }) })
    for (const dir of [repo.dir, worktree]) expect(loadMcpServers(dir).map((s) => [s.name, s.target])).toEqual([["a", "a"], ["b", "b"], ["db", "main-db"]])
  }
})

test("enables an off-by-default global server only for the toggled project", () => {
  const dirA = tempFolder("mcp-enable-a")
  const dirB = tempFolder("mcp-enable-b")
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      mcpServers: { linear: { url: "https://linear.example/mcp", enabled: false } },
    }),
  )

  toggleMcpServer(dirA, "linear", true)
  expect(loadMcpServers(dirA).find((s) => s.name === "linear")?.enabled).toBe(true)
  expect(loadMcpServers(dirB).find((s) => s.name === "linear")?.enabled).toBe(false)

  const disk = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(disk.mcpServers.linear.enabled).toBe(false)
  expect(disk.projects[dirA].enabled).toEqual(["linear"])

  toggleMcpServer(dirA, "linear", false)
  expect(loadMcpServers(dirA).find((s) => s.name === "linear")?.enabled).toBe(false)
  const after = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(after.mcpServers.linear.enabled).toBe(false)
  expect(after.projects).toBeUndefined()
})

test("preserves unknown fields in ~/.comet/mcp.json and refuses to overwrite corrupt config", () => {
  const dir = tempFolder("mcp-preserve")
  const other = tempFolder("mcp-other")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  writeFileSync(join(dir, ".comet", "mcp.json"), JSON.stringify({ mcpServers: { repoTool: { command: "repo-mcp" } } }))

  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      customRoot: { keep: 1 },
      mcpServers: {
        github: { command: "gh-mcp", customMeta: "keep-me", env: { TOKEN: "sec" } },
      },
      projects: {
        [dir]: { customProjectKey: "stay", mcpServers: { override: { url: "https://o.example/mcp", customOverride: true } } },
        [other]: { customOtherKey: 99, disabled: ["github"] },
      },
    }),
  )

  toggleMcpServer(dir, "repoTool", true, loadMcpServers(dir).find((s) => s.name === "repoTool")!.fingerprint)
  toggleMcpServer(dir, "github", false)
  toggleMcpServer(dir, "override", false)

  const saved = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(saved.customRoot).toEqual({ keep: 1 })
  expect(saved.mcpServers.github).toEqual({ command: "gh-mcp", customMeta: "keep-me", env: { TOKEN: "sec" } })
  expect(saved.projects[dir].customProjectKey).toBe("stay")
  expect(saved.projects[dir].mcpServers.override).toEqual({ url: "https://o.example/mcp", customOverride: true, enabled: false })
  expect(saved.projects[dir].disabled).toEqual(["github"])
  expect(saved.projects[other]).toEqual({ customOtherKey: 99, disabled: ["github"] })

  const corrupt = "{ not valid json"
  writeFileSync(mcpConfigPath(), corrupt)
  expect(() => toggleMcpServer(dir, "repoTool", true)).toThrow()
  expect(readFileSync(mcpConfigPath(), "utf8")).toBe(corrupt)

  writeFileSync(mcpConfigPath(), "[]")
  expect(() => toggleMcpServer(dir, "repoTool", true)).toThrow()
  expect(readFileSync(mcpConfigPath(), "utf8")).toBe("[]")
})

test("throws a named McpConfigError for a corrupt or non-object ~/.comet/mcp.json", () => {
  const dir = tempFolder("mcp-corrupt")
  writeFileSync(mcpConfigPath(), "{ not valid json")
  expect(() => loadMcpConfig()).toThrow(McpConfigError)
  expect(() => loadMcpConfig()).toThrow(/invalid JSON/)
  expect(() => loadMcpServers(dir)).toThrow(/mcp\.json/)

  for (const content of ["[]", "42", '"text"', "null"]) {
    writeFileSync(mcpConfigPath(), content)
    expect(() => loadMcpConfig()).toThrow(McpConfigError)
    expect(() => loadMcpServers(dir)).toThrow(McpConfigError)
  }

  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: [] }))
  expect(() => loadMcpConfig()).toThrow(/"mcpServers" must be a JSON object/)
  writeFileSync(mcpConfigPath(), JSON.stringify({ projects: "x" }))
  expect(() => loadMcpConfig()).toThrow(/"projects" must be a JSON object/)
})

test("rejects malformed stdio args instead of running the command without them", () => {
  const dir = tempFolder("mcp-bad-args")
  for (const args of ["--foo", [123]]) {
    writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { broken: { command: "broken-mcp", args } } }))
    expect(() => loadMcpConfig()).toThrow(McpConfigError)
    expect(() => loadMcpServers(dir)).toThrow(/server "broken" has invalid "args"/)

    writeFileSync(mcpConfigPath(), JSON.stringify({ projects: { [dir]: { mcpServers: { broken: { command: "broken-mcp", args } } } } }))
    expect(() => loadMcpServers(dir)).toThrow(McpConfigError)
  }

  rmSync(mcpConfigPath())
  mkdirSync(join(dir, ".comet"), { recursive: true })
  writeFileSync(
    join(dir, ".comet", "mcp.json"),
    JSON.stringify({ mcpServers: { broken: { command: "broken-mcp", args: "--foo" }, mixed: { command: "x", args: [123] }, ok: { command: "ok-mcp", args: ["-y"] } } }),
  )
  expect(loadMcpServers(dir).map((server) => server.name)).toEqual(["ok"])
})

test("saving a user server keeps the fields Comet does not know and moves the name in projects", () => {
  writeFileSync(
    mcpConfigPath(),
    JSON.stringify({
      note: "kept",
      mcpServers: {
        gh: { type: "stdio", command: "old", args: ["x"], cwd: "/tmp", timeout: 30, enabled: false },
        other: { url: "https://other.example/mcp" },
      },
      projects: { "/p": { disabled: ["gh", "other"], enabled: ["gh"] }, "/q": { disabled: ["gh"] } },
    }),
  )
  saveUserMcpServer("gh", "github", { command: "npx", args: ["-y", "server-github"] })
  const saved = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(saved.note).toBe("kept")
  expect(Object.keys(saved.mcpServers)).toEqual(["github", "other"])
  expect(saved.mcpServers.github).toEqual({ type: "stdio", timeout: 30, enabled: false, command: "npx", args: ["-y", "server-github"] })
  expect(saved.projects).toEqual({ "/p": { disabled: ["github", "other"], enabled: ["github"] }, "/q": { disabled: ["github"] } })

  saveUserMcpServer("github", "github", { url: "https://github.example/mcp" })
  expect(JSON.parse(readFileSync(mcpConfigPath(), "utf8")).mcpServers.github).toEqual({ timeout: 30, enabled: false, url: "https://github.example/mcp" })

  saveUserMcpServer(undefined, "linear", { url: "https://linear.example/mcp" })
  expect(loadMcpConfig().mcpServers?.linear).toEqual({ url: "https://linear.example/mcp" })
})

test("a user server's name must be free and not Comet's own", () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { a: { command: "a" }, b: { command: "b" } } }))
  expect(() => saveUserMcpServer(undefined, "a", { command: "x" })).toThrow('A server named "a" exists already.')
  expect(() => saveUserMcpServer("a", "b", { command: "x" })).toThrow('A server named "b" exists already.')
  expect(() => saveUserMcpServer(undefined, "comet", { command: "x" })).toThrow("for its own tools")
  expect(() => saveUserMcpServer(undefined, "", { command: "x" })).toThrow("Give the server a name.")
  expect(() => saveUserMcpServer("gone", "c", { command: "x" })).toThrow('no MCP server named "gone"')
})

test("removing or turning off a user server changes only that server", () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { a: { command: "a", enabled: false }, b: { command: "b" } }, projects: { "/p": { enabled: ["a"], disabled: ["b"] } } }))
  enableUserMcpServer("a", true)
  enableUserMcpServer("b", false)
  expect(JSON.parse(readFileSync(mcpConfigPath(), "utf8")).mcpServers).toEqual({ a: { command: "a" }, b: { command: "b", enabled: false } })
  removeUserMcpServer("a")
  const saved = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(saved.mcpServers).toEqual({ b: { command: "b", enabled: false } })
  expect(saved.projects).toEqual({ "/p": { disabled: ["b"] } })
  expect(() => removeUserMcpServer("a")).toThrow('no MCP server named "a"')
  expect(() => enableUserMcpServer("a", true)).toThrow('no MCP server named "a"')
})

test("derives structured approval payloads from the same fields hashed into mcpEntryFingerprint", () => {
  const dir = tempFolder("mcp-approval-fields")
  mkdirSync(join(dir, ".comet"), { recursive: true })
  const stdio = { command: "npx", args: ["-y", "pkg", "--flag=a b"], cwd: "/repo/sub", env: { A: "1", B: "2" } }
  const http = { url: "https://remote.example/mcp", headers: { Authorization: "Bearer x", "X-Env": "dev" } }
  writeFileSync(join(dir, ".comet", "mcp.json"), JSON.stringify({ mcpServers: { stdio, http } }))
  const servers = loadMcpServers(dir)
  expect(servers.find((s) => s.name === "stdio")?.approval).toEqual({
    fingerprint: mcpEntryFingerprint(stdio),
    kind: "command",
    command: "npx",
    args: ["-y", "pkg", "--flag=a b"],
    cwd: "/repo/sub",
    env: { A: "1", B: "2" },
  })
  expect(servers.find((s) => s.name === "http")?.approval).toEqual({
    fingerprint: mcpEntryFingerprint(http),
    kind: "url",
    url: "https://remote.example/mcp",
    headers: { Authorization: "Bearer x", "X-Env": "dev" },
  })
})
