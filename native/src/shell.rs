//! The window: the tab bar, which doubles as the title bar, and the main panel under it.

use crate::account::Account;
use crate::composer::{self, Drafts};
use crate::core::{Core, Event};
use crate::format;
use crate::protocol::{ClientMessage, CoreMessage, TabInfo, ThemeChoice};
use crate::theme;
use crate::thread_view;
use crate::threads::Threads;
use crate::tabs::NeedsFolder;
use crate::workspace::{Place, Workspace};
use rune::{Color, Cx, El, FileDialogOptions, Tx, col, row, text};
use std::time::Duration;
use rune_kit::CopyButtonState;
use rune_kit::shell::WindowTitlebar;

/// The tab bar's height. The window's buttons sit centred in it.
pub const TITLEBAR_HEIGHT: f32 = 44.0;
/// The ground shown around the main panel, on its sides and below it.
const PANEL_INSET: f32 = 8.0;
/// The panel toggle's place in the session header's corner, from its top and its right. It is where the
/// pane's header puts the toggle, so the toggle stays put when the pane opens and lines up with the
/// header's other buttons.
const TOGGLE_INSET: (f32, f32) = (9.0, 10.0);
/// How fast Rune's animations run: 1.2 plays every entry, exit and fade in five sixths of its time.
/// Scrolling and growing lists keep their own pace.
const ANIMATION_SPEED: f32 = 1.2;
/// The main panel's corners, Comet's `rounded-3xl`.
const PANEL_RADIUS: f32 = 12.0;
/// How far Settings' card sits below the top of the main panel, so the tab's card shows behind its top edge.
const SETTINGS_TOP: f32 = 16.0;
/// How far Settings' card slides up as it opens, and down as it closes.
const SETTINGS_TRAVEL: f32 = 48.0;
/// The tab's card behind Settings: pushed back, so its top edge peeks out above Settings' card, and dimmed.
const COVERED_SCALE: f32 = 0.98;
const COVERED_OPACITY: f32 = 0.7;
/// The session's header, `h-[46px]`.
const HEADER_HEIGHT: f32 = 46.0;
/// A project's mark. `@opencode/ui`'s avatar is 16 points: its CSS, outside Tailwind's layers, beats the
/// header's `size-[18px]`.
const PROJECT_MARK: f32 = 16.0;
/// How a tab's mark swaps its initial and its ⌘ number, after OpenCode: 160 ms, easing out,
/// with a 6 point rise and a 1 point blur.
const NUMBER_SWAP: rune::Anim = rune::Anim::new(rune::Curve::tween(0.16, rune::Easing::CubicBezier(rune::CubicBezier::new(0.0, 0.0, 0.58, 1.0))));
const NUMBER_RISE: f32 = 6.0;
const NUMBER_BLUR: f32 = 1.0;

#[derive(Debug, Default, PartialEq)]
pub enum CoreState {
    #[default]
    Starting,
    Ready,
    Failed(String),
}

/// The tabs, which every part of the app reads. Another module changes them through `Comet::edit`, which
/// saves them, since neither field is open to it.
#[derive(Default)]
pub struct Tabs {
    list: Workspace,
    /// The tabs and the active one as the core has them. None until the saved tabs are back: a save before
    /// then would overwrite them.
    saved: Option<(Vec<TabInfo>, Option<String>)>,
}

impl Tabs {
    /// Whether the saved tabs have arrived from the core.
    pub fn restored(&self) -> bool {
        self.saved.is_some()
    }

    /// The save the core needs, when the tabs changed since the last one.
    fn unsaved(&mut self) -> Option<ClientMessage> {
        let Workspace { tabs, active, .. } = &self.list;
        let saved = self.saved.as_mut().filter(|(had, front)| had != tabs || front != active)?;
        *saved = (tabs.clone(), active.clone());
        Some(ClientMessage::TabsSave { tabs: tabs.clone(), active: active.clone() })
    }

    /// Applies a tab field change the core already persisted, keeping `saved` in lockstep so no `tabs.save` bounces back.
    fn take_from_core(&mut self, change: impl FnOnce(&mut Workspace)) {
        change(&mut self.list);
        if let Some(saved) = &mut self.saved {
            *saved = (self.list.tabs.clone(), self.list.active.clone());
        }
    }
}

impl std::ops::Deref for Tabs {
    type Target = Workspace;

    fn deref(&self) -> &Workspace {
        &self.list
    }
}

#[derive(Default)]
pub struct Comet {
    core: Core,
    pub status: CoreState,
    pub account: Account,
    pub workspace: Tabs,
    /// Folders `comet` asked for before the saved tabs were back. Each opens once they are.
    pub asked: Vec<crate::tabs::Asked>,
    pub threads: Threads,
    pub drafts: Drafts,
    pub picker: crate::model_picker::Picker,
    pub projects: crate::projects::Projects,
    pub start: crate::start_screen::Start,
    pub images: crate::images::Images,
    pub panel: crate::panel::Panel,
    pub terminals: crate::terminal_view::Terminals,
    pub copied: Copied,
    /// The wall clock, in milliseconds since the epoch, as of the last tick. It ticks each second
    /// while a turn runs, for the working head.
    pub now_ms: f64,
    pub toasts: crate::toasts::Toasts,
    pub palette: crate::palette::Palette,
    pub cards: crate::cards::Cards,
    pub commands_card: crate::commands_card::CommandsCard,
    pub meters: crate::meters::Meters,
    pub extensions: crate::extensions::Extensions,
    pub minimap: crate::minimap::Minimap,
    pub plugins: crate::plugins::Plugins,
    pub settings: crate::settings::SettingsUi,
    pub notifier: crate::notifications::Notifier,
    /// Whether ⌘ is held, so the new tab button opens its tab next to the active one.
    cmd_held: bool,
    pub tab_bar: crate::tab_bar::TabBar,
    pub tab_numbers: crate::tab_numbers::TabNumbers,
    pub session_menu: crate::session_menu::SessionMenu,
    pub lineage: crate::lineage::Lineage,
    pub new_menu: crate::new_menu::NewMenu,
    pub rewind: crate::rewind::Rewind,
    pub branch_notices: crate::branch_notice::BranchNotices,
    pub worktrees: crate::worktrees::Worktrees,
    pub panes: crate::panes::Panes,
    pub keyboard: crate::keyboard::Keyboard,
    pub window_frame: crate::window_frame::WindowFrame,
    req_seq: u64,
}

impl Comet {
    pub fn new(core: Core, drafts: Drafts) -> Comet {
        Comet { core, drafts, ..Comet::default() }
    }

    /// Takes what the core said. An empty window with no project needs a folder, which the caller asks for.
    pub fn receive(&mut self, event: Event) -> Result<(), NeedsFolder> {
        match event {
            Event::Ready => self.status = CoreState::Ready,
            Event::Failed(reason) => self.status = CoreState::Failed(reason),
            Event::Message(message) => return self.apply_batch(vec![message], None).1,
            Event::Batch(messages) => return self.apply_batch(messages, None).1,
        }
        Ok(())
    }

    /// Takes what the core said. False when nothing that shows changed, so no frame is drawn for it.
    pub fn receive_if(&mut self, event: Event, tx: &mut Tx) -> bool {
        match event {
            Event::Ready => {
                self.status = CoreState::Ready;
                true
            }
            Event::Failed(reason) => {
                self.status = CoreState::Failed(reason);
                true
            }
            Event::Message(message) => self.apply_batch(vec![message], Some(tx)).0,
            Event::Batch(messages) => self.apply_batch(messages, Some(tx)).0,
        }
    }

    /// Takes what the core said, as the event loop runs it, asking for a folder when one is needed.
    #[cfg(test)]
    pub fn receive_in(&mut self, event: Event, tx: &mut Tx) {
        let _ = self.receive_if(event, tx);
    }

