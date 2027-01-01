# Changelog

All notable changes to Comet are listed here. Changes go under `## Unreleased` until they ship. The release workflow publishes the section for the version in `native/Cargo.toml` as that release's notes.

## Unreleased

### Added

- Hovering Rewind shows what it takes away. The message and everything after it fade, and a line marks where the thread goes back to.
- Hold ⌘ while the agent works, and the send button shows the other follow-up, Steer or Queue.
- The palette has "Change theme…". Each theme shows while you are on it. Return keeps it, and Escape puts the old one back.
- A click on the branch in the Space card copies its name.
- A double click on the divider beside the view pane or a sidebar puts the split back.
- The model picker says that another agent gets a transcript of the thread before you pick its model.
- ⌃Return approves a request, and ⌃Delete declines it. Both work while you type a message.
- A request or a question from a subagent names its agent, its task and its branch.

### Changed

- The question before a rewind sits above the message box. Before, it was a dialog over the thread.
- After the first Escape, a ring on the Stop button shows how long a second one stops the agent. Before, a toast said so.
- A queued message moves from the queue to its place in the thread when it is sent.
- The pill at the end of the thread says when the agent works, or when a request waits for you below.
- A tab shows a check for a moment when its thread finishes. The dot of a thread or a subagent that waits for you pulses four times.
- The context meter turns amber as it fills, and red when it is nearly full.
- A jump from the marks beside the thread lights up the message it lands on.
- A toast stays while the pointer is on it.
- Questions, steps and the handoff line open and close with a short motion.
- In a short window, the thread stays in view. A long command, a question and the queue take less room, and a question beside a request starts folded.
- Faint text is easier to read in every theme.

### Fixed

- Codex shuts down when idle, releases finished or failing child threads and open terminals when a session closes, stops polling usage after going idle or signing out, and no longer restarts while the core shuts down.
- Closing a subprocess or terminal ends its whole process group, closes stdin so stdio servers exit on EOF, drains closing processes before the core exits, and stops timed-out commands from hanging on child pipes.
- Antigravity stops waiting indefinitely on stuck or vanished subagents, clears background commands from stopped turns, and plugin runs escalate unresponsive stops to close.
- A hidden window pauses clock redraws and usage polling, narrow windows and Settings skip ticking hidden timers, and signed-out or missing agents skip usage polling.
- Push notifications and remote access timers wake only when needed: `Pusher` arms no idle interval and backs off while you are at the Mac, and `RemoteBridge` runs stall checks only while a client is attached and backs off on bind failures and steady Tailscale checks.
- Hidden or covered WebKit pages detach and suspend media and JavaScript, background page events no longer trigger unnecessary redraws, and closing a file tab releases its page view even before a load finishes.
- A timed-out core startup is killed and paused instead of respawning in a loop, OAuth sign-in waits on `poll(2)` and cancels on disconnect or early failure, terminal edge-drag scrolling stops on reconnect or hide, and a stopped or reconnecting core halts live ticks and spinning indicators.
- Opening a saved thread no longer moves a draft that has only images or review comments to another thread.
- A tab whose turn failed shows a red dot. Before, it looked like one that finished.
- The first Escape shows its ring also while the round button sends a message.
- A message with only review comments also warns that the branch changed.
- The notice of a retry goes away once the agent thinks again.
- A click on the arrow of a question folds it.
- "Show all" no longer shows over a queued message that fits.
- In a narrow window, the header, Review's controls and the message box keep their buttons in view.
- Failing checks no longer show a tick.
- The pill at the end of the thread sits in the middle of the thread when cards show beside it.
- A running time no longer moves the words beside it.
- A task that one of Claude Code's own subagents starts shows under that subagent, and stops with it. Before, it showed beside it and went on.
- The result of such a task goes to the subagent that asked for it. Before, the main agent got it and had to pass it on.
- After you stop a task or a subagent, Comet tells the agent to start a stopped task again only if you still want it. Before, it told the agent to start again what it still needed.

## 0.9.0

### Added

- You can drag the tabs of the view pane to reorder them. Comet keeps the order.
- The view pane has a start page. It opens a terminal, Review, the file tree, the browser, a file or a plugin's panel, and lists the files you closed last. The plus button shows it.
- HTML, SVG and PDF files show as pages in the view pane. HTML and SVG also have their source. A page loads again when its file changes, and from its Reload button. ⌘F searches it. A link to another file opens it in the pane, and a web link opens in your browser.
- The view pane has a browser, for the page your dev server shows. A link to `localhost` in a thread or a terminal opens there. ⌘L goes to the address, ⌘R reloads, and ⌘[ and ⌘] go back and forward. Tabs keep their address, and sites keep their sign-in.
- The view pane has a file tree of the project. A click opens a file. It leaves out what Git ignores, and it needs a Git repository.
- You can comment on the lines of an open file, as you can in Review. The comments go with your next message.
- You can close the Review tab. The start page opens it again.
- A right click on a tab of the view pane closes it, closes the others, or copies a file's path.
- Your Mac can send notifications to a paired iPhone or iPad. Turn them on in the app, in Settings → Notifications. One comes when a thread needs your approval, asks you a question or stops on an error, and only while the Mac is locked or untouched for 3 minutes. The text is encrypted on the Mac, and only your device can read it. A finished turn sends one only if you turn that on. A tap opens the thread.
- You can ask an agent to notify you, as in "tell me when the tests pass". Its message shows as a notification on the Mac, unless Comet is in front. If you are away, it goes to your paired iPhone and iPad.
- If the end of a turn or an agent's message is to reach your device, the Mac stays awake until it was sent, for 5 minutes at most.

### Changed

- The plus button of the view pane shows the start page. Before, it opened a terminal. ⌃` still opens one.
- The source of an open file scrolls sideways to the end of a long line. Before, the line was cut off.
- On iPhone, Settings, Search and Filter moved from the top of Home to its bottom row, beside New Thread.
- On iPhone, one button in that row switches between Threads and your plugins, and a dot on it marks a page that waits for you. Its menu names every plugin that has a sidebar, and one tap opens a plugin that is not open yet. It replaces the dock, so there are no workspaces to pin. Settings → Workspace Icons changes their icons. You can still swipe between the pages.
- On iPad, the switcher in the sidebar names every plugin that has a sidebar, and one tap opens a plugin that is not open yet. You can pin a plugin that is not open.
- A long queued message, or a subagent's long task, has a Show all button at the end of its last line. Before, a click anywhere on the message opened it.
- After a click in Review or in an open file, the arrow keys move from line to line, and Return comments on the line. They no longer scroll there. The page keys still do.
- A plugin's sidebar and the view pane keep their share of the window as the window resizes. The sidebar has no maximum width any more. Pane sizes start from the defaults once after this update.

### Fixed

- Comet no longer keeps the Mac busy with Codex in a repo with many worktrees. Each time it read the repo's threads, it asked Codex once for every worktree, and Codex read all its saved sessions each time. Now it asks once. The list shows the 200 newest Codex threads of the repo, as it does for Claude Code.
- What an agent opens in the view pane no longer covers a comment while you write it. Before, the keys you typed next went to the message.
- A search for a file no longer offers files you deleted.
- A link in an error keeps a square or curly bracket at its end if the link opened it, as in `http://[::1]`.
- Comet no longer freezes for a second or more, 5 seconds after its core starts. It looked for images no message uses, and read every stored item in one go. Now it reads them in small steps, so terminals, tabs and replies go on.

