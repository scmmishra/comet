import {
  REMOTE_CLOSE_AUTH_TIMEOUT, REMOTE_CLOSE_PAIR_TIMEOUT, REMOTE_CLOSE_RATE_LIMITED, REMOTE_CLOSE_REJECTED,
  buildPairingUri, decodePublicKeyBytes, deriveConfirmCode, verifyAuthSignature, verifyPairSignature,
  type DevicesState, type PairingWindow, type PendingPairRequest, type RemoteClientMessage, type RemoteServerMessage, type TailscaleStatus,
} from "@comet/protocol"
import type { Server, ServerWebSocket } from "bun"
import { randomUUID } from "node:crypto"
import { computerName } from "../computer-name"
import { parseJson } from "../data-files"
import { isRecord, trimString } from "../text"
import { codesEqual, defaultRemotePort, DeviceStore, generateChallengeNonce, generatePairingCode, sanitizeDeviceName } from "./auth"
import { encodeQr } from "./qr"
import { createTailscaleProvider, discoverTailscaleIps, normalizeIp, type TailscaleProvider } from "./tailscale"

const MAX_PREAUTH_BYTES = 16_384, MAX_PREAUTH_PER_IP = 4, MAX_PREAUTH_TOTAL = 16, RATE_WINDOW_MS = 60_000, RATE_MAX_FAILURES = 5

export interface RemoteSocketData { readonly remoteAddress: string }
interface SessionState {
  phase: "awaiting" | "pending-pair" | "attached"
  readonly nonce: string; readonly remoteAddress: string; deviceId?: string
  authTimer?: ReturnType<typeof setTimeout>; lastBuffered?: number; stalledSince?: number
}
interface ActivePending { readonly ws: ServerWebSocket<RemoteSocketData>; readonly publicKey: string; readonly timer: ReturnType<typeof setTimeout>; info: PendingPairRequest }
interface ActivePairing { readonly info: Omit<PairingWindow, "pending">; readonly timer: ReturnType<typeof setTimeout>; pending?: ActivePending }

export interface RemoteBridgeOptions {
  readonly store: DeviceStore; readonly port?: number; readonly bindAddresses?: readonly string[]; readonly tailscale?: TailscaleProvider
  readonly hostname?: string; readonly backpressureLimit?: number; readonly stallThresholdBytes?: number; readonly stallTimeoutMs?: number
  readonly stallCheckMs?: number; readonly authTimeoutMs?: number; readonly pairWindowMs?: number; readonly pairApprovalTimeoutMs?: number
  readonly watchIntervalMs?: number; readonly now?: () => number
  readonly onAuthenticated: (socket: ServerWebSocket<RemoteSocketData>, deviceId: string) => void
  readonly onMessage: (socket: ServerWebSocket<RemoteSocketData>, raw: string | Uint8Array) => void
  readonly onClose: (socket: ServerWebSocket<RemoteSocketData>) => void
  readonly onStateChanged?: (state: DevicesState) => void
}

const unrefTimer = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t }
const unrefInterval = (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref?.(); return t }
const sendServer = (ws: ServerWebSocket<RemoteSocketData>, message: RemoteServerMessage) => { try { ws.send(JSON.stringify(message)) } catch {} }

export class RemoteBridge {
  private readonly cfg
  private readonly listeners = new Map<string, Server<RemoteSocketData>>()
  private readonly sessions = new Map<ServerWebSocket<RemoteSocketData>, SessionState>()
  private readonly failures = new Map<string, number[]>()

  private active: boolean
  private boundPort: number | undefined
  private tailscaleStatus: TailscaleStatus = { available: false, ips: [] }
  private bindError: string | undefined
  private saveError: string | undefined
  private desiredAddresses: readonly string[] = []
  private pairing: ActivePairing | undefined
  private watchTimer: ReturnType<typeof setTimeout> | undefined
  private stallTimer: ReturnType<typeof setInterval> | undefined
  private lastInterfaceKey: string | undefined
  private nextRetryAt = 0
  private retryBackoffMs: number
  private refreshing: Promise<void> | undefined
  private stopped = false

