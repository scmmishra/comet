import type { TailscaleStatus } from "@comet/protocol"
import { existsSync } from "node:fs"
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os"
import { parseJson } from "../data-files"
import { execOutput, which } from "../environment"
import { isRecord, trimString } from "../text"

const STATUS_TIMEOUT_MS = 2_000
const WHOIS_TIMEOUT_MS = 1_500

const MACOS_CLI_CANDIDATES = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
]

export interface TailscalePeer {
  readonly node?: string
  readonly user?: string
  readonly userId?: number
}

export interface TailscaleProvider {
  status(): Promise<TailscaleStatus>
  whois(address: string): Promise<TailscalePeer | undefined>
}

export type ExecRunner = (
  command: string[],
  options?: { readonly timeout?: number },
) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>

export function normalizeIp(raw: string): string {
  const withoutZone = raw.trim().split("%")[0]!.toLowerCase()
  const mapped = withoutZone.startsWith("::ffff:") ? withoutZone.slice(7) : withoutZone
  return mapped
}

export function isTailscaleIpv4(raw: string): boolean {
  const parts = normalizeIp(raw).split(".")
  if (parts.length !== 4) return false
  const octets = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : -1))
  if (octets.some((n) => n < 0 || n > 255)) return false
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127
}

// Tailscale IPv6 addresses live in fd7a:115c:a1e0::/48.
export function isTailscaleIpv6(raw: string): boolean {
  const ip = normalizeIp(raw)
  if (!ip.includes(":") || ip.includes(".")) return false
  const sides = ip.split("::")
  if (sides.length > 2) return false
  const left = sides[0] ? sides[0].split(":") : []
  const right = sides[1] ? sides[1].split(":") : []
  if (sides.length === 1 && left.length !== 8) return false
  if (sides.length === 2 && left.length + right.length >= 8) return false
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return false
  return (
    Number.parseInt(groups[0]!, 16) === 0xfd7a &&
    Number.parseInt(groups[1]!, 16) === 0x115c &&
    Number.parseInt(groups[2]!, 16) === 0xa1e0
  )
}

export const isTailscaleIp = (ip: string): boolean => isTailscaleIpv4(ip) || isTailscaleIpv6(ip)

const TUNNEL_IFACE = /^(?:utun\d+|tailscale\d*)$/i

export function discoverTailscaleIps(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): { readonly ipv4: readonly string[]; readonly ipv6: readonly string[]; readonly all: readonly string[] } {
  const ipv4 = new Set<string>()
  const ipv6 = new Set<string>()
  for (const [name, entries] of Object.entries(ifaces)) {
    const ifaceEntries = (entries ?? []).filter((entry) => !entry.internal)
    const hasTailscaleV6 = ifaceEntries.some((entry) => isTailscaleIpv6(entry.address))
    // 100.64.0.0/10 is shared with ISP/hotspot CGNAT, so accept IPv4 only on tunnel interfaces or alongside fd7a:115c:a1e0::/48.
    const allowV4 = TUNNEL_IFACE.test(name) || hasTailscaleV6
    for (const entry of ifaceEntries) {
      const addr = normalizeIp(entry.address)
      if (isTailscaleIpv6(addr)) ipv6.add(addr)
      else if (allowV4 && isTailscaleIpv4(addr)) ipv4.add(addr)
    }
  }
  const v4 = [...ipv4].sort()
  const v6 = [...ipv6].sort()
  return { ipv4: v4, ipv6: v6, all: [...v4, ...v6] }
}

export function findTailscaleCli(options: {
  readonly env?: Record<string, string | undefined>
  readonly exists?: (path: string) => boolean
  readonly which?: (name: string) => string | null
} = {}): string | undefined {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const lookup = options.which ?? which
  const override = trimString(env.COMET_TAILSCALE)
  if (override) {
    if (override.includes("/")) return exists(override) ? override : undefined
    return lookup(override) ?? undefined
  }
  for (const candidate of MACOS_CLI_CANDIDATES) {
    if (exists(candidate)) return candidate
  }
  return lookup("tailscale") ?? undefined
}

