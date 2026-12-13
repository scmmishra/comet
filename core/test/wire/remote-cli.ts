import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import { connectRemote, formatRemoteWsUrl, pairRemote, parsePairingUri, RemoteConnectError, type RemoteKeypair } from "./remote-client"

interface SavedCredentials { readonly urls: readonly string[]; readonly deviceId: string; readonly deviceName: string; readonly keypair: RemoteKeypair }
const CLOSE_REASONS: Record<number, string> = {
  1001: "Mac Comet core is restarting or shutting down (1001).", 4002: "Mac intentionally stopped Comet core (4002).",
  4003: "Device approval was rejected or removed on the Mac (4003).", 4008: "Rate-limited by the bridge (4008).",
}
const flag = (args: readonly string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

async function tryUrls<T>(urls: readonly string[], attempt: (url: string) => Promise<T>): Promise<T> {
  let lastError: unknown
  for (const url of urls) {
    try { return await attempt(url) } catch (error) {
      // Only fall back from host to IP if the socket itself failed to connect; never retry rejections or declines.
      if (!(error instanceof RemoteConnectError)) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not reach any bridge URL.")
}

async function main() {
  const [command, ...rest] = process.argv.slice(2), keyfile = flag(rest, "--keyfile") ?? join(homedir(), ".comet", "remote-test-client.json")
  if (command === "pair") {
    const uri = rest.find((a) => !a.startsWith("--"))
    if (!uri) throw new Error("Usage: bun core/test/wire/remote-cli.ts pair <comet://pair?...> [--name <name>] [--keyfile <path>]")
    const p = parsePairingUri(uri), urls = [p.host && formatRemoteWsUrl(p.host, p.port), p.ip && formatRemoteWsUrl(p.ip, p.port)].filter((u): u is string => Boolean(u))
    const paired = await tryUrls(urls, (url) => pairRemote(url, { pairingCode: p.code, name: flag(rest, "--name") ?? hostname(), onPending: ({ confirmCode }) => console.log(`Confirmation code: ${confirmCode} — approve on the Mac if the codes match.`) }))
    mkdirSync(dirname(keyfile), { recursive: true, mode: 0o700 })
    writeFileSync(keyfile, JSON.stringify({ urls, deviceId: paired.deviceId, deviceName: paired.deviceName, keypair: paired.keypair }, null, 2))
    chmodSync(keyfile, 0o600)
    console.log(`Paired as ${paired.deviceName} (${paired.deviceId}). Saved credentials to ${keyfile}.`)
    paired.client.close()
  } else if (command === "run") {
    const creds = JSON.parse(readFileSync(keyfile, "utf8")) as SavedCredentials, urlOverride = flag(rest, "--url")
    const client = await tryUrls(urlOverride ? [urlOverride] : creds.urls, (url) => connectRemote(url, { deviceId: creds.deviceId, keypair: creds.keypair }))
    try {
      await client.greeted(5_000)
      console.log(`Connected as ${creds.deviceName}; open tabs: ${client.tabs.length}`)
      const promptText = flag(rest, "--prompt")
      if (promptText) {
        const targetTab = client.tabs[0]?.id
        if (!targetTab) throw new Error("No open tab on the Mac core to send --prompt to.")
        const texts = await client.runTurn(targetTab, promptText, 60_000)
        if (client.closed) throw new Error((client.closeCode !== undefined ? CLOSE_REASONS[client.closeCode] : undefined) ?? `Connection closed (code ${client.closeCode ?? "unknown"}).`)
        console.log(texts.map((t) => t.text).join("\n\n") || "(done)")
      }
    } finally { client.close() }
  } else {
    console.error("Usage:\n  bun core/test/wire/remote-cli.ts pair <uri> [--name <name>] [--keyfile <path>]\n  bun core/test/wire/remote-cli.ts run [--url <ws://host:port>] [--keyfile <path>] [--prompt <text>]")
    process.exit(1)
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1) })
