import type { Subprocess } from "bun"
import { errorMessage } from "../../platform/errors"
import { terminateProcess } from "../../platform/process"
import { loginShell } from "../../platform/shell"
import { type Exit, spawnPty } from "./pty"
import { shellTty, TerminalFlow } from "./terminal-flow"
import { TerminalOutput } from "./terminal-output"
import { type Host, Vt } from "./vt"

const START_SIZE = { cols: 120, rows: 30 }
// The end of a run and enough above it to see why it failed. The whole history is about 8,000 lines, sent each time it changes.
const READ_LINES = 500
const RESET = "\x1bc"
// Leaves the alternate screen, the mouse modes, the colours and the title a program set. Ghostty restores the saved
// cursor on leaving even outside the alternate screen, so the cursor is saved where it is first.
const LEFT_ON = "\x1b7\x1b[?1049l\x1b[?1000;1002;1003l\x1b[0m\x1b]2;\x07"
const encoder = new TextEncoder()

export interface Ended extends Exit { readonly stopped?: boolean }
export interface TerminalEvents { output(id: string, data: Uint8Array): void; exit(id: string, ended: Ended): void }
export interface Run { readonly command: string[]; readonly cwd: string; readonly env?: Record<string, string>; ended(ended: Ended): void }
// A client that answers its terminals' questions itself, as an app from before the core answered them does, would
// answer a second time. The core stays silent on a terminal while such a client has it open.
export interface TerminalOptions { readonly answering?: (id: string) => boolean }

// `screen` takes in the output the views take in, so it answers what the program asks as their screens would, and a
// view that opens later starts from it.
interface Session {
  readonly id: string; readonly keeps: boolean; readonly output: TerminalOutput; readonly screen: Vt
  size: { cols: number; rows: number }; watched: boolean
  process?: Subprocess; stopping: boolean; flow?: TerminalFlow; ended?: Ended
}

// A view that reads this core's snapshots gets one. Any other gets the bytes that draw the screen.
export interface Replay { readonly snapshots: boolean; send(data: Uint8Array): void }

// A shell lives only while a tab lists it. A run keeps its screen and goes on with no view, and a view attaches to it.
// A view that opens either one gets a snapshot of its screen, so a client that connects later sees what it printed.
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
        exit: (exit) => {
        if (this.sessions.get(id) === session) {
          this.write(session, ended(exit, "\r\nPress Return to start a new shell."))
          this.sessions.delete(id); session.output.flush(); session.screen.dispose()
        }
        this.events.exit(id, exit)
      },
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
    if (session.process) {
      const previous = session.process
      session.process = undefined
      release(session)
      void terminateProcess(previous, { closePty: true })
    }
    session.ended = undefined; session.stopping = false
    session.screen.write(encoder.encode(RESET))
    this.send(session, encoder.encode(RESET))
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
    void terminateProcess(session.process, { closePty: false })
  }

  // A view that opens a run sees what it printed so far, then the rest as it comes.
  attach(id: string, cols: number, rows: number, replay?: Replay) {
    const session = this.sessions.get(id) ?? this.session(id, true, { cols, rows })
    this.watch(id, session, cols, rows, replay)
    if (session.ended) this.events.exit(id, session.ended)
  }

  // Only the view that opens gets the snapshot. Other views already drew what it shows.
  private watch(id: string, session: Session, cols: number, rows: number, replay?: Replay) {
    this.resize(id, cols, rows)
    session.watched = true
    if (session.process) {
      // Reset flow control on reattach so unacknowledged bytes from a dropped client never leave the tty stopped.
      release(session)
      session.flow = flowOf(session.process)
    }
    // The screen has taken the gathered output too. It goes out first, so the snapshot comes after it everywhere.
    session.output.flush()
    if (!replay) return
    if (replay.snapshots) return replay.send(session.screen.snapshot())
    // A client that cannot read the snapshot draws these as output, and counts them as taken.
    const escapes = session.screen.escapes()
    session.flow?.came(escapes)
    replay.send(escapes)
  }

  forget(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id); session.output.drop(); release(session); session.screen.dispose()
    if (session.process) void terminateProcess(session.process, { closePty: true })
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

  read(id: string, rev?: number) {
    const session = this.sessions.get(id), now = session?.screen.rev ?? 0, unchanged = rev === now
    return { rev: now, ...(unchanged ? { unchanged } : {}), ...(session?.size ?? START_SIZE), running: this.running(id), text: unchanged ? "" : (session?.screen.lines(READ_LINES) ?? "") }
  }

  // What the client's terminals draw with, for the questions only the drawing can answer.
  setHost(host: Host) {
    this.host = host
    for (const session of this.sessions.values()) session.screen.setHost(host)
  }

  // Every view takes the clear's bytes in their place in the output, so each clears the same lines.
  clear(id: string) {
    const session = this.sessions.get(id)
    if (session) this.send(session, session.screen.clear())
  }

  retain(ids: ReadonlySet<string>) {
    for (const [id, session] of [...this.sessions]) {
      if (ids.has(id)) continue
      if (!session.keeps) {
        this.sessions.delete(id); session.output.drop(); release(session); session.screen.dispose()
        const shell = session.process
        session.process = undefined
        if (shell) void terminateProcess(shell, { closePty: true })
      } else unwatch(session)
    }
  }

  // With no app left to take their output, terminals that paused for one would wait forever.
  unwatch(id: string) { const session = this.sessions.get(id); if (session) unwatch(session) }
  unwatchAll() { for (const session of this.sessions.values()) unwatch(session) }

  closeAll() {
    this.retain(new Set())
    for (const id of [...this.sessions.keys()]) this.forget(id)
  }

  private session(id: string, keeps: boolean, size: { cols: number; rows: number }): Session {
    const screen = new Vt(size)
    if (this.host) screen.setHost(this.host)
    const session: Session = { id, keeps, output: new TerminalOutput((data) => this.events.output(id, data)), screen, size, watched: false, stopping: false }
    this.sessions.set(id, session)
    return session
  }

  private receive(session: Session, child: Subprocess, bytes: Uint8Array) {
    if (session.process === child) this.write(session, bytes)
  }

  private write(session: Session, bytes: Uint8Array) {
    const answers = session.screen.write(bytes)
    if (answers.byteLength && (this.options.answering?.(session.id) ?? true)) this.pty(session.id)?.write(answers)
    this.send(session, bytes)
  }

  // The views count every byte they take, so the flow counts every byte they get.
  private send(session: Session, bytes: Uint8Array) {
    if (session.watched) { session.flow?.came(bytes); session.output.push(bytes) }
  }

  private finish(id: string, session: Session, end: Ended) {
    session.ended = end; session.stopping = false
    this.write(session, ended(end, ""))
    if (session.watched) { session.output.flush(); this.events.exit(id, end) }
  }

  private pty(id: string) { const pty = this.sessions.get(id)?.process?.terminal; return pty?.closed ? undefined : pty }
}

// How the program ended, in the screen itself, so every view and every later snapshot shows the same lines. A program
// that ended inside a synchronized update leaves no hold behind.
const ended = (end: Ended, next: string) =>
  encoder.encode(`\x1b[?2026l${LEFT_ON}\r\n\x1b[2m${end.stopped ? "[Stopped]" : `[Process exited with code ${end.code}]`}\x1b[0m${next}\x1b[?25l`)

const release = (session: Session) => { session.flow?.release(); session.flow = undefined }
const unwatch = (session: Session) => { session.watched = false; session.output.drop(); release(session) }
const flowOf = (child: Subprocess) => new TerminalFlow(shellTty(child.pid, () => child.terminal?.closed === false))