## 0.8.2

### Fixed

- On iPhone and iPad, a project's icon now shows when it is an SVG file. Before, the project's letter stood in for it. The Mac must run this version too, since it draws the icon for the phone.

## 0.8.1

### Fixed

- When a command of an Antigravity subagent needs your approval, it no longer shows a second time as a step of the thread. It shows only in the subagent, and the request still reaches you.
- When Antigravity stops waiting for your approval, the request now closes and the thread names what it skipped. Before, the request stayed open and an answer did nothing.
- After you answer a request from an Antigravity subagent, a new message starts a turn of its own. Before, the thread could stay busy for up to 2 minutes, and the message joined the old turn.
- `comet plugin update`, and Update in Settings, now restart a plugin that was installed from a folder. Before, the old code ran on until you reloaded the plugins.
- When a plugin cannot be installed or updated, the plugins you have stay as they were. Before, a failed update could leave a plugin from a folder at its broken version, or remove every installed plugin's files.
- On iPad, ⌘F now looks inside a step: a thought, a command and its output, and the lines of an edit. It also finds the file names of a changes card. A match opens the step that hides it.

## 0.8.0

### New

- A request from an agent for your approval now sits on top of the message box, with the whole command, the reason and the answers. It no longer scrolls away with the thread. Approve shows a tick and Decline strikes the command through before the request leaves. If several wait, they come one at a time, the oldest first. The arrow beside Approve holds “Always allow this session” and “Cancel and stop the turn”.
- On iPhone and iPad, you slide to approve a request, so a stray tap approves nothing. Decline sits below the slide, and the ••• menu holds “Always Allow This Session” and “Cancel and Stop the Turn”. If several wait, they come one at a time, the oldest first.
- Settings now has a Devices page to allow your approved devices to reach Comet core over Tailscale, with timed QR/confirmation-code pairing, immediate device removal, optional plugged-in awake mode, and per-terminal stream subscriptions.
- Comet's core now runs as its own long-lived process over a private local socket. Quitting the app leaves running turns going, and reopening picks them up.
- Settings has a Core page that shows the core's status, active turns and connected clients, with actions to stop it. `comet core` manages the core and its launchd service from the terminal.
- Dropping the connection or restarting the core keeps the app usable, preserves drafts, and catches up on in-flight turns and terminal output when it reconnects.
- Folder browsing, icons, images, file checks, launch prompts and MCP sign-ins go through the core's single WebSocket connection, so the app no longer reads the core's disk directly.
- Updates through `mise run install` wait for running turns before moving the core to the new version.
- A new app icon on Mac and iPhone: the comet's rings are lit by its head and fade along the tail.
- A paired device shows your Mac by the name you gave it in System Settings, such as “Maya’s MacBook”, not by its network hostname.
- Settings → Devices now says what approving a device grants: full control of Comet on the Mac, with agents, commands, terminals and project files.
- The iPhone app has a new design. Home lists your threads by project, and each row shows what its thread is doing. A thread folds a finished turn into “Worked for…”, as the Mac app does, shows code and diffs edge to edge, and shows the images in a message.
- On iPhone, one sheet picks the agent, model, effort and mode. You start a thread by typing first, and can attach photos, mention files with `@` and run skills with `/`.
- On iPhone, a thread's title opens its project: the changes with a full review, the pull request, the project's commands to run or stop, and the thread's model, mode and context.
- On iPhone, while the agent works, Send uses your default of Steer or Queue. Hold Send to pick, or swipe up on it to send the other way. A slash command always queues.
- On iPhone, `/` offers skills anywhere in a message, as on the Mac. The `@` and `/` lists float above the composer, so the thread stays still.
- On iPhone, a thread scrolled more than two screens up shows a button that goes back to the end. A dot on it says a new message came in.
- On iPhone, a thread that takes more than 2 seconds to load says it is still loading.
- On iPhone, a long thread opens on its last turns, and the earlier ones load above while you read. The core sends a thread to the phone in pages through `thread-pages`.
- On iPhone and iPad, Past Threads in a project's menu lists the threads you closed in that project, and search finds them too. Opening one brings it back as a tab on your Mac.
- On iPad, the thread list is a sidebar beside the open thread or a new thread. The sidebar button hides it, and in portrait it slides over the thread. A narrow window, such as Split View, keeps the iPhone layout. The thread's text keeps a readable width in the middle of the window, with code, diffs and tables a little wider. Space details open in a column beside the thread in landscape, and over it in portrait, and a subagent opens in a popover beside its row. The model picker opens in a popover on its chip. Review takes the whole window, with a list of its files down the left, and a file picked there opens if it was folded. A swipe to the right closes Space details. The Mac's details open in a popover under its name. Settings and pairing open as form sheets. With a hardware keyboard, Comet has the Mac app's shortcuts, listed when you hold ⌘: ⌘T, ⇧⌘O, ⌘1 to ⌘9, ⌘W, ⌃⌘S, ⌘\\, ⌘. and ⌘O. Return sends, ⌘Return steers or queues, and the arrow keys, Return and Escape work in the `@` and `/` lists. With a pointer, a thread in the list shows Close in place of its time. Images dragged from another app drop on the composer.
- On iPhone, a thread's title says how many subagents and background commands run. The project sheet lists them: a tap on a subagent opens its steps, and a background command can be stopped.
- On iPhone and iPad, Settings → Usage shows each agent's plan usage, as the Mac does: each limit with how full it is and when it resets. A limit turns amber at 80% and red at 95%.
- On iPhone and iPad, a draft you are writing is kept when the app closes or restarts: its text and the files and skills picked into it. Attached images are not kept.
- On iPhone and iPad, Comet now renders plugin workspaces, sidebars, panels, cards, setups and commands natively. Open setups appear as persistent top-level swipeable Home pages beside Threads: iPhone uses a progressive bottom micro-label glass bar (hidden at 0 plugins, 3 tabs at 1–2, pinned 2 + More menu at 3+) with Customize Dock and monogram/icon picking, while iPad uses a top-of-sidebar segmented switcher beside the Agent + Panel split. Every page has the same header and buttons, and a dot on the Mac's icon shows the connection. Search on a plugin's page filters the rows of its list.
- On iPhone and iPad, text follows the text size you set in iOS Settings. At the largest sizes, a Settings row puts its value under its name.
- Claude Code, Codex and Antigravity show their real marks on Mac, iPhone and iPad.
- On iPhone and iPad, a thread shows what an agent shows with `show`: tables, diagrams and buttons. A tap on a button sends its text as your next message. Mermaid diagrams, in a visual or in a reply, draw as diagrams. A diagram the app cannot draw shows as its code. Charts do not draw yet.
- A link to a file in a reply is now a chip with the file type's icon before the name.
- ⌘Q now asks you to press it again before Comet quits. The second press counts while the message shows, for 5 seconds. Quit in the menu and in the Dock still quits at once.
- Comet's core now runs on Bun 1.5 and is compiled ahead of time. It starts in about a third of the time and uses less than half the memory. A plugin builds about four times faster the first time. A plugin that does heavy computing may run slower.
- An agent can now manage the subagents it starts with `delegate`, on Claude Code, Codex or Antigravity. A subagent works in the background by default. Its agent goes on with other work, and gets the result in a message. For a short task it can wait for the result, up to 45 seconds.
- An agent can check on a subagent, read what it said and did, and stop it. It can also send it a message, to correct it while it works or to continue it later. The subagent keeps its full context, also after Comet restarts.
- An agent can start a subagent on its own agent, with the same model and effort, and give it a role, such as review or research.
- An agent can give a subagent a Git worktree and a branch of its own, so subagents that work at once do not edit the same files. Uncommitted changes stay out of it. Comet never removes the worktree. In Supervised mode an agent cannot do this, since it makes a branch without asking you.
- An agent can ask a subagent for its result as data, with a JSON Schema the result must match. Each such request gets a result of its own, which the agent can read again later. A schema with a regular expression is refused, since a slow one could freeze Comet. One that would let wrong data through, such as a field with no type or a rule Comet cannot check, is refused too, and the agent is told what to change. A field the subagent left out is never filled in from the schema.
- A subagent can use your MCP servers, whichever agent it runs on. A call that needs your approval asks you in the thread. In a worktree of its own it has the servers you approved and turned on for the project. Its servers stop when its session closes, unless something else uses them.
- A subagent can start subagents of its own, when its instructions say so. They show in the same thread, with their prompts and questions. It reports only after they have reported to it.
- When a subagent asks a question, the agent that started it can answer it. If several questions are open, that agent sees them all. You see the question in the thread too, and the first answer counts. Only you can answer a permission prompt.
- When a subagent finishes, fails or asks a question, the thread shows one quiet line that names its agent and its task. It does not look like a message you wrote, and it cannot be edited in the queue. If the tab gets another thread first, the line leaves the queue, and the agent can still read the result.
- Stop on a thread now stops all its subagents, and the ones under them. It is there while only subagents work. Before, Stop ended only a subagent the agent was waiting for. The agent learns with your next message which ones were stopped, also when you stopped one by itself. A subagent whose own subagent you stop is told at once, and one that stopped too learns with its next message. A subagent that had already reported stays quiet after Stop, also when a command it left running ends.
- When you change a thread's permission mode, its running subagents follow, and so do the ones under them.
- A Claude Code subagent can wait for a background command, such as a test run, before it reports. A command it does not wait for, such as a dev server, keeps running, and the result names it. If Claude Code exits during the wait, the subagent fails, and its result names the lost command.
- Comet closes a subagent's session after 20 minutes with no work and no command running, which frees its process. A later message opens it again with its full context.
- On the Mac, the Subagents card and the lineage menu show a subagent under the one that started it. The card shows nine rows, and the rest scroll inside it.
- On the Mac, a subagent that waits for your answer or approval shows an amber dot and “Needs you”. The headings count those apart from the ones that run.
- On the Mac, when you send your next message, a subagent stays in the Subagents card while it, or another in its tree, runs or waits for you. The lineage menu keeps the ones an agent started with `delegate` under “Earlier turns”, also after Comet restarts.
- On the Mac, a click on a subagent, in the card or in the lineage menu, shows more of it: the tasks above it, its full title, its agent, model and effort, its role, what started it, its own worktree and branch, the task it got, the subagents it started, and its steps. A question it waits on shows in full. A click on another subagent there shows that one in its place.
- On the Mac, a subagent from an earlier turn opens too, with its task and its steps. Stop for one subagent is now beside its title, not in the lineage menu.
- The title an agent gives a subagent is cut at 80 characters. A subagent that is continued counts its time from its new run.
- On iPhone and iPad, the project sheet and Space details show a subagent under the one that started it. The ones an agent started with `delegate` in earlier turns stay under “Earlier turns”, also after Comet restarts.
- On iPhone and iPad, a subagent that waits for your answer or approval shows an amber dot and “Needs you”. The thread's title counts those apart from the ones that run.
- On iPhone and iPad, a subagent's screen shows more of it: its full title, its agent, model and effort, its role, what started it, its own worktree and branch, the task it got, the subagents it started, and its steps. A question it waits on shows in full. A tap on what started it, or on a subagent it started, opens that one.
- A time over an hour reads in hours, such as “2 h 4 min”, and a count groups its digits, such as “1,284 tool uses”.
- On the Mac, Settings → Core says when a new version of Comet is out, and links to its release page. Comet asks GitHub for the latest release when its core starts and then once a day, and sends nothing about you. It does not install the new version.
- On the Mac, a click on an image in a message or a reply opens it at its full size. Scroll or pinch to zoom and move it. Escape or a click outside closes it.
- On iPad with a keyboard, Up and Down in the message box bring back the messages you sent in the thread, as on the Mac.
- On iPad with a keyboard, Escape twice in the message box stops the agent, as on the Mac.
- On iPad with a keyboard, ⌘K searches your threads, as ⇧⌘O does.
- On Mac, a subagent's steps now open up as they do in a thread. You see a command's output, an edit or a whole thought. A failed step shows in red, and notices show too.
- On Mac, ⌘G goes to the next match while you search a thread, and ⇧⌘G to the one before, as in a terminal.
- On Mac, ⌘F now searches everything in a thread: commands and their output, thoughts, edits, errors, notices, subagent reports, changed files and visuals. If a match is in a folded turn or step, it opens.
- On Mac, ⌘F after a click in Review or in an open file now searches there, and a match in a folded file opens it. A Markdown file is searched as it shows, as a preview or as its source.
- On iPhone and iPad, a thread's ••• menu now has Rename, Fork, Copy Session ID and Delete. Hold one of your messages for Fork from Here and Rewind to Here. Comet asks before a rewind or a delete, and a rewind can restore your files too. A fork opens as its own thread, with a link back to the one it came from.
- On iPhone and iPad, a file name in a reply is a link. A tap opens the file, read-only, at the line the agent named. Images open too.
- On iPhone and iPad, when an agent opens a file or a diff for you, its thread now has a button that opens it there too. The button stays in the thread, so it is still there if your phone was away.
- On iPhone and iPad, tap a line in Review to comment on it, and tap another to comment on every line up to it. Your comments go in front of your next message, as on the Mac. They show above the message box, where you can remove them.
- On iPhone and iPad, code in a reply, diffs and files now have syntax colours, the same ones as on the Mac.
- On iPhone and iPad, tap a command to see what it printed, so you can read why one failed. A thread's details list its terminals too, and a tap shows one as it is now. Type a line there, or tap ⌃C to stop what runs. Your Mac's terminals keep their size.
- On iPhone and iPad, you can add, edit and delete a project's commands in the thread's details. Hold a command for Edit and Delete. A command that runs goes on while you edit it.
- On iPhone and iPad, a new thread can start in a new worktree: tap the branch in the new-thread card. The details of a thread in a worktree have a button that removes the worktree. Comet says first what would be lost.
- On iPhone and iPad, Comet now tells you when a thread's folder is on another branch than the one the thread last ran on. It shows once you type a message. Restore switches the folder back, and asks first if you have uncommitted changes.
- On Mac, a subagent that has ended has a button, “Continue in a new tab”. It copies the subagent's thread into a thread of your own, on the same agent and in the same folder. The subagent stays as it was.
- You can now choose Plan for Claude Code, next to the other modes. It plans first, and asks before it runs commands or changes files. Once you approve its plan, the thread goes to Supervised, whatever mode it had before. A subagent on Codex or Antigravity, which have no plan mode, runs Supervised.
- On iPhone and iPad, a project now shows the name you gave it on your Mac. A thread in a worktree is listed under its main project.
- On iPhone and iPad, a project now shows the name, color and icon you gave it, and Settings has a Projects page to change them. A thread in a worktree is listed under its main project. An SVG icon shows as the project’s letter there.
- On iPhone and iPad, Settings has an Agents page. You choose the default agent, what a follow-up does, and the model, effort and mode a new thread on each agent starts with. You see each agent’s version, update it, and install one that is missing. To sign in to an agent, you still use the Mac.
- On iPhone and iPad, Settings has an MCP Servers page. You add, edit and remove servers, turn them on and off, see their tools, and sign in to one in a browser on the phone. A server that a repo brings is still approved on your Mac.
- On iPhone and iPad, Settings has a Skills page. It lists the skills on your Mac by the repo they came from. You install, update and remove them, and add one to another agent.
- On iPhone and iPad, Settings has a Plugins page. You install, update and remove plugins, choose the projects each runs in, and fill in its settings.
- On iPhone and iPad, Comet now uses the color theme you picked on your Mac, also for code. Light and dark stay a setting of the phone.
- On iPad, ⌘F finds text in a thread. It searches your messages, replies, notices, errors, visuals and the name of each step, but not a step's output. A match in a folded turn opens it. Return and ⌘G go to the next match, ⇧Return and ⇧⌘G to the one before, and Escape closes the search.
- On iPad, ⌘P finds a file of the open thread's project by name. The arrow keys and Return pick one, and it opens read-only.