    pub fn tell(&self, message: ClientMessage) {
        self.core.send(&message);
    }

    pub fn send_terminal_input(&self, id: &str, data: &[u8]) {
        self.core.send_terminal_input(id, data);
    }

    pub fn send_terminal_taken(&self, id: &str, bytes: u32) {
        self.core.send_terminal_taken(id, bytes);
    }

    pub fn next_req_id(&mut self) -> String {
        self.req_seq += 1;
        format!("r-{}", self.req_seq)
    }

    /// Changes the tabs, then saves them and reads what the tab in front shows now. The core hears of a tab
    /// before any message that names it.
    pub fn edit(&mut self, change: impl FnOnce(&mut Workspace)) {
        self.change(|tabs| change(&mut tabs.list));
    }

    /// Takes the tabs the core has, in place of any it could not take. Nothing in them waits to be saved.
    pub fn take_tabs(&mut self, tabs: Vec<TabInfo>, active: Option<String>) {
        self.change(|all| {
            all.list.restore(tabs, active);
            all.saved = Some((all.list.tabs.clone(), all.list.active.clone()));
        });
    }

    fn change(&mut self, change: impl FnOnce(&mut Tabs)) {
        let mut gone: Vec<String> = self.workspace.tabs.iter().map(|t| t.id.clone()).collect();
        change(&mut self.workspace);
        gone.retain(|id| self.workspace.tab(id).is_none());
        for id in gone {
            self.forget_tab(&id);
        }
        self.keep_threads();
        self.panel.keep(&self.workspace.list.tabs);
        self.terminals.keep(&self.workspace.list.tabs);
        self.settle();
    }

    /// Drops what a closed tab showed, which the core dropped too. Its draft and its choice of a new worktree stay,
    /// for when the tab reopens.
    fn forget_tab(&mut self, id: &str) {
        self.plugins.forget_tab(id);
        self.panel.forget_tab(id);
        self.drafts.tab_closed(id);
    }

    fn keep_threads(&mut self) {
        let workspace = &self.workspace;
        self.threads.keep(|id| workspace.tab(id).is_some());
    }

    fn settle(&mut self) {
        if let Some(save) = self.workspace.unsaved() {
            self.tell(save);
        }
        // Settings cover the tab.
        if self.workspace.settings_page.is_none()
            && let Some(tab) = &self.workspace.list.active
        {
            self.threads.seen(tab);
        }
        self.sync_start();
        self.sync_panel();
    }

    /// What the app told the core since the last ask, as JSON.
    #[cfg(test)]
    pub fn sent(&self) -> Vec<serde_json::Value> {
        self.core.sent()
    }

    fn apply_batch(&mut self, messages: Vec<CoreMessage>, mut tx: Option<&mut Tx>) -> (bool, Result<(), NeedsFolder>) {
        let mut changed = false;
        let mut needs_folder = Ok(());
        let mut saw_settle_work = false;
        let mut saw_settings = false;
        let mut saw_files = false;
        for message in messages {
            let is_streaming_only = matches!(
                &message,
                CoreMessage::TerminalBytes { .. }
                    | CoreMessage::SessionRowsPatch { .. }
                    | CoreMessage::SessionEvent {
                        event: crate::protocol::ThreadEvent::TextDelta { .. }
                            | crate::protocol::ThreadEvent::ThoughtDelta { .. }
                            | crate::protocol::ThreadEvent::Context { .. },
                        ..
                    }
            );
            saw_settings |= matches!(message, CoreMessage::Settings { .. });
            saw_files |= matches!(message, CoreMessage::FilesFound { .. });
            saw_settle_work |= !is_streaming_only;
            let (msg_changed, res) = self.apply_message(message, tx.as_deref_mut());
            changed |= msg_changed;
            if res.is_err() {
                needs_folder = res;
            }
        }
        // A message about a tab that just closed may still come, and makes it a thread again. Run once per batch,
        // skipping pure streaming delta batches that cannot change tabs, panel selection, or review state.
        if saw_settle_work {
            self.keep_threads();
            self.settle();
        }
        if let Some(tx) = tx {
            if needs_folder.is_err() {
                open_folder(tx);
            }
            if saw_files {
                self.pick_waiting_file(tx);
            }
            if saw_settle_work {
                self.reveal_review_file(tx);
            }
            // Rune does nothing when the families or the scheme have not changed.
            if saw_settings {
                let (sans, mono) = self.account.font_families();
                tx.set_font_families(sans, mono);
                tx.set_color_scheme(self.account.color_scheme());
            }
        }
        (changed, needs_folder)
    }

