import type { Subprocess } from "bun"
import { errorMessage } from "../../platform/errors"
import { loginShell } from "../../platform/shell"
import { type Exit, spawnPty } from "./pty"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"
import { type Host, Vt } from "./vt"

const START_SIZE = { cols: 120, rows: 30 }
const KEPT_BYTES = 1024 * 1024
const SHELL_KEPT_BYTES = 256 * 1024
const RESET = "\x1bc"
const encoder = new TextEncoder()

export interface Ended extends Exit { readonly stopped?: boolean }
export interface TerminalEvents { output(id: string, data: Uint8Array): void; exit(id: string, ended: Ended): void }
export interface Run { readonly command: string[]; readonly cwd: string; readonly env?: Record<string, string>; ended(ended: Ended): void }
// A client that answers its terminals' questions itself, as an app from before the core answered them does, would
// answer a second time. The core stays silent on a terminal while such a client has it open.
export interface TerminalOptions { readonly answering?: (id: string) => boolean }

// `screen` takes in the output the views take in, so it answers what the program asks as their screens would.
interface Session {
  readonly id: string; readonly keeps: boolean; readonly output: TerminalOutput; readonly screen: Vt
  size: { cols: number; rows: number }; watched: boolean
  process?: Subprocess; stopping: boolean; flow?: TerminalFlow
  kept: Uint8Array[]; bytes: number; ended?: Ended
}

type Replay = (data: Uint8Array) => void

// A shell lives only while a tab lists it. A run keeps its output and goes on with no view, and a view attaches to it.
// Both keep their recent output, so a client that connects later sees what the terminal printed.
export class Terminals {
  private readonly sessions = new Map<string, Session>()
  private host: Host | undefined
  constructor(private readonly events: TerminalEvents, private readonly options: TerminalOptions = {}) {}

  open(id: string, dir: string, cols: number, rows: number, replay?: Replay) {
    const running = this.sessions.get(id)
    if (running) return this.watch(id, running, cols, rows, replay)
    // The session comes first, so a shell never runs without one that can stop it.
    const session = this.session(id, false, { cols, rows })
    session.watched = true
    let shell: Subprocess
    try {
      shell = spawnPty(loginShell(), {
        cwd: dir, cols, rows,
        data: (bytes) => this.receive(session, shell, bytes),
        exit: (exit) => { if (this.sessions.get(id) === session) { this.sessions.delete(id); session.output.end(); session.screen.dispose() } this.events.exit(id, exit) },
      })
    } catch (error) {
      this.sessions.delete(id); session.screen.dispose()
      throw error
    }
    session.process = shell
    session.flow = flowOf(shell)
  }

  start(id: string, run: Run): boolean {
    let session: Session
    try {
      session = this.sessions.get(id) ?? this.session(id, true, START_SIZE)
    } catch {
      return false
    }
    session.kept = []; session.bytes = 0; session.ended = undefined; session.stopping = false
    session.screen.write(encoder.encode(RESET))
    if (session.watched) session.output.push(encoder.encode(RESET))
    let child: Subprocess
    try {
      child = spawnPty(run.command, {
        cwd: run.cwd, ...session.size, ...(run.env ? { env: run.env } : {}),
        data: (bytes) => this.receive(session, child, bytes),
        exit: (exit) => {
          if (session.process !== child) return
          const ended: Ended = session.stopping ? { ...exit, stopped: true } : exit
          session.process = undefined; session.flow = undefined
          this.finish(id, session, ended)
          run.ended(ended)
        },
      })
    } catch (error) {
      session.process = undefined
      this.write(session, encoder.encode(`Comet could not start the command: ${errorMessage(error)}\r\n`))
      this.finish(id, session, { code: 127, killed: false })
      return false
    }
    session.process = child
    if (session.watched) session.flow = flowOf(child)
    return true
  }

  running(id: string) { const session = this.sessions.get(id); return !!session?.process && !session.stopping }

  stop(id: string) {
    const session = this.sessions.get(id)
    if (!session?.process || session.stopping) return
    session.stopping = true
    // A run that stops may print as it ends, and must not wait on a paused terminal to do it.
    release(session)
    end(session.process)
  }

  // A view that opens a run sees what it printed so far, then the rest as it comes.
  attach(id: string, cols: number, rows: number, replay?: Replay) {
    const session = this.sessions.get(id) ?? this.session(id, true, { cols, rows })
    this.watch(id, session, cols, rows, replay)
    if (session.ended) this.events.exit(id, session.ended)
  }