### Fixed

- A long queued message now shows only its first 4 lines above the composer. Click it to show all of it, and again to show less. Before, it filled the window.
- The queue takes at most 40% of the window's height and scrolls, so many queued messages no longer push the composer or a question out of the window.
- Many images on a message now wrap onto more rows, in the composer, the queue and the thread. Before, they ran past the edge. The chips above the composer and the buttons of an approval wrap too.
- A subagent on another agent keeps its background commands running after it reports. If it goes on by itself when one ends, Comet sends its new answer to the thread. Before, the commands stopped as soon as it reported.
- When an agent asks to move its thread into a worktree, Review and `open_diff` show the worktree's uncommitted and branch changes at once. Before, they showed the old folder until the turn ended. The Space card names the worktree the thread moves to after the turn.
- In a project that is a folder inside a repo, opening a file from Review opens the right file.
- A subagent that Antigravity starts on another agent no longer fails after 3 minutes. It works on in the background, and its answer comes back to the thread when it ends.
- On iPhone and iPad, an open thread no longer redraws when an agent writes in another tab, or on each key you type. A reply's text is no longer parsed again each time its row redraws.
- A message to Antigravity starts a new turn once the agent has replied and only a command or subagent it started while answering you still works. Before, it showed as steered into the old turn. The new turn keeps waiting on that work.
- An Antigravity turn no longer stops at a passing `INVALID_ARGUMENT` (400) error from Google after the model has replied. Comet asks the agent to go on once, as it does for a passing 404.
- On iPhone, the `/` and `@` lists close when nothing is left to choose: after a pick, and when the only match is already typed in full.
- On iPhone, a skill's argument hint stays inside the composer and ends with an ellipsis, and the `/` and `@` lists are solid, so the thread behind them does not show through.
- On iPhone, a tap on a skill or a file in the `/` and `@` lists now completes it. Before, the tap fell through to the thread and the half-typed text was sent. A pick also holds while the keyboard is still composing a word.
- On iPhone, a turn the agent starts itself, such as one for a subagent's report, shows as a quiet line, as on the Mac, not as a message you wrote.
- On iPhone, the permission modes have the Mac app's names and descriptions: Supervised, Auto-accept edits, Auto and Full access.
- The Mac app's model picker no longer repeats the model's name in the default entry's subtitle, and capitalises an effort it does not know.
- On iPhone, a thread shows the messages sent on the Mac while the phone was away. A reconnect reloads the open thread without a loading screen, and a return to the app checks that the connection is still alive.
- On iPhone, a queued message's ✕ removes it at once, and a reconnect clears queues that the Mac already sent.
- Opening a thread on iPhone no longer brings its tab to the front on the Mac. The core sends the thread to the phone alone, through `thread.load`.
- On iPhone, a swipe on a thread closes that thread only, a swipe from the left edge goes back from a thread, and a tap or a scroll closes the keyboard.
- On iPhone, a thread too large to load says so and no longer makes the app reconnect in a loop.
- On iPhone, the scroll-to-end button now takes a long thread all the way to its end. Before, a tap often did nothing or stopped short.
- On iPhone and iPad, you can paste images into the composer. They attach to the message, and pasted text goes in as before.
- On iPhone, a thread keeps following its end after you scroll back to it. Before, the newest message stayed under the keyboard, and the scroll-to-end button showed while the keyboard was open. A thread that fits the screen opens at its top.
- On iPhone, a thread keeps its older messages when the phone reconnects. Before, it held only the newest turns until the rest loaded again, so a thread scrolled up could go blank and then jump.
- On iPhone and iPad, a thread keeps its messages on screen while it loads again after a reconnect. Before, it could show only “Working…”. If it cannot load again, the error and a Retry button show under the messages.
- On iPhone and iPad, opening a thread that has no messages yet no longer keeps loading.
- On iPad, the camera preview for pairing follows the device's rotation. Before, it showed sideways in landscape.
- On iPhone and iPad, a thread you have scrolled up stays where you are reading when a turn ends and folds its steps. Before, it could jump to a much older part of the thread.
- On iPhone and iPad, a tap on Project Details in a thread's ⋯ menu opens it. Before, a tap on the menu's top row often did nothing.
- The iPhone app no longer opens a network listener to reach a core on the same Mac. That development mode is removed, and the Mac Catalyst build pairs like a phone.
- A program in a terminal hears back when it asks where its cursor is, which colours the terminal uses or how big it is, even while no window shows the terminal. Before, a shell prompt that asked with no window open could wait forever.
- Terminals draw with Ghostty's terminal library, which the core also runs, so programs that use the Kitty keyboard protocol get their keys as they ask.
- A terminal you open again, or after the app reconnects, shows its screen as the program left it, with its history, colours, title and the program's modes. Before, Comet replayed only its last output, and a full-screen program could draw garbled until it redrew.
- Antigravity runs Comet's own tools without asking again, as it did before agy 1.5.26. In Auto, it runs every Comet tool without asking, including calls to your MCP servers.
- When Comet ends Antigravity because it went silent or needs a sign-in, the result of a subagent that failed with it says so.
- When an agent opens a diff or a file, it comes to the front of the view pane even if a terminal there has focus. It stays behind only while you type in the pane.
- When agents in two tabs open diffs, each tab now scrolls to its own file.
- A long reply that links to files takes less work to draw as each word arrives. Comet now runs on a December build of Rune, its UI framework.
- Stop, Rewind and the agent picker now follow what the core says still runs. A Codex rewind keeps its subagents and background commands on screen, and a thread opened in the tab no longer shows the work of the one before it.
- A Claude thread you rewound keeps the turns you send after the rewind. Before, if no tab showed the thread as the next turn ended, or Claude Code exited in that turn, your following message went back to the rewind and the agent forgot what came after it.
- On the Mac, the tooltip of the panel button shows its shortcut, ⌘\\, with one backslash.
- On the Mac, a long answer to a question wraps onto more lines. Before, it ran under its number and was cut off.
- On the Mac, the number beside an answer to a question now picks it. While you type in a text box, hold Control and press the number, so a plain number still types. The label beside each answer shows the keys that work.
- A skill installs from an address with an `@` in it, such as `ssh://git@github.com/owner/repo.git`. Before, Comet took the part after the `@` for a skill's name. A local folder whose own name has an `@` needs a `/` at its end.
- Signing in to an MCP server goes on when some other request reaches Comet's sign-in address first, such as an old sign-in page. Before, Comet stopped waiting, and the real answer from your browser failed.
- When a thread moves to another agent, or you fork or rewind it, the agent also gets the tables, charts, diagrams and buttons shown so far, as text. Before, they were missing, so “as the table shows” pointed to nothing.
- In a Codex thread, `/compact` with more text after it, such as `/compact keep the plan`, now compacts the thread. Codex cannot use the text, so a note says so and shows the text. Before, Codex got it as a normal message.
- Settings, the iPhone and iPad app and `comet core status` show the version of Comet that the running core came with. Before, they always showed 0.0.1.
- On iPhone and iPad, a search of your threads also shows the matches in a project you collapsed. The project is collapsed again when the search ends. Before, only the project's name showed.
- An MCP server that crashes connects again the next time an agent uses it. One that cannot connect is tried again after 30 seconds. Before, the agent got the same old error until you opened the Extensions menu or turned the server off and on. A call that was running in the crash is not sent again, and a server that needs you to sign in waits for you. If a server ends just as it starts, the error says why.
- On the Mac, a failed server in Settings → MCP servers has a Retry button.
- The model picker shows the speed Codex really runs at, on the Mac, iPhone and iPad. If your Codex settings turn Fast mode on, a new tab says Fast. Picking Standard turns Fast mode off from the next message, in an open thread too.
- On the Mac, the context popover of a Codex thread names the model Codex is running. That holds for a tab on Default, and when Codex moves to another model during a turn. After `/compact` it names the model that compacted the thread, not one you picked for the next turn.
- The context popover names the model as the picker does. Before, an Antigravity thread showed an internal name such as `gemini-4-neon-high`, and a Claude Code thread one such as `claude-opus-5-5`. A Claude model with a long context or from Vertex AI keeps its full version too, such as Opus 4.6.
- If your Antigravity account does not allow a permission mode, the message calls the mode by its name in the picker, such as Full access.
- Antigravity's plan usage clears as soon as Comet sees that you are signed out, as with Claude Code and Codex.
- On the Mac, Comet asks before it removes a plugin or a skill, or deletes a command or a group of commands. Stop now on the Core page says how many running turns it ends, and asks first. Escape or a click elsewhere takes the question back.
- On the Mac, a text setting saves when you leave its field, not only when you press Enter. It also saves if you close Settings or switch the page, and if the core goes away before it has the text, it saves once the core is back. The fields that install a plugin or a skill still wait for Enter or the button.
- On the Mac, a text setting that Comet could not save keeps your text, also after you close Settings or open it again. It saves again when you press Enter or leave the field.
- On the Mac, the Plugins page in Settings shows an install, an update or a switch as running until that change is done. Before, saving a text setting, or closing Settings, could end that early.
- On the Mac, changing a project's name, color and icon in quick succession in Settings keeps every change. Before, the last one could undo the one before it.
- On the Mac, Escape in Settings closes the open question or form first, and Settings only when none is open. The Projects page says when there are no projects yet.
- On the Mac, the ⌘K menu can reopen a closed tab and go to the terminal, and names shortcuts as the menu bar does. “Open setup…” and “Open panel…” show only when there is one to open. “Change theme…” is now “Change mode…”, the name Settings uses, and typing “theme” still finds it.
- On the Mac, pointing at a tab title that is cut off shows all of it. The Add images, Send and Stop buttons have tooltips.
- On the Mac, a file opened at a line scrolls to that line, whether an agent or a link opens it. A Markdown file shows its source there, also if you had switched it to Preview.
- On the Mac, a file that is opened again while it is in front shows its newest text at once. Before, it could show its old text until the turn ended.
- When a thread is about to move into a worktree, a file its agent opens comes from that worktree. Before, it came from the old folder.
- On iPhone and iPad, an `@` file search that got no answer is sent again after a reconnect. Before, it could say “Searching…” until you changed the text. A search that failed now says so, not “No files match”.
- `comet --help` and `comet --version` work, also after a command, as in `comet core stop --help`. Before, they started an agent, or ran the command. `comet ~/code/repo "Fix the tests"` now opens that folder and sends the message there.
- `comet` says so when a folder, a command or an option does not exist, and exits with an error. Before, it sent a mistyped folder to an agent as a message. One plain word, such as `comet continue`, now counts as a mistake too. `comet . continue` sends it. A command refuses words it has no use for, as in `comet plugin on demo ~/repo`, which needs `--project` before the folder.
- After an update that waits for running work, the new core starts by itself, also when the Mac app is closed. So the iPhone and iPad app can connect again. Before, no core ran until you opened Comet or logged in again. This holds from the update after this one, since the core you update from does the restart.
- A plugin that could not start without a setting now starts when you save the last setting it needs. Before, you had to turn it off and on again.
- If `~/.comet/plugins.json` has a mistake in it, Settings → Plugins now says what is wrong. Before, it said “Reading the plugins…” forever. Comet never writes over the broken file. Once you fix it, the page shows your plugins again.
- The Extensions menu now lists Antigravity's skills, and a click opens one. The `/` list says which skills belong to the project, and no longer shows the skills of another project. Antigravity's own commands, such as `/goal`, stay out of the menu.
- Each step of a subagent that Antigravity starts now says whether it finished or failed, and holds its own output. Before, a finished command still said “Running”.
- The output of each step of a subagent that Antigravity starts no longer shows as a message from the subagent. It shows in the step.
- Rewinding an Antigravity thread now removes the files of the conversation it replaced. Before, they stayed on disk for good.
- An Antigravity tab closes its process after 20 minutes without work, as a Claude Code tab does, and frees its memory. Your next message starts it again and goes on in the same conversation. Comet keeps the process while a turn, a subagent or a command in the background still runs.
- The Mac and the iPhone and iPad apps now use the same names. Settings → Providers is now Settings → Agents. What you start, rename and delete is a thread, not a session. The project's commands are Commands, not Scripts, on iPhone and iPad too.
- On the Mac, a Review or a file that could not load says why in its pane, with a Retry button. Before, the pane said “Loading changes…” or “Reading the file…” forever.
- On the Mac, Settings works again after the connection to Comet's core drops while it installs or saves something. What you typed stays, so you can send it again. Before, its buttons could stay off.
- On the Mac, if Comet's core does not start, or its version does not match the app, the window has a Retry button. Before, you had to quit Comet and open it again.
- On the Mac, a window with no tabs has an “Open folder…” button.
- After a rewind, a phone gets the end of the thread first, not the whole thread at once. A long thread no longer fails to load there.
- A thread you delete leaves its tab named “New thread” on every device, not only on the one that deleted it.
- If a tab gets another thread while Comet asks whether to delete the one it showed, Delete no longer deletes the new one.
- An open subagent now shows every message its agent sent it after the task, on Mac, iPhone and iPad. It also shows the reports of the subagents it started itself, and what made it start a turn of its own.
- The model picker now shows the speed Codex runs at in each project. Before, it read only Codex's global config, so a project whose own `.codex/config.toml` sets the speed, the model or the effort could show the wrong one.
- With Review, a file or a terminal open beside a thread, the button at the top now lists the subagents too. It says how many run or wait for you, and a click on one opens it. A long list scrolls inside the window.
- A worktree now uses the plugin and MCP choices of its main project. A plugin that is on for the project is on in its worktrees. A plugin you had turned on only in a worktree stays on only there, until you turn it off in that worktree's folder. A server you approved does not ask again, and a server you turned off is off there too. A server from your own list that you had turned off in one worktree stays off there. A worktree whose own MCP config differs still asks for approval. A change you make in a worktree counts for the whole project.
- When a thread moves into a worktree, its open plugin views now follow it there, so their buttons run commands in the new folder.
- Comet no longer removes a worktree while a subagent or a thread from another tab works in it or is about to move there. It says which one. While Comet removes a worktree, no thread, subagent, command or terminal can start in it.
- Antigravity's skills now show where `agy` really takes them from. A project in a subfolder of a repo also shows the skills of the repo's root, and skills in `_agents` and `_agent` count too. Comet no longer lists skills that `agy` leaves out, such as those in `.gemini/skills`.
- When you rewind or delete an Antigravity thread, Comet now also removes the conversations of the subagents and swarm workers it started.
- The model picker now lists Antigravity's models before your first thread, also if you signed in from a terminal.
- The Background card now lists the dev servers and other commands that Antigravity leaves running. It has no Stop button for them, since `agy` cannot stop one command.
- When you install, update or remove a plugin, only that plugin starts again. The views of the others stay as they are, and the agent work they started goes on. A plugin that failed is tried again only once its own files change, so its error does not come back each time.
- A plugin that is slow to start or draw no longer holds up the others. Their views, commands and setups show at once, and the slow plugin's come when it is ready.
- On Mac, the `@` file list and the file search in ⌘P ask again after a lost connection. Before, a search the connection took stayed empty until you changed the words. A search that fails now says why in the list.
- Settings → Plugins now shows a plugin's new setting at once when you change it outside the app, with `comet plugin set` or by hand in its settings file.
- When you go on with a thread in a terminal, with `claude --resume` or `codex resume`, Comet now shows those turns once you open the thread or send a message there. Your next message goes to an agent that knows them, and a fork or a thread you hand to another agent includes them.
- A reply that was cut short now says why: your message cut it, you stopped it, or an error did. Before, the Mac always named your message, and iPhone and iPad always said “Stopped”.
- On iPhone and iPad, if an agent has more than one question open, the oldest now shows first, as on the Mac.
- On Mac, when you type your own answer to a question, the options you picked before no longer show as picked, since only your words are sent. Before, a click on one of them then took it away. Now it picks it.
- On iPhone and iPad, an error now also says what went wrong underneath, when Comet knows it.
- When a change to your skills or MCP servers fails, only the device that asked for it shows the error.
- On iPhone and iPad, a thread you close on another device now closes there too. Before, it stayed on screen with nothing behind it.

