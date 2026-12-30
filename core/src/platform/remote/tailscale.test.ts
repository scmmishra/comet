import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, type NetworkInterfaceInfo } from "node:os"
import { join } from "node:path"
import { createTailscaleProvider, discoverTailscaleIps, findTailscaleCli, isTailscaleIpv4, isTailscaleIpv6 } from "./tailscale"

const iface = (address: string, family: "IPv4" | "IPv6", internal = false) =>
  ({ address, netmask: "", family, mac: "00:00:00:00:00:00", internal, cidr: null, ...(family === "IPv6" ? { scopeid: 0 } : {}) }) as NetworkInterfaceInfo
const cliOk = (payload: unknown) => ({ code: 0, timedOut: false, stderr: "", stdout: JSON.stringify(payload) })

test("matches Tailscale CGNAT IPv4 and fd7a:115c:a1e0::/48 IPv6 ranges strictly", () => {
  for (const [ip, ok] of [["100.64.0.1", true], ["100.127.255.254", true], ["100.63.255.254", false], ["100.128.0.1", false], ["192.168.1.10", false], ["::ffff:100.80.1.2", true]] as const) expect(isTailscaleIpv4(ip)).toBe(ok)
  for (const [ip, ok] of [["fd7a:115c:a1e0::1", true], ["fd7a:115c:a1e0:ab12::3%utun4", true], ["fd7a:115c:a1e1::1", false], ["fd7a:115c:a1e00::1", false], ["::1", false]] as const) expect(isTailscaleIpv6(ip)).toBe(ok)
})

test("discovers non-internal Tailscale IPs across interfaces and ignores CGNAT on physical NICs and unrelated utun VPNs", () => {
  expect(discoverTailscaleIps({
    lo0: [iface("127.0.0.1", "IPv4", true), iface("100.64.0.1", "IPv4", true)],
    en0: [iface("192.168.1.5", "IPv4"), iface("100.80.1.2", "IPv4"), iface("fe80::1", "IPv6")],
    utun5: [iface("100.96.1.2", "IPv4")],
    utun4: [iface("100.101.2.3", "IPv4"), iface("fd7a:115c:a1e0::abcd%utun4", "IPv6")],
  })).toEqual({ ipv4: ["100.101.2.3"], ipv6: ["fd7a:115c:a1e0::abcd"], all: ["100.101.2.3", "fd7a:115c:a1e0::abcd"] })
})

test("finds Tailscale CLI across override, macOS app, Homebrew, and PATH", () => {
  expect(findTailscaleCli({ env: { COMET_TAILSCALE: "/custom/ts" }, exists: (p) => p === "/custom/ts" })).toBe("/custom/ts")
  expect(findTailscaleCli({ env: {}, exists: (p) => p === "/Applications/Tailscale.app/Contents/MacOS/Tailscale" })).toBe("/Applications/Tailscale.app/Contents/MacOS/Tailscale")
  expect(findTailscaleCli({ env: {}, exists: (p) => p === "/opt/homebrew/bin/tailscale" })).toBe("/opt/homebrew/bin/tailscale")
  expect(findTailscaleCli({ env: {}, exists: () => false, which: () => "/run/current-system/sw/bin/tailscale" })).toBe("/run/current-system/sw/bin/tailscale")
})

