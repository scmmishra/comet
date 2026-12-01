import type { AgentId, Skill } from "@comet/protocol"
import type { Agent } from "./agent"

/** How long a list that was read is not read again. The app asks each time its `/` list opens. */
const FRESH_MS = 30_000

interface Read {
  readonly list: Promise<Skill[] | null>
  /** When the list was read. Absent while the read runs, which every ask waits for. */
  at?: number
}

/**
 * Each agent's skills and commands in each folder. A read may start a process, as Claude Code's does, so at most
 * one runs at a time for an agent in a folder, and a list just read is not read again. A read that failed is.
 */
export class CommandLists {
  private readonly reads = new Map<string, Read>()

  async of(agent: Agent, dir: string): Promise<Skill[] | null> {
    return agent.commands ? this.read(agent.id, dir, () => agent.commands!(dir)) : []
  }

  private read(id: AgentId, dir: string, start: () => Promise<Skill[] | null>): Promise<Skill[] | null> {
    const key = `${id}\n${dir}`
    const last = this.reads.get(key)
    if (last && (last.at === undefined || Date.now() - last.at < FRESH_MS)) return last.list
    const read: Read = { list: start() }
    this.reads.set(key, read)
    const failed = () => void this.reads.delete(key)
    read.list.then((list) => (list ? (read.at = Date.now()) : failed()), failed)
    return read.list
  }
}