## 0.7.1

### Fixed

- Space commands find the tools your `~/.zshrc` sets up, such as node from mise or nvm, as the terminal does.

## 0.7.0

### New

- Space commands run in a terminal. Click a command's row to see its live output in the view pane, with what it printed before you opened it. When the command ends, its terminal shows the exit code.

### Fixed

- An error in one agent no longer closes every tab.
- A Stop or a timeout in Codex no longer leaves a turn running or leaks its events into the next turn. A failing Codex tab no longer fails the other Codex tabs. `/compact` in Codex no longer gets stuck behind an earlier turn.
- MCP sign-ins refresh with a timeout, retry a failed Keychain save, and are shared between the dev and installed Comet. Approving a repo's MCP server shows its command, URL, environment and headers. Remote servers reconnect when their session expires. A project's servers stop when its last tab closes.
- Antigravity tracks any number of subagents and messages. Reading its logs no longer stalls other tabs.
- Long threads no longer slow down as they stream.
- The plugin manager keeps working after an error, and rejects invalid plugin names.

## 0.6.0

### New

- Hand a started thread to another agent: pick its model, and your next message gives the new agent a transcript of the earlier turns. The tab keeps its turns, with a line that names both agents.
- Comet sends a macOS notification when a thread finishes, fails or needs your input while its window is in the background. Clicking it opens that tab.
- ⌘F finds words in the thread and steps through the matches.
- ↑ and ↓ in an empty composer bring back the prompts you sent in the tab.
- Comment on lines in Review, or select terminal output and choose Add to Message. Either goes to the agent with your next message, naming the file and lines or the terminal.
- A forked thread names the thread it came from and opens it. A Lineage menu in the header lists the thread's source, forks and subagents, and stops any that run.
- Hover or click the context meter in the session header to see what fills the context window. Claude Code shows each category and when it compacts. Every agent shows the last turn's cache hits and the session's totals.
- Settings has a Skills page. It lists the skills in your global skill folders by the repo they came from. It installs, updates and removes them with `npx skills`, for Claude Code, Codex and Antigravity at once. Press an agent's faint icon to add a skill to that agent.
- Settings has an MCP servers page. It adds, edits, removes and turns off the servers in `~/.comet/mcp.json`, and shows whether each one works. Press a server to list its tools. A command server that no thread has started has List tools, which starts it in your home folder.
- Comet signs in to a remote MCP server that asks for it, with OAuth in your browser. It keeps the sign-in sealed with a key from the Keychain, and renews it when it runs out.

