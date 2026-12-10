import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempFolder, useTempHome } from "../../test-support"
import { importHarnessMcpConfigs, loadMcpConfig, loadMcpServers, McpConfigError, mcpConfigPath, toggleMcpServer } from "./config"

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
    { name: "local", entry: { command: "npx", args: ["-y", "local-mcp"] }, enabled: false, scope: "project", ownProject: true, target: "npx -y local-mcp" },
    { name: "shared", entry: { url: "https://override.example/mcp" }, enabled: true, scope: "project", ownProject: true, target: "https://override.example/mcp" },
    { name: "off", entry: { command: "off-mcp", enabled: false }, enabled: false, scope: "user", ownProject: false, target: "off-mcp" },
    { name: "zeta", entry: { command: "zeta-mcp" }, enabled: false, scope: "user", ownProject: false, target: "zeta-mcp" },
  ])

  // Explicit approval enables the exact repo-local server config; mutating it revokes approval automatically.
  toggleMcpServer(dir, "local", true)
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

  toggleMcpServer(dir, "repoTool", true)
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

  toggleMcpServer(dir, "repoA", true)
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

  // Calling again does not overwrite existing ~/.comet/mcp.json.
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

  toggleMcpServer(dir, "repoTool", true)
  toggleMcpServer(dir, "github", false)
  toggleMcpServer(dir, "override", false)

  const saved = JSON.parse(readFileSync(mcpConfigPath(), "utf8"))
  expect(saved.customRoot).toEqual({ keep: 1 })
  expect(saved.mcpServers.github).toEqual({ command: "gh-mcp", customMeta: "keep-me", env: { TOKEN: "sec" } })
  expect(saved.projects[dir].customProjectKey).toBe("stay")
  expect(saved.projects[dir].mcpServers.override).toEqual({ url: "https://o.example/mcp", customOverride: true, enabled: false })
  expect(saved.projects[dir].disabled).toEqual(["github"])
  expect(saved.projects[other]).toEqual({ customOtherKey: 99, disabled: ["github"] })

  // Corrupt ~/.comet/mcp.json must throw and never be overwritten when approving a repo-local server.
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

  // Repo-local files stay tolerant: the malformed entry is left out, and valid entries still load.
  rmSync(mcpConfigPath())
  mkdirSync(join(dir, ".comet"), { recursive: true })
  writeFileSync(
    join(dir, ".comet", "mcp.json"),
    JSON.stringify({ mcpServers: { broken: { command: "broken-mcp", args: "--foo" }, mixed: { command: "x", args: [123] }, ok: { command: "ok-mcp", args: ["-y"] } } }),
  )
  expect(loadMcpServers(dir).map((server) => server.name)).toEqual(["ok"])
})
