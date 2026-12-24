import { definePlugin, Button, Stack, Text } from "@comet/plugin"
import { createSignal } from "solid-js"

export default definePlugin((comet) => {
  const [count, setCount] = createSignal(0)
  comet.panel("main", {
    title: "Counter",
    view: () => (
      <Stack>
        <Text>{"Count " + count()}</Text>
        <Button label="Bump" onClick={() => setCount(count() + 1)} />
      </Stack>
    ),
  })
})