    fn apply_message(&mut self, message: CoreMessage, tx: Option<&mut Tx>) -> (bool, Result<(), NeedsFolder>) {
        let mut result = Ok(());
        let mut changed = true;
        match message {
            CoreMessage::Settings { settings } => self.account.take_settings(settings),
            CoreMessage::Agents { agents } => self.account.agents = agents,
            CoreMessage::AgentPatch { patch } => self.account.patch_agent(patch),
            CoreMessage::Recent { projects } => self.workspace.list.recent = projects,
            CoreMessage::Widths { widths } => self.panes.restore(widths),
            CoreMessage::Tabs { tabs, active } => result = self.restore_tabs(tabs, active),
            CoreMessage::TabReopened { tab, index } => self.edit(|w| w.reopened(tab, index)),
            CoreMessage::TabTitle { tab_id, title } => self.workspace.take_from_core(|w| w.name_tab(&tab_id, &title)),
            // The core already persisted the mode change; keep `saved` synced so no `tabs.save` bounces back.
            CoreMessage::TabMode { tab_id, permission_mode } => self.workspace.take_from_core(|w| w.change_tab(&tab_id, |t| t.permission_mode = permission_mode)),
            CoreMessage::ThreadSession { tab_id, session_id, agent } => {
                if session_id.is_some() {
                    self.worktrees.settled(&tab_id);
                }
                self.threads.get_mut(&tab_id).session_id = session_id;
                // A thread's session runs on one agent, so the tab follows it, as when a handoff waited for a turn.
                if let Some(agent) = agent.filter(|a| self.workspace.tab(&tab_id).is_some_and(|t| t.agent != *a)) {
                    self.set_agent(&tab_id, &agent);
                }
            }
            CoreMessage::ThreadForked { tab_id, agent, thread_id, title } => self.open_fork(&tab_id, &agent, &thread_id, &title),
            CoreMessage::ThreadRewound { tab_id, message_id } => self.rewound(&tab_id, &message_id),
            CoreMessage::ThreadBranch { tab_id, branch } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.threads.get_mut(&tab_id).branch = branch;
            }
            CoreMessage::SessionUnsent { tab_id, text, images, new_worktree } => self.unsent(&tab_id, text, images, new_worktree),
            CoreMessage::WorktreeWaitEnded { tab_id, again } => self.worktree_wait_ended(&tab_id, again),
            CoreMessage::WorktreeLosses { tab_id, losses, req_id } => self.worktree_checked_req(tab_id, losses, req_id),
            CoreMessage::WorktreeRemoved { tab_id } => result = self.close_tab(&tab_id),
            CoreMessage::TabMoved { tab_id, project } => self.tab_moved(&tab_id, project),
            CoreMessage::SessionHistory { tab_id, items, context, forked_from, rows } => {
                let active = self.workspace.active.as_deref() == Some(tab_id.as_str());
                let before_state = self.threads.get(&tab_id).and_then(crate::threads::Thread::state);
                self.changing_field(&tab_id, |s| {
                    s.threads.history(&tab_id, items, context);
                    if let Some(rows) = rows {
                        s.threads.rows(&tab_id, rows);
                    }
                });
                self.threads.get_mut(&tab_id).forked_from = forked_from;
                let after_state = self.threads.get(&tab_id).and_then(crate::threads::Thread::state);
                changed = active || before_state != after_state;
            }
            CoreMessage::SessionRows { tab_id, rows } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.threads.rows(&tab_id, rows);
            }
            CoreMessage::SessionRowsPatch { tab_id, from, rows } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.threads.patch_rows(&tab_id, from, rows);
            }
            CoreMessage::SessionEvent { tab_id, event } => {
                let active = self.workspace.active.as_deref() == Some(tab_id.as_str());
                let before_state = self.threads.get(&tab_id).and_then(crate::threads::Thread::state);
                if let crate::protocol::ThreadEvent::Item { item } = &event {
                    // A finished turn may have changed files, so the pane reads what it shows again.
                    if matches!(item, crate::protocol::ThreadItem::Result { .. }) {
                        self.pane_stale(&tab_id);
                    }
                }
                if let Some(tab) = self.workspace.tab(&tab_id) {
                    self.notifier.event(tab, self.threads.get(&tab_id), &event);
                }
                let may_change_question = matches!(
                    event,
                    crate::protocol::ThreadEvent::Item { item: crate::protocol::ThreadItem::Question { .. } }
                        | crate::protocol::ThreadEvent::ItemsRemove { .. }
                );
                if may_change_question {
                    self.changing_field(&tab_id, |s| s.threads.apply(&tab_id, event));
                } else {
                    self.threads.apply(&tab_id, event);
                }
                let after_state = self.threads.get(&tab_id).and_then(crate::threads::Thread::state);
                changed = active || before_state != after_state;
            }
            CoreMessage::Queue { tab_id, messages, held } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.threads.queue(&tab_id, messages, held);
            }
            CoreMessage::Project { project, data } => {
                if matches!(data, crate::protocol::ProjectData::Space(_)) {
                    self.branch_notices.space_read(&project);
                }
                self.keeping_row(|s| s.projects.read(project, data));
            }
            CoreMessage::Mcp { project, agent, servers } => self.projects.read_mcp(project, agent, servers),
            CoreMessage::FilesFound { project, query, paths, req_id } => self.found_files_req(project, query, paths, req_id),
            CoreMessage::Review { tab_id, scope, rev, unchanged, files, req_id } => {
                let is_active = self.workspace.active.as_deref() == Some(tab_id.as_str());
                let updated = self.take_review_req(tab_id, scope, rev, unchanged, files, req_id);
                changed = is_active && updated;
            }
            CoreMessage::TerminalBytes { id, data } => match tx {
                Some(tx) => changed = self.take_output_bytes(&id, &data, tx),
                None => self.terminal_output_bytes(&id, &data),
            },
            CoreMessage::TerminalExit { id, code, killed } => self.terminal_exit(&id, code, killed),
            CoreMessage::File { project, path, file, req_id } => {
                changed = self.take_file_req(project, path, file, req_id);
            }
            CoreMessage::FileFound { project, path, file, req_id } => self.file_found_req(&project, &path, &file, req_id.as_deref()),
            CoreMessage::PluginOps { plugin, ops, reset } => self.take_plugin_ops(&plugin, &ops, reset),
            CoreMessage::Layout { tab_id, layout } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.plugins.layouts.insert(tab_id, layout);
            }
            CoreMessage::PanelShow { tab_id, id } => self.panel_shown(&tab_id, &id),
            CoreMessage::FileShow { tab_id, path, line } => self.show_file(&tab_id, &path, line),
            CoreMessage::ReviewShow { tab_id, scope, path } => self.show_review(&tab_id, &scope, path),
            CoreMessage::Setups { setups, req_id } => self.take_setups_req(setups, req_id),
            CoreMessage::Error { message, detail, req_id } => {
                if let Some(id) = req_id.as_deref() {
                    self.drafts.fail_file_search(id);
                    self.fail_palette_files(id);
                    self.fail_panel_req(id);
                    self.fail_worktree_check(id);
                    self.fail_setups_req(id);
                }
                self.toasts.error(message, detail);
            }
            CoreMessage::Notice { message } => self.toasts.show(message, false),
            CoreMessage::Plugins { plugins } => self.take_plugins(plugins),
            CoreMessage::Other => changed = false,
        }
        (changed, result)
    }

    pub fn cmd_held(&self) -> bool {
        self.cmd_held
    }

    /// Answers a permission request in a tab.
    pub fn answer_permission(&self, tab: &str, request_id: &str, answer: &str) {
        self.tell(ClientMessage::PermissionAnswer { tab_id: tab.to_owned(), request_id: request_id.to_owned(), answer: answer.to_owned() });
    }

    /// Whether the active tab's turn, its stop, a background command or a subagent runs, so the times they show
    /// count seconds. A subagent can run on after the turn that started it has ended.
    fn ticking(&self) -> bool {
        let thread = self.workspace.active.as_deref().and_then(|tab| self.threads.get(tab));
        thread.is_some_and(|t| {
            !t.background.is_empty()
                || t.stopping.is_some()
                || t.has_working_row()
                || t.subagents.iter().any(|x| x.status == "running")
        })
    }

    fn dark(&self, cx: &Cx<Comet>) -> bool {
        match self.account.theme() {
            ThemeChoice::Dark => true,
            ThemeChoice::Light => false,
            ThemeChoice::Auto => cx.system_dark(),
        }
    }
}

/// Asks for a folder and opens a tab in it.
pub fn open_folder(tx: &mut Tx) {
    let options = FileDialogOptions { title: "Open Folder".into(), ..Default::default() };
    tx.open_folder(options, |s: &mut Comet, result, _| match result {
        Ok(Some(dir)) => {
            s.open_tab(Place::End, dir.to_string_lossy().into_owned());
        }
        Ok(None) => {}
        Err(e) => s.toasts.show(e.to_string(), true),
    });
}

pub mod commands {
    use super::*;

    pub fn new_session(s: &mut Comet, tx: &mut Tx) {
        s.new_session(Place::End, tx);
    }

    pub fn open_folder(_: &mut Comet, tx: &mut Tx) {
        super::open_folder(tx);
    }

    /// Closes the tab, or Settings while they cover it, or the terminal that has the keyboard.
    pub fn close_tab(s: &mut Comet, tx: &mut Tx) {
        if s.workspace.settings_page.is_some() {
            s.close_settings();
            return;
        }
        let Some(tab) = s.workspace.active.clone() else { return };
        match s.terminal_with_keyboard(tx) {
            Some(terminal) => s.edit(|w| w.close_terminal(&tab, &terminal)),
            None => s.close_tab_in(&tab, tx),
        }
    }

    pub fn reopen_tab(s: &mut Comet, _: &mut Tx) {
        s.tell(ClientMessage::TabReopen);
    }

    /// Starts every plugin again from its files, so an edit takes effect without restarting Comet.
    pub fn reload_plugins(s: &mut Comet, _: &mut Tx) {
        s.tell(ClientMessage::PluginsReload);
    }

    /// ⌘1 to ⌘9, in order. The menu names each after `workspace::tab_number`.
    pub const SHOW_TAB: [fn(&mut Comet, &mut Tx); crate::workspace::NUMBERED_TABS] =
        [show_tab::<0>, show_tab::<1>, show_tab::<2>, show_tab::<3>, show_tab::<4>, show_tab::<5>, show_tab::<6>, show_tab::<7>, show_tab::<8>];

    /// ⌘1 to ⌘9: a model while the model picker is open, else a tab.
    fn show_tab<const INDEX: usize>(s: &mut Comet, _: &mut Tx) {
        if s.pick_model_by_number(INDEX) {
            return;
        }
        s.edit(|w| w.show_tab_at(INDEX));
    }

    pub fn toggle_panel(s: &mut Comet, _: &mut Tx) {
        s.toggle_panel();
    }

    pub fn new_terminal(s: &mut Comet, tx: &mut Tx) {
        s.new_terminal(tx);
    }

    /// ⌃`: to the terminal and back.
    pub fn terminal(s: &mut Comet, tx: &mut Tx) {
        s.go_to_terminal(tx);
    }

