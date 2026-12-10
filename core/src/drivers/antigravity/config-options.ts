import type { ConfigOption, SelectChoice } from "./protocol"

export const modelOption = (options: readonly ConfigOption[]) => options.find((option) => option.type === "select" && (option.id === "model" || option.category === "model"))

export const thoughtOption = (options: readonly ConfigOption[]) => options.find((option) => option.type === "select" && option.category === "thought_level")

export const choices = (option: ConfigOption): SelectChoice[] => (option.options ?? []).flatMap((entry) => ("group" in entry ? entry.options : [entry]))

export const currentName = (option: ConfigOption) => choices(option).find((choice) => choice.value === option.currentValue)?.name
