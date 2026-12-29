# Plugins

A plugin adds views and commands to Comet. It can add a sidebar, panels, cards, setups and palette commands.

## Terms

- **Plugin.** A folder in `~/.comet/plugins` with an `index.tsx` or `index.ts`. The folder's name is the plugin's name.
- **Contribution.** One thing a plugin registers. Its full id is `<plugin>.<name>`, such as `support.inbox`.
- **Sidebar.** A view in the column beside the thread, such as an inbox. A tab shows at most one.
- **Panel.** A view that opens as a tab in the view pane, such as a pull request. A panel can take parameters.
- **Card.** A view in the card stack beside the thread.
- **Setup.** A starting layout for a new tab: a sidebar, panels and the cards to leave out.
- **Command.** An entry in the palette that runs the plugin's code for the active tab.

## Write a plugin

Save this as `~/.comet/plugins/branch/index.tsx`:

```tsx
import { Button, definePlugin, Stack, Text } from "@comet/plugin"
import { createSignal } from "solid-js"

export default definePlugin((comet) => {
  comet.panel("log", {
    title: "Recent commits",
    view: (ctx) => {
      const [log, setLog] = createSignal("")
      const read = () => ctx.$`git log --oneline -10`.text().then(setLog, () => ctx.toast("Git could not read the log."))
      void read()
      return (
        <Stack>
          <Text>{log()}</Text>
          <Button label="Refresh" onClick={read} />
        </Stack>
      )
    },
  })
  comet.command("show-log", { title: "Show recent commits", run: (ctx) => ctx.open("branch.log") })
})
```

Then run `comet plugin on branch` in a project's folder. "Show recent commits" is now in that project's palette.