### Threads and Git

- Rewind is safer:
  - The dialog lists the background commands and subagents a rewind stops.
  - A Codex rewind keeps the agents and commands it runs.
  - Files are not restored when another tab in the checkout is working, or changed those files since the message.
  - A Claude rewind to a message sent mid-turn resumes at the right place, and a fork right after a rewind leaves out what the rewind removed.
- The Subagents card stays after Stop, until you start the next turn.
- A rewind clears the context ring until the next turn. Restore branch waits until no tab in the checkout is working.
- Sending in a tab whose folder is gone says which folder, and gives the message back.
- A worktree shares the saved commands of the checkout it came from. Each folder runs its commands on its own.

### Claude Code

- Comet's tool token is no longer on Claude Code's command line.
- A message sent into a running turn no longer cancels the tool that runs. A running subagent moves to the background, and the message goes in at once.
- A turn that reads a message sent into it now ends when Claude Code finishes. Before, the tab stayed busy, and only Force stop ended it.
- An API error or an expired sign-in fails the turn with a plain message, instead of showing as Claude's reply. Settings then shows Claude Code signed out.
- A turn whose request gets no answer for 10 minutes fails.
- A tab on standard speed stays on it, even if `/fast` is on in Claude Code's own settings.
- The tab follows the mode Claude Code switches to, such as when plan mode ends, or when it cannot start in Auto.
- Plans show in full, and the todo list shows as a plan. Thinking summaries are on, and a forked skill shows as a subagent.
- The context meter updates after each response. Plan usage shows each model's weekly limit and extra usage.
- After an update, picking another model in an idle thread starts the new version.
- Sign-in state is read correctly for logged-out CLIs and auth tokens, and on Macs with managed MCP servers.
- A `/loop` or scheduled job keeps Claude Code running past 20 idle minutes.
- Smaller fixes: a Claude Code that fails before it starts, subagent notices, unreadable skill hints, Stop hook feedback on reopen, and a `claude --version` that hangs.

