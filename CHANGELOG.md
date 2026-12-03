# Changelog

All notable changes to Comet are listed here. Changes go under `## Unreleased` until they ship. The release workflow publishes the section for the version in `native/Cargo.toml` as that release's notes.

## Unreleased

- A double click on Send no longer stops the agent. Comet ignores a click on Stop for 0.4 seconds after a click on Send.
- A Codex reply that a dropped connection cut short no longer stays above the full reply.
- An answer stays in view when the agent ends its turn with a short note after it, such as "Pushed.". Before, the fold hid the answer.
- Comet finds tools in Homebrew's folders and `~/.local/bin` when the login shell does not answer at start.
- A failed Antigravity edit reads as failed, without the diff it never applied.
- Antigravity's plan usage shows in the tab bar, as Claude's and Codex's does. It needs agy 1.5.22 or newer.
- Review scrolls to the end of a long line that does not wrap. Before, the end could be out of reach until the line came into view.
- In full screen, the first tab lines up with the edge of the panes below it.
- A plugin view updates when the plugin changes a store in place, such as with `reconcile`. Before, a list such as a conversation's messages kept showing what it showed first.
- A new session starts in the repo's main checkout, even when the tab in front works in a worktree.
- A change to the tabs that Comet cannot save no longer blocks every later one. Before, new tabs could not open a thread or send a message until you restarted Comet.
- A thread with nothing to show, such as one that only ran `/mcp`, no longer shows the start screen, where picking a project or a checkout failed.
- A thread opened from the palette runs in its own folder. Before, a worktree's thread could open in the main checkout.
- A message sent while Comet makes a tab's worktree stays in the composer. Before, it started the thread in the folder the tab was leaving.
- Opening a past thread in a tab drops the tab's "New worktree" choice.
- A tab opened in a folder that is gone is left out, and the other changes to the tabs are kept.
- A reopened tab keeps its thread when the tabs change before it is back.
- Recent threads follow the tabs as they open and close a thread, and the list is right after a fork or a delete.
- A message sent while a thread moves into a worktree runs to its end. Before, it could be lost.
- A message sent while a tab's worktree is made waits in the queue when it does not stay in the composer, and a second worktree is not made.
- A message that does not go out comes back to the composer.
- Comet makes no worktree for a folder that is not committed, since the worktree would not have it.
- Comet deletes a worktree only when you remove it. One made for a message that could not go out stays, and the error names it.
- A message goes out only in the thread it was sent in, with the model and permission mode its tab has when it goes out.
- Messages sent at the same time go out one turn at a time, in order.
- A thread moves to the folder its agent asked for last.
- Git no longer makes Comet wait for a program that a hook of the repo left running.
- A thread being deleted leaves Recent threads at once.
- A plugin's thread comes back in a reopened tab as another tab left it.
- A fork opens beside the tab it came from.
- A tab that reopens shows its plugins' sidebar, panels and cards again.
- What waits in the queue when you clear a thread stays there for you to send.
- A rewind changes only the thread it was asked for, and what you send meanwhile goes out after it.
- A message sent while a plugin's thread is shown again joins the turn that runs there. Before, it could be lost.
- A run without a window, such as `--script`, no longer overwrites saved drafts.
- Review and an open file read again when their tab moves to another folder, and Review when another thread takes the tab.
- An error about something else no longer puts a message that waits for its worktree back in the composer.
- A plugin's text field keeps every letter you type, however late the plugin answers. A field the plugin does not set keeps its text.
- Comet uses a newer Rune:
  - The text caret blinks, and rests after a minute.
  - A task marked `- [~]` draws as in progress, and a table too wide for the thread fades where it is cut.
  - Mermaid diagrams are more compact, with code in their labels.
  - A thread you scrolled up stays where it was when its window shows again.
  - Comet redraws only what changed, and scrolls more evenly.
  - A paragraph in a reply wraps as each line fills. So it may end on a short last word, where before Comet balanced its lines.
  - Code blocks that a streaming reply has finished are no longer rebuilt as more of the reply arrives.
  - macOS 27 no longer marks Comet as Not Responding in the Dock while it opens.
  - Text an input method is still composing survives a change of input source.