    pub fn settings(s: &mut Comet, _: &mut Tx) {
        s.open_settings("providers");
    }

    pub fn palette(s: &mut Comet, tx: &mut Tx) {
        s.toggle_palette(Vec::new(), tx);
    }

    /// The palette, opened on the active project's threads.
    pub fn search_threads(s: &mut Comet, tx: &mut Tx) {
        let pages = s.workspace.active_tab().map(|t| crate::palette::Page::Threads(t.project.clone())).into_iter().collect();
        s.toggle_palette(pages, tx);
    }

    /// The palette, opened on the active project's files.
    pub fn search_files(s: &mut Comet, tx: &mut Tx) {
        let pages = s.workspace.active_tab().map(|t| crate::palette::Page::Files(t.project.clone())).into_iter().collect();
        s.toggle_palette(pages, tx);
    }
}

/// Follows what was typed, focused and timed since the last frame, and ticks the clock each second while
/// something with a timer runs. Rune runs this before the frame's input, and again after a handler that changes
/// state, so a call may follow another in the same frame.
pub fn poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    s.sync_palette();
    s.sync_plugin_inputs();
    s.sync_branch_notice();
    crate::tab_bar::follow_active(s, tx);
    crate::panel::follow_active(s, tx);
    crate::keyboard::poll(s, tx);
    crate::window_frame::poll(s, tx);
    crate::appearance::poll(s, tx);
    let composed = composer::poll(s, tx) | s.copied.state.poll(clock) | toasts_poll(s, tx) | crate::terminal_view::poll(s, tx) | crate::thread_view::poll(s, tx) | s.images.landed() | tab_numbers_poll(s, clock, tx);
    if s.status == CoreState::Ready {
        let next = s.refresh_usage();
        tx.wake_after(next);
    }
    if !s.ticking() {
        return composed;
    }
    let now = format::now_ms();
    let ticked = (now / 1000.0).floor() != (s.now_ms / 1000.0).floor();
    s.now_ms = now;
    tx.wake_after(Duration::from_millis(1000 - (now as u64 % 1000)));
    ticked || composed
}

/// Saves what waits for a pause, as Comet quits.
pub fn quitting(s: &mut Comet, _: &mut Tx) {
    composer::quitting(s);
    crate::window_frame::quitting(s);
    crate::appearance::quitting(s);
}

fn toasts_poll(s: &mut Comet, tx: &mut Tx) -> bool {
    let (changed, next) = s.toasts.expire();
    if let Some(next) = next {
        tx.wake_after(next);
    }
    changed
}

/// Shows the tab numbers once ⌘ has been held long enough. A wake can come a hair early, so a
/// hold not yet due asks again.
fn tab_numbers_poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    let shown = s.tab_numbers.tick(clock);
    if shown {
        // Rune lands a change no input caused at once. The numbers swap in on their curve.
        tx.animated();
    }
    if let Some(due) = s.tab_numbers.due() {
        tx.wake_at(due);
    }
    shown
}

/// How long a copy button says it copied, in seconds.
const COPIED: f64 = 1.5;

/// The copy button that says it copied: a message's, or a code block's in a reply. One shows it at a time.
#[derive(Default)]
pub struct Copied {
    /// The key of the button that copied last.
    key: String,
    state: CopyButtonState,
}

impl Copied {
    /// The key of the button that says it copied, while it does.
    pub fn key(&self) -> Option<&str> {
        self.state.is_copied().then_some(self.key.as_str())
    }

    /// Button `key` copied, so it says so for a while, and any other stops.
    pub fn copy(&mut self, key: &str, tx: &mut Tx) {
        key.clone_into(&mut self.key);
        self.state.trigger_tx(COPIED, tx);
    }
}

/// A Comet link. `comet://open?dir=`, as `bin/comet` opens it, opens the folder in a new tab, and sends
/// the prompt `bin/comet` left for it, if any. `comet://plugin/install?source=` opens Plugins with the
/// source filled in.
pub fn open_url(s: &mut Comet, url: &str, _: &mut Tx) {
    if let Some(source) = crate::opening::plugin_source_from_url(url) {
        s.ask_install(source);
        return;
    }
    let Some(dir) = crate::opening::folder_from_url(url) else { return };
    let prompt = crate::opening::prompt_from_url(url);
    s.open_asked(dir, prompt);
}

/// The input method, for the editors Comet draws itself. Text fields hear it on their own.
pub fn ime(s: &mut Comet, event: &rune::Ime, _: &mut Tx) -> bool {
    s.terminal_ime(event)
}

/// Hears the modifier keys held down each time they change.
pub fn modifiers(s: &mut Comet, mods: rune::Mods, tx: &mut Tx) {
    s.cmd_held = mods.cmd;
    s.tab_numbers.modifiers(mods, tx.clock());
    if let Some(due) = s.tab_numbers.due() {
        tx.wake_at(due);
    }
}

/// Draws `s` once, as if its core were ready, and reads how wide each option's label draws in the
/// open Select keyed `select`. A test checks with it that a menu shows its options, which a change
/// in Rune's layout can hide.
#[cfg(test)]
pub fn select_label_widths(mut s: Comet, select: &str) -> Vec<f32> {
    s.status = CoreState::Ready;
    let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
    rt.frame(0.0);
    let elements = rt.elements();
    let Some(menu) = elements.iter().find(|e| e.key.as_deref() == Some(&format!("{select}-content"))) else { return Vec::new() };
    let inside = format!("{}/", menu.path);
    elements.iter().filter(|e| e.path.starts_with(&inside) && e.key.as_deref() == Some("label")).map(|e| e.rect[2]).collect()
}

impl Comet {
    /// Coming back to the window is when files and usage most likely changed outside Comet. Plugins hear of
    /// both gaining and losing focus, so they can pause work while Comet is in the background.
    fn window_focus(&mut self, focused: bool) {
        self.notifier.focused = focused;
        self.terminals_window_focus(focused);
        if self.status == CoreState::Ready {
            self.tell(ClientMessage::WindowFocus { focused });
            if focused {
                self.refresh_outside();
            }
        }
    }
}