- A plugin's name has lowercase letters, digits, `-` and `_`. It starts with a letter or a digit.
- Views use [Solid](https://www.solidjs.com). A plugin can import `solid-js` and `solid-js/store`. Comet provides them and `@comet/plugin`.
- `@comet/plugin` is not on npm. Its types are in `plugin/src/index.ts` in the Comet repo.
- After you edit a plugin, run "Reload plugins" in the palette. Every plugin starts again and loses what it held in memory.

A plugin runs code as you, with your files and your environment. Install only a plugin you trust.

`examples/plugins/support` is a larger sample: a support inbox on made-up conversations. It has a sidebar, a panel with a parameter and a setup. To try it, run `comet plugin link examples/plugins/support` in the Comet repo, and turn on `support`.

## Manage plugins

`comet plugin` works on the files in `~/.comet`. A running Comet sees the change. It starts again only the plugins that changed, so the others keep their views and runs.

```sh
comet plugin add github:someone/comet-plugin-reviews   # or an npm name, a git URL, a tarball or a folder
comet plugin link .                                     # a plugin you work on
comet plugin on reviews                                 # in this folder's project
comet plugin on reviews --everywhere
comet plugin off reviews --project ~/code/web
comet plugin list
comet plugin set reviews                                # list its settings
comet plugin set reviews repo chatwoot/chatwoot         # set one
comet plugin set reviews repo ""                        # clear one
comet plugin update                                     # every installed plugin, or those you name
comet plugin remove reviews                             # keeps its settings, --purge removes them too
```

- In a terminal, `add` asks for the plugin's settings. `--no-input` skips the questions.
- `add` does not turn the plugin on, and runs no package scripts.
- `link` keeps the plugin in your folder. Use it, not `add`, for a plugin you edit.
- `update` takes the newest version the source allows: within the saved range for npm, the newest commit for git, and the folder as it is now for a folder. If the update fails, or an updated plugin needs a plugin API that this Comet does not have, Comet restores all the packages. It does not restore them when a plugin fails as it starts.
- `remove` turns the plugin off everywhere. It does not delete a linked folder. Comet never changes or removes a plugin folder you made by hand in `~/.comet/plugins`.

Settings → Plugins does the same, except for `link`. It shows Update only if there is something newer.

A web page can link to `comet://plugin/install?source=github%3Asomeone%2Fcomet-plugin-reviews`. The link opens Settings with the source filled in. Comet installs nothing until the user presses Install.

### Where a plugin is on

`~/.comet/plugins.json` says where each plugin is on:

```json
{
  "everywhere": ["newrelic"],
  "projects": { "~/code/web": ["support"] }
}
```

- A project is a folder. A worktree is the same project as the repo's main checkout, so a plugin that is on in one is on in both. A plugin that an earlier Comet turned on only in a worktree stays on only there, until you turn it off in that worktree's folder. A second clone is another project.
- A plugin that is on offers all its contributions there. A plugin that is on nowhere never starts.
- If the file is broken, no plugin is on, and Comet shows the error.
- Comet reads plugins only from `~/.comet/plugins`, so opening a repo runs no plugin code from it.

## Share a plugin

A plugin to install with `add` needs a `package.json` with a `comet` field:

```json
{
  "name": "comet-plugin-reviews",
  "version": "1.0.0",
  "description": "Pull requests that wait for your review",
  "comet": {
    "name": "reviews",
    "title": "PR Reviews",
    "api": "^0.2.2",
    "settings": [
      { "key": "repo", "title": "Repository", "type": "string", "required": true, "description": "owner/name on GitHub." },
      { "key": "drafts", "title": "Show drafts", "type": "boolean", "default": false },
      { "key": "sort", "title": "Sort", "type": "select", "options": ["updated", "created"] }
    ]
  }
}
```

- `name` is the plugin's name. Do not change it between versions.
- `title` is the name Settings and `comet plugin list` show.
- `api` is the range of plugin API versions the plugin works with. The API's version is in `plugin/package.json`. Comet does not start a plugin that needs a version it lacks.
- `settings` lists what the user can set. `type` is `string` (one line), `text` (several lines), `boolean` or `select`.
- A `key` has letters, digits and `_`, and starts with a letter.
- If a `required` setting has no value, Comet says the plugin needs setup. The plugin still starts. If it fails, Comet starts it again once every required setting has a value.
- Comet saves the values as plain text in `~/.comet/plugin-settings/<plugin>.json`. Do not ask for a secret, such as an API key.

## Register contributions

`definePlugin` takes a setup function. Comet runs it once, in a worker, for every tab. State you make there is shared by every tab. State you make in a view belongs to that view.

| Call | What it does |
|---|---|
| `comet.sidebar(name, { title, view })` | Adds a sidebar. It shows only in a tab opened with a setup that names it. |
| `comet.panel(name, { title, params?, single?, view })` | Adds a panel. |
| `comet.card(name, { title, view })` | Adds a card. It shows in every tab unless the tab's setup hides it. A card that draws nothing is left out. |
| `comet.setup(name, { title, sidebar?, panels?, hideCards? })` | Adds a setup. The user opens it from "Open setup…" in the palette, in a new tab. |
| `comet.command(name, { title, input?, run })` | Adds a palette command. With `input`, the palette asks for text and shows `input` as the placeholder. `run` gets the text. |
| `comet.onTurnEnd(handler)` | Runs `handler({ key, tabId, outcome })` when a turn ends in a thread the plugin opened. `outcome` is `done`, `error` or `interrupted`. |
| `comet.settings.get(key)` | Reads a setting, or its default. A view or an effect that reads it runs again when it changes. |
| `comet.env` | The core's environment variables. |
| `comet.toast(message)` | Shows a short message. |

- Register while the setup function runs. A later call throws.
- Use each name once in a plugin, across all kinds.
- A setup names views by full id, so it can name another plugin's views. Comet leaves out a view that is not on. An entry in `panels` is an id, or `{ panel, params }`.

### Panels

- `params` lists the parameters a panel needs. A parameter is a string, a number, a boolean or null.
- `title` is a string, or a function of the parameters.
- Each set of parameters opens its own instance. With `single: true`, a tab has one instance, and opening another replaces it.
- The user opens a panel with no `params` from "Open panel…" in the palette, or from the view pane's start page, which its plus button shows. A view, a command or a setup can open any panel.

```tsx
comet.panel<{ id: number }>("conversation", {
  title: (params) => `#${params.id}`,
  params: ["id"],
  single: true,
  view: (ctx) => <Text>Conversation {ctx.params.id}</Text>,
})
```

## Use the context

Each view and command gets a `ctx` for its tab.

| Field | What it is |
|---|---|
| `ctx.project` | The `path` and `name` of the tab's folder. When the tab moves into a worktree, its views are drawn again for the new folder. |
| `ctx.$` | Bun's shell, run in that folder. |
| `ctx.open(panel, params?)` | Opens a panel by its full id, or brings the open one to the front. The view pane opens, unless the user closed it in that tab. |
| `ctx.isOpen(panel, params?)` | Whether that panel instance is open in the tab. |
| `ctx.openThread({ key, title?, prompt? })` | Shows the plugin's thread for `key` in the tab. `title` names the tab. A new thread starts with `prompt`. |
| `ctx.run(prompt, options?)` | Runs a prompt on an agent and resolves with its final reply. |
| `ctx.toast(message)` | Shows a short message. |
| `ctx.visible()` | Views only. Whether the view is on screen in a focused Comet. |
| `ctx.thread()` | Views only. The key of this plugin's thread the tab shows, or undefined. |
| `ctx.params`, `ctx.close()` | Panels only. The panel's parameters, and a call that closes it. |

`isOpen`, `visible` and `thread` are reactive. Use `visible` to stop work while nobody sees the view:

```tsx
createEffect(() => {
  if (!ctx.visible()) return
  const timer = setInterval(refresh, 60_000)
  onCleanup(() => clearInterval(timer))
})
```

### Run a prompt

`ctx.run` runs in the tab's folder. No thread shows the run.

```tsx
const GUIDE = {
  type: "object",
  additionalProperties: false,
  required: ["title", "stops"],
  properties: { title: { type: "string" }, stops: { type: "array", items: { type: "string" } } },
}
const [guide, setGuide] = createSignal<{ title: string; stops: string[] }>()
const generate = () =>
  ctx
    .run<{ title: string; stops: string[] }>(`Write a review guide for this diff:\n\n${diff}`, { agent: "claude", model: "sonnet", schema: GUIDE })
    .then(setGuide, (error) => ctx.toast(error.message))