### Codex

- Codex can sign in to ChatGPT from Settings, and shows as ready with another model provider.
- Default runs the model, effort and speed in your Codex config. Threads keep its developer instructions.
- Plans, the agents Codex starts, and the commands it leaves running show in the thread and its cards. Background commands can be stopped.
- `/compact` compacts the thread.
- Stop also stops Codex's agents and its terminal commands. A message a Stop cut off goes back to the queue.
- Codex recovers on its own:
  - A turn retries when the model is at capacity.
  - A turn that keeps retrying fails after 10 minutes.
  - Comet restarts a Codex that does not answer within 2 minutes.
  - An archived thread is unarchived.
  - Comet waits for a thread to unload before it resumes it.
- Errors show Codex's full reason, and say to start a new thread when its history cannot be read.
- Plan usage shows only the plan's limit, and the monthly window for Free and Go.
- Settings says when a newer Codex is out. After an upgrade, Comet starts it once no thread is open.
- Clearer steps: web searches, images, moved files, Auto-review denials, approvals that name folders, MCP approval forms, and questions with the same words.
- Codex waits longer for slow MCP servers, and calls Comet's tools directly. Hooks' warnings show, and subagents unload after the tab closes.
- Forking or rewinding a long thread reads only its recent turns.
- A message that starts with `/name` runs that Codex skill.