- Inline code that runs over a line in a reply no longer gains spaces, and a `\` at a line's end no longer shows.
- Dialogs have rounder corners, as OpenCode's do.
- Remove worktree counts uncommitted work in the whole worktree when you press it. It also says when ignored files go, when commits no branch has go, and when Git could not say. Before, it could delete work without a word.
- Comet does not remove a worktree while another checkout, or another tab's folder, is inside it.
- A worktree removal that stops partway can be tried again. Before, Comet said it was the main checkout. Removing one first ends its tab's terminals and the commands that run in it.
- A question no longer takes the message you are typing. The answer has its own text, and your message and its images come back when the question ends. To answer in your own words over a message, pick "Type your own answer".
- When two questions wait, the first stays until it is settled.
- Codex stops when you close its tab while the thread or the turn is starting. Before, it went on unseen.
- A message sent to Codex after Stop goes out once the turn has stopped. One that Codex refuses goes back to the queue. Before, both could be lost.
- One unreadable file, an empty repo in the project, or a CRLF file under `core.safecrlf` no longer stops Review from recording changes. Review says why when it could not record a turn.
- The Space card no longer says None when Git could not count changes, and Restore branch then asks first.
- A new worktree is used when only the repo's post-checkout hook failed, and Comet shows the hook's error. Before, each send left another worktree. The hook may run for 10 minutes.
- A task handed to Claude waits for the turn that uses a subagent's late report.
- A thread whose saved session Codex or Antigravity no longer has says so, and the next message starts a new one. Before, every message failed.
- An Antigravity turn that goes silent for 15 minutes ends. It completes if the reply was finished.
- An Antigravity reply no longer splits in two when a running command reports.
- A steered Codex turn keeps its changed files after a restart. So does a Claude turn followed by a message that missed it.
- Enter in the `@` list no longer sends the message before the files arrive. It picks the top file when they do, and the list keeps the files that still match while you type.
- File names with accents or quotes show as they are in the `@` list, ⌘P and links. A file with a merge conflict lists once.
- A link to a file, in a reply or in a Markdown file's preview, opens the file in the view pane.
- Code in a link, in a code block in a list, and names such as `__init__.py` show as written in a reply.
- A command's label names its program past comments, tests, subshells, quoted variables and wrappers such as `timeout`.
- A large file with one line shows its start. Before, it opened blank.
- A carriage return in a file no longer moves part of its patch to the next file in Review.
- A message Codex accepts and then drops as you stop the turn goes back to the queue, or out with the one you send after the stop. Before, it stayed in the thread and Codex never read it.
- Remove worktree also counts the edits a rebase set aside, and names the repos inside the worktree, which go with their commits. It says no branch stays when the branch has no commit.
- A folder Git cannot read is left out of Review. Before, its new files looked deleted and its edits undone.
- When a question ends while you type an answer, what you typed moves to your message, and the keyboard leaves the field, so nothing goes out by accident.
- Tab reaches a folded question's header, so the keyboard can unfold it.
- A task Claude Code hands to another agent can run for an hour. Before, it was stopped after 60 seconds.
- Agents, commands and terminals no longer see the token that guards Comet's core. With it, any of them could have done what the app can, such as answer a permission request.
- The terminal is much better:
  - Opening or showing a terminal gives it the keyboard. ⌃` goes to the last one and back. File > New Terminal makes another.
  - Ctrl+C works while output streams. Output draws once a frame, and a program that prints faster than Comet reads waits, so memory no longer grows.
  - Reverse video, dim, hidden, strikethrough, every underline style and combined accents show. Colours follow Comet's theme, in light too, and a program can ask for them and set them.
  - Columns stay in line after symbols such as `⏺` and `⎿`. Box, block, Braille and Powerline characters join.
  - The cursor takes the program's shape, colour and blink, and is hollow while the terminal is not in use.
  - Option and ⌘ with the arrows, Shift+Tab, Shift+Enter, Ctrl with punctuation, and modified arrows and function keys send what other Mac terminals send. Shift+Page Up and ⌘ with the arrows look through the history.
  - ⌘F finds in the history. A ⌘ click opens a link or a file, which underlines under the pointer. A right click opens a menu with Clear in it. A scroll bar shows as you scroll.
  - A drag past the edge scrolls, Shift+click extends the selection, Option+drag selects a block, and ⌘A selects all.
  - A paste cannot escape its brackets and run a command. One of several lines asks first, in a program that does not bracket pastes. Dropped files go in as their paths.
  - A program that tracks the mouse hears every button, and one that asks hears the terminal gain and lose focus.
  - ⌘W with the keyboard in a terminal closes only that terminal.
  - A terminal closes as you end its shell. One whose shell failed at once keeps its screen, and Return starts another. Its tab shows the title its program sets.
  - A program that dies while it draws no longer leaves the terminal frozen.