test("reads status and whois from CLI and falls back only on verified Tailscale interfaces when CLI is missing", async () => {
  const provider = createTailscaleProvider({
    findCli: () => "/opt/homebrew/bin/tailscale", interfaces: () => ({}),
    exec: async (args) => args[1] === "status"
      ? cliOk({ BackendState: "Running", Self: { DNSName: "shivams-mac.tailnet.ts.net.", TailscaleIPs: ["100.88.1.9", "fd7a:115c:a1e0::9"] } })
      : cliOk({ Node: { ComputedName: "iphone.tailnet.ts.net." }, UserProfile: { ID: 7, LoginName: "shivam@example.com" } }),
  })
  expect(await provider.status()).toEqual({ available: true, dnsName: "shivams-mac.tailnet.ts.net", ips: ["100.88.1.9", "fd7a:115c:a1e0::9"] })
  expect(await provider.whois("100.88.1.12")).toEqual({ node: "iphone.tailnet.ts.net", user: "shivam@example.com", userId: 7 })
  expect(await provider.whois("192.168.1.5")).toBeUndefined()

  const stopped = createTailscaleProvider({
    findCli: () => "/opt/homebrew/bin/tailscale", interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4"), iface("fd7a:115c:a1e0::9", "IPv6")] }),
    exec: async () => cliOk({ BackendState: "Stopped", Self: { DNSName: "shivams-mac.tailnet.ts.net." } }),
  })
  expect(await stopped.status()).toMatchObject({ available: false, ips: [], dnsName: "shivams-mac.tailnet.ts.net" })

  const emptySelf = createTailscaleProvider({
    findCli: () => "/opt/homebrew/bin/tailscale", interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4"), iface("fd7a:115c:a1e0::9", "IPv6")] }),
    exec: async () => cliOk({ BackendState: "Running", Self: { DNSName: "shivams-mac.tailnet.ts.net.", TailscaleIPs: [] } }),
  })
  expect(await emptySelf.status()).toMatchObject({ available: false, ips: [] })

  expect(await createTailscaleProvider({ findCli: () => undefined, interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4")] }) }).status()).toMatchObject({ available: false, ips: [] })
  expect(await createTailscaleProvider({ findCli: () => undefined, interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4"), iface("fd7a:115c:a1e0::9", "IPv6")] }) }).status()).toEqual({ available: true, ips: ["100.88.1.9", "fd7a:115c:a1e0::9"] })
})

test("checks CGNAT/ULA boundaries and handles CLI errors, timeouts, and malformed JSON", async () => {
  expect(isTailscaleIpv4("100.64.0.0")).toBe(true); expect(isTailscaleIpv4("100.127.255.255")).toBe(true); expect(isTailscaleIpv4("100.64.0.256")).toBe(false); expect(isTailscaleIpv6("FD7A:115C:A1E0::1")).toBe(true)
  expect(discoverTailscaleIps({ tailscale0: [iface("100.88.1.10", "IPv4")], eth0: [iface("100.88.1.11", "IPv4"), iface("fd7a:115c:a1e0::11", "IPv6")] })).toEqual({ ipv4: ["100.88.1.10", "100.88.1.11"], ipv6: ["fd7a:115c:a1e0::11"], all: ["100.88.1.10", "100.88.1.11", "fd7a:115c:a1e0::11"] })
  for (const res of [{ code: 1, timedOut: false, stderr: "not logged in", stdout: "" }, { code: 1, timedOut: true, stderr: "", stdout: "" }, { code: 0, timedOut: false, stderr: "", stdout: "{bad json" }]) {
    const provider = createTailscaleProvider({ findCli: () => "/opt/homebrew/bin/tailscale", interfaces: () => ({}), exec: async () => res })
    const status = await provider.status()
    expect(status.available).toBe(false); expect(status.ips).toEqual([]); expect(status.error).toBeDefined()
    expect(await provider.whois("100.88.1.9")).toBeUndefined()
  }
})

test("runs the binary in Tailscale.app as the CLI, which hangs as the app without TAILSCALE_BE_CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "comet-tailscale-")), cli = join(dir, "Tailscale")
  const status = JSON.stringify({ BackendState: "Running", Self: { DNSName: "mac.tailnet.ts.net.", TailscaleIPs: ["100.88.1.9"] } })
  const whois = JSON.stringify({ Node: { ComputedName: "iphone" }, UserProfile: { LoginName: "me@example.com" } })
  writeFileSync(cli, `#!/bin/sh\n[ "$TAILSCALE_BE_CLI" = 1 ] || exec sleep 10\ncase "$1" in status) echo '${status}';; whois) echo '${whois}';; esac\n`)
  chmodSync(cli, 0o755)
  try {
    const provider = createTailscaleProvider({ findCli: () => cli, interfaces: () => ({}) })
    expect(await provider.status()).toEqual({ available: true, dnsName: "mac.tailnet.ts.net", ips: ["100.88.1.9"] })
    expect(await provider.whois("100.88.1.12")).toEqual({ node: "iphone", user: "me@example.com" })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 10_000)

test("leaves the Mac's name out when no device in the tailnet can look it up", async () => {
  const nameWith = (tailnet: object) => createTailscaleProvider({
    findCli: () => "/bin/tailscale", interfaces: () => ({}),
    exec: async () => cliOk({ BackendState: "Running", Self: { DNSName: "mac.tailnet.ts.net.", TailscaleIPs: ["100.88.1.9"] }, ...tailnet }),
  }).status()
  expect(await nameWith({ CurrentTailnet: { MagicDNSEnabled: false } })).toEqual({ available: true, ips: ["100.88.1.9"] })
  expect(await nameWith({ CurrentTailnet: { MagicDNSEnabled: true } })).toMatchObject({ dnsName: "mac.tailnet.ts.net" })
  expect(await nameWith({})).toMatchObject({ dnsName: "mac.tailnet.ts.net" })
})
