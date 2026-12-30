import type { TailscaleStatus } from "@comet/protocol"
import { existsSync } from "node:fs"
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os"
import { parseJson } from "../data-files"
import { execOutput, which } from "../environment"
import { isRecord, trimString } from "../text"

const CLI_CANDIDATES = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
const TAILSCALE_IFACE = /^tailscale\d*$/i

export interface TailscalePeer { readonly node?: string; readonly user?: string; readonly userId?: number }
export interface TailscaleProvider { status(): Promise<TailscaleStatus>; whois(address: string): Promise<TailscalePeer | undefined> }
export type ExecRunner = (command: string[], options?: { readonly timeout?: number; readonly env?: Record<string, string> }) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>

export function normalizeIp(raw: string): string {
  const clean = raw.trim().split("%")[0]!.toLowerCase()
  return clean.startsWith("::ffff:") ? clean.slice(7) : clean
}

export function isTailscaleIpv4(raw: string): boolean {
  const parts = normalizeIp(raw).split(".")
  return parts.length === 4 && parts.every((p) => /^\d+$/.test(p) && Number(p) <= 255) && Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127
}

// Tailscale IPv6 addresses live in fd7a:115c:a1e0::/48.
export function isTailscaleIpv6(raw: string): boolean {
  const ip = normalizeIp(raw)
  if (!ip.includes(":") || ip.includes(".")) return false
  const sides = ip.split("::")
  if (sides.length > 2) return false
  const left = sides[0] ? sides[0].split(":") : [], right = sides[1] ? sides[1].split(":") : []
  if ((sides.length === 1 && left.length !== 8) || (sides.length === 2 && left.length + right.length >= 8)) return false
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
  return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) && parseInt(groups[0]!, 16) === 0xfd7a && parseInt(groups[1]!, 16) === 0x115c && parseInt(groups[2]!, 16) === 0xa1e0
}

export const isTailscaleIp = (ip: string): boolean => isTailscaleIpv4(ip) || isTailscaleIpv6(ip)

export function discoverTailscaleIps(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()) {
  const v4 = new Set<string>(), v6 = new Set<string>()
  for (const [name, entries] of Object.entries(ifaces)) {
    const active = (entries ?? []).filter((e) => !e.internal)
    // 100.64.0.0/10 is shared with ISP/hotspot and non-Tailscale macOS utun VPNs, so require a tailscale* interface or fd7a:115c:a1e0::/48 on the same interface.
    const allowV4 = TAILSCALE_IFACE.test(name) || active.some((e) => isTailscaleIpv6(e.address))
    for (const entry of active) {
      const addr = normalizeIp(entry.address)
      if (isTailscaleIpv6(addr)) v6.add(addr)
      else if (allowV4 && isTailscaleIpv4(addr)) v4.add(addr)
    }
  }
  const ipv4 = [...v4].sort(), ipv6 = [...v6].sort()
  return { ipv4, ipv6, all: [...ipv4, ...ipv6] }
}

export function findTailscaleCli(options: { readonly env?: Record<string, string | undefined>; readonly exists?: (path: string) => boolean; readonly which?: (name: string) => string | null } = {}): string | undefined {
  const env = options.env ?? process.env, exists = options.exists ?? existsSync, lookup = options.which ?? which, override = trimString(env.COMET_TAILSCALE)
  if (override) return override.includes("/") ? (exists(override) ? override : undefined) : (lookup(override) ?? undefined)
  return CLI_CANDIDATES.find(exists) ?? lookup("tailscale") ?? undefined
}

const stripDot = (value: unknown) => (typeof value === "string" ? trimString(value)?.replace(/\.+$/, "") || undefined : undefined)

export function createTailscaleProvider(deps: { readonly exec?: ExecRunner; readonly findCli?: () => string | undefined; readonly interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]> } = {}): TailscaleProvider {
  const exec = deps.exec ?? execOutput, findCli = deps.findCli ?? findTailscaleCli, readIfaces = deps.interfaces ?? networkInterfaces
  const execJson = async (args: string[], timeout: number) => {
    const cli = findCli()
    if (!cli) return undefined
    try {
      // The binary in Tailscale.app is the app and the CLI. A core that launchd or the app started has none of the shell's variables, so without this one the binary takes itself for the app and never answers.
      const res = await exec([cli, ...args], { timeout, env: { TAILSCALE_BE_CLI: "1" } })
      const parsed = res.code === 0 && !res.timedOut ? parseJson(res.stdout) : undefined
      return isRecord(parsed) ? parsed : undefined
    } catch { return undefined }
  }
  return {
    async status(): Promise<TailscaleStatus> {
      const local = discoverTailscaleIps(readIfaces())
      if (!findCli()) return local.all.length > 0 ? { available: true, ips: local.all } : { available: false, ips: [], error: "Tailscale is not installed or not running on this Mac." }
      const parsed = await execJson(["status", "--json"], 2_000)
      if (!parsed) return local.all.length > 0 ? { available: true, ips: local.all } : { available: false, ips: [], error: "Could not read Tailscale status. Make sure Tailscale is running." }
      const backend = trimString(parsed.BackendState), self = isRecord(parsed.Self) ? parsed.Self : undefined
      // Tailscale may name the Mac even when the tailnet's DNS is off. No device can look the name up then, and the iPhone app tries it before the IP.
      const dnsName = isRecord(parsed.CurrentTailnet) && parsed.CurrentTailnet.MagicDNSEnabled === false ? undefined : stripDot(self?.DNSName)
      const rawIps = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.filter((v): v is string => typeof v === "string").map(normalizeIp) : []
      const ips = uniqueSortedIps(rawIps)
      if (backend && backend !== "Running") return { available: false, ...(dnsName ? { dnsName } : {}), ips: [], error: `Tailscale is ${backend.toLowerCase()}. Start Tailscale to allow other devices.` }
      return ips.length > 0 ? { available: true, ...(dnsName ? { dnsName } : {}), ips } : { available: false, ...(dnsName ? { dnsName } : {}), ips: [], error: "Tailscale has no active tailnet IP on this Mac." }
    },
    async whois(address: string): Promise<TailscalePeer | undefined> {
      const normalized = normalizeIp(address)
      if (!isTailscaleIp(normalized)) return undefined
      const parsed = await execJson(["whois", "--json", normalized], 1_500)
      if (!parsed) return undefined
      const nodeObj = isRecord(parsed.Node) ? parsed.Node : undefined, userObj = isRecord(parsed.UserProfile) ? parsed.UserProfile : undefined
      const node = stripDot(nodeObj?.ComputedName ?? nodeObj?.Name), user = trimString(userObj?.LoginName) ?? trimString(userObj?.DisplayName)
      const userId = typeof userObj?.ID === "number" ? userObj.ID : undefined
      return node || user || userId !== undefined ? { ...(node ? { node } : {}), ...(user ? { user } : {}), ...(userId !== undefined ? { userId } : {}) } : undefined
    },
  }
}

function uniqueSortedIps(raw: readonly string[]): string[] {
  const v4 = new Set<string>(), v6 = new Set<string>()
  for (const ip of raw) { if (isTailscaleIpv4(ip)) v4.add(ip); else if (isTailscaleIpv6(ip)) v6.add(ip) }
  return [...[...v4].sort(), ...[...v6].sort()]
}