- A message or a thread with large images no longer stops Comet with "The core stopped." The images of one message may come to 12 MB.
- Closing Settings or the view pane returns the keyboard to the composer, or to the terminal it was in. Before, it landed on Send, and Space sent the draft.
- After a click in the thread, what you type goes to the composer, and Escape twice stops the agent.
- Tab reaches buttons on every Mac. Before, macOS's default setting kept it to the text fields.
- A tab shows as the mouse button goes down.
- A first message for a new worktree waits as a bubble while the worktree is made. It survives a quit, and Remove cancels it.
- Messages that waited when you quit or closed the tab wait for Resume. Before, they went out by themselves later. A steered message the agent had not read goes back there too.
- Picking `/model` or `/clear` keeps the rest of the message, and picking a file or a skill keeps undo.
- A rewind puts the message back in the composer only once the thread went back.
- A quit saves the last words of a draft, and a closed tab's draft survives a restart.
- Escape on the `/` or `@` list closes it for that mention only. A held Escape counts as one press.
- Any file or folder can be dropped or pasted into a message. It goes in by its path.
- The `/` list shows skills added since Comet started.
- A message that starts with a path, such as `/tmp/x`, is no longer taken for a command.
- A set of questions has a Back button.
- A tab says when it waits for you and when its turn finished out of sight.
- The window opens where it was, at its size, and in full screen if it was.
- The window opens in your theme and fonts. Before, its first frames drew in Comet's defaults.
- Comet bundles no fonts, and draws in macOS's own where Settings name none. Before, it drew in Geist and Geist Mono.
- Switching tabs keeps your place in a thread, and Review keeps its folds and its place.
- An open file and Review read again after a turn, and as you come back to Comet. Coming back also refreshes usage and the Space, and tells plugins.
- The pane's tabs scroll, so the + and the toggle stay in sight.
- A thread takes a new colour theme at once. The window's own parts, such as its menus, follow Comet's light or dark.
- An image in a thread you reopen keeps its shape. A reply shows an image it names by its path on this Mac.
- Tool output shows without its escape codes. Long lines of an edit wrap, and a command can be selected.
- A click on the minimap puts the message at the top.
- An error of several lines no longer draws over its neighbours.
- A long thread scrolls and streams with less work, and the tab in front reads its thread first at launch.
- Images, files and terminals free their memory once nothing shows them.
- A plugin that does not build shows its name and the reason. Before, the error said only "Bundle failed".
- A message that waits in a plugin's thread waits in one tab only. Before, a reopened tab could bring it back, and it could go out twice.
- After a rewind that Git could not record, Review starts again from the next message, and Comet says so. Before, the next turn listed the files the rewind put back.
- A Codex that refuses Comet's first message is stopped. Before, it kept running, and the next request started another.

