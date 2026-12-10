import type { AgentId, Skill } from "@comet/protocol"
import type { Driver } from "./driver"

// The app asks each time its `/` list opens, and a read may start a process, as Claude Code's does.
const FRESH_MS = 30_000

interface Read {
  readonly list: Promise<Skill[] | null>
  at?: number
}

// At most one read runs at a time for an agent in a folder. A failed read is not kept.
export class CommandLists {
  private readonly reads = new Map<string, Read>()

  of(agent: Driver, dir: string): Promise<Skill[] | null> {
    return agent.commands ? this.read(agent.id, dir, () => agent.commands!(dir)) : Promise.resolve([])
  }

  forget() {
    this.reads.clear()
  }

  private read(id: AgentId, dir: string, start: () => Promise<Skill[] | null>): Promise<Skill[] | null> {
    const key = `${id}\n${dir}`
    const last = this.reads.get(key)
    if (last && (last.at === undefined || Date.now() - last.at < FRESH_MS)) return last.list
    const read: Read = { list: start() }
    this.reads.set(key, read)
    const failed = () => {
      if (this.reads.get(key) === read) this.reads.delete(key)
    }
    read.list.then((list) => (list ? (read.at = Date.now()) : failed()), failed)
    return read.list
  }
}
