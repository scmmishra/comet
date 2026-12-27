import { definePlugin, Text } from "@comet/plugin"

// It starts once the test writes this file.
while (!(await Bun.file(`${process.env.COMET_HOME}/start-slow`).exists())) await Bun.sleep(20)

export default definePlugin((comet) => {
  comet.card("main", { title: "Slow", view: () => <Text>slow</Text> })
  comet.setup("slow", { title: "Slow" })
})