## 0.3.1

- Review's scope menu and the menus in Settings show their options again. In 0.3.0 they opened as an empty strip with only a check mark.
- A link in your own message opens in the browser, as a link in an error does.

## 0.3.0

### Threads and the composer

- An agent can open a file at a line, or Review on a diff, in the view pane beside its thread. Review reads the changes again first, so it shows the agent's latest edits.
- A `/` that starts any word in the message lists the agent's skills and commands. Comet's own commands, such as /model, still list only at the start.
- A message sent while Claude Code worked goes back to the queue when Claude Code exits or you Force stop the turn before Claude Code reads it. The queue pauses, as after a Stop or an error, so you can send, edit or drop it. Before, it stayed marked as waiting and was lost.
- A link in an error opens in the browser.
- A thread whose cut text ended inside an emoji shows again. Before, half an emoji made the app drop the message, and a restored Claude thread could open empty.
- A code fence closes only on a bare run at least as long as its opener, so a ```` ```ruby ```` line inside a four-backtick block stays code.
- A thread's context ring stays after a rewind, a thread switch by a plugin, or a reply that ends while a long thread loads.
- Thread search matches a thread's branch and that branch's pull request: its number, title and link. A search from the palette's root covers every recent project, up to 100 threads.

### Agents

- Comet closes a Claude Code process that has sat idle for 20 minutes, which frees hundreds of megabytes per tab. The next message resumes the same conversation, with its settings and the approvals you gave for the session. A turn, a waiting request or background work keeps the process up.
- A task handed to Claude or Codex passes on why a hook stopped its turn, along with its answer.
- Codex in Full access runs commands it deems dangerous, such as `rm -rf`, without asking. It still asks about network access its settings do not allow.
- A Codex approval names the host a command wants to reach, and every path a permissions request asks for.
- A Codex command whose turn ended without its result shows that it did not finish, unless it still runs in the background.
- An Antigravity turn stays open while a command it left in the background runs, and Stop ends that command. A reply Antigravity starts by itself shows as its own turn.
- Antigravity runs Comet's own tools, such as handing a task to another agent, without asking.
- Antigravity's errors read better. An HTTP error shows its message, a used-up quota says when it resets, and an account check links to Google's page for it.
- An Antigravity turn fails if Antigravity does not answer within 90 seconds as it starts. Stop also ends a turn whose agent is still starting.

### Plugins

- A plugin can run a prompt with `ctx.run` and get the agent's final reply, as parsed JSON when it gives a schema. The run shows in no thread, and Comet declines every request it makes, so it cannot edit files.
- A plugin's `Diff` can split its files under headings with `sections`, which scroll as one diff.
- The view pane's terminal button has a menu with New terminal and the panels the project's plugins offer.
- A plugin's sidebar and the view pane resize by dragging the edge between panes. Comet keeps the widths across restarts.
- The plugin API is now 0.2.2.

### The app

- Hold ⌘ alone for a moment, and the first nine tabs show their ⌘1 to ⌘9 numbers.
- Comet has a third colour theme, Dracula, with Alucard as its light flavour.
- Settings' sidebar rows light up on hover as OpenCode's do.
- Comet runs on a newer Rune:
  - It fixes a crash on macOS 26.
  - A GPU hang or failure no longer leaves the window black or stuck.
  - The first window shows sooner.
  - Long replies lay out faster.
  - Scrolling is smoother.
  - Popovers and menus behave better: focus returns after a dialog, a right-click outside closes them, and panels beside their anchor fit the window.
  - The Window and Edit menus gain Zoom, Bring All to Front, Start Dictation and Emoji & Symbols.

## 0.2.0

- Settings → Projects lists recent projects and any project with a saved name, colour or icon, as well as those open in tabs. A worktree's tab lists its repo. Before, it listed only the projects open in tabs.
- Settings → Plugins lists the same projects as Settings → Projects to turn a plugin on in. A worktree shows as its repo. Before, it listed only the projects open in tabs, and a worktree tab as its own project.
- Settings → Plugins shows Update only when a plugin has a newer version or commit to take, and names it. A plugin from npm shows its package as its source. Before, it showed its version range.
- Settings → Plugins sets where a plugin runs with one choice, Everywhere or Some projects, and lists projects one line each, with their mark. Before, each project took a tall row of its own beside an Everywhere switch.
- `comet plugin` takes a plugin's package name as well as its name, and says which plugins there are when a name matches none. It says when a source is installed already, and when a package is not on npm. It refuses an option a command does not take.
- `comet plugin remove --purge` removes a plugin's settings too. Without it, `remove` says where the settings stay.
- Ctrl-C during `comet plugin add`'s questions skips the rest and says the plugin is installed. Before, it ended the command with no word.
- Comet installs the `comet` command into `~/.local/bin` when it starts, so a Comet from a release has it too. Comet.app carries it, so it updates with the app. A `comet` that is already there stays.
- Settings → Plugins shows each plugin's settings and saves them, and marks a plugin that needs setup.
- When a plugin's source folder is gone, the error names the plugin and says to remove it. Before, every install failed with Bun's error about a missing folder.
- `comet plugin add` asks for a plugin's settings in a terminal, and `comet plugin set` lists and sets them.
- Installing a plugin from a folder reached through a link, such as one in /tmp, no longer breaks the next install.
- A plugin can list settings in its manifest and read them with `comet.settings.get`. A change reaches the running plugin without a reload. The plugin API is now 0.2.0, so a plugin built for 0.1.0 must allow 0.2.0.
- A plugin's Markdown draws images from local files. Before, every image drew as a broken image and its alt text.
- `comet` with no folder opens the folder it runs in. `comet "<prompt>"` opens a new tab there and sends the prompt on the default agent and model.
- Settings has a Plugins page. It installs, updates and removes plugins, and turns each on everywhere or per project. A `comet://plugin/install?source=…` link opens it with the source filled in, and installs nothing until you press Install.
- `comet plugin` installs plugins from npm, git, a tarball or a folder, and updates, links and removes them. It turns a plugin on in a project or everywhere. A running Comet picks up the change without a reload.
- A plugin can carry a manifest, the `comet` field of its `package.json`, with its name, title and the plugin API versions it works with. Comet does not start a plugin that needs an API it lacks.
- Plugins can draw a diff with `Diff`, which takes a patch and draws it with the diff view Review uses.
- A long file name in Review's file header shortens with an ellipsis. Before, it ran over the status and the line counts.
- A task list's checkbox in Markdown has a gap before its text. Before, the box touched the text.
- A plugin's Markdown scrolls when it is taller than its panel. Before, the panel cut it off.
- An Antigravity turn that an API error stopped now shows as failed, with the error's message. Before, the error line showed as Antigravity's reply. A thread whose saved thinking the model rejects says it can no longer go on, so you start a new one.
- Settings reads the Antigravity sign-in from the Mac's keychain, where the `agy` CLI keeps it. Before, it looked for a file the CLI never writes, so a new sign-in could still show as signed out.
- A task handed to Claude waits for the subagents Claude runs in the background, and answers with what Claude says once they finish. Before, it returned Claude's "still running" message. A task that is stopped between turns now reads as stopped, with its last report.
- When a Codex hook stops a turn, the thread shows the hook's reason. A delegated Codex task that a hook stops reads as failed, with that reason.
- A Claude subagent that is resumed keeps the steps and summary of its earlier run.
- Comet runs on a newer Rune. Long threads lay out their Markdown faster. A scroll area inside the thread no longer traps the mouse wheel. Icons follow OpenCode's current catalog, so a command step shows a boxed console mark and Changes shows a plain ±.
- A plugin's messages draw their Markdown, and their links open in the browser.
- An agent can show a visual in the thread: a table, a bar or line chart, a Mermaid diagram and buttons for what to ask next. It sends the data and Comet draws it. A press of a button sends its text as your next message. Claude and Codex have it. Antigravity does not, because its tool calls do not say which tool they call.
- A Mermaid block in a reply draws as a diagram.
- An image file opens as a picture in the view pane, fitted to the pane. A pinch or ⌘ and the wheel zoom it, and the wheel or a drag pans it. PNG, JPEG, GIF, WebP, BMP and ICO files open this way.