pub fn view(s: &Comet, cx: &mut Cx<Comet>) -> El {
    cx.time_scale(ANIMATION_SPEED);
    theme::use_color_theme(s.account.color_theme());
    let k = theme::kit(s.dark(cx));
    let mut layer = Vec::new();
    let w = &s.workspace;
    // The title bar: its tabs start 84 points in, past the window's buttons, and it ends 10 points in.
    // With no buttons, as in full screen, the first tab lines up with the cards' edge below.
    let insets = cx.chrome_insets();
    let leading = if insets.leading > 0.0 { 8.0 } else { PANEL_INSET - crate::tab_bar::GAP };
    let titlebar = WindowTitlebar::from_insets(insets).leading_padding(leading).trailing_padding(10.0).gap(4.0).tabs(crate::tab_bar::tab_bar(s, k));
    let titlebar = match crate::meters::usage_button(s, k, &mut layer) {
        Some(usage) => titlebar.trailing(usage),
        None => titlebar,
    }
    .build(k);

    let dark = s.dark(cx);
    let line = |words: String| text(words).font(crate::theme::text(13.0)).color(k.c.text_muted);
    // A card on the ground: the session, and the view pane beside it while open.
    let card = |key: &str, child: El| col().key(key.to_owned()).w_frac(1.0).grow(1.0).shrink().min_w(0.0).h_full().min_h(0.0).fill(k.c.bg_base).radius(PANEL_RADIUS).clip_rounded(PANEL_RADIUS).border(1.0, k.c.border_muted).padding(1.0).child(child);
    let settings_open = s.status == CoreState::Ready && w.settings_page.is_some();
    let cards = match (&s.status, w.active_tab()) {
        (CoreState::Ready, Some(tab)) => {
            // A session under Settings draws no popovers: they would show on top of Settings.
            let mut covered = Vec::new();
            let layer = if settings_open { &mut covered } else { &mut layer };
            // The room inside the card's border, which the lane and the rail are placed in.
            let size = cx.layout_size("session-body");
            let window = cx.layout_size("window");
            let session = col().key("session-body").w_full().h_full().min_h(0.0).child(session(s, tab, dark, size, window, layer));
            let pane_open = tab.panel_open == Some(true);
            let sidebar_view = s.plugins.layouts.get(&tab.id).and_then(|l| l.sidebar.as_ref());
            let placed = s.panes.place(cx.layout_size("ground").map(|size| size[0]), sidebar_view.is_some(), pane_open);
            // Beside the view pane, the session keeps the width it was dragged to and the pane takes the rest.
            let session = match placed.session {
                Some(width) => card("session-card", session).w(width).min_w(width).grow(0.0),
                None => card("session-card", session),
            };
            let pane = pane_open.then(|| crate::keyboard::returning(card("panel-card", crate::panel::panel(s, tab, k, layer))));
            // A plugin's sidebar sits before the session, as a card of its own.
            let sidebar = sidebar_view.zip(placed.sidebar).map(|(view, width)| {
                col().key("sidebar").w(width).h_full().min_h(0.0).padding(9.0).radius(PANEL_RADIUS).clip_rounded(PANEL_RADIUS).fill(k.c.layer_01).border(1.0, k.c.border_muted).child(crate::plugins::view(s, view, &tab.project, crate::plugins::Frame::Pane, k))
            });
            row().w_full().grow(1.0).min_h(0.0).gap(crate::panes::GAP).children(sidebar).child(session).children(pane).children(s.panes.handles(placed, k))
        }
        (status, _) => {
            let words = match status {
                CoreState::Starting => line("Starting…".into()),
                CoreState::Failed(reason) => text(reason.clone()).font(crate::theme::text(13.0)).color(k.c.danger.fg),
                // The core is up before it sends the saved tabs. Until they arrive, the card waits empty.
                CoreState::Ready if !s.workspace.restored() => rune::el(),
                CoreState::Ready => line("No tabs".into()),
            };
            row().w_full().grow(1.0).min_h(0.0).child(card("body", col().w_full().h_full().center().child(words.key("status"))))
        }
    };
    // Settings slide up as a card over the tab. The tab stays drawn behind them, pushed back and dimmed,
    // so going back shows it at once.
    let cards = if settings_open { cards.key("ground").scale(COVERED_SCALE).opacity(COVERED_OPACITY).inert() } else { cards.key("ground") };
    let settings = settings_open.then(|| {
        col()
            .key("settings-card")
            .pin(Some(PANEL_INSET), Some(SETTINGS_TOP), Some(PANEL_INSET), Some(PANEL_INSET))
            .fill(k.c.bg_base)
            .radius(PANEL_RADIUS)
            .clip_rounded(PANEL_RADIUS)
            .border(1.0, k.c.border_muted)
            .padding(1.0)
            .transition(rune::Transition::offset(0.0, SETTINGS_TRAVEL).combined(rune::Transition::opacity()))
            .focus_return(s.keyboard_home())
            .child(crate::settings::screen(s, k, &mut layer))
    });
    let main = col().key("main").w_full().grow(1.0).min_h(0.0).px(PANEL_INSET).pb(PANEL_INSET).child(cards).children(settings);
    crate::terminal_view::paste_dialog(s, k, &mut layer);
    crate::palette::palette(s, cx.layout_size("window").map_or(820.0, |size| size[1]), k, &mut layer);
    layer.extend(crate::toasts::region(s, k));
    let window = col()
        .key("window")
        .w_full()
        .h_full()
        .fill(k.c.bg_deep)
        .child(titlebar)
        .child(main);
    // Popovers, menus, the palette and toasts leave with one quick fade.
    rune_kit::root(window, layer)
        .child_exit(theme::quick_exit())
        .on_paste_content(crate::keyboard::on_paste)
        // Rune tells the root alone.
        .on_window_focus(|s: &mut Comet, focused, _| s.window_focus(focused))
}

