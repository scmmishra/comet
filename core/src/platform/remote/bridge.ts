import {
  REMOTE_CLOSE_AUTH_TIMEOUT,
  REMOTE_CLOSE_PAIR_TIMEOUT,
  REMOTE_CLOSE_RATE_LIMITED,
  REMOTE_CLOSE_REJECTED,
  type DevicesState,
  type QrMatrix,
  type RemoteClientMessage,
  type RemoteServerMessage,
  type TailscaleStatus,
} from "@comet/protocol"
import type { Server, ServerWebSocket } from "bun"
import { randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { parseJson } from "../data-files"
import { isRecord, trimString } from "../text"
import {
  buildPairingUri,
  codesEqual,
  decodePublicKeyBytes,
  defaultRemotePort,
  deriveConfirmCode,
  DeviceStore,
  generateChallengeNonce,
  generatePairingCode,
  sanitizeDeviceName,
  verifyAuthSignature,
  verifyPairSignature,
} from "./auth"
import { encodeQr } from "./qr"
import { createTailscaleProvider, discoverTailscaleIps, normalizeIp, type TailscalePeer, type TailscaleProvider } from "./tailscale"

const DEFAULT_BACKPRESSURE_LIMIT = 32 * 1024 * 1024
const DEFAULT_MAX_PAYLOAD_BYTES = 24 * 1024 * 1024
const DEFAULT_STALL_THRESHOLD_BYTES = 2 * 1024 * 1024
const DEFAULT_STALL_TIMEOUT_MS = 15_000
const DEFAULT_STALL_CHECK_MS = 2_000
const DEFAULT_AUTH_TIMEOUT_MS = 10_000
const DEFAULT_PAIR_WINDOW_MS = 120_000
const DEFAULT_PAIR_APPROVAL_MS = 60_000
const DEFAULT_WATCH_INTERVAL_MS = 5_000
const MAX_RETRY_BACKOFF_MS = 60_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX_FAILURES = 5
const MAX_PREAUTH_BYTES = 16_384
const MAX_PREAUTH_PER_IP = 4
const MAX_PREAUTH_TOTAL = 16
const CLOSE_GOING_AWAY = 1001

export interface RemoteSocketData {
  readonly remoteAddress: string
}

interface SessionState {
  phase: "awaiting" | "pending-pair" | "attached" | "closed"
  readonly nonce: string
  readonly remoteAddress: string
  deviceId?: string
  authTimer?: ReturnType<typeof setTimeout>
  lastBuffered?: number
  stalledSince?: number
}

interface ActivePairingWindow {
  readonly code: string
  readonly uri: string
  readonly qr: QrMatrix
  readonly expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

interface ActivePendingPair {
  readonly id: string
  readonly ws: ServerWebSocket<RemoteSocketData>
  readonly name: string
  readonly publicKey: string
  readonly confirmCode: string
  readonly remoteAddress: string
  readonly expiresAt: number
  tailscaleNode?: string
  tailscaleUser?: string
  timer: ReturnType<typeof setTimeout>
}

export interface RemoteBridgeOptions {
  readonly store: DeviceStore
  readonly port?: number
  readonly bindAddresses?: readonly string[]
  readonly tailscale?: TailscaleProvider
  readonly hostname?: string
  readonly backpressureLimit?: number
  readonly stallThresholdBytes?: number
  readonly stallTimeoutMs?: number
  readonly stallCheckMs?: number
  readonly authTimeoutMs?: number
  readonly pairWindowMs?: number
  readonly pairApprovalTimeoutMs?: number
  readonly watchIntervalMs?: number
  readonly now?: () => number
  readonly onAuthenticated: (socket: ServerWebSocket<RemoteSocketData>, deviceId: string) => void
  readonly onMessage: (socket: ServerWebSocket<RemoteSocketData>, raw: string | Uint8Array) => void
  readonly onClose: (socket: ServerWebSocket<RemoteSocketData>) => void
  readonly onStateChanged?: (state: DevicesState) => void
}

const DEFAULT_TAILSCALE: TailscaleStatus = { available: false, ips: [] }

export class RemoteBridge {
  private readonly store: DeviceStore
  private readonly requestedPort: number
  private readonly fixedAddresses?: readonly string[]
  private readonly tailscale: TailscaleProvider
  private readonly hostLabel: string
  private readonly backpressureLimit: number
  private readonly stallThresholdBytes: number
  private readonly stallTimeoutMs: number
  private readonly stallCheckMs: number
  private readonly authTimeoutMs: number
  private readonly pairWindowMs: number
  private readonly pairApprovalTimeoutMs: number
  private readonly watchIntervalMs: number
  private readonly now: () => number
  private readonly listeners = new Map<string, Server<RemoteSocketData>>()
  private readonly sessions = new Map<ServerWebSocket<RemoteSocketData>, SessionState>()
  private readonly liveSockets = new Map<string, Set<ServerWebSocket<RemoteSocketData>>>()
  private readonly failures = new Map<string, number[]>()

  private boundPort: number | undefined
  private tailscaleStatus: TailscaleStatus = DEFAULT_TAILSCALE
  private bindError: string | undefined
  private desiredAddresses: readonly string[] = []
  private pairing: ActivePairingWindow | undefined
  private pendingPair: ActivePendingPair | undefined
  private watchTimer: ReturnType<typeof setInterval> | undefined
  private stallTimer: ReturnType<typeof setInterval> | undefined
  private lastInterfaceKey: string | undefined
  private nextRetryAt = 0
  private retryBackoffMs = DEFAULT_WATCH_INTERVAL_MS
  private refreshing: Promise<void> | undefined
  private stopped = false

  constructor(private readonly options: RemoteBridgeOptions) {
    this.store = options.store
    this.requestedPort = options.port ?? defaultRemotePort()
    this.fixedAddresses = options.bindAddresses
    this.tailscale = options.tailscale ?? createTailscaleProvider()
    this.hostLabel = options.hostname ?? hostname()
    this.backpressureLimit = options.backpressureLimit ?? DEFAULT_BACKPRESSURE_LIMIT
    this.stallThresholdBytes = options.stallThresholdBytes ?? DEFAULT_STALL_THRESHOLD_BYTES
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    this.stallCheckMs = options.stallCheckMs ?? DEFAULT_STALL_CHECK_MS
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
    this.pairWindowMs = options.pairWindowMs ?? DEFAULT_PAIR_WINDOW_MS
    this.pairApprovalTimeoutMs = options.pairApprovalTimeoutMs ?? DEFAULT_PAIR_APPROVAL_MS
    this.watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS
    this.now = options.now ?? Date.now
  }

  start(): void {
    if (this.stopped) return
    if (this.store.enabled) this.enableListeners()
  }

  stop(skipClose = false): void {
    if (this.stopped) return
    this.stopped = true
    this.teardownListeners(CLOSE_GOING_AWAY, "Core stopped.", skipClose)
  }

  listeningPort(): number | undefined {
    return this.boundPort ?? (this.listeners.size > 0 ? this.requestedPort : undefined)
  }

  state(): DevicesState {
    const port = this.boundPort ?? this.requestedPort
    const addresses = [...this.listeners.keys()].sort()
    const error = this.store.loadError ?? this.bindError ?? (this.store.enabled && !this.tailscaleStatus.available ? this.tailscaleStatus.error : undefined)
    return {
      enabled: this.store.enabled,
      stayAwakePluggedIn: this.store.stayAwakePluggedIn,
      listening: addresses.length > 0,
      port,
      addresses,
      tailscale: this.tailscaleStatus,
      devices: this.store.list().map((d) => ({ ...d, connected: (this.liveSockets.get(d.id)?.size ?? 0) > 0 })),
      ...(this.pairing
        ? {
            pairing: {
              code: this.pairing.code,
              uri: this.pairing.uri,
              qr: this.pairing.qr,
              expiresAt: this.pairing.expiresAt,
              ...(this.pendingPair
                ? {
                    pending: {
                      id: this.pendingPair.id,
                      name: this.pendingPair.name,
                      confirmCode: this.pendingPair.confirmCode,
                      ...(this.pendingPair.tailscaleNode ? { tailscaleNode: this.pendingPair.tailscaleNode } : {}),
                      ...(this.pendingPair.tailscaleUser ? { tailscaleUser: this.pendingPair.tailscaleUser } : {}),
                      remoteAddress: this.pendingPair.remoteAddress,
                      expiresAt: this.pendingPair.expiresAt,
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(error ? { error } : {}),
    }
  }

  async refresh(): Promise<DevicesState> {
    if (this.stopped) return this.state()
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => { this.refreshing = undefined })
    }
    await this.refreshing
    return this.state()
  }

  setEnabled(enabled: boolean): DevicesState {
    if (this.stopped) return this.state()
    if (!enabled) {
      this.teardownListeners(REMOTE_CLOSE_REJECTED, "Remote access was turned off on this Mac.")
      try { this.store.setEnabled(false) } finally { this.emitState() }
      return this.state()
    }
    this.store.setEnabled(true)
    this.enableListeners()
    return this.emitState()
  }

  setStayAwakePluggedIn(on: boolean): DevicesState {
    this.store.setStayAwakePluggedIn(on)
    return this.emitState()
  }

  startPairing(): DevicesState {
    if (!this.store.enabled) throw new Error("Turn on Allow my other devices before adding a device.")
    if (this.listeners.size === 0) {
      throw new Error(this.bindError ?? this.tailscaleStatus.error ?? "No Tailscale address is listening yet.")
    }
    this.clearPairing("A new pairing code was opened.")
    const code = generatePairingCode()
    const port = this.boundPort ?? this.requestedPort
    const host = this.tailscaleStatus.dnsName
    const ip = this.listeners.keys().next().value ?? this.tailscaleStatus.ips[0]
    const uri = buildPairingUri({ ...(host ? { host } : {}), ...(ip ? { ip } : {}), port, code })
    const qr = encodeQr(uri)
    const expiresAt = this.now() + this.pairWindowMs
    const timer = setTimeout(() => {
      if (this.pairing?.code !== code) return
      this.clearPairing("Pairing window expired.")
      this.emitState()
    }, this.pairWindowMs)
    timer.unref?.()
    this.pairing = { code, uri, qr, expiresAt, timer }
    return this.emitState()
  }

  cancelPairing(): DevicesState {
    this.clearPairing("Pairing was cancelled on the Mac.")
    return this.emitState()
  }

  approvePairing(id: string, customName?: string): DevicesState {
    const pending = this.pendingPair
    if (!pending || pending.id !== id) throw new Error("That pairing request is no longer waiting.")
    const session = this.sessions.get(pending.ws)
    if (!session || session.phase !== "pending-pair") throw new Error("That device disconnected before approval.")
    const name = customName?.trim() ? sanitizeDeviceName(customName) : pending.name
    const device = this.store.addDevice({
      name,
      publicKey: pending.publicKey,
      ...(pending.tailscaleNode ? { tailscaleNode: pending.tailscaleNode } : {}),
      ...(pending.tailscaleUser ? { tailscaleUser: pending.tailscaleUser } : {}),
      now: this.now(),
    })
    clearTimeout(pending.timer)
    this.pendingPair = undefined
    if (this.pairing) {
      clearTimeout(this.pairing.timer)
      this.pairing = undefined
    }
    this.attachSocket(pending.ws, session, device.id, device.name)
    return this.emitState()
  }

  declinePairing(id: string): DevicesState {
    const pending = this.pendingPair
    if (!pending || pending.id !== id) throw new Error("That pairing request is no longer waiting.")
    clearTimeout(pending.timer)
    this.pendingPair = undefined
    this.rejectSocket(pending.ws, REMOTE_CLOSE_REJECTED, "Pairing was declined on the Mac.")
    return this.emitState()
  }

  renameDevice(id: string, name: string): DevicesState {
    if (!this.store.renameDevice(id, name)) throw new Error("Device not found.")
    return this.emitState()
  }

  removeDevice(id: string): DevicesState {
    if (!this.store.find(id)) throw new Error("Device not found.")
    this.disconnectDeviceSockets(id)
    try { this.store.removeDevice(id) } finally { this.emitState() }
    return this.state()
  }

  private disconnectDeviceSockets(id: string): void {
    const sockets = this.liveSockets.get(id)
    if (!sockets) return
    this.liveSockets.delete(id)
    for (const ws of [...sockets]) {
      const session = this.sessions.get(ws)
      const wasAttached = session?.phase === "attached"
      if (session) session.phase = "closed"
      this.sessions.delete(ws)
      if (wasAttached) this.options.onClose(ws)
      sendServer(ws, { type: "remote.rejected", reason: "Device access was removed on the Mac." })
      try { ws.close(REMOTE_CLOSE_REJECTED, "Device removed") } catch {}
    }
  }

  private enableListeners(): void {
    const initial = this.fixedAddresses ? [...this.fixedAddresses] : discoverTailscaleIps().all
    this.lastInterfaceKey = initial.join(",")
    if (this.fixedAddresses) {
      this.tailscaleStatus = { available: initial.length > 0, ips: initial }
    }
    this.reconcileAddresses(initial)
    if (!this.fixedAddresses && !this.watchTimer) {
      this.watchTimer = setInterval(() => {
        const key = discoverTailscaleIps().all.join(",")
        if (key !== this.lastInterfaceKey) {
          this.lastInterfaceKey = key
          this.nextRetryAt = 0
          this.retryBackoffMs = this.watchIntervalMs
          void this.refresh()
          return
        }
        if (this.listeners.size > 0 && !this.hasMissingAddresses()) return
        if (this.listeners.size === 0 && key === "") return
        // If Tailscale is already marked available, retry binding any missing addresses in-process without spawning the CLI.
        if (this.tailscaleStatus.available && this.tailscaleStatus.ips.length > 0) {
          if (this.reconcileAddresses(this.tailscaleStatus.ips)) this.emitState()
          return
        }
        const now = this.now()
        if (now < this.nextRetryAt) return
        this.nextRetryAt = now + this.retryBackoffMs
        this.retryBackoffMs = Math.min(this.retryBackoffMs * 2, MAX_RETRY_BACKOFF_MS)
        void this.refresh()
      }, this.watchIntervalMs)
      this.watchTimer.unref?.()
    }
    if (!this.stallTimer) {
      this.stallTimer = setInterval(() => this.checkStalledSockets(), this.stallCheckMs)
      this.stallTimer.unref?.()
    }
    if (!this.fixedAddresses) void this.refresh()
  }

  private teardownListeners(code: number, reason: string, skipAttachedClose = false): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer)
      this.watchTimer = undefined
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer)
      this.stallTimer = undefined
    }
    this.lastInterfaceKey = undefined
    this.clearPairing(reason)
    for (const [ws, session] of [...this.sessions]) {
      const wasAttached = session.phase === "attached"
      session.phase = "closed"
      if (session.authTimer) clearTimeout(session.authTimer)
      this.sessions.delete(ws)
      if (wasAttached) {
        this.detachLiveSocket(ws, session.deviceId)
        this.options.onClose(ws)
      }
      if (!(skipAttachedClose && wasAttached)) {
        try { ws.close(code, reason) } catch {}
      }
    }
    this.liveSockets.clear()
    for (const server of this.listeners.values()) server.stop(true)
    this.listeners.clear()
    this.desiredAddresses = []
    this.boundPort = undefined
    this.bindError = undefined
  }

  private hasMissingAddresses(): boolean {
    return this.desiredAddresses.some((addr) => !this.listeners.has(addr))
  }

  private async doRefresh(): Promise<void> {
    if (this.fixedAddresses) {
      this.tailscaleStatus = { available: this.fixedAddresses.length > 0, ips: [...this.fixedAddresses] }
      if (this.store.enabled) this.reconcileAddresses(this.fixedAddresses)
      this.emitState()
      return
    }
    const status = await this.tailscale.status()
    if (this.stopped) return
    const prevKey = JSON.stringify(this.tailscaleStatus)
    this.tailscaleStatus = status
    const changedListeners = this.store.enabled ? this.reconcileAddresses(status.available ? status.ips : []) : false
    if (this.listeners.size > 0 && !this.hasMissingAddresses()) {
      this.nextRetryAt = 0
      this.retryBackoffMs = this.watchIntervalMs
    }
    if (changedListeners || JSON.stringify(status) !== prevKey) this.emitState()
  }

  private reconcileAddresses(desiredList: readonly string[]): boolean {
    const desired = new Set(desiredList)
    this.desiredAddresses = [...desired]
    const prevBindError = this.bindError
    let changed = false
    for (const [addr, server] of [...this.listeners]) {
      if (desired.has(addr)) continue
      server.stop(true)
      this.listeners.delete(addr)
      changed = true
    }
    if (this.listeners.size === 0) this.boundPort = undefined
    this.bindError = undefined
    const errors: string[] = []
    for (const addr of desired) {
      if (this.listeners.has(addr)) continue
      try {
        const port = this.boundPort ?? this.requestedPort
        const server = this.serveAddress(addr, port)
        this.listeners.set(addr, server)
        if (this.boundPort === undefined && server.port) this.boundPort = server.port
        changed = true
      } catch (error) {
        errors.push(`${addr}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (errors.length > 0) {
      this.bindError = this.listeners.size === 0
        ? `Could not listen on Tailscale address (${errors.join("; ")}).`
        : `Could not listen on all Tailscale addresses (${errors.join("; ")}).`
    }
    return changed || prevBindError !== this.bindError
  }

  private serveAddress(hostname: string, port: number): Server<RemoteSocketData> {
    return Bun.serve<RemoteSocketData>({
      hostname,
      port,
      fetch: (request, server) => {
        const remoteAddress = normalizeIp(server.requestIP(request)?.address ?? "")
        return server.upgrade(request, { data: { remoteAddress } }) ? undefined : new Response("Expected a WebSocket", { status: 426 })
      },
      websocket: {
        maxPayloadLength: DEFAULT_MAX_PAYLOAD_BYTES,
        // Drop clients by lack of drain progress (checkStalledSockets) rather than a hard burst cutoff on large histories.
        backpressureLimit: this.backpressureLimit,
        closeOnBackpressureLimit: true,
        open: (ws) => this.handleOpen(ws),
        message: (ws, raw) => this.handleMessage(ws, raw),
        close: (ws) => this.handleClose(ws),
      },
    })
  }

  private handleOpen(ws: ServerWebSocket<RemoteSocketData>): void {
    const remoteAddress = ws.data?.remoteAddress ?? ""
    if (this.isRateLimited(remoteAddress) || this.tooManyPreauth(remoteAddress)) {
      sendServer(ws, { type: "remote.rejected", reason: "Too many authentication attempts. Try again later." })
      try { ws.close(REMOTE_CLOSE_RATE_LIMITED, "Rate limited") } catch {}
      return
    }
    const nonce = generateChallengeNonce()
    const authTimer = setTimeout(() => {
      const session = this.sessions.get(ws)
      if (!session || session.phase !== "awaiting") return
      session.phase = "closed"
      this.sessions.delete(ws)
      sendServer(ws, { type: "remote.rejected", reason: "Authentication timed out." })
      try { ws.close(REMOTE_CLOSE_AUTH_TIMEOUT, "Auth timeout") } catch {}
    }, this.authTimeoutMs)
    authTimer.unref?.()
    this.sessions.set(ws, { phase: "awaiting", nonce, remoteAddress, authTimer })
    sendServer(ws, { type: "remote.challenge", nonce, serverId: this.store.serverId, hostname: this.hostLabel })
  }

  private handleMessage(ws: ServerWebSocket<RemoteSocketData>, raw: string | Uint8Array): void {
    const session = this.sessions.get(ws)
    if (!session || session.phase === "closed") return
    if (session.phase === "attached") {
      this.options.onMessage(ws, raw)
      return
    }
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_PREAUTH_BYTES) {
      this.recordFailure(session.remoteAddress)
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Invalid authentication message.")
      return
    }
    if (session.phase !== "awaiting") {
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Waiting for approval on the Mac.")
      return
    }
    const parsed = parseRemoteClientMessage(raw)
    if (!parsed) {
      this.recordFailure(session.remoteAddress)
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Invalid authentication message.")
      return
    }
    if (parsed.type === "remote.auth") {
      this.handleAuth(ws, session, parsed)
      return
    }
    this.handlePair(ws, session, parsed)
  }

  private handleAuth(
    ws: ServerWebSocket<RemoteSocketData>,
    session: SessionState,
    msg: Extract<RemoteClientMessage, { type: "remote.auth" }>,
  ): void {
    const device = this.store.find(msg.deviceId)
    if (
      !device ||
      device.publicKey !== msg.publicKey ||
      !verifyAuthSignature(device.publicKey, this.store.serverId, session.nonce, msg.signature)
    ) {
      this.recordFailure(session.remoteAddress)
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Device is not approved.")
      return
    }
    clearAuthTimer(session)
    try { this.store.touchDevice(device.id, { now: this.now() }) } catch {}
    this.attachSocket(ws, session, device.id, device.name)
    this.emitState()
    void this.enrichWhois(device.id, session.remoteAddress)
  }

  private handlePair(
    ws: ServerWebSocket<RemoteSocketData>,
    session: SessionState,
    msg: Extract<RemoteClientMessage, { type: "remote.pair" }>,
  ): void {
    const window = this.pairing
    if (!window || this.now() >= window.expiresAt || !codesEqual(msg.pairingCode, window.code)) {
      this.recordFailure(session.remoteAddress)
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Pairing rejected.")
      return
    }
    if (this.pendingPair) {
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Another pairing request is waiting on the Mac.")
      return
    }
    if (!decodePublicKeyBytes(msg.publicKey) || !verifyPairSignature(msg.publicKey, this.store.serverId, session.nonce, msg.pairingCode, msg.signature)) {
      this.recordFailure(session.remoteAddress)
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "Pairing rejected.")
      return
    }
    if (this.store.findByPublicKey(msg.publicKey)) {
      this.rejectSocket(ws, REMOTE_CLOSE_REJECTED, "This device key is already registered.")
      return
    }
    clearAuthTimer(session)
    session.phase = "pending-pair"
    const id = randomUUID()
    const confirmCode = deriveConfirmCode(this.store.serverId, session.nonce, msg.pairingCode, msg.publicKey)
    const expiresAt = Math.min(window.expiresAt, this.now() + this.pairApprovalTimeoutMs)
    const waitMs = Math.max(1, expiresAt - this.now())
    const timer = setTimeout(() => {
      if (this.pendingPair?.id !== id) return
      this.pendingPair = undefined
      this.rejectSocket(ws, REMOTE_CLOSE_PAIR_TIMEOUT, "Pairing approval timed out.")
      this.emitState()
    }, waitMs)
    timer.unref?.()
    this.pendingPair = {
      id,
      ws,
      name: sanitizeDeviceName(msg.name),
      publicKey: msg.publicKey,
      confirmCode,
      remoteAddress: session.remoteAddress,
      expiresAt,
      timer,
    }
    sendServer(ws, { type: "remote.pair.pending", confirmCode, expiresAt })
    this.emitState()
    void this.enrichPendingWhois(id, session.remoteAddress)
  }

  private async enrichPendingWhois(id: string, address: string): Promise<void> {
    const peer = await this.tailscale.whois(address)
    if (!peer || this.stopped || this.pendingPair?.id !== id) return
    if (peer.node) this.pendingPair.tailscaleNode = peer.node
    if (peer.user) this.pendingPair.tailscaleUser = peer.user
    this.emitState()
  }

  private async enrichWhois(deviceId: string, address: string): Promise<void> {
    const peer: TailscalePeer | undefined = await this.tailscale.whois(address)
    if (!peer || this.stopped || !this.store.find(deviceId)) return
    try {
      this.store.touchDevice(deviceId, {
        ...(peer.node ? { tailscaleNode: peer.node } : {}),
        ...(peer.user ? { tailscaleUser: peer.user } : {}),
        now: this.now(),
      })
    } catch {}
    this.emitState()
  }

  private attachSocket(ws: ServerWebSocket<RemoteSocketData>, session: SessionState, deviceId: string, deviceName: string): void {
    clearAuthTimer(session)
    session.phase = "attached"
    session.deviceId = deviceId
    let set = this.liveSockets.get(deviceId)
    if (!set) {
      set = new Set()
      this.liveSockets.set(deviceId, set)
    }
    set.add(ws)
    sendServer(ws, { type: "remote.ready", deviceId, deviceName })
    this.options.onAuthenticated(ws, deviceId)
  }

  private handleClose(ws: ServerWebSocket<RemoteSocketData>): void {
    const session = this.sessions.get(ws)
    if (!session) return
    clearAuthTimer(session)
    const wasAttached = session.phase === "attached"
    const wasPending = session.phase === "pending-pair"
    session.phase = "closed"
    this.sessions.delete(ws)
    if (wasPending && this.pendingPair?.ws === ws) {
      clearTimeout(this.pendingPair.timer)
      this.pendingPair = undefined
      this.emitState()
      return
    }
    if (wasAttached && session.deviceId) {
      this.detachLiveSocket(ws, session.deviceId)
      this.options.onClose(ws)
      if (!this.stopped) this.emitState()
    }
  }

  private detachLiveSocket(ws: ServerWebSocket<RemoteSocketData>, deviceId: string | undefined): void {
    if (!deviceId) return
    const set = this.liveSockets.get(deviceId)
    if (!set) return
    set.delete(ws)
    if (set.size === 0) {
      this.liveSockets.delete(deviceId)
      try { this.store.touchDevice(deviceId, { now: this.now() }) } catch {}
    }
  }

  private clearPairing(reason: string): void {
    if (this.pendingPair) {
      clearTimeout(this.pendingPair.timer)
      const pending = this.pendingPair
      this.pendingPair = undefined
      this.rejectSocket(pending.ws, REMOTE_CLOSE_REJECTED, reason)
    }
    if (this.pairing) {
      clearTimeout(this.pairing.timer)
      this.pairing = undefined
    }
  }

  private rejectSocket(ws: ServerWebSocket<RemoteSocketData>, code: number, reason: string): void {
    const session = this.sessions.get(ws)
    if (session) {
      clearAuthTimer(session)
      session.phase = "closed"
      this.sessions.delete(ws)
    }
    let clearedPending = false
    if (this.pendingPair?.ws === ws) {
      clearTimeout(this.pendingPair.timer)
      this.pendingPair = undefined
      clearedPending = true
    }
    sendServer(ws, { type: "remote.rejected", reason })
    try { ws.close(code, reason) } catch {}
    if (clearedPending && !this.stopped) this.emitState()
  }

  // Close a remote client if its send buffer stays above stallThresholdBytes without draining for stallTimeoutMs.
  private checkStalledSockets(): void {
    const now = this.now()
    for (const [ws, session] of [...this.sessions]) {
      if (session.phase !== "attached") continue
      const buffered = ws.getBufferedAmount()
      if (buffered <= this.stallThresholdBytes) {
        session.lastBuffered = undefined
        session.stalledSince = undefined
        continue
      }
      if (session.lastBuffered === undefined || buffered < session.lastBuffered) {
        session.lastBuffered = buffered
        session.stalledSince = now
        continue
      }
      session.lastBuffered = buffered
      if (session.stalledSince !== undefined && now - session.stalledSince >= this.stallTimeoutMs) {
        session.phase = "closed"
        this.sessions.delete(ws)
        this.detachLiveSocket(ws, session.deviceId)
        this.options.onClose(ws)
        try { ws.terminate() } catch {}
        if (!this.stopped) this.emitState()
      }
    }
  }

  private tooManyPreauth(ip: string): boolean {
    let total = 0
    let perIp = 0
    for (const session of this.sessions.values()) {
      if (session.phase !== "awaiting" && session.phase !== "pending-pair") continue
      total++
      if (ip && session.remoteAddress === ip) perIp++
    }
    return total >= MAX_PREAUTH_TOTAL || (ip !== "" && perIp >= MAX_PREAUTH_PER_IP)
  }

  private isRateLimited(ip: string): boolean {
    if (!ip) return false
    const now = this.now()
    const recent = (this.failures.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS)
    if (recent.length === 0) {
      this.failures.delete(ip)
      return false
    }
    this.failures.set(ip, recent)
    return recent.length >= RATE_MAX_FAILURES
  }

  private recordFailure(ip: string): void {
    if (!ip) return
    const now = this.now()
    const recent = (this.failures.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS)
    recent.push(now)
    if (this.failures.size > 256) this.failures.clear()
    this.failures.set(ip, recent)
  }

  private emitState(): DevicesState {
    const snapshot = this.state()
    this.options.onStateChanged?.(snapshot)
    return snapshot
  }
}

function clearAuthTimer(session: SessionState): void {
  if (session.authTimer) {
    clearTimeout(session.authTimer)
    session.authTimer = undefined
  }
}

function sendServer(ws: ServerWebSocket<RemoteSocketData>, message: RemoteServerMessage): void {
  try { ws.send(JSON.stringify(message)) } catch {}
}

function parseRemoteClientMessage(raw: string): RemoteClientMessage | undefined {
  const parsed = parseJson(raw)
  if (!isRecord(parsed) || typeof parsed.type !== "string") return undefined
  if (parsed.type === "remote.auth") {
    const deviceId = trimString(parsed.deviceId)
    const publicKey = trimString(parsed.publicKey)
    const signature = trimString(parsed.signature)
    if (!deviceId || !publicKey || !signature) return undefined
    return { type: "remote.auth", deviceId, publicKey, signature }
  }
  if (parsed.type === "remote.pair") {
    const pairingCode = trimString(parsed.pairingCode)
    const name = trimString(parsed.name)
    const publicKey = trimString(parsed.publicKey)
    const signature = trimString(parsed.signature)
    if (!pairingCode || !name || !publicKey || !signature) return undefined
    return { type: "remote.pair", pairingCode, name, publicKey, signature }
  }
  return undefined
}
