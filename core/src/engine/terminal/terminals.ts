import type { Subprocess } from "bun"
import { errorMessage } from "../../platform/errors"
import { loginShell } from "../../platform/shell"
import { type Exit, spawnPty } from "./pty"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"

const START_SIZE = { cols: 120, rows: 30 }
const KEPT_BYTES = 1024 * 1024
const RESET = "\x1bc"
const encoder = new TextEncoder()

export interface Ended extends Exit { readonly stopped?: boolean }
export interface TerminalEvents { output(id: string, data: Uint8Array): void; exit(id: string, ended: Ended): void }
export interface Run { readonly command: string[]; readonly cwd: string; readonly env?: Record<string, string>; ended(ended: Ended): void }

interface Session {
  readonly keeps: boolean; readonly output: TerminalOutput
  size: { cols: number; rows: number }; watched: boolean
  process?: Subprocess; stopping: boolean; flow?: TerminalFlow
  kept: Uint8Array[]; bytes: number; ended?: Ended
}

// A shell lives only while a tab lists it. A run keeps its output and goes on with no view, and a view attaches to it.
export class Terminals {
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly events: TerminalEvents) {}

  open(id: string, dir: string, cols: number, rows: number) {
    if (this.sessions.has(id)) return
    let session!: Session
    const shell = spawnPty(loginShell(), {
      cwd: dir, cols, rows,
      data: (bytes) => this.receive(session, shell, bytes),
      exit: (exit) => { if (this.sessions.get(id) === session) { this.sessions.delete(id); session.output.end() } this.events.exit(id, exit) },
    })
    session = this.session(id, false, { cols, rows })
    session.watched = true
    session.process = shell
    session.flow = flowOf(shell)
  }

  start(id: string, run: Run): boolean {
    const session = this.sessions.get(id) ?? this.session(id, true, START_SIZE)
    session.kept = []; session.bytes = 0; session.ended = undefined; session.stopping = false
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
  attach(id: string, cols: number, rows: number) {
    const session = this.sessions.get(id) ?? this.session(id, true, { cols, rows })
    this.resize(id, cols, rows)
    // The gathered output is already among the kept bytes, so it must not reach the new view twice.
    session.output.drop()
    session.watched = true
    if (session.process && !session.flow) session.flow = flowOf(session.process)
    if (session.bytes) {
      const replay = Buffer.concat(session.kept)
      session.flow?.came(replay)
      this.events.output(id, replay)
    }
    if (session.ended) this.events.exit(id, session.ended)
  }

  forget(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id); session.output.drop(); release(session)
    if (session.process) end(session.process)
    session.process = undefined
  }

  input(id: string, data: string | Uint8Array) { this.pty(id)?.write(data) }
  taken(id: string, bytes: number) { this.sessions.get(id)?.flow?.taken(bytes) }
  resize(id: string, cols: number, rows: number) {
    const session = this.sessions.get(id)
    if (!session || cols <= 0 || rows <= 0) return
    session.size = { cols, rows }
    this.pty(id)?.resize(cols, rows)
  }

  retain(ids: ReadonlySet<string>) {
    for (const [id, session] of [...this.sessions]) {
      if (ids.has(id)) continue
      if (!session.keeps) {
        this.sessions.delete(id); session.output.drop()
        const shell = session.process
        session.process = undefined
        shell?.terminal?.close(); shell?.kill()
      } else unwatch(session)
    }
  }

  // With no app left to take their output, runs that paused for one would wait forever.
  unwatchAll() { for (const session of this.sessions.values()) if (session.keeps) unwatch(session) }

  closeAll() {
    this.retain(new Set())
    for (const id of [...this.sessions.keys()]) this.forget(id)
  }

  private session(id: string, keeps: boolean, size: { cols: number; rows: number }): Session {
    const session: Session = { keeps, output: new TerminalOutput((data) => this.events.output(id, data)), size, watched: false, stopping: false, kept: [], bytes: 0 }
    this.sessions.set(id, session)
    return session
  }

  private receive(session: Session, child: Subprocess, bytes: Uint8Array) {
    if (session.process === child) this.write(session, bytes)
  }

  private write(session: Session, bytes: Uint8Array) {
    if (session.keeps) {
      session.kept.push(bytes); session.bytes += bytes.byteLength
      while (session.bytes > KEPT_BYTES && session.kept.length > 1) session.bytes -= session.kept.shift()!.byteLength
    }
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