## 0.1.0

- Desk is now Comet, with a new logo. On its first start, Comet moves your data from `~/.desk` to `~/.comet`. Quit Desk first, because Comet does not start while Desk runs. Links use `comet://`, the command is `comet` and environment variables start with `COMET_`. Plugins import `@comet/plugin` instead of `@desk/plugin`.
- Comet works in Git worktrees. A new tab can start its thread in the main checkout, in a worktree that exists, or in a new one under `~/.comet/worktrees/`. A Claude or Codex thread moves into a worktree when you ask the agent to work in one. A repo shows once among recent projects, with the threads of all its worktrees.
- Comet runs Antigravity as Google's `agy` CLI. Settings installs it and updates it from Google's release channel. Antigravity offers Supervised, Auto-accept edits and Auto.
- Comet has a second colour theme, Verdigris by Karan Sharma, with a light and a dark flavour. Settings › Appearance shows each theme as a card. Mode tiles for System, Light and Dark replace the Theme menu.
- The session header has a button for the project's MCP servers and skills, for Claude Code and Codex. A server turns on or off from its row. Settings no longer has MCP servers and Skills pages.
- A Markdown file opens as a rendered preview. A switch in its header shows its source.
- Tabs can be dragged to a new place. A middle click closes a tab. `/rename` in a Claude thread renames its tab.
- Search in the command palette ignores accents and full-width letters. ⌘P and ⌘⇧O switch the open palette between files and threads.
- In a terminal, Option works as the Alt key. A terminal draws again only the rows that changed, and a screen reader reads it row by row.
- A stop says when it waits, and offers Force stop if the agent does not answer. Retry notices show while an agent retries and go when the retry works. A Codex turn that hears nothing for 10 minutes after a retry fails.
- A message steered into a Claude turn says "Waiting to steer" until Claude takes it in. Claude Code's notices, plugins it could not load, and MCP servers Codex could not start show in the thread.
- Codex in full access accepts MCP prompts. A Codex turn asks for the reasoning summary that Codex's config sets. An image Codex makes shows as a step with its prompt.
- Review and the Space card read more kinds of changed files correctly, and count changes the same way. When they cannot read the changes, they say why.
- Comet starts, quits and runs Git faster. A thread's first message waits at most 5 seconds for its checkpoint. Comet gives back memory while it sits idle.
- Comet runs on a newer Rune, with faster text layout and better screen reader and input method support.
- Tool calls, subagents and turns no longer stay running after an agent stops, exits or fails.

## 0.0.1

- The first release of Desk, a Mac workspace for coding agents. It is a native app built in Rust with Rune. The thread, tool calls and diffs render as UI, not as a terminal.
- Desk runs Claude Code, Codex and Antigravity. Each uses the login and the plan it already has on this Mac. No API key is needed. One agent can hand a task to another, and the answer comes back to the thread.
- Tabs from several projects share one window. Each tab keeps its thread, its draft and its view pane. Messages can carry images, `@` files and `/` commands, and can steer or queue while a turn runs.
- A thread can be rewound, forked, renamed or deleted. Review shows the thread's, Git's, the branch's or the last turn's changes. Subagents and background commands each have a card.
- Plugins in `~/.desk/plugins` add sidebars, panels, cards, setups and commands. `docs/plugins.md` describes them.
- `mise run install` builds Desk.app and installs it in `/Applications`. `desk <folder>` opens a folder in the running Desk.