```

- `agent` is `"claude"`, `"codex"` or `"antigravity"`. Without it, the run uses the tab's agent and model.
- `model` is one of the agent's models, by value or name. It needs `agent`. Without it, a run with `agent` uses that agent's default model.
- `effort` is one of the model's effort levels, such as `"low"`.
- `schema` is a JSON schema. The run then resolves with parsed JSON, not text. Claude Code and Codex take a schema. Antigravity does not.
- Codex needs `additionalProperties: false` on every object, and every property in `required`.
- `signal` is an `AbortSignal` that stops the run.
- The run is in Supervised mode, and Comet declines each request the agent makes. The agent can still read files and run commands it treats as read-only.
- The promise rejects if the run fails, if `signal` aborts or if the tab closes. If the plugin starts again, as after an update, the run ends and the promise never settles.
- Each run uses the user's plan. Start one when the user asks for it, not when a view shows.

## Draw a view

A view returns these components. Comet draws each one with its own design. HTML elements do not work.

| Component | Props |
|---|---|
| `Stack` | `direction` (`"column"` or `"row"`), `gap`, `grow` |
| `Text` | `tone` (`"normal"`, `"muted"` or `"strong"`) |
| `List` | None. It holds `Item`s and scrolls. |
| `Item` | `title`, `subtitle`, `detail`, `badge` (`{ text, tint? }`), `icon`, `image`, `href`, `selected`, `onSelect` |
| `Button` | `label`, `onClick`, `variant` (`"primary"`, `"secondary"` or `"ghost"`), `disabled` |
| `TextInput` | `value`, `onInput`, `onSubmit`, `placeholder`, `multiline` |
| `Messages` | `items`, each with `id`, `text`, `author`, `at`, `kind` (`"message"`, `"note"` or `"activity"`) and `incoming` |
| `Markdown` | `text` |
| `Diff` | `patch`, or `sections` |

- `List`, `Messages` and `Markdown` fill the space their parent gives them, and scroll. Inside a `Stack`, give the stack `grow`. For a short note, use `Text`.
- An `Item`'s `icon` is a name from the `IconName` type. `image` is the path of an image file, and takes the icon's place. `href` opens in the browser.
- `onSubmit` runs on Enter, or on ⌘Enter in a multiline field.
- `Markdown` draws images only from local files, named by absolute path.
- `Diff` takes a unified diff, as `git diff` writes it. Past 8 files, every file starts folded.
- `sections` splits a diff under headings. Each section has a `title`, a `patch`, and an optional `label` and `note`. Its files start open.

An import of an image file gives its path:

```tsx
import logo from "./logo.svg"

<Item title="Open in Chatwoot" image={logo} href={url} />
<Diff sections={[{ label: "Login", title: "Check attempts first", note: "Login asks the limiter first.", patch }]} />
```

Each plugin's views show as soon as they are ready. A plugin that takes longer to start or draw does not hold up the others, and its views come later. A plugin has 15 seconds to start, and 10 seconds to draw its views for a tab.

If a view cannot be drawn or takes too long, Comet shows the error and closes the sidebar or panel, or leaves out the card. If a plugin fails to start or stops, Comet shows the error, and the plugin stays off until its files change or the plugins reload.