  // Only the view that opens gets the replay. Other views already drew those bytes.
  private watch(id: string, session: Session, cols: number, rows: number, replay?: Replay) {
    this.resize(id, cols, rows)
    session.watched = true
    if (session.process) {
      // Reset flow control on reattach so unacknowledged bytes from a dropped client never leave the tty stopped.
      release(session)
      session.flow = flowOf(session.process)
    }
    if (replay) {
      // The gathered tail still goes to every view, and write() already counted it, so the replay stops before it.
      const data = Buffer.concat(session.kept).subarray(0, Math.max(0, session.bytes - session.output.pendingBytes()))
      if (!data.byteLength) return
      session.flow?.came(data)
      return replay(data)
    }
    // The gathered output is already among the kept bytes, so it must not reach the views twice.
    session.output.drop()
    if (!session.bytes) return
    const data = Buffer.concat(session.kept)
    session.flow?.came(data)
    this.events.output(id, data)
  }

  forget(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id); session.output.drop(); release(session); session.screen.dispose()
    if (session.process) end(session.process)
    session.process = undefined
  }

  input(id: string, data: string | Uint8Array) { this.pty(id)?.write(data) }
  taken(id: string, bytes: number) { this.sessions.get(id)?.flow?.taken(bytes) }
  resize(id: string, cols: number, rows: number) {
    const session = this.sessions.get(id)
    if (!session || cols <= 0 || rows <= 0) return
    session.size = { cols, rows }
    session.screen.resize(session.size)
    this.pty(id)?.resize(cols, rows)
  }

  // What the client's terminals draw with, for the questions only the drawing can answer.
  setHost(host: Host) {
    this.host = host
    for (const session of this.sessions.values()) session.screen.setHost(host)
  }

  clear(id: string) { this.sessions.get(id)?.screen.clear() }

  retain(ids: ReadonlySet<string>) {
    for (const [id, session] of [...this.sessions]) {
      if (ids.has(id)) continue
      if (!session.keeps) {
        this.sessions.delete(id); session.output.drop(); session.screen.dispose()
        const shell = session.process
        session.process = undefined
        shell?.terminal?.close(); shell?.kill()
      } else unwatch(session)
    }
  }

  // With no app left to take their output, terminals that paused for one would wait forever.
  unwatchAll() { for (const session of this.sessions.values()) unwatch(session) }

  closeAll() {
    this.retain(new Set())
    for (const id of [...this.sessions.keys()]) this.forget(id)
  }

  private session(id: string, keeps: boolean, size: { cols: number; rows: number }): Session {
    const screen = new Vt(size)
    if (this.host) screen.setHost(this.host)
    const session: Session = { id, keeps, output: new TerminalOutput((data) => this.events.output(id, data)), screen, size, watched: false, stopping: false, kept: [], bytes: 0 }
    this.sessions.set(id, session)
    return session
  }

  private receive(session: Session, child: Subprocess, bytes: Uint8Array) {
    if (session.process === child) this.write(session, bytes)
  }

  private write(session: Session, bytes: Uint8Array) {
    const limit = session.keeps ? KEPT_BYTES : SHELL_KEPT_BYTES
    session.kept.push(bytes); session.bytes += bytes.byteLength
    const answers = session.screen.write(bytes)
    if (answers.byteLength && (this.options.answering?.(session.id) ?? true)) this.pty(session.id)?.write(answers)
    while (session.bytes > limit && session.kept.length > 1) session.bytes -= session.kept.shift()!.byteLength
    if (session.watched) { session.flow?.came(bytes); session.output.push(bytes) }
  }

  private finish(id: string, session: Session, ended: Ended) {
    session.ended = ended; session.stopping = false
    if (session.watched) { session.output.end(); this.events.exit(id, ended) }
  }

  private pty(id: string) { const pty = this.sessions.get(id)?.process?.terminal; return pty?.closed ? undefined : pty }
}

const release = (session: Session) => { session.flow?.release(); session.flow = undefined }
const unwatch = (session: Session) => { session.watched = false; session.output.drop(); release(session) }
const flowOf = (child: Subprocess) => new TerminalFlow(shellTty(child.pid, () => child.terminal?.closed === false))

function end(child: Subprocess) {
  try { process.kill(-child.pid, "SIGTERM") } catch { child.kill() }
}