/// A tab's session: its header and its thread.
/// `size` is the room inside the session card, and `window` the window's, which the start screen scales by.
fn session(s: &Comet, tab: &TabInfo, dark: bool, size: Option<[f32; 2]>, window: Option<[f32; 2]>, layer: &mut Vec<El>) -> El {
    let width = size.map(|size| size[0]);
    let k = theme::kit(dark);
    let name = project_label(s, &tab.project);
    let place = row()
        .min_w(0.0)
        .shrink()
        .gap(7.0)
        .items_center()
        .child(project_mark(s, &tab.project, k))
        .child(text(name).font(crate::theme::text(13.0)).color(k.c.text_muted))
        .child(text("/").font(crate::theme::text(13.0)).color(k.c.text_faint))
        .children(crate::lineage::source_link(s, tab, k))
        .child(text(tab.title.clone()).font(crate::theme::medium(13.0)).color(k.c.text_base).truncate())
        .children(crate::session_menu::button(s, tab, k, layer));
    crate::rewind::dialog(s, &tab.id, k, layer);
    crate::branch_notice::dialog(s, &tab.id, k, layer);
    crate::worktrees::remove_dialog(s, tab, k, layer);
    let end = row()
        .gap(4.0)
        .items_center()
        // Without room for the rail, the project's cards fold into a chip.
        .children(width.filter(|w| !crate::cards::Lane::rail(*w)).map(|_| crate::cards::space_chip(s, tab, k, layer)))
        .children(crate::lineage::menu(s, tab, k, layer))
        .children(crate::extensions::button(s, tab, k, layer))
        .children(s.threads.get(&tab.id).and_then(|t| t.context.as_ref()).map(|reading| crate::meters::context_ring(reading, k)));
    // The header keeps its last 48 points for the panel toggle, which sits over the corner. While the pane
    // is open, the pane's own header holds the toggle.
    let header = row()
        .key("session-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .items_center()
        .pl(16.0)
        .pr(48.0)
        .gap(8.0)
        .child(place)
        .child(row().grow(1.0))
        .child(end)
        .children((tab.panel_open != Some(true)).then(|| crate::panel::toggle(false, k).pin(None, Some(TOGGLE_INSET.0), Some(TOGGLE_INSET.1), None)));
    let started = s.threads.shown(&tab.id);
    let lane = width.map(|w| crate::cards::Lane::for_session(w, thread_view::COLUMN));
    let sidebar = s.plugins.layouts.get(&tab.id).is_some_and(|l| l.sidebar.is_some());
    let body = if started {
        col().w_full().grow(1.0).min_h(0.0).child(thread_view::thread(s, &tab.id, dark, lane)).child(thread_composer(s, tab, lane, k, layer))
    } else if sidebar {
        // A tab with a plugin sidebar, before the sidebar opens a thread: the composer, under a line on how to start.
        col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(col().w_full().grow(1.0).center().px(24.0).child(text("Pick something in the sidebar to open its thread.").font(crate::theme::text(13.0)).color(k.c.text_faint)))
            .child(thread_composer(s, tab, lane, k, layer))
    } else {
        crate::start_screen::start_screen(s, tab, lane, window, k, layer)
    };
    // The cards show beside the lane once the session is wide enough.
    let rail = width.filter(|w| crate::cards::Lane::rail(*w)).map(|_| crate::cards::rail(s, tab, k, layer));
    // The minimap sits in the lane's left gutter, over the thread.
    let minimap = match (started, lane, size, s.threads.get(&tab.id)) {
        (true, Some(lane), Some([_, height]), Some(thread)) => crate::minimap::minimap(s, &tab.id, thread, lane.left, height, k),
        _ => None,
    };
    crate::thread_view::approval_menu(s, &tab.id, k, layer);
    let body = col().w_full().grow(1.0).min_h(0.0).child(body).children(rail).children(minimap);
    // A session shows at once, not crossfading from the last one.
    col().key(format!("session-{}", tab.id)).transition(rune::Transition::none()).w_full().grow(1.0).min_h(0.0).child(header).child(body)
}

/// The composer under a thread, on its lane, `comet-lane pb-4 pt-1.5`, under the lines on what the running turn does now.
fn thread_composer(s: &Comet, tab: &TabInfo, lane: Option<crate::cards::Lane>, k: &rune_kit::Kit, layer: &mut Vec<El>) -> El {
    let now = crate::thread_now::lines(s, &tab.id, k);
    let now = (!now.is_empty()).then(|| col().w_full().pb(8.0).children(now));
    let id = tab.id.clone();
    let composer = col()
        .w_full()
        .pt(6.0)
        .pb(16.0)
        .on_layout_tx(move |s: &mut Comet, [_, _, _, height], tx| thread_view::make_room(s, &id, height, tx))
        .children(now)
        .child(composer::composer(s, tab, composer::ListAt::Above, k, layer));
    thread_view::in_lane(composer, lane)
}

/// A project's name as the user set it. A folder in a worktree takes its repo's.
pub fn project_label(s: &Comet, project: &str) -> String {
    s.account.project_label(s.projects.home(project))
}

/// A project's mark. A folder in a worktree takes its repo's.
pub fn project_mark(s: &Comet, project: &str, k: &rune_kit::Kit) -> El {
    let project = s.projects.home(project);
    match project_icon(s, project) {
        Some(icon) => icon,
        None => avatar(&project_initial(s, project), project_color(s, project), PROJECT_MARK, k),
    }
}

/// A tab's project mark. While `numbered`, the tab's ⌘ number rises in place of the initial, or
/// over the icon on a tile of its own, as OpenCode's tabs show it while ⌘ is held. A tab with no
/// number keeps its mark.
pub fn tab_mark(s: &Comet, project: &str, number: Option<usize>, numbered: bool, k: &rune_kit::Kit) -> El {
    let Some(number) = number else { return project_mark(s, project, k) };
    let project = s.projects.home(project);
    let color = project_color(s, project);
    // A face of the mark: shown, or faded out and moved down by `rise` points, up when it is negative.
    let face = |content: El, shown: bool, rise: f32| {
        row()
            .absolute(0.0, 0.0)
            .size(PROJECT_MARK, PROJECT_MARK)
            .center()
            .opacity(if shown { 1.0 } else { 0.0 })
            .offset(0.0, if shown { 0.0 } else { rise })
            .blur(if shown { 0.0 } else { NUMBER_BLUR })
            .opacity_motion(NUMBER_SWAP)
            .offset_motion(NUMBER_SWAP)
            .blur_motion(NUMBER_SWAP)
            .child(content)
    };
    let number = avatar_text(&number.to_string(), k);
    match project_icon(s, project) {
        Some(icon) => rune::el().size(PROJECT_MARK, PROJECT_MARK).child(icon).child(face(avatar_tile(color, PROJECT_MARK, k).child(number), numbered, NUMBER_RISE).a11y_hidden()),
        None => avatar_tile(color, PROJECT_MARK, k)
            .child(face(avatar_text(&project_initial(s, project), k), !numbered, -NUMBER_RISE))
            .child(face(number, numbered, NUMBER_RISE).a11y_hidden()),
    }
}

/// A project's icon, if it has one. An icon is often a transparent logo, so it shows whole, without the tile.
fn project_icon(s: &Comet, project: &str) -> Option<El> {
    let image = s.account.project_icon(project).and_then(|path| s.images.file(&std::path::Path::new(project).join(path)))?;
    Some(rune::el().size(PROJECT_MARK, PROJECT_MARK).pixels_fit(image.pixels(), rune::SurfaceFit::Fit))
}

fn project_initial(s: &Comet, project: &str) -> String {
    s.account.project_label(project).chars().next().unwrap_or(' ').to_uppercase().to_string()
}

fn project_color<'a>(s: &'a Comet, project: &str) -> &'a str {
    s.account.project_color(project).unwrap_or("gray")
}

/// `@opencode/ui`'s ProjectAvatar: an initial on a tile in one of its colours, lit from the top.
pub fn avatar(initial: &str, color: &str, size: f32, k: &rune_kit::Kit) -> El {
    avatar_tile(color, size, k).child(avatar_text(initial, k))
}

fn avatar_tile(color: &str, size: f32, k: &rune_kit::Kit) -> El {
    let theme = rune_theme_opencode::theme(k.dark);
    row()
        .size(size, size)
        .radius(4.0)
        .center()
        .fill(theme.color(&format!("v2-avatar-bg-{color}")))
        .gradient(Color::WHITE.alpha(0.16), Color::WHITE.alpha(0.0))
        .border(0.5, theme.color(&format!("v2-avatar-border-{color}")))
}

