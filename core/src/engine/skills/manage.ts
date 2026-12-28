import type { AgentId, CoreMessage } from "@comet/protocol"
import { errorMessage } from "../../platform/errors"
import { actionQueue, type Send } from "../../platform/handlers"
import { addSkills, agentLabel, linkSkill, listSkills, removeSkills, skillsNamed, updateSkills, type SkillsCli } from "./library"

// One change runs at a time, since each one rewrites the same skill folders and lock file.
export function skillManager(broadcast: Send, changed: () => void = () => undefined, cli?: SkillsCli) {
  const listing = (): Promise<CoreMessage> => listSkills(cli).then((skills) => ({ type: "skills", skills }), (e) => ({ type: "skills", skills: [], problem: errorMessage(e) }))
  const run = actionQueue(broadcast, async () => { changed(); broadcast(await listing()) })
  return {
    list: async (reply: Send) => reply(await listing()),
    add: (source: string, reply: Send) => run(`Comet could not install ${source}`, () => addSkills(source, cli), reply),
    link: (name: string, source: string, agent: AgentId, reply: Send) => run(`Comet could not add ${name} to ${agentLabel(agent)}`, () => linkSkill(name, source, agent, cli), reply),
    remove: (names: readonly string[], reply: Send) => run(`Comet could not remove ${skillsNamed(names)}`, () => removeSkills(names, cli), reply),
    update: (source: string | undefined, reply: Send) => run(source ? `Comet could not update the skills from ${source}` : "Comet could not update the skills", () => updateSkills(source, cli), reply),
  }
}
