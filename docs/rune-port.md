# Moving the app to Rune

Comet's UI moved from Electron and Solid to Rune, Anomaly's Rust framework. The app lives in `native/`. The Bun core stayed as it was, with the Agent SDK, Git, PTYs, commands and plugins. The protocol stayed JSON over one loopback WebSocket.

The work went in phases, and all of them are done. The Electron app stayed the shipped Comet until the last phase, which removed it. This file records the move and the gaps Rune still leaves.

## Why

Spikes on this Mac compared a Rune build with the Electron app:

- Scrolling the same long thread missed 0.9% of refreshes at 120 Hz in Rune, against 4.8% in Comet Dev. The worst hitch was 33 ms in Rune and 309 ms in Comet Dev.
- The whole Rune app used about 101 MB with one long thread. Comet Dev's renderer alone used 361 MB.
- libghostty-vt parsed plain text 6 to 9 times faster than ghostty-web, the engine Comet's terminal uses today.

## Phases

### Phase 1: Foundation (done)

- A `native/` crate, pinned to a Rune rev of `dev`.
- Rust protocol types for the messages the app reads.
- A core client: it starts Bun, reads the port and the token from the core's first line and connects over the WebSocket.
- A theme module that lays Comet's palette over the OpenCode kit, as `index.css` does for `@opencode/ui`.
- A window with Rune's tab strip, ⌘1 to ⌘9 in the View menu, and a single instance.
- Done: it opens, starts the core and lists the saved tabs.

What changed from the plan:

- The protocol types are written by hand, not generated. TypeScript 7 ships no JS compiler API, and a generator would need a second TypeScript or a schema toolchain. `protocol/src/fixtures.ts` holds one message of each type the app reads. The typecheck holds it to the protocol, and the native tests decode it.
- The fonts were first the OpenCode theme's, Inter and IBM Plex Mono, because Geist's npm package ships only woff2, which Rune does not read. The app then carried Geist's variable TTFs from Vercel's repo. It now bundles no font and draws in macOS's own.
- The client does not reconnect. The Electron app's client does not either.
- The theme is a module in the crate, not a crate of its own.
- The single instance is a file lock in the instance's folder. Rune's `single_instance` covered only Windows then, so a second launch exits. `bin/comet` hands a folder to the running Comet through a `comet://open?dir=` link instead, which the bundle declares.

### Phase 2: Thread

Done so far:

- Tabs: new (⌘T and the + button, ⌘-click opens next to the active tab), close, reorder by dragging, reopen (⌘⇧T) and Open Folder (⌘O). The app sends `tabs.save` with whole tabs: fields it does not read travel back unchanged.

- The core lays out each thread's rows and sends them as `session.rows`, after a thread's history and whenever an event changes them. Rows hold item ids. The Electron app puts its items into them (`resolveRows`), and the native app will too.

- The core names each step: tool and thinking items carry their `kind` and `label`, and each group row its `summary`. The rules moved from the app's `work.ts` to the core: `core/src/agents/steps.ts` names the steps, and `core/src/thread-rows.ts` sums each group.

- The thread, read-only: every row kind from the core's rows, drawn as `thread.tsx` draws them, inside `virtual_rows` with each row kept by `memo`. Folds, groups and steps open and close. It follows live events and text deltas, sticks to the bottom while it grows, and counts the working head's seconds. The session's header shows the project and the tab's title.
- `cargo run -- --snap thread.png --scene thread` renders a sample thread without a core, for checking the look.

- Sending: the composer, follow-ups while Claude works (steer or queue, ⌘ for the other), Escape twice to stop, permission answers, Claude's questions and the queue. A real turn runs through the core in `cargo test real_turn -- --ignored`.
- The model picker: model, effort, speed and permission mode, as `model-picker.tsx` has them.
- The start screen: the wordmark, the composer, the project switcher and branch, and recent threads to continue.
- What the running turn does now, after T3 Code: a stop that waits, with Force stop once the agent does not answer, and a retry of a failed request. Both show as quiet lines above the composer.
- The branch notice, after T3 Code. Once the user types, it says the project left the branch the thread last ran on, and Restore branch switches back. With uncommitted changes, it asks first.

Still to do:

- Each message's copy button and time, images in messages and the shimmer on running labels.
- The permission row's "More" menu: rows are built in `memo`, which has no overlay layer, so its choices show as buttons.
- The wordmark's fade toward the bottom, and number keys for Claude's options.

- The composer: text, the `@` and `/` lists, pills, images and drafts.
- Done when you can hold a real session in it.

### Phase 3: View pane

Done so far:

- The view pane beside the thread, opened by its toggle or ⌘\\, with a tab for Review and one per open file.
- Review: the scope picker, the counts, unified or split diffs, drawn by rune-kit's `DiffView` from the core's patches. It reads again when a turn ends.
- The file view: a file opened from the thread's changed files, with numbered lines and the line it opened at marked.