### Antigravity

- Comet runs the `agy` on your PATH when it is 1.5.1 or newer, and says so when it is older.
- Antigravity in Comet reads your rules and skills from `~/.gemini`.
- A message sent while Antigravity works goes into its turn, and shows below the reply's tool calls.
- A turn stays open while agy's background commands, queued replies and own subagents work. It stops waiting for subagents agy stopped.
- Slash commands show in the `/` list from sign-in. Forms with several questions, multi-select and typed answers show as Comet's questions.
- Errors read better: quota and rate limits say when to try again, a refusal reads as quota, a passing 404 no longer fails the turn, and errors keep their full reason.
- The tab follows the mode agy switches to. Auto shows only when your account offers it, and each model shows its thinking levels.
- Subagent and swarm calls show readable titles. A command that fails reads as failed, and Stop ends open tool calls.
- A delegated task no longer runs a slash command named inside its text.
- A retired model falls back to the default. Deleting a thread removes agy's files. Sign-in says why it failed.
- Settings says why an agent shows no plan usage.

### Every agent

- A failed edit reads as failed, without its diff. A stopped edit reads as stopped.
- Each agent loads its own skills, and the `/` list shows them. Comet no longer adds its own skill list and `load_skill` tool, so Claude Code no longer sees each skill twice. Comet no longer reads skills from `.comet/skills` or `~/.comet/skills`.

