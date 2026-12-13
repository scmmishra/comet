import { expect, test } from "bun:test"
import type { NetworkInterfaceInfo } from "node:os"
import { createTailscaleProvider, discoverTailscaleIps, findTailscaleCli, isTailscaleIpv4, isTailscaleIpv6 } from "./tailscale"

function iface(address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo {
  return { address, netmask: "", family, mac: "00:00:00:00:00:00", internal, cidr: null, ...(family === "IPv6" ? { scopeid: 0 } : {}) } as NetworkInterfaceInfo
}

test("matches Tailscale CGNAT IPv4 and fd7a:115c:a1e0::/48 IPv6 ranges strictly", () => {
  expect(isTailscaleIpv4("100.64.0.1")).toBe(true)
  expect(isTailscaleIpv4("100.127.255.254")).toBe(true)
  expect(isTailscaleIpv4("100.63.255.254")).toBe(false)
  expect(isTailscaleIpv4("100.128.0.1")).toBe(false)
  expect(isTailscaleIpv4("192.168.1.10")).toBe(false)
  expect(isTailscaleIpv4("::ffff:100.80.1.2")).toBe(true)

  expect(isTailscaleIpv6("fd7a:115c:a1e0::1")).toBe(true)
  expect(isTailscaleIpv6("fd7a:115c:a1e0:ab12::3%utun4")).toBe(true)
  expect(isTailscaleIpv6("fd7a:115c:a1e1::1")).toBe(false)
  expect(isTailscaleIpv6("fd7a:115c:a1e00::1")).toBe(false)
  expect(isTailscaleIpv6("::1")).toBe(false)
})

test("discovers non-internal Tailscale IPs across interfaces and ignores CGNAT on physical NICs", () => {
  const found = discoverTailscaleIps({
    lo0: [iface("127.0.0.1", "IPv4", true), iface("100.64.0.1", "IPv4", true)],
    en0: [iface("192.168.1.5", "IPv4"), iface("100.80.1.2", "IPv4"), iface("fe80::1", "IPv6")],
    utun4: [iface("100.101.2.3", "IPv4"), iface("fd7a:115c:a1e0::abcd%utun4", "IPv6")],
  })
  expect(found).toEqual({
    ipv4: ["100.101.2.3"],
    ipv6: ["fd7a:115c:a1e0::abcd"],
    all: ["100.101.2.3", "fd7a:115c:a1e0::abcd"],
  })
})

test("finds Tailscale CLI across override, macOS app, Homebrew, and PATH", () => {
  expect(findTailscaleCli({ env: { COMET_TAILSCALE: "/custom/ts" }, exists: (p) => p === "/custom/ts" })).toBe("/custom/ts")
  expect(findTailscaleCli({ env: {}, exists: (p) => p === "/Applications/Tailscale.app/Contents/MacOS/Tailscale" })).toBe(
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  )
  expect(findTailscaleCli({ env: {}, exists: (p) => p === "/opt/homebrew/bin/tailscale" })).toBe("/opt/homebrew/bin/tailscale")
  expect(findTailscaleCli({ env: {}, exists: () => false, which: () => "/run/current-system/sw/bin/tailscale" })).toBe(
    "/run/current-system/sw/bin/tailscale",
  )
})

test("reads status and whois from CLI and falls back to interface discovery when CLI is missing", async () => {
  const provider = createTailscaleProvider({
    findCli: () => "/opt/homebrew/bin/tailscale",
    interfaces: () => ({}),
    exec: async (args) => {
      if (args[1] === "status") {
        return {
          code: 0,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: "shivams-mac.tailnet.ts.net.", TailscaleIPs: ["100.88.1.9", "fd7a:115c:a1e0::9"] },
          }),
        }
      }
      return {
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          Node: { ComputedName: "iphone.tailnet.ts.net." },
          UserProfile: { ID: 7, LoginName: "shivam@example.com" },
        }),
      }
    },
  })

  expect(await provider.status()).toEqual({
    available: true,
    dnsName: "shivams-mac.tailnet.ts.net",
    ips: ["100.88.1.9", "fd7a:115c:a1e0::9"],
  })
  expect(await provider.whois("100.88.1.12")).toEqual({
    node: "iphone.tailnet.ts.net",
    user: "shivam@example.com",
    userId: 7,
  })
  expect(await provider.whois("192.168.1.5")).toBeUndefined()

  const stopped = createTailscaleProvider({
    findCli: () => "/opt/homebrew/bin/tailscale",
    interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4")] }),
    exec: async () => ({
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({ BackendState: "Stopped", Self: { DNSName: "shivams-mac.tailnet.ts.net." } }),
    }),
  })
  expect(await stopped.status()).toMatchObject({ available: false, ips: [], dnsName: "shivams-mac.tailnet.ts.net" })

  const fallback = createTailscaleProvider({
    findCli: () => undefined,
    interfaces: () => ({ utun4: [iface("100.88.1.9", "IPv4")] }),
  })
  expect(await fallback.status()).toEqual({ available: true, ips: ["100.88.1.9"] })
})

test("checks CGNAT/ULA boundaries and handles CLI errors, timeouts, and malformed JSON", async () => {
  expect(isTailscaleIpv4("100.64.0.0")).toBe(true)
  expect(isTailscaleIpv4("100.127.255.255")).toBe(true)
  expect(isTailscaleIpv4("100.64.0.256")).toBe(false)
  expect(isTailscaleIpv6("FD7A:115C:A1E0::1")).toBe(true)

  // A non-utun interface that carries Tailscale IPv6 is treated as Tailscale and keeps its IPv4 too.
  expect(discoverTailscaleIps({
    tailscale0: [iface("100.88.1.10", "IPv4")],
    eth0: [iface("100.88.1.11", "IPv4"), iface("fd7a:115c:a1e0::11", "IPv6")],
  })).toEqual({
    ipv4: ["100.88.1.10", "100.88.1.11"],
    ipv6: ["fd7a:115c:a1e0::11"],
    all: ["100.88.1.10", "100.88.1.11", "fd7a:115c:a1e0::11"],
  })

  for (const res of [
    { code: 1, timedOut: false, stderr: "not logged in", stdout: "" },
    { code: 1, timedOut: true, stderr: "", stdout: "" },
    { code: 0, timedOut: false, stderr: "", stdout: "{bad json" },
  ]) {
    const provider = createTailscaleProvider({
      findCli: () => "/opt/homebrew/bin/tailscale",
      interfaces: () => ({}),
      exec: async () => res,
    })
    const status = await provider.status()
    expect(status.available).toBe(false)
    expect(status.ips).toEqual([])
    expect(status.error).toBeDefined()
    expect(await provider.whois("100.88.1.9")).toBeUndefined()
  }
})