  constructor(options: RemoteBridgeOptions) {
    this.cfg = {
      store: options.store, port: options.port ?? defaultRemotePort(), fixedAddresses: options.bindAddresses,
      tailscale: options.tailscale ?? createTailscaleProvider(), hostLabel: options.hostname ?? computerName(),
      backpressureLimit: options.backpressureLimit ?? 32 * 1024 * 1024, stallThresholdBytes: options.stallThresholdBytes ?? 2 * 1024 * 1024,
      stallTimeoutMs: options.stallTimeoutMs ?? 15_000, stallCheckMs: options.stallCheckMs ?? 2_000, authTimeoutMs: options.authTimeoutMs ?? 10_000,
      pairWindowMs: options.pairWindowMs ?? 120_000, pairApprovalMs: options.pairApprovalTimeoutMs ?? 60_000,
      watchIntervalMs: options.watchIntervalMs ?? 5_000, steadyWatchMs: options.watchIntervalMs ?? 30_000, now: options.now ?? Date.now,
      onAuthenticated: options.onAuthenticated, onMessage: options.onMessage, onClose: options.onClose, onStateChanged: options.onStateChanged,
    }
    this.active = options.store.enabled
    this.retryBackoffMs = this.cfg.watchIntervalMs
  }

  start(): void {
    if (this.stopped) return
    this.active = this.cfg.store.enabled
    this.reconcile()
    if (this.active && !this.cfg.fixedAddresses) void this.refresh()
  }

  stop(skipClose = false): void {
    if (this.stopped) return
    this.stopped = true
    this.reconcile(1001, "Core stopped.", skipClose)
  }

  listeningPort(): number | undefined { return this.boundPort }

  state(): DevicesState {
    const addresses = [...this.listeners.keys()].sort()
    const error = this.saveError ?? this.cfg.store.loadError ?? this.bindError ?? (this.active && !this.tailscaleStatus.available ? this.tailscaleStatus.error : undefined)
    const pairing = this.pairing && { ...this.pairing.info, ...(this.pairing.pending ? { pending: { ...this.pairing.pending.info } } : {}) }
    return {
      enabled: this.active, stayAwakePluggedIn: this.cfg.store.stayAwakePluggedIn,
      listening: addresses.length > 0, port: this.boundPort ?? this.cfg.port, addresses, tailscale: this.tailscaleStatus,
      // Name each field. A stored device also holds its push token and key, which no client may get.
      devices: this.cfg.store.list().map((d) => ({
        id: d.id, name: d.name, addedAt: d.addedAt,
        ...(d.tailscaleNode ? { tailscaleNode: d.tailscaleNode } : {}),
        ...(d.tailscaleUser ? { tailscaleUser: d.tailscaleUser } : {}),
        ...(d.lastSeenAt !== undefined ? { lastSeenAt: d.lastSeenAt } : {}),
        connected: [...this.sessions.values()].some((s) => s.phase === "attached" && s.deviceId === d.id),
      })),
      ...(pairing ? { pairing } : {}),
      ...(error ? { error } : {}),
    }
  }

  async refresh(): Promise<DevicesState> {
    if (this.stopped) return this.state()
    await (this.refreshing ??= this.doRefresh().finally(() => { this.refreshing = undefined }))
    return this.state()
  }

  setEnabled(enabled: boolean): DevicesState {
    if (this.stopped) return this.state()
    if (!enabled) {
      this.active = false
      this.reconcile(REMOTE_CLOSE_REJECTED, "Remote access was turned off on this Mac.")
      try {
        this.cfg.store.setEnabled(false)
        this.saveError = undefined
      } catch (error) {
        this.saveError = `Could not save remote access setting (${error instanceof Error ? error.message : String(error)}).`
        throw error
      } finally { this.emitState() }
      return this.state()
    }
    this.cfg.store.setEnabled(true)
    this.saveError = undefined
    this.active = true
    this.nextRetryAt = 0; this.retryBackoffMs = this.cfg.watchIntervalMs
    this.reconcile()
    if (!this.cfg.fixedAddresses) void this.refresh()
    return this.emitState()
  }

