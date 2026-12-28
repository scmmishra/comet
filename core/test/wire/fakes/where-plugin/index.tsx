import { Button, definePlugin } from "@comet/plugin"

export default definePlugin((comet) => {
  comet.card("main", { title: "Main", view: (ctx) => <Button label="Where" onClick={() => ctx.toast(ctx.project.path)} /> })
})
