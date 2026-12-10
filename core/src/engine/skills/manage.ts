import type { AgentId, CoreMessage } from "@comet/protocol"
import { errorMessage } from "../../platform/errors"
import { addSkills, agentLabel, linkSkill, listSkills, removeSkills, skillsNamed, updateSkills, type SkillsCli } from "./library"

type Send = (message: CoreMessage) => void

// One change runs at a time, since each one rewrites the same skill folders and lock file.
export function skillManager(broadcast: Send, changed: () => void = () => undefined, cli?: SkillsCli) {
  let queue = Promise.resolve()
  const listing = async (): Promise<CoreMessage> => {
    try {
      return { type: "skills", skills: await listSkills(cli) }
    } catch (error) {
      return { type: "skills", skills: [], problem: errorMessage(error) }
    }
  }
  const run = (failure: string, change: () => Promise<string>) => {
    queue = queue.then(async () => {
      try {
        broadcast({ type: "notice", message: await change() })
      } catch (error) {
        broadcast({ type: "error", message: failure, detail: errorMessage(error) })
      }
      changed()
      broadcast(await listing())
    })
    return queue
  }
  return {
    list: async (reply: Send) => reply(await listing()),
    add: (source: string) => run(`Comet could not install ${source}`, () => addSkills(source, cli)),
    link: (name: string, source: string, agent: AgentId) => run(`Comet could not add ${name} to ${agentLabel(agent)}`, () => linkSkill(name, source, agent, cli)),
    remove: (names: readonly string[]) => run(`Comet could not remove ${skillsNamed(names)}`, () => removeSkills(names, cli)),
    update: (source?: string) => run(source ? `Comet could not update the skills from ${source}` : "Comet could not update the skills", () => updateSkills(source, cli)),
  }
}