  setStayAwakePluggedIn(on: boolean): DevicesState {
    this.cfg.store.setStayAwakePluggedIn(on)
    return this.emitState()
  }

  startPairing(): DevicesState {
    if (!this.active) throw new Error("Turn on Allow my other devices before adding a device.")
    if (this.listeners.size === 0) throw new Error(this.bindError ?? this.tailscaleStatus.error ?? "No Tailscale address is listening yet.")
    this.clearPairing("A new pairing code was opened.")
    const code = generatePairingCode(), port = this.boundPort ?? this.cfg.port
    const host = this.tailscaleStatus.dnsName, ip = this.listeners.keys().next().value ?? this.tailscaleStatus.ips[0]
    const uri = buildPairingUri({ ...(host ? { host } : {}), ...(ip ? { ip } : {}), port, code })
    const expiresAt = this.cfg.now() + this.cfg.pairWindowMs
    const timer = unrefTimer(() => { if (this.pairing?.info.code === code) { this.clearPairing("Pairing window expired."); this.emitState() } }, this.cfg.pairWindowMs)
    this.pairing = { info: { code, uri, qr: encodeQr(uri), expiresAt }, timer }
    return this.emitState()
  }

  cancelPairing(): DevicesState {
    this.clearPairing("Pairing was cancelled on the Mac.")
    return this.emitState()
  }

  approvePairing(id: string, customName?: string): DevicesState {
    const pending = this.pairing?.pending
    if (!pending || pending.info.id !== id) throw new Error("That pairing request is no longer waiting.")
    const session = this.sessions.get(pending.ws)
    if (session?.phase !== "pending-pair") throw new Error("That device disconnected before approval.")
    const device = this.cfg.store.addDevice({
      name: customName?.trim() ? sanitizeDeviceName(customName) : pending.info.name,
      publicKey: pending.publicKey,
      ...(pending.info.tailscaleNode ? { tailscaleNode: pending.info.tailscaleNode } : {}),
      ...(pending.info.tailscaleUser ? { tailscaleUser: pending.info.tailscaleUser } : {}),
      now: this.cfg.now(),
    })
    clearTimeout(pending.timer)
    if (this.pairing) { clearTimeout(this.pairing.timer); this.pairing = undefined }
    this.attachSocket(pending.ws, session, device.id, device.name)
    return this.emitState()
  }

  declinePairing(id: string): DevicesState {
    const pending = this.pairing?.pending
    if (!pending || pending.info.id !== id) throw new Error("That pairing request is no longer waiting.")
    this.dropSession(pending.ws, { code: REMOTE_CLOSE_REJECTED, reason: "Pairing was declined on the Mac.", reject: true })
    return this.state()
  }

  renameDevice(id: string, name: string): DevicesState {
    if (!this.cfg.store.renameDevice(id, name)) throw new Error("Device not found.")
    return this.emitState()
  }

  removeDevice(id: string): DevicesState {
    if (!this.cfg.store.find(id)) throw new Error("Device not found.")
    for (const [ws, session] of [...this.sessions]) {
      if (session.phase === "attached" && session.deviceId === id) {
        this.dropSession(ws, { code: REMOTE_CLOSE_REJECTED, reason: "Device access was removed on the Mac.", reject: true, touch: false })
      }
    }
    try { this.cfg.store.removeDevice(id) } finally { this.emitState() }
    return this.state()
  }