### The app

- Comet uses a newer Rune:
  - Clicking Send keeps a word the input method is still composing.
  - Emoji & Symbols and dictation reach the composer.
  - Auto theme follows macOS again, and menus and tooltips follow Comet's theme.
  - A thread keeps its layout when you switch tabs back to it.
  - Frames recover after sleep, and Comet reserves less GPU memory.
  - Spinners draw at the display's full rate, up to 120 times a second.
- The terminal's find bar is rune-kit's. Its buttons keep the field focused, and "No matches" shows in red.
- An attached image is sent with the type its contents have.
- Inline code in a reply has more room on each side.
- A skill description or an MCP server error that spans several lines shows on one line in its row, and no longer draws over the rows near it.
- A long command waiting for approval scrolls in its own box, and no longer draws over the answer buttons.
- The Lineage button has its own icon, and the context meter keeps its place at the left of the header controls.

## 0.4.0

### Threads and the composer

- An answer stays in view when the agent ends its turn with a short note after it, such as "Pushed.".
- Messages go out one turn at a time, in the thread they were sent in, with the model and permission mode the tab has as they go out. A message that does not go out comes back to the composer.
- Messages that waited when you quit or closed the tab wait for Resume. A steered message the agent had not read goes back there too.
- A question no longer takes the message you are typing. The answer has its own text, a set of questions has a Back button, and Tab reaches a folded question.
- A double click on Send no longer stops the agent.
- Picking `/model`, `/clear`, a file or a skill keeps the rest of the message and its undo. The `/` list shows skills added since Comet started. A message that starts with a path, such as `/tmp/x`, is not taken for a command.
- Enter in the `@` list waits for the files. Names with accents or quotes show as they are, and Escape closes the list for that mention only.
- Any file or folder can be dropped or pasted into a message, as its path. The images of one message may come to 12 MB, and large images no longer stop the core.
- A draft survives a quit and a restart.
- A thread runs in its own folder, whether it opens from the palette, a fork or a new session. A fork opens beside its tab.
- Switching tabs keeps your place in a thread. A long thread scrolls and streams with less work.
- A rewind changes only its own thread. It puts the message back in the composer once the thread went back.
- A link to a file opens it in the view pane. Code in links, lists and names such as `__init__.py` shows as written.
- Tool output shows without its escape codes, and long lines of an edit wrap. A command's label names its program past comments, subshells and wrappers.
- A reopened thread's images keep their shape, and a reply shows an image it names by its path.
- A click on the minimap puts the message at the top. An error of several lines no longer draws over its neighbours.

### Agents

- Antigravity's plan usage shows in the tab bar, as Claude's and Codex's does. It needs agy 1.5.22 or newer.
- A task Claude Code hands to another agent can run for an hour. Before, it stopped after 60 seconds.
- Agents, commands and terminals no longer see the token that guards Comet's core.
- Comet finds tools in Homebrew's folders and `~/.local/bin` when the login shell does not answer at start.
- A message sent to Codex around a Stop is no longer lost. Codex stops when you close its tab as it starts, and a Codex that refuses Comet's first message is stopped.
- A Codex reply that a dropped connection cut short no longer stays above the full reply.
- A thread whose saved session Codex or Antigravity no longer has says so, and the next message starts a new one.
- An Antigravity turn that goes silent for 15 minutes ends. A reply no longer splits in two when a command reports, and a failed edit reads as failed.
- A task handed to Claude waits for the turn that uses a subagent's late report.

### Worktrees, Git and Review

- A first message for a new worktree waits as a bubble while the worktree is made. It survives a quit, and Remove cancels it.
- Comet makes no worktree for a folder that is not committed. It deletes a worktree only when you remove it.
- Remove worktree counts the uncommitted work, ignored files, commits no branch has, edits a rebase set aside and repos inside it. It does not remove a worktree another checkout or tab is in, and a removal that stops partway can be tried again.
- A new worktree is used when only the repo's post-checkout hook failed, and the hook's error shows.
- Git no longer makes Comet wait for a program a hook left running.
- Review records changes past an unreadable file, an empty repo or CRLF files, and leaves out a folder Git cannot read. It says why when it could not record a turn.
- Review reads again after a turn, when you come back to Comet, and when its tab moves to another folder. It keeps its folds and its place, and scrolls to the end of a long line.
- The Space card no longer says None when Git could not count changes.

### The terminal

- Opening a terminal gives it the keyboard. ⌃` goes to the last one and back, and ⌘W closes only the terminal.
- Ctrl+C works while output streams. A program that prints faster than Comet reads waits, so memory no longer grows.
- Colours follow Comet's theme, in light too. Every text style shows, and columns stay in line after symbols such as `⏺`. Box and block characters join.
- Keys with Option, ⌘, Shift and Ctrl send what other Mac terminals send.
- ⌘F finds in the history, a ⌘ click opens a link or a file, and a right click opens a menu. Selection works as in other Mac terminals.
- A paste cannot escape its brackets and run a command. A paste of several lines asks first where the program does not bracket pastes.
- A terminal closes as you end its shell. One whose shell failed keeps its screen, and Return starts another.

### Plugins

- A plugin view updates when the plugin changes a store in place, and a plugin's text field keeps every letter you type.
- A plugin's thread, sidebar, panels and cards come back in a reopened tab. A message that waits in a plugin's thread waits in one tab only.
- A plugin that does not build shows its name and the reason.

### The app

- The window opens where it was, at its size, and in your theme and fonts.
- Comet bundles no fonts. It draws in macOS's own fonts where Settings name none.
- A tab says when it waits for you, and when its turn finished out of sight. It shows as the mouse button goes down.
- Closing Settings or the view pane returns the keyboard to where it was. Tab reaches buttons on every Mac.
- After a click in the thread, what you type goes to the composer, and Escape twice stops the agent.
- A change to the tabs that Comet cannot save no longer blocks every later one.
- Recent threads follow the tabs, and a thread being deleted leaves the list at once.
- A thread takes a new colour theme at once, and the window's menus follow Comet's light or dark.
- The pane's tabs scroll, and in full screen the first tab lines up with the panes below it.
- Images, files and terminals free their memory once nothing shows them.
- Comet runs on a newer Rune:
  - macOS 27 no longer marks Comet as Not Responding in the Dock while it opens.
  - The caret blinks, Mermaid diagrams are more compact, and dialogs have rounder corners.
  - Comet redraws only what changed, and scrolls more evenly.
  - A paragraph in a reply wraps as each line fills, so it may end on a short last word.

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