const stripTrailingDot = (value: string | undefined): string | undefined => {
  const trimmed = trimString(value)
  return trimmed ? trimmed.replace(/\.+$/, "") || undefined : undefined
}

export function createTailscaleProvider(deps: {
  readonly exec?: ExecRunner
  readonly findCli?: () => string | undefined
  readonly interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
} = {}): TailscaleProvider {
  const exec = deps.exec ?? execOutput
  const findCli = deps.findCli ?? findTailscaleCli
  const readInterfaces = deps.interfaces ?? networkInterfaces

  return {
    async status(): Promise<TailscaleStatus> {
      const local = discoverTailscaleIps(readInterfaces())
      const cli = findCli()
      if (!cli) {
        if (local.all.length > 0) return { available: true, ips: local.all }
        return { available: false, ips: [], error: "Tailscale is not installed or not running on this Mac." }
      }
      try {
        const res = await exec([cli, "status", "--json"], { timeout: STATUS_TIMEOUT_MS })
        if (res.code === 0 && !res.timedOut) {
          const parsed = parseJson(res.stdout)
          if (isRecord(parsed)) {
            const backendState = trimString(parsed.BackendState)
            const self = isRecord(parsed.Self) ? parsed.Self : undefined
            const dnsName = stripTrailingDot(typeof self?.DNSName === "string" ? self.DNSName : undefined)
            const rawIps = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.filter((v): v is string => typeof v === "string").map(normalizeIp) : []
            const ips = uniqueSortedIps(rawIps.length > 0 ? rawIps : local.all)
            if (backendState && backendState !== "Running") {
              return {
                available: false,
                ...(dnsName ? { dnsName } : {}),
                ips: [],
                error: `Tailscale is ${backendState.toLowerCase()}. Start Tailscale to allow other devices.`,
              }
            }
            if (ips.length > 0) return { available: true, ...(dnsName ? { dnsName } : {}), ips }
            return { available: false, ...(dnsName ? { dnsName } : {}), ips: [], error: "Tailscale has no active tailnet IP on this Mac." }
          }
        }
      } catch {}
      if (local.all.length > 0) return { available: true, ips: local.all }
      return { available: false, ips: [], error: "Could not read Tailscale status. Make sure Tailscale is running." }
    },

    async whois(address: string): Promise<TailscalePeer | undefined> {
      const normalized = normalizeIp(address)
      if (!isTailscaleIp(normalized)) return undefined
      const cli = findCli()
      if (!cli) return undefined
      try {
        const res = await exec([cli, "whois", "--json", normalized], { timeout: WHOIS_TIMEOUT_MS })
        if (res.code !== 0 || res.timedOut) return undefined
        const parsed = parseJson(res.stdout)
        if (!isRecord(parsed)) return undefined
        const nodeObj = isRecord(parsed.Node) ? parsed.Node : undefined
        const userObj = isRecord(parsed.UserProfile) ? parsed.UserProfile : undefined
        const node = stripTrailingDot(
          (typeof nodeObj?.ComputedName === "string" ? nodeObj.ComputedName : undefined) ??
            (typeof nodeObj?.Name === "string" ? nodeObj.Name : undefined),
        )
        const user = trimString(userObj?.LoginName) ?? trimString(userObj?.DisplayName)
        const userId = typeof userObj?.ID === "number" ? userObj.ID : undefined
        if (!node && !user && userId === undefined) return undefined
        return { ...(node ? { node } : {}), ...(user ? { user } : {}), ...(userId !== undefined ? { userId } : {}) }
      } catch {
        return undefined
      }
    },
  }
}

function uniqueSortedIps(raw: readonly string[]): string[] {
  const v4 = new Set<string>()
  const v6 = new Set<string>()
  for (const ip of raw) {
    if (isTailscaleIpv4(ip)) v4.add(ip)
    else if (isTailscaleIpv6(ip)) v6.add(ip)
  }
  return [...[...v4].sort(), ...[...v6].sort()]
}