- Terminals in the pane. The + button and the menus make one. Ctrl+` goes to the one used last, or makes the first, and goes back to the composer. A terminal closes as the user ends its shell. One whose shell ended before it was given a line, or was killed, stays, and Return starts another. Its tab shows the title its program sets. The shell runs in the core, as before. The core gathers what it prints for a few milliseconds, and stops the terminal with `tcflow` while the app has too much of it to take, since Bun's `Terminal` cannot pause. The app reads the screen into rows once per frame that draws it. The screen comes from `alacritty_terminal`, a pure Rust engine, behind `terminal.rs`, until Rune has a terminal of its own. Rune's `grid` draws the screen as one element, with each character the code font may not draw one cell wide pinned to its column. Box-drawing, block, Braille and Powerline characters are vectors in `GridRow::shape`, from OpenCode's table. A cell is whole device pixels, so they meet. A row is shaped again only when it changes. Keys follow xterm's encoding. As in Mac terminals, Option with the arrows moves by word, ⌘←, ⌘→ and ⌘⌫ edit the line, and Shift+Enter sends Escape and Return. ⌘V pastes, bracketed when the program asks. Without brackets, a paste that would run commands asks first, as several lines from the input method do. Dropped files go in as quoted paths. A drag selects text, a double click a word, or a whole address or path, and a triple click a line. Option selects a block, Shift and a click move the selection's end, and a drag held past the edge scrolls. ⌘A takes all, and ⌘C copies it. Shift+Page Up and Shift+Page Down look through the history, as ⌘ with those, the arrows, Home and End do. A scroll bar shows over the right edge as the user scrolls or points at it. ⌘ underlines the link under the pointer, and a ⌘ click opens it: a program's own (OSC 8), whose target shows first, an address, or a file that is there. A relative path starts at the tab's project, since the engine does not read the shell's folder (OSC 7). A right click opens a menu, with Shift where the program tracks the mouse. Its Clear drops the history and the screen, and keeps the line being typed. ⌘F finds words in the screen and its history, a slice of it a frame. Return and ⌘G go on, and back with Shift. A program that tracks the mouse hears presses and drags of every button and the wheel in xterm's encodings. With Shift, a drag still selects and the wheel still scrolls back. In a full-screen program that does not track the mouse, the wheel sends arrow keys. The input method works at the cursor, for accents, CJK, emoji and dictation.

Still to do:

- Syntax colours in the file view, and Review's per-file "open" button.
- In the terminal, the Kitty keyboard protocol and modifyOtherKeys. `alacritty_terminal` accepts any Kitty flag once it is on, and some ask for key releases and for the key's other characters. It keeps no modifyOtherKeys mode. A program that asks for either hears nothing back, so it uses xterm's keys.
- Done when daily coding work needs no Electron.

### Phase 4: The rest

Done:

- Toasts for the core's errors and notices, refused attachments and the first Escape's hint.
- The command palette (⌘K), opened on threads by ⌘⇧O and on files by ⌘P. It lists themes and settings pages too.
- Cards beside the thread: the Space card, the Commands card and subagents.
- The background commands row above the composer, with its Stop.
- The minimap rail.
- Plugin views: sidebars, panels, cards and setups, drawn from the core's primitives.
- Meters: the context ring and the usage button.
- Settings (⌘,): Providers, Appearance and Projects. Showing a tab closes them, as in the Electron app.
- The session header's MCP button lists the tab agent's MCP servers and skills in the project, after OpenCode's session details: a rune-kit `Menu`, with each list in a `PopupList` beside it. It shows for Claude Code and Codex.


### Phase 5: Switch

Done:

- `scripts/package.sh` builds the native Comet.app: the release binary, the core and Bun in `Contents/Resources`, the icon from `Comet.icon` through `actool`, and the `comet:` scheme. It is signed ad hoc. `mise run install`, the CI and Release workflows and `bin/comet` use it.
- A bundled Comet finds its core in its own resources and serves the main instance, `~/.comet`. Run from the repo, it keeps the `native` instance, since the Electron Comet Dev owns `~/.comet/dev` under a lock of its own.
- `AGENTS.md` describes the native app, its tasks and Rune's headless checks.

- `app/` is gone. Comet's version is `native/Cargo.toml`'s, and its icon is `native/assets/Comet.icon`.

Left:

- The dev instance can take the name `dev`, now that no other Comet owns `~/.comet/dev`.

## Open decisions

- **The tab bar.** Rune's `TabStrip` draws OpenCode's tabs: 13 px medium text and OpenCode's widths. The Electron app draws its own: 210 px tabs with 12 px regular text and the project mark. Either Comet builds its own tab bar in Rune, or the theme changes `ui_compact`, which other components also read.
- **The project mark.** `@opencode/ui`'s avatar draws generated art for a project with no colour or icon. The native app draws the initial on a gray tile there.

## Rune gaps

- No terminal engine. Rune's `grid` draws a terminal's screen and reads it to a screen reader, but Rune parses no output. Comet uses `alacritty_terminal` until Rune adds an engine. libghostty-vt was set aside: its build needs Zig 0.17, which a build can fetch, and the terminal's problems were in Comet's view, not in the engine. The grid pins a wide character to its column's left edge, where it cannot be centred in its two cells.
- `ScrollBar` belongs to a viewport that Rune scrolls. A terminal scrolls in its engine, so it draws a thumb of its own in `terminal_view/scroll_bar.rs`.
- Rune's `grid` clips a row's text to the row and gives that clip the round corners of the card around it. Inside `clip_rounded(12.0)`, the corners cut the first and the last column of every row. Fills, shapes and pinned cells are not cut, so Comet pins both columns.
- Rune now gives ⌘Q to an app menu item that claims it (f6e9b956). Comet has not built its press-twice quit yet.
- Markdown messages are their own selection group, so a drag stops at a message's end. `.selection_group(false)` works around it.
- `Collapsible` builds its content even when closed.
- `DiffView` scrolls on its own, so it needs a height inside a thread row.
- rune-kit's `DiffView` now takes a file header, a syntax theme and a code font (78a590a0, 5e70c2ef). A file header of the caller's own draws without the kit's fill and rules, at the height `header_height` sets (427ffc2ce). Comet still keeps a copy of it in `native/src/diff_view`. The copy splits a diff into sections (`set_sections`, `section`). It draws hairlines between files and a fade for rows that leave. Its folds and its place outlive a read and a tab switch. Upstream's `code_font` also sets the row height from the font, which the copy does not.
- rune-kit's Markdown takes paragraph, heading, list, quote, rule and table margins (46f334ef, 0a52d92c). Comet sets none yet, so they are 12 points where the Electron app sets 10.4.
- rune-kit's Markdown draws an icon only before a link to a web page, so a file link in a reply has no file icon.
- A growth stack cannot grow virtual rows open, and holds removed rows 0.15 s before it closes up. Review's files fold at once for this.
- rune-kit's Markdown keeps inline code on one line only in justified text (`Markdown::justify`, 3946739b0). Comet's replies are not justified, so inline code wraps at its spaces.
- rune-kit's Markdown wraps its paragraphs greedily (0fe180b4), whatever `set_pretty_wrap` says. So a reply's paragraph may end on a lone short word, which OpenCode's `text-wrap-style: pretty` avoids. In exchange, a streamed paragraph does not break again when it ends. Rune's only other wrap is `Markdown::justify` (3946739b0), which also justifies the text.
- A rune-kit `Menu` takes no maximum height, so a long submenu grows as tall as the window. The header's MCP servers and skills open their lists beside the menu in a `PopupList`, which takes a maximum height, not in a submenu.
- A truncated text draws only its first line, but takes the height of all its lines. Text with newlines makes its row tall, so Comet passes one line to `.truncate()`.
- rune-kit's `Dialog` has sizes of its own. The Large size of `@opencode/ui`'s dialog is 680 by 600 px on `bg-base`, with X-large at 880 by 680 px (OpenCode 46744b64, 8bb7fab2, 56625a3e, 40f7e4da). `Dialog::width` and `Dialog::height` (8f43e059c) can set those sizes. Comet has no dialog that large yet.
- Rune reads a labelled `role("separator")` to VoiceOver as a splitter (4a323ffa7), since AccessKit has no separator role. The thread's "Context compacted" line reads so.
- `El::on_key_preview` (dd9f9886) hears a key before a focused field does. A native menu takes its key equivalents before it and before `App::on_key_capture` (12223125). Since fbb516383, an item marked `MenuItem::keys_first` lets the window's handlers hear its keys first, and runs only if none takes them. Comet marks no item so. So a shortcut such as ⌘T does not hide the tab numbers, as it does in OpenCode. Today only a change of modifiers does. Whether the standard Edit items, such as ⌘C, can take the mark is not checked yet.
- rune-kit has no resize handle of its own. Its grip lives inside `SplitView`, a whole window of another shape. Comet's handle in `native/src/panes.rs` follows `@opencode/ui`'s `ResizeHandle`.

## Comet's design rules

The native app was matched against the Electron app, which was built from `@opencode/ui`. Its look, icons and type carry over. A few rules that are easy to miss:

- Comet's own text is weight 400 on a 1.5 line. Only `@opencode/ui` components use the kit's 440 and 530.
- Every `<Icon>` draws at 15 points, whatever size class it is given (`icons::SIZE`).
- In the design, a border takes room, as in CSS, and an outline drawn as a shadow does not. Rune's borders take no room, so a native element with a design border adds its width to its padding.
- rem values shrink by Comet's 13 pixel root: `@opencode/ui`'s popover radius is 4.875 points, not 6.