fn avatar_text(words: &str, k: &rune_kit::Kit) -> El {
    let theme = rune_theme_opencode::theme(k.dark);
    text(words.to_owned()).font(rune::TextStyle::new(11.0, 530.0).lh(11.0).tracking(0.05)).color(theme.color("v2-avatar-fg"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::TabInfo;
    use rune::{Env, Runtime};

    fn tab(id: &str, title: &str) -> TabInfo {
        TabInfo { title: title.into(), ..TabInfo::test(id, &format!("/code/{id}")) }
    }

    fn runtime(tabs: Vec<TabInfo>, active: &str) -> Runtime<Comet> {
        let mut rt = Runtime::new(Comet { status: CoreState::Ready, ..Comet::default() }, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        let message = CoreMessage::Tabs { tabs, active: Some(active.into()) };
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        rt.frame(0.0);
        rt
    }

    fn texts(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn the_tab_bar_shows_each_tab_and_the_header_its_project() {
        let rt = runtime(vec![tab("a", "Fix the login form"), tab("b", "New session")], "b");
        let texts = texts(&rt);
        for words in ["Fix the login form", "New session", "b"] {
            assert!(texts.iter().any(|t| t == words), "{words:?} shows in {texts:?}");
        }
    }

    #[test]
    fn a_started_thread_with_nothing_to_show_does_not_show_the_start_screen() {
        let mut rt = runtime(vec![tab("a", "/mcp")], "a");
        assert!(rt.find("project-switcher").is_some(), "a new tab can change its project");
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::ThreadSession { tab_id: "a".into(), session_id: Some("s1".into()), agent: Some("claude".into()) }), tx));
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::SessionHistory { tab_id: "a".into(), items: vec![], context: None, forked_from: None, rows: None }), tx));
        rt.frame(1.0);
        assert!(rt.find("project-switcher").is_none(), "a started thread keeps its project");
    }

    #[test]
    fn a_tab_takes_the_mode_and_title_its_core_set_without_bouncing_tabs_save() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        let _ = rt.state.sent();
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::TabMode { tab_id: "a".into(), permission_mode: "acceptEdits".into() }), tx));
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::TabTitle { tab_id: "a".into(), title: "Renamed".into() }), tx));
        assert_eq!(rt.state.workspace.tabs[0].permission_mode, "acceptEdits");
        assert_eq!(rt.state.workspace.tabs[0].title, "Renamed");
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "core-persisted tab updates do not bounce tabs.save");
    }

    #[test]
    fn inactive_tab_deltas_update_state_without_redraw_unless_thread_state_changes() {
        let mut rt = runtime(vec![tab("a", "First"), tab("b", "Second")], "a");
        let seed_item: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "session.event",
            "tabId": "b",
            "event": { "kind": "item", "item": { "type": "text", "id": "m1", "text": "hi", "done": false } }
        })).unwrap();
        rt.update(|s, tx| s.receive_in(Event::Message(seed_item), tx));

        let delta: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "session.event",
            "tabId": "b",
            "event": { "kind": "text.delta", "id": "m1", "delta": "!" }
        })).unwrap();
        let mut drawn = true;
        rt.update(|s, tx| drawn = s.receive_if(Event::Message(delta), tx));
        assert!(!drawn, "text.delta on an inactive tab skips redraw");
        assert!(matches!(rt.state.threads.get("b").and_then(|t| t.item("m1")), Some(crate::protocol::ThreadItem::Text { text, .. }) if text == "hi!"));

        let patch: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "session.rows.patch",
            "tabId": "b",
            "from": 0,
            "rows": [{ "type": "item", "id": "m1" }]
        })).unwrap();
        rt.update(|s, tx| drawn = s.receive_if(Event::Message(patch), tx));
        assert!(!drawn, "rows patch on an inactive tab skips redraw");
        assert_eq!(rt.state.threads.get("b").unwrap().rows.len(), 1);

        let busy: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "session.event",
            "tabId": "b",
            "event": { "kind": "status", "busy": true }
        })).unwrap();
        rt.update(|s, tx| drawn = s.receive_if(Event::Message(busy), tx));
        assert!(drawn, "status change alters inactive tab indicator so redraw runs");
    }

    #[test]
    fn a_batch_processes_mixed_messages_in_one_pass() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        rt.update(|s, _| s.edit(|w| { w.new_terminal("a"); }));
        let term_id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let session: CoreMessage = serde_json::from_value(serde_json::json!({ "type": "thread.session", "tabId": "a", "sessionId": "s-batch", "agent": "claude" })).unwrap();
        let bytes = CoreMessage::TerminalBytes { id: term_id.clone(), data: b"batch-ok\r\n".to_vec() };
        let event: CoreMessage = serde_json::from_value(serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "text", "id": "m1", "text": "hello", "done": false } } })).unwrap();
        let mut drawn = false;
        rt.update(|s, tx| drawn = s.receive_if(Event::Batch(vec![session, bytes, event]), tx));
        assert!(drawn);
        assert_eq!(rt.state.threads.get("a").unwrap().session_id.as_deref(), Some("s-batch"));
        assert!(rt.state.terminals.row_text(&term_id, 0).is_some_and(|r| r.contains("batch-ok")));
        assert!(matches!(rt.state.threads.get("a").and_then(|t| t.item("m1")), Some(crate::protocol::ThreadItem::Text { text, .. }) if text == "hello"));
    }

    #[test]
    fn the_plus_button_opens_a_tab_in_the_active_project() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        let (x, y) = rt.find("new-tab").expect("the new tab button");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.workspace.tabs.len(), 2);
        assert_eq!(rt.state.workspace.tabs[1].project, "/code/a");
        let sent = rt.state.sent();
        assert!(sent.iter().any(|m| m["type"] == "tabs.save"), "the new tab is saved");
        assert!(sent.iter().any(|m| m["type"] == "project.get" && m["part"] == "threads"), "its start screen reads the project's threads");
    }

    /// Rune draws no second frame for a press that starts no motion.
    #[test]
    fn a_press_that_moves_nothing_saves_and_reads_in_its_own_frame() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        rt.poll = Some(poll);
        rt.update(|s, _| s.open_file("a", "/code/a/x.rs", None));
        rt.update(|s, _| s.open_review("a", "thread"));
        rt.frame(1.0);
        let _ = rt.state.sent();
        let file = rt.state.workspace.tabs[0].files[0].id.clone();
        let (x, y) = rt.find(&format!("panel-{file}")).expect("the file's tab");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        let sent: Vec<_> = rt.state.sent().iter().map(|m| m["type"].as_str().unwrap().to_owned()).collect();
        assert!(sent.contains(&"tabs.save".to_owned()) && sent.contains(&"file.read".to_owned()), "{sent:?}");
    }

    #[test]
    fn recent_threads_leave_out_the_ones_a_tab_has_open() {
        let mut rt = runtime(vec![tab("a", "New session"), tab("b", "Fix login")], "a");
        let threads = serde_json::from_value(serde_json::json!({ "part": "threads", "value": [{ "id": "s1", "agent": "claude", "title": "Fix login", "updatedAt": 0.0, "project": "/code/a" }] })).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(CoreMessage::Project { project: "/code/a".into(), data: threads }), tx));
        rt.frame(1.0);
        assert!(rt.find("thread-s1").is_some());
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::ThreadSession { tab_id: "b".into(), session_id: Some("s1".into()), agent: Some("claude".into()) }), tx));
        rt.frame(1.0);
        assert!(rt.find("thread-s1").is_none());
    }

    #[test]
    fn a_drag_of_a_pane_s_edge_saves_the_widths_when_it_ends() {
        let mut open = tab("a", "First");
        open.panel_open = Some(true);
        let mut rt = runtime(vec![open], "a");
        rt.frame(1.0);
        rt.frame(1.0);
        let _ = rt.state.sent();
        let (x, y) = rt.find("session-handle").expect("the session's edge");
        rt.pointer_down(x, y);
        rt.pointer_move(x - 30.0, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.sent().iter().all(|m| m["type"] != "widths.save"), "nothing saves while it drags");
        rt.pointer_up(x - 30.0, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.sent().iter().any(|m| m["type"] == "widths.save"));
    }

    #[test]
    fn each_tab_shortcut_picks_the_tab_its_number_names() {
        let tabs: Vec<TabInfo> = (1..=crate::workspace::NUMBERED_TABS + 1).map(|n| tab(&format!("t{n}"), "Tab")).collect();
        let mut rt = runtime(tabs, "t10");
        for (index, action) in commands::SHOW_TAB.into_iter().enumerate() {
            rt.update(action);
            let number = crate::workspace::tab_number(index).unwrap();
            assert_eq!(rt.state.workspace.active.as_deref(), Some(format!("t{number}").as_str()));
        }
    }

    #[test]
    fn a_middle_click_closes_a_tab() {
        let mut rt = runtime(vec![tab("a", "First"), tab("b", "Second")], "b");
        let (x, y) = rt.find("tab-a").expect("the first tab");
        rt.button_down(x, y, rune::PointerButton::Middle);
        rt.button_up(x, y, rune::PointerButton::Middle);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.workspace.tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert_eq!(rt.state.workspace.active.as_deref(), Some("b"), "closing another tab keeps the active one");
        assert!(rt.state.sent().iter().any(|m| m["type"] == "tabs.save"), "the close is saved");
    }

    #[test]
    fn a_subagent_running_after_its_turn_keeps_the_clock_ticking() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        let subagent = |status: &str| serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "s1", "description": "Find the login tests", "type": "Explore", "status": status, "background": true, "startedAt": 0.0, "toolUses": 0, "items": [] } } });
        for message in [subagent("running"), serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "status", "busy": false } })] {
            let message = serde_json::from_value::<CoreMessage>(message).unwrap();
            rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        }
        assert!(rt.state.ticking(), "a running subagent counts seconds with no turn running");
        let message = serde_json::from_value::<CoreMessage>(subagent("completed")).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        assert!(!rt.state.ticking(), "a finished subagent stops the clock");
    }

    #[test]
    fn an_empty_window_with_no_project_asks_for_a_folder() {
        let mut rt = runtime(vec![], "none");
        rt.frame(1.0 / 60.0);
        assert!(rt.file_dialog().is_some(), "a folder dialog opens");
        rt.resolve_file_dialog(Some("/code/picked".into())).expect("the dialog was open");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.workspace.tabs.iter().map(|t| t.project.as_str()).collect::<Vec<_>>(), ["/code/picked"]);
    }

    fn get(rt: &mut Runtime<Comet>, value: serde_json::Value) {
        let message = serde_json::from_value::<CoreMessage>(value).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        rt.frame(1.0 / 60.0);
    }

    /// Tab `a`, polled once, so what the first frame follows is done.
    fn polling() -> Runtime<Comet> {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        polled(&mut rt, 0.0);
        rt
    }

    /// Tab `a`, whose agent left a command running in the background.
    fn running_in_the_background() -> Runtime<Comet> {
        let mut rt = polling();
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }] } }));
        let _ = rt.state.sent();
        rt
    }

    /// Runs `poll` as Rune does before a frame, at `later` seconds past the window's clock. Says whether the
    /// window draws again.
    fn polled(rt: &mut Runtime<Comet>, later: f64) -> bool {
        let mut draws = false;
        rt.update(|s, tx| draws = poll(s, tx.clock() + later, tx));
        draws
    }

    #[test]
    fn a_command_left_running_in_the_background_keeps_the_clock_ticking() {
        let rt = running_in_the_background();
        assert!(rt.state.ticking());
    }

    #[test]
    fn while_something_ticks_the_window_draws_again_each_second_and_not_in_between() {
        let mut rt = running_in_the_background();
        rt.state.now_ms = format::now_ms() - 1000.0;
        assert!(polled(&mut rt, 0.0), "a second has passed");
        // A poll that lands in the next second draws, so it is tried again.
        for _ in 0..3 {
            let second = (rt.state.now_ms / 1000.0).floor();
            let draws = polled(&mut rt, 0.0);
            if (format::now_ms() / 1000.0).floor() == second {
                assert!(!draws, "no second has passed");
                return;
            }
        }
        panic!("every poll crossed a second");
    }

    #[test]
    fn with_nothing_ticking_the_seconds_that_pass_draw_nothing() {
        let mut rt = polling();
        rt.state.now_ms = 0.0;
        assert!(!rt.state.ticking());
        assert!(!polled(&mut rt, 0.0));
    }

    #[test]
    fn the_window_asks_the_core_for_plan_usage_once_the_core_is_ready() {
        let mut rt = Runtime::new(Comet::default(), view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        polled(&mut rt, 0.0);
        assert!(rt.state.sent().iter().all(|m| m["type"] != "usage.get"), "not while it starts");
        rt.update(|s, tx| s.receive_in(Event::Ready, tx));
        polled(&mut rt, 0.0);
        assert_eq!(rt.state.sent().iter().filter(|m| m["type"] == "usage.get").count(), 1);
    }

    #[test]
    fn a_copy_button_s_check_turns_back_once_its_time_is_up() {
        let mut rt = polling();
        rt.update(|s, tx| s.copied.copy("reply", tx));
        assert_eq!(rt.state.copied.key(), Some("reply"));
        assert!(polled(&mut rt, COPIED), "the window draws the button again");
        assert_eq!(rt.state.copied.key(), None);
    }

    #[test]
    fn a_copy_button_keeps_its_check_until_its_time_is_up() {
        let mut rt = polling();
        rt.update(|s, tx| s.copied.copy("reply", tx));
        assert!(!polled(&mut rt, COPIED / 3.0));
        assert_eq!(rt.state.copied.key(), Some("reply"));
    }

    #[test]
    fn the_input_method_goes_to_the_terminal_with_the_keyboard_and_else_to_the_text_fields() {
        use crate::keyboard::tests::{run, sent, window};
        let commit = rune::Ime::Commit("é".into());
        let mut rt = window();
        let mut took = true;
        rt.update(|s, tx| took = ime(s, &commit, tx));
        assert!(!took, "the composer hears it on its own");
        run(&mut rt, commands::new_terminal);
        rt.update(|s, tx| took = ime(s, &commit, tx));
        assert!(took);
        assert_eq!(sent(&rt, "terminal.input").len(), 1);
    }

    #[test]
    fn the_tab_numbers_draw_once_cmd_has_been_held_long_enough() {
        let mut rt = polling();
        rt.update(|s, tx| modifiers(s, rune::Mods { cmd: true, logo: true, ..rune::Mods::default() }, tx));
        assert!(!polled(&mut rt, 0.0), "not yet");
        assert!(polled(&mut rt, crate::tab_numbers::DELAY));
        assert!(rt.state.tab_numbers.shown());
    }

    #[test]
    fn a_tab_s_mark_shows_its_project_s_initial_until_the_tab_numbers_show() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        let initial = |rt: &Runtime<Comet>| {
            let elements = rt.elements();
            let tab = elements.iter().find(|e| e.key.as_deref() == Some("tab-a")).expect("the tab shows");
            let inside = format!("{}/", tab.path);
            elements.iter().find(|e| e.path.starts_with(&inside) && e.text.as_deref() == Some("A")).map(|e| e.opacity).expect("the initial")
        };
        assert_eq!(initial(&rt), 1.0);
        rt.update(|s, _| s.tab_numbers = crate::tab_numbers::TabNumbers::Shown);
        for _ in 0..60 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(initial(&rt), 0.0);
    }

    #[test]
    fn the_window_says_no_tabs_only_once_the_saved_tabs_have_come() {
        let mut rt = Runtime::new(Comet { status: CoreState::Ready, ..Comet::default() }, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        assert!(!texts(&rt).iter().any(|t| t == "No tabs"), "the saved tabs may still come");
        get(&mut rt, serde_json::json!({ "type": "tabs", "tabs": [], "active": null }));
        assert!(texts(&rt).iter().any(|t| t == "No tabs"), "{:?}", texts(&rt));
    }

    #[test]
    fn open_folder_asks_for_a_folder_and_opens_a_tab_in_the_one_picked() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        rt.update(commands::open_folder);
        let (_, options) = rt.file_dialog().expect("a folder dialog opens");
        assert_eq!(options.title, "Open Folder");
        rt.resolve_file_dialog(Some("/code/picked".into())).unwrap();
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.workspace.tabs.iter().map(|t| t.project.as_str()).collect::<Vec<_>>(), ["/code/a", "/code/picked"]);
    }

    #[test]
    fn reopen_tab_and_reload_plugins_ask_the_core() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        let _ = rt.state.sent();
        rt.update(commands::reopen_tab);
        rt.update(commands::reload_plugins);
        let sent: Vec<_> = rt.state.sent().iter().map(|m| m["type"].as_str().unwrap().to_owned()).collect();
        assert_eq!(sent, ["tab.reopen", "plugins.reload"]);
    }

    #[test]
    fn search_threads_lists_the_active_project_s_threads() {
        use crate::keyboard::tests::{run, sent, window};
        let mut rt = window();
        run(&mut rt, commands::search_threads);
        assert!(rt.state.palette.is_open());
        assert!(sent(&rt, "project.get").iter().any(|m| m["project"] == "/code/x" && m["part"] == "threads"));
    }

    #[test]
    fn search_files_searches_the_active_project_s_files_as_the_user_types() {
        use crate::keyboard::tests::{run, sent, type_words, window};
        let mut rt = window();
        run(&mut rt, commands::search_files);
        type_words(&mut rt, "lo");
        assert!(sent(&rt, "files.search").iter().any(|m| m["project"] == "/code/x" && m["query"] == "lo"));
    }

    #[test]
    fn a_quit_keeps_the_look_the_core_last_sent_for_the_next_launch() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        get(&mut rt, serde_json::json!({ "type": "settings", "settings": { "appearance": { "theme": "light", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } }));
        assert!(rt.state.account.last_appearance.get().is_none(), "it waits for a pause");
        rt.update(quitting);
        assert_eq!(rt.state.account.last_appearance.get().map(|a| a.theme), Some(ThemeChoice::Light));
    }

    #[test]
    fn the_core_hears_the_window_gain_and_lose_focus() {
        let mut rt = crate::keyboard::tests::window();
        for focused in [true, false] {
            rt.window_focus(focused);
            crate::keyboard::tests::settle(&mut rt);
            let sent = crate::keyboard::tests::sent(&rt, "window.focus");
            assert_eq!(sent.iter().map(|m| m["focused"].as_bool().unwrap()).collect::<Vec<_>>(), [focused]);
        }
    }
}
