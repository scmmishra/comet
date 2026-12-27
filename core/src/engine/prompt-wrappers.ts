export interface PromptWrapper { readonly open: string; readonly closeTag: string; readonly close: string }

const wrapper = (name: string): PromptWrapper => ({ open: `<comet-${name}>\n`, closeTag: `</comet-${name}>`, close: `\n</comet-${name}>\n\n` })

/** Every tag Comet puts around text before a message. An agent's history reader keeps a message that starts with one. */
export const WRAPPERS = {
  handoff: wrapper("handoff"),
  context: wrapper("context"),
  task: wrapper("task"),
  // Comet once put a skill's instructions before a message that named it. Threads from then still hold them.
  skill: wrapper("skill"),
} as const

/** The one tag that goes after a message. */
export const OUTPUT_WRAPPER: PromptWrapper = { open: "\n\n<comet-output>\n", closeTag: "</comet-output>", close: "\n</comet-output>" }
/** The ask itself as Comet put it after a message before it had a tag. Tasks from then still hold it, so this text never changes. */
export const UNTAGGED_OUTPUT_ASK = {
  open: "\n\nA program reads the result of this turn, not a person.\nWhen the work is done, call the `submit_output` tool once with `json` set to JSON text matching this JSON Schema:\n",
  close: "\nIf you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.",
}

export const startsWithWrapper = (text: string) => Object.values(WRAPPERS).some(({ open }) => text.startsWith(open))