  private reconcile(closeCode = REMOTE_CLOSE_REJECTED, closeReason = "Remote access was turned off on this Mac.", skipAttachedClose = false): boolean {
    if (!this.active || this.stopped) {
      const had = this.listeners.size > 0 || this.sessions.size > 0 || Boolean(this.watchTimer || this.stallTimer || this.pairing || this.bindError)
      if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = undefined }
      if (this.stallTimer) { clearInterval(this.stallTimer); this.stallTimer = undefined }
      this.lastInterfaceKey = undefined
      this.clearPairing(closeReason)
      for (const ws of [...this.sessions.keys()]) this.dropSession(ws, { code: closeCode, reason: closeReason, skipCloseIfAttached: skipAttachedClose })
      for (const server of this.listeners.values()) server.stop(true)
      this.listeners.clear()
      this.desiredAddresses = []; this.boundPort = this.bindError = undefined
      return had
    }
    if (this.cfg.fixedAddresses) {
      this.tailscaleStatus = { available: this.cfg.fixedAddresses.length > 0, ips: [...this.cfg.fixedAddresses] }
      return this.reconcileAddresses(this.cfg.fixedAddresses)
    }
    this.lastInterfaceKey ??= discoverTailscaleIps().all.join(",")
    const changed = this.reconcileAddresses(this.tailscaleStatus.available ? this.tailscaleStatus.ips : [])
    if (this.listeners.size > 0 && this.listeners.size >= this.desiredAddresses.length) {
      this.nextRetryAt = 0; this.retryBackoffMs = this.cfg.watchIntervalMs
    }
    if (!this.watchTimer) this.scheduleWatch(this.needsRetry() ? this.cfg.watchIntervalMs : this.cfg.steadyWatchMs)
    return changed
  }

  private needsRetry(): boolean {
    return this.listeners.size < this.desiredAddresses.length || (this.listeners.size === 0 && !this.tailscaleStatus.available && (this.lastInterfaceKey ?? "") !== "")
  }

  private syncStallTimer(): void {
    const hasAttached = this.active && !this.stopped && [...this.sessions.values()].some((s) => s.phase === "attached")
    if (hasAttached && !this.stallTimer) this.stallTimer = unrefInterval(() => this.checkStalledSockets(), this.cfg.stallCheckMs)
    else if (!hasAttached && this.stallTimer) { clearInterval(this.stallTimer); this.stallTimer = undefined }
  }

  private scheduleWatch(delayMs = this.cfg.steadyWatchMs): void {
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = unrefTimer(() => this.watchTick(), delayMs)
  }

  private watchTick(): void {
    this.watchTimer = undefined
    if (!this.active || this.stopped) return
    const key = discoverTailscaleIps().all.join(",")
    if (key !== this.lastInterfaceKey) {
      this.lastInterfaceKey = key; this.nextRetryAt = 0; this.retryBackoffMs = this.cfg.watchIntervalMs
      void this.refresh()
      this.scheduleWatch(this.cfg.watchIntervalMs)
      return
    }
    if ((this.listeners.size > 0 && this.listeners.size >= this.desiredAddresses.length) || (this.listeners.size === 0 && key === "")) {
      this.scheduleWatch(this.cfg.steadyWatchMs)
      return
    }
    const now = this.cfg.now()
    if (now >= this.nextRetryAt) {
      this.nextRetryAt = now + this.retryBackoffMs
      this.retryBackoffMs = Math.min(this.retryBackoffMs * 2, 60_000)
      // If Tailscale is already marked available, retry binding any missing addresses in-process without spawning the CLI.
      if (this.tailscaleStatus.available && this.tailscaleStatus.ips.length > 0) {
        if (this.reconcile()) this.emitState()
        if (this.listeners.size > 0 && this.listeners.size >= this.desiredAddresses.length) {
          this.nextRetryAt = 0; this.retryBackoffMs = this.cfg.watchIntervalMs
          this.scheduleWatch(this.cfg.steadyWatchMs)
          return
        }
      } else {
        void this.refresh()
      }
    }
    this.scheduleWatch(Math.min(this.cfg.steadyWatchMs, Math.max(1, this.nextRetryAt - this.cfg.now())))
  }

  private async doRefresh(): Promise<void> {
    if (this.cfg.fixedAddresses) {
      this.reconcile()
      this.emitState()
      return
    }
    const prevKey = JSON.stringify(this.tailscaleStatus)
    this.tailscaleStatus = await this.cfg.tailscale.status()
    if (this.stopped) return
    const changed = this.reconcile()
    if (this.active) {
      if (this.listeners.size > 0 && this.listeners.size >= this.desiredAddresses.length) {
        this.nextRetryAt = 0; this.retryBackoffMs = this.cfg.watchIntervalMs
        this.scheduleWatch(this.cfg.steadyWatchMs)
      } else if (this.needsRetry()) {
        const wait = this.nextRetryAt > 0 ? Math.min(this.cfg.steadyWatchMs, Math.max(1, this.nextRetryAt - this.cfg.now())) : this.cfg.watchIntervalMs
        this.scheduleWatch(wait)
      }
    }
    if (changed || JSON.stringify(this.tailscaleStatus) !== prevKey) this.emitState()
  }

  private reconcileAddresses(desiredList: readonly string[]): boolean {
    const desired = new Set(desiredList)
    this.desiredAddresses = [...desired]
    const prevBindError = this.bindError
    let changed = false
    for (const [addr, server] of [...this.listeners]) {
      if (!desired.has(addr)) { server.stop(true); this.listeners.delete(addr); changed = true }
    }
    if (this.listeners.size === 0) this.boundPort = undefined
    const errors: string[] = []
    for (const addr of desired) {
      if (this.listeners.has(addr)) continue
      try {
        const server = Bun.serve<RemoteSocketData>({
          hostname: addr,
          port: this.boundPort ?? this.cfg.port,
          fetch: (request, srv) => srv.upgrade(request, { data: { remoteAddress: normalizeIp(srv.requestIP(request)?.address ?? "") } }) ? undefined : new Response("Expected a WebSocket", { status: 426 }),
          websocket: {
            maxPayloadLength: 24 * 1024 * 1024,
            // Drop clients by lack of drain progress (checkStalledSockets) rather than a hard burst cutoff on large histories.
            backpressureLimit: this.cfg.backpressureLimit,
            closeOnBackpressureLimit: true,
            open: (ws) => this.handleOpen(ws),
            message: (ws, raw) => this.handleMessage(ws, raw),
            close: (ws) => { const s = this.sessions.get(ws); if (s) this.dropSession(ws, { emit: s.phase === "attached" }) },
          },
        })
        this.listeners.set(addr, server)
        if (this.boundPort === undefined && server.port) this.boundPort = server.port
        changed = true
      } catch (error) {
        errors.push(`${addr}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.bindError = errors.length === 0 ? undefined : `Could not listen on ${this.listeners.size === 0 ? "Tailscale address" : "all Tailscale addresses"} (${errors.join("; ")}).`
    return changed || prevBindError !== this.bindError
  }

  private handleOpen(ws: ServerWebSocket<RemoteSocketData>): void {
    const remoteAddress = ws.data?.remoteAddress ?? ""
    if (this.isRateLimited(remoteAddress) || this.tooManyPreauth(remoteAddress)) {
      sendServer(ws, { type: "remote.rejected", reason: "Too many authentication attempts. Try again later." })
      try { ws.close(REMOTE_CLOSE_RATE_LIMITED, "Rate limited") } catch {}
      return
    }
    const authTimer = unrefTimer(() => {
      if (this.sessions.get(ws)?.phase === "awaiting") this.dropSession(ws, { code: REMOTE_CLOSE_AUTH_TIMEOUT, reason: "Authentication timed out.", reject: true })
    }, this.cfg.authTimeoutMs)
    const nonce = generateChallengeNonce()
    this.sessions.set(ws, { phase: "awaiting", nonce, remoteAddress, authTimer })
    sendServer(ws, { type: "remote.challenge", nonce, serverId: this.cfg.store.serverId, hostname: this.cfg.hostLabel })
  }

  private handleMessage(ws: ServerWebSocket<RemoteSocketData>, raw: string | Uint8Array): void {
    const session = this.sessions.get(ws)
    if (!session) return
    if (session.phase === "attached") return this.cfg.onMessage(ws, raw)
    const fail = (reason: string, count = true) => {
      if (count) this.recordFailure(session.remoteAddress)
      this.dropSession(ws, { code: REMOTE_CLOSE_REJECTED, reason, reject: true })
    }
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_PREAUTH_BYTES) return fail("Invalid authentication message.")
    if (session.phase !== "awaiting") return fail("Waiting for approval on the Mac.", false)
    const parsed = parseRemoteClientMessage(raw)
    if (!parsed) return fail("Invalid authentication message.")
    if (parsed.type === "remote.auth") return this.handleAuth(ws, session, parsed, fail)
    this.handlePair(ws, session, parsed, fail)
  }

  private handleAuth(ws: ServerWebSocket<RemoteSocketData>, session: SessionState, msg: Extract<RemoteClientMessage, { type: "remote.auth" }>, fail: (reason: string, count?: boolean) => void): void {
    const device = this.cfg.store.find(msg.deviceId)
    if (!device || device.publicKey !== msg.publicKey || !verifyAuthSignature(device.publicKey, this.cfg.store.serverId, session.nonce, msg.signature)) {
      return fail("Device is not approved.")
    }
    try { this.cfg.store.touchDevice(device.id, { now: this.cfg.now() }) } catch {}
    this.attachSocket(ws, session, device.id, device.name)
    this.emitState()
    void this.cfg.tailscale.whois(session.remoteAddress).then((peer) => {
      if (!peer || this.stopped || !this.cfg.store.find(device.id)) return
      try {
        this.cfg.store.touchDevice(device.id, {
          ...(peer.node ? { tailscaleNode: peer.node } : {}),
          ...(peer.user ? { tailscaleUser: peer.user } : {}),
          now: this.cfg.now(),
        })
      } catch {}
      this.emitState()
    })
  }

  private handlePair(ws: ServerWebSocket<RemoteSocketData>, session: SessionState, msg: Extract<RemoteClientMessage, { type: "remote.pair" }>, fail: (reason: string, count?: boolean) => void): void {
    const window = this.pairing
    if (!window || this.cfg.now() >= window.info.expiresAt || !codesEqual(msg.pairingCode, window.info.code)) return fail("Pairing rejected.")
    if (window.pending) return fail("Another pairing request is waiting on the Mac.", false)
    if (!decodePublicKeyBytes(msg.publicKey) || !verifyPairSignature(msg.publicKey, this.cfg.store.serverId, session.nonce, msg.pairingCode, msg.signature)) return fail("Pairing rejected.")
    if (this.cfg.store.findByPublicKey(msg.publicKey)) return fail("This device key is already registered.", false)
    if (session.authTimer) { clearTimeout(session.authTimer); session.authTimer = undefined }
    session.phase = "pending-pair"
    const id = randomUUID()
    const confirmCode = deriveConfirmCode(this.cfg.store.serverId, session.nonce, msg.pairingCode, msg.publicKey)
    const expiresAt = Math.min(window.info.expiresAt, this.cfg.now() + this.cfg.pairApprovalMs)
    const timer = unrefTimer(() => {
      if (this.pairing?.pending?.info.id === id) this.dropSession(ws, { code: REMOTE_CLOSE_PAIR_TIMEOUT, reason: "Pairing approval timed out.", reject: true })
    }, Math.max(1, expiresAt - this.cfg.now()))
    window.pending = { ws, publicKey: msg.publicKey, timer, info: { id, name: sanitizeDeviceName(msg.name), confirmCode, remoteAddress: session.remoteAddress, expiresAt } }
    sendServer(ws, { type: "remote.pair.pending", confirmCode, expiresAt })
    this.emitState()
    void this.cfg.tailscale.whois(session.remoteAddress).then((peer) => {
      const pending = this.pairing?.pending
      if (!peer || this.stopped || pending?.info.id !== id) return
      pending.info = { ...pending.info, ...(peer.node ? { tailscaleNode: peer.node } : {}), ...(peer.user ? { tailscaleUser: peer.user } : {}) }
      this.emitState()
    })
  }

  private attachSocket(ws: ServerWebSocket<RemoteSocketData>, session: SessionState, deviceId: string, deviceName: string): void {
    if (session.authTimer) { clearTimeout(session.authTimer); session.authTimer = undefined }
    session.phase = "attached"; session.deviceId = deviceId
    this.syncStallTimer()
    sendServer(ws, { type: "remote.ready", deviceId, deviceName })
    this.cfg.onAuthenticated(ws, deviceId)
  }

  private clearPairing(reason: string): void {
    const current = this.pairing
    if (!current) return
    clearTimeout(current.timer)
    this.pairing = undefined
    if (current.pending) {
      clearTimeout(current.pending.timer)
      this.dropSession(current.pending.ws, { code: REMOTE_CLOSE_REJECTED, reason, reject: true })
    }
  }

  private dropSession(
    ws: ServerWebSocket<RemoteSocketData>,
    opts: { code?: number; reason?: string; reject?: boolean; terminate?: boolean; skipCloseIfAttached?: boolean; touch?: boolean; emit?: boolean } = {},
  ): void {
    const session = this.sessions.get(ws), wasAttached = session?.phase === "attached", deviceId = session?.deviceId
    if (session?.authTimer) clearTimeout(session.authTimer)
    this.sessions.delete(ws)
    let clearedPending = false
    if (this.pairing?.pending?.ws === ws) { clearTimeout(this.pairing.pending.timer); this.pairing.pending = undefined; clearedPending = true }
    if (wasAttached) {
      this.syncStallTimer()
      if (deviceId && opts.touch !== false && ![...this.sessions.values()].some((s) => s.phase === "attached" && s.deviceId === deviceId)) {
        try { this.cfg.store.touchDevice(deviceId, { now: this.cfg.now() }) } catch {}
      }
      this.cfg.onClose(ws)
    }
    if (opts.reject && opts.reason) sendServer(ws, { type: "remote.rejected", reason: opts.reason })
    if (opts.terminate) { try { ws.terminate() } catch {} }
    else if (opts.code !== undefined && !(opts.skipCloseIfAttached && wasAttached)) { try { ws.close(opts.code, opts.reason ?? "") } catch {} }
    if ((opts.emit || clearedPending) && !this.stopped) this.emitState()
  }

  // Close a remote client if its send buffer stays above stallThresholdBytes without draining for stallTimeoutMs.
  private checkStalledSockets(): void {
    const now = this.cfg.now()
    for (const [ws, session] of [...this.sessions]) {
      if (session.phase !== "attached") continue
      const buffered = ws.getBufferedAmount()
      if (buffered <= this.cfg.stallThresholdBytes) session.lastBuffered = session.stalledSince = undefined
      else if (session.lastBuffered === undefined || buffered < session.lastBuffered) { session.lastBuffered = buffered; session.stalledSince = now }
      else {
        session.lastBuffered = buffered
        if (session.stalledSince !== undefined && now - session.stalledSince >= this.cfg.stallTimeoutMs) this.dropSession(ws, { terminate: true, emit: true })
      }
    }
  }

  private tooManyPreauth(ip: string): boolean {
    const preauth = [...this.sessions.values()].filter((s) => s.phase !== "attached")
    return preauth.length >= MAX_PREAUTH_TOTAL || (ip !== "" && preauth.filter((s) => s.remoteAddress === ip).length >= MAX_PREAUTH_PER_IP)
  }

  private isRateLimited(ip: string): boolean {
    if (!ip) return false
    const now = this.cfg.now(), recent = (this.failures.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS)
    if (recent.length === 0) this.failures.delete(ip)
    else this.failures.set(ip, recent)
    return recent.length >= RATE_MAX_FAILURES
  }

  private recordFailure(ip: string): void {
    if (!ip) return
    const now = this.cfg.now(), recent = (this.failures.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS)
    if (this.failures.size > 256) this.failures.clear()
    this.failures.set(ip, [...recent, now])
  }

  private emitState(): DevicesState {
    const snapshot = this.state()
    this.cfg.onStateChanged?.(snapshot)
    return snapshot
  }
}

function parseRemoteClientMessage(raw: string): RemoteClientMessage | undefined {
  const p = parseJson(raw)
  if (!isRecord(p) || typeof p.type !== "string") return undefined
  const publicKey = trimString(p.publicKey), signature = trimString(p.signature)
  if (!publicKey || !signature) return undefined
  if (p.type === "remote.auth") { const deviceId = trimString(p.deviceId); return deviceId ? { type: "remote.auth", deviceId, publicKey, signature } : undefined }
  if (p.type === "remote.pair") { const pairingCode = trimString(p.pairingCode), name = trimString(p.name); return pairingCode && name ? { type: "remote.pair", pairingCode, name, publicKey, signature } : undefined }
  return undefined
}
