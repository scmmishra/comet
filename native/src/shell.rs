
use crate::account::Account;
use crate::composer::{self, Drafts};
use crate::core::{Core, Event};
use crate::format;
use crate::motion::SWAP;
use crate::protocol::{ClientMessage, CoreMessage, TabInfo, ThemeChoice};
use crate::theme;
use crate::thread_view;
use crate::threads::Threads;
use crate::tabs::NeedsFolder;
use crate::workspace::{Place, Workspace};
use rune::{Color, Cx, El, Tx, col, row, text};
use std::time::Duration;
use rune_kit::{ButtonVariant, CopyButtonState};
use rune_kit::shell::WindowTitlebar;

pub const TITLEBAR_HEIGHT: f32 = 44.0;
const PANEL_INSET: f32 = 8.0;
/// Below this width, a session's header leaves out the project's name and the change counts, so the thread's title fits.
const NARROW: f32 = 480.0;
const TOGGLE_INSET: (f32, f32) = (9.0, 10.0);
const ANIMATION_SPEED: f32 = 1.2;
const PANEL_RADIUS: f32 = 12.0;
const SETTINGS_TOP: f32 = 16.0;
const SETTINGS_TRAVEL: f32 = 48.0;
const COVERED_SCALE: f32 = 0.98;
const COVERED_OPACITY: f32 = 0.7;
const HEADER_HEIGHT: f32 = 46.0;
const PROJECT_MARK: f32 = 16.0;
const NUMBER_RISE: f32 = 6.0;
const NUMBER_BLUR: f32 = 1.0;
const CORE_STOPPED: &str = "Core is stopped.";

#[derive(Debug, Default, PartialEq)]
pub enum CoreState {
    #[default]
    Starting,
    Ready,
    Reconnecting { reason: String, attempt: u32 },
    Incompatible(String),
    Failed(String),
    Stopped,
}

#[derive(Default)]
pub struct Tabs {
    list: Workspace,
    saved: Option<(Vec<TabInfo>, Option<String>)>,
    // After a disconnect, the core's next `tabs` frame is the baseline. Offline edits never overwrite it.
    awaiting_core_tabs: bool,
}

impl Tabs {
    pub fn restored(&self) -> bool {
        self.saved.is_some()
    }

    fn unsaved(&mut self) -> Option<ClientMessage> {
        if self.awaiting_core_tabs {
            return None;
        }
        let Workspace { tabs, active, .. } = &self.list;
        let saved = self.saved.as_mut().filter(|(had, front)| had != tabs || front != active)?;
        *saved = (tabs.clone(), active.clone());
        Some(ClientMessage::TabsSave { tabs: tabs.clone(), active: active.clone() })
    }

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

pub struct Comet {
    core: Core,
    pub status: CoreState,
    pub account: Account,
    pub workspace: Tabs,
    pub asked: Vec<crate::tabs::Asked>,
    pub threads: Threads,
    pub drafts: Drafts,
    pub approvals: crate::approvals::Approvals,
    pub picker: crate::model_picker::Picker,
    pub projects: crate::projects::Projects,
    pub start: crate::start_screen::Start,
    pub images: crate::images::Images,
    pub viewer: crate::image_viewer::ImageViewer,
    pub panel: crate::panel::Panel,
    pub terminals: crate::terminal_view::Terminals,
    pub copied: Copied,
    pub now_ms: f64,
    pub toasts: crate::toasts::Toasts,
    pub asking: Option<String>,
    pub palette: crate::palette::Palette,
    pub folder_picker: crate::folder_picker::FolderPicker,
    pub cards: crate::cards::Cards,
    pub detail: Option<crate::subagent_detail::Detail>,
    pub commands_card: crate::commands_card::CommandsCard,
    pub meters: crate::meters::Meters,
    pub extensions: crate::extensions::Extensions,
    pub minimap: crate::minimap::Minimap,
    pub plugins: crate::plugins::Plugins,
    pub settings: crate::settings::SettingsUi,
    pub notifier: crate::notifications::Notifier,
    pub session_height: f32,
    pub session_width: Option<f32>,
    cmd_held: bool,
    pub tab_bar: crate::tab_bar::TabBar,
    pub tab_numbers: crate::tab_numbers::TabNumbers,
    pub session_menu: crate::session_menu::SessionMenu,
    pub lineage: crate::lineage::Lineage,
    pub rewind: crate::rewind::Rewind,
    pub branch_notices: crate::branch_notice::BranchNotices,
    pub worktrees: crate::worktrees::Worktrees,
    pub panes: crate::panes::Panes,
    pub keyboard: crate::keyboard::Keyboard,
    pub window_frame: crate::window_frame::WindowFrame,
    pub core_info: Option<crate::protocol::CoreInfo>,
    pub core_status: Option<crate::protocol::CoreStatus>,
    // What the app asked before the last connection ended, or failed to start, is gone.
    asks_lost: bool,
    pending_launches: Vec<(String, String)>,
    req_seq: u64,
}

impl Default for Comet {
    fn default() -> Comet {
        Comet::new(Core::default(), Drafts::default())
    }
}

impl Comet {
    pub fn new(core: Core, drafts: Drafts) -> Comet {
        let mut comet = Comet {
            core,
            drafts,
            status: Default::default(),
            account: Default::default(),
            workspace: Default::default(),
            asked: Default::default(),
            threads: Default::default(),
            approvals: Default::default(),
            picker: Default::default(),
            projects: Default::default(),
            start: Default::default(),
            images: Default::default(),
            viewer: Default::default(),
            panel: Default::default(),
            terminals: Default::default(),
            copied: Default::default(),
            now_ms: Default::default(),
            toasts: Default::default(),
            asking: None,
            palette: Default::default(),
            folder_picker: Default::default(),
            cards: Default::default(),
            detail: None,
            commands_card: Default::default(),
            meters: Default::default(),
            extensions: Default::default(),
            minimap: Default::default(),
            plugins: Default::default(),
            settings: Default::default(),
            notifier: Default::default(),
            cmd_held: Default::default(),
            tab_bar: Default::default(),
            tab_numbers: Default::default(),
            session_menu: Default::default(),
            lineage: Default::default(),
            rewind: Default::default(),
            branch_notices: Default::default(),
            worktrees: Default::default(),
            panes: Default::default(),
            keyboard: Default::default(),
            window_frame: Default::default(),
            session_height: crate::room::SESSION_HEIGHT,
            session_width: None,
            core_info: Default::default(),
            core_status: Default::default(),
            asks_lost: Default::default(),
            pending_launches: Default::default(),
            req_seq: Default::default(),
        };
        comet.images.attach_core(comet.core.clone());
        comet
    }

    fn connected(&mut self, info: crate::protocol::CoreInfo) {
        self.core_info = Some(info);
        self.status = CoreState::Ready;
        for (dir, id) in std::mem::take(&mut self.pending_launches) {
            self.consume_launch(dir, id);
        }
        if std::mem::take(&mut self.asks_lost) {
            self.resync();
        }
    }

    // A new connection never answers what the old one asked, so everything asked is asked again. Drafts stay.
    fn resync(&mut self) {
        self.workspace.awaiting_core_tabs = true;
        self.images.reset_pending();
        self.images.clear_missing();
        self.threads.reset_live();
        self.approvals.forget();
        self.terminals.on_reconnect();
        self.panel.mark_stale();
        self.worktrees.forget_moves();
        self.plugins.forget_asked();
        self.forget_subagent_load();
        self.start.forget_read();
        self.drafts.forget_file_search();
        self.forget_palette_files();
        self.resync_folder_picker();
        self.sync_panel();
        self.sync_start();
        self.resync_settings();
        self.tell(ClientMessage::AgentsGet);
    }

    pub fn retry_core(&self) {
        self.core.retry_now();
    }

    pub fn stop_core(&mut self, when_idle: bool) {
        self.core.request_stop(when_idle);
    }

    pub fn start_core(&mut self) {
        self.status = CoreState::Starting;
        self.core.start_again();
    }

    fn core_away(&mut self, status: CoreState) {
        let reconnecting = matches!(status, CoreState::Reconnecting { .. });
        self.status = status;
        self.core_status = None;
        self.asks_lost = true;
        self.rewind.refused();
        self.workspace.awaiting_core_tabs = true;
        self.settings.mcp.forget_asked();
        self.terminals.clear_drag();
        if !reconnecting {
            self.threads.reset_live();
            self.approvals.forget();
        }
    }

    fn consume_launch(&mut self, dir: String, id: String) {
        let req_id = Some(self.next_req_id());
        self.tell(ClientMessage::LaunchConsume { id, dir, req_id });
    }

    pub fn is_same_user_local(&self) -> bool {
        std::env::var_os("COMET_SOCKET").is_none() && self.core_info.as_ref().is_none_or(|c| c.uid == Some(local_uid()))
    }

    pub fn core_has(&self, feature: &str) -> bool {
        self.core_info.as_ref().is_some_and(|info| info.features.iter().any(|f| f == feature))
    }

    pub fn core_home(&self) -> Option<&str> {
        self.core_info.as_ref().map(|c| c.home.as_str()).filter(|h| !h.is_empty())
    }

    pub fn core_hostname(&self) -> Option<&str> {
        self.core_info.as_ref().map(|c| c.hostname.as_str()).filter(|h| !h.is_empty())
    }

    pub fn short_path(&self, path: &str) -> String {
        crate::format::short_path_with_home(path, self.core_home())
    }

    pub fn receive(&mut self, event: Event) -> Result<(), NeedsFolder> {
        match event {
            Event::Ready(info) => self.connected(info),
            Event::Incompatible(reason) => self.core_away(CoreState::Incompatible(reason)),
            Event::Failed(reason) => self.core_away(CoreState::Failed(reason)),
            Event::Reconnecting { reason, attempt } => self.core_away(CoreState::Reconnecting { reason, attempt }),
            Event::Stopped => self.core_away(CoreState::Stopped),
            Event::Message(message) => return self.apply_batch(vec![message], None).1,
            Event::Batch(messages) => return self.apply_batch(messages, None).1,
        }
        Ok(())
    }

    pub fn receive_if(&mut self, event: Event, tx: &mut Tx) -> bool {
        match event {
            Event::Message(message) => self.apply_batch(vec![message], Some(tx)).0,
            Event::Batch(messages) => self.apply_batch(messages, Some(tx)).0,
            event => {
                let _ = self.receive(event);
                true
            }
        }
    }

    #[cfg(test)]
    pub fn receive_in(&mut self, event: Event, tx: &mut Tx) {
        let _ = self.receive_if(event, tx);
    }

    pub fn core_clone(&self) -> Core {
        self.core.clone()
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

    pub fn edit(&mut self, change: impl FnOnce(&mut Workspace)) {
        self.change(|tabs| change(&mut tabs.list));
    }

    pub fn take_tabs(&mut self, tabs: Vec<TabInfo>, active: Option<String>) {
        self.change(|all| {
            all.list.restore(tabs, active);
            all.saved = Some((all.list.tabs.clone(), all.list.active.clone()));
            all.awaiting_core_tabs = false;
        });
    }

    fn change(&mut self, change: impl FnOnce(&mut Tabs)) {
        let mut gone: Vec<String> = self.workspace.tabs.iter().map(|t| t.id.clone()).collect();
        change(&mut self.workspace);
        crate::pane_tabs::place(&mut self.workspace.list, &self.plugins.layouts);
        gone.retain(|id| self.workspace.tab(id).is_none());
        for id in gone {
            self.forget_tab(&id);
        }
        self.keep_threads();
        self.panel.keep(&self.workspace.list.tabs);
        self.terminals.keep(&self.workspace.list.tabs);
        self.settle();
    }

    fn forget_tab(&mut self, id: &str) {
        self.plugins.forget_tab(id);
        self.panel.forget_tab(id);
        self.drafts.tab_closed(id);
        self.close_image_of(id);
    }

    fn keep_threads(&mut self) {
        let workspace = &self.workspace;
        self.threads.keep(|id| workspace.tab(id).is_some());
    }

    pub fn core_reachable(&self) -> bool {
        !matches!(self.status, CoreState::Reconnecting { .. } | CoreState::Incompatible(_) | CoreState::Failed(_) | CoreState::Stopped)
    }

    // Whether this connection's settings and tabs are here. The core sends the settings first. A tab opened
    // before would be lost when the core's tab list comes.
    pub fn caught_up(&self) -> bool {
        self.workspace.restored() && !self.workspace.awaiting_core_tabs && self.core_reachable()
    }

    fn settle(&mut self) {
        // A save queued with no core is dropped on reconnect. The core's tab list wins then.
        if self.core_reachable()
            && let Some(save) = self.workspace.unsaved()
        {
            self.tell(save);
        }
        if self.workspace.settings_page.is_none()
            && let Some(tab) = &self.workspace.list.active
        {
            self.threads.seen(tab);
        }
        self.sync_start();
        self.sync_panel();
        self.sync_subagent();
    }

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
        let (mut landed, mut cut) = (false, false);
        if saw_settle_work {
            self.keep_threads();
            self.settle();
            landed = self.threads.land(self.workspace.active.as_deref());
            cut = self.rewind.settle(&self.threads);
        }
        if let Some(tx) = tx {
            if needs_folder.is_err() {
                self.open_folder_picker(crate::folder_picker::Purpose::OpenTab, tx);
            }
            if saw_files {
                self.pick_waiting_file(tx);
            }
            if saw_settle_work {
                self.scroll_review(tx);
            }
            if landed {
                tx.animated();
                tx.motion(rune::tok::motion::GLIDE);
                tx.unclipped_flights();
            }
            if cut {
                tx.animated();
            }
            if saw_settings {
                let (sans, mono) = self.account.font_families();
                tx.set_font_families(sans, mono);
            }
        }
        (changed, needs_folder)
    }

    fn apply_message(&mut self, message: CoreMessage, tx: Option<&mut Tx>) -> (bool, Result<(), NeedsFolder>) {
        let mut result = Ok(());
        let mut changed = true;
        match message {
            // The handshake in `core/link.rs` reads the only Welcome a connection carries.
            CoreMessage::Welcome { .. } => changed = false,
            CoreMessage::CoreStatus(status) => self.core_status = Some(status),
            CoreMessage::Settings { settings } => self.account.take_settings(settings),
            CoreMessage::Agents { agents } => self.account.agents = agents,
            CoreMessage::AgentPatch { patch } => self.account.patch_agent(patch),
            CoreMessage::Recent { projects } => self.workspace.list.recent = projects,
            CoreMessage::Tabs { tabs, active } => result = self.restore_tabs(tabs, active),
            CoreMessage::TabReopened { tab, index } => self.edit(|w| w.reopened(tab, index)),
            CoreMessage::TabTitle { tab_id, title } => self.workspace.take_from_core(|w| w.name_tab(&tab_id, &title)),
            CoreMessage::TabMode { tab_id, permission_mode } => self.workspace.take_from_core(|w| w.change_tab(&tab_id, |t| t.permission_mode = permission_mode)),
            CoreMessage::ThreadSession { tab_id, session_id, agent } => {
                if session_id.is_some() {
                    self.worktrees.settled(&tab_id);
                }
                self.threads.session(&tab_id, session_id);
                if let Some(agent) = agent.filter(|a| self.workspace.tab(&tab_id).is_some_and(|t| t.agent != *a)) {
                    self.set_agent(&tab_id, &agent);
                }
            }
            CoreMessage::ThreadForked { tab_id, agent, thread_id, title, project } => self.open_fork(&tab_id, project, &agent, &thread_id, &title),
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
            CoreMessage::TabMoving { tab_id, project } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.tab_moving(&tab_id, project);
            }
            CoreMessage::SessionHistory { tab_id, items, context, forked_from, forked_from_agent, rows } => {
                let active = self.workspace.active.as_deref() == Some(tab_id.as_str());
                let before_state = self.threads.get(&tab_id).and_then(crate::threads::Thread::state);
                self.changing_field(&tab_id, |s| {
                    s.threads.history(&tab_id, items, context);
                    if let Some(rows) = rows {
                        s.threads.rows(&tab_id, rows);
                    }
                });
                self.threads.get_mut(&tab_id).forked_from = forked_from.map(|id| (id, forked_from_agent));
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
                if let crate::protocol::ThreadEvent::Item { item } = &event
                    && matches!(item, crate::protocol::ThreadItem::Result { .. })
                {
                    self.pane_stale(&tab_id);
                    self.images.clear_missing();
                    self.terminals.pointed.clear_checks();
                }
                if self.notifies_for(&tab_id)
                    && let Some(tab) = self.workspace.tab(&tab_id)
                {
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
                if let crate::protocol::ProjectData::Commands(commands) = &data {
                    self.edit(|w| w.sync_commands(&project, commands));
                }
                self.keeping_row(|s| s.projects.read(project, data));
            }
            CoreMessage::Mcp { project, agent, servers } => self.projects.read_mcp(project, agent, servers),
            CoreMessage::FilesFound { project, query, paths, req_id } => self.found_files_req(project, query, paths, req_id),
            CoreMessage::Review { tab_id, scope, dir, rev, unchanged, files, req_id } => {
                let is_active = self.workspace.active.as_deref() == Some(tab_id.as_str());
                let updated = self.take_review_req(tab_id, scope, dir, rev, unchanged, files, req_id);
                changed = is_active && updated;
            }
            CoreMessage::TerminalBytes { id, data, replay } => match tx {
                Some(tx) => changed = self.take_output_bytes(&id, &data, replay, tx),
                None => self.terminal_output_bytes(&id, &data, replay),
            },
            CoreMessage::TerminalExit { id, code, killed, stopped } => self.terminal_exit(&id, code, killed, stopped),
            CoreMessage::File { project, path, file, req_id } => {
                changed = self.take_file_req(project, path, file, req_id);
            }
            CoreMessage::FilesListed { project, paths, stamp, unchanged, req_id } => changed = self.take_files(project, paths, stamp, unchanged, req_id.as_deref()),
            CoreMessage::Asset { key, data, missing, .. } => changed = self.images.take_asset(key, data, missing),
            CoreMessage::FileChecked { project, path, exists, .. } => changed = self.take_file_checked(project, path, exists),
            CoreMessage::LaunchConsumed { dir, prompt, error, .. } => match error {
                Some(error) => self.toasts.error(error, None),
                None => self.open_asked(dir, prompt),
            },
            CoreMessage::FsEntries { path, parent, home, entries, error, req_id } => changed = self.take_fs_entries(path, parent, home, entries, error, req_id),
            CoreMessage::FileFound { project, path, file, req_id } => self.file_found_req(&project, &path, &file, req_id.as_deref()),
            CoreMessage::PluginOps { plugin, ops, reset } => self.take_plugin_ops(&plugin, &ops, reset),
            CoreMessage::Layout { tab_id, layout } => {
                changed = self.workspace.active.as_deref() == Some(tab_id.as_str());
                self.take_layout(tab_id, layout);
            }
            CoreMessage::PanelShow { tab_id, id } => self.panel_shown(&tab_id, &id),
            CoreMessage::ThreadNotice { tab_id, message } => {
                changed = false;
                self.take_notice(&tab_id, message);
            }
            CoreMessage::FileShow { tab_id, path, line } => self.show_file(&tab_id, &path, line),
            CoreMessage::ReviewShow { tab_id, scope, path } => self.show_review(&tab_id, &scope, path),
            CoreMessage::Setups { setups, req_id } => self.take_setups_req(setups, req_id),
            CoreMessage::Error { message, detail, req_id } => {
                self.mcp_error(&message);
                let mut listed = false;
                if let Some(id) = req_id.as_deref() {
                    listed = self.drafts.fail_file_search(id, &message) || self.fail_palette_files(id, &message);
                    self.fail_panel_req(id, &message);
                    self.fail_worktree_check(id);
                    self.fail_setups_req(id);
                    self.settle_setting(id, false);
                    self.fail_subagent_load(id);
                    self.fail_folder_listing(id, &message);
                }
                self.rewind.refused();
                if !listed {
                    self.toasts.error(message, detail);
                }
            }
            CoreMessage::Done { req_id } => self.settle_setting(&req_id, true),
            CoreMessage::Notice { message } => self.toasts.show(message, false),
            CoreMessage::Plugins { plugins, problem } => self.take_plugins(plugins, problem),
            CoreMessage::Skills { skills, problem } => self.take_skills(skills, problem),
            CoreMessage::McpServers { servers, problem } => self.take_mcp_servers(servers, problem, tx),
            CoreMessage::McpServerSaved { error } => self.mcp_saved(error),
            CoreMessage::DevicesState { state } => self.take_devices_state(state),
            CoreMessage::SubagentLoaded { subagent, req_id, .. } => changed = self.subagent_loaded(subagent, req_id),
            CoreMessage::SessionOlder { .. } | CoreMessage::Other => changed = false,
        }
        (changed, result)
    }

    pub fn cmd_held(&self) -> bool {
        self.cmd_held
    }

    fn ticking(&self) -> bool {
        if self.status != CoreState::Ready || self.workspace.settings_page.is_some() {
            return false;
        }
        let Some(tab_id) = self.workspace.active.as_deref() else {
            return false;
        };
        let Some(t) = self.threads.get(tab_id) else {
            return false;
        };
        let started = self.threads.shown(tab_id);
        let sidebar = self.plugins.layouts.get(tab_id).is_some_and(|l| l.sidebar.is_some());
        let cards_visible = self.session_width.is_none_or(crate::cards::Lane::rail) || self.cards.is_chip_open();
        let has_running_subagent = t.subagents.iter().any(|x| x.meta.status == "running");
        (started || sidebar) && t.stopping.is_some()
            || started && t.has_working_row()
            || cards_visible && !t.background.is_empty()
            || (cards_visible || self.detail.is_some() || self.lineage.is_open()) && has_running_subagent
    }

    fn dark(&self, cx: &Cx<Comet>) -> bool {
        match self.account.theme() {
            ThemeChoice::Dark => true,
            ThemeChoice::Light => false,
            ThemeChoice::Auto => cx.system_dark(),
        }
    }
}

pub mod commands {
    use super::*;

    /// The shortcuts both the menu bar and ⌘K name.
    pub mod keys {
        pub const NEW_SESSION: &str = "cmd+t";
        pub const OPEN_FOLDER: &str = "cmd+o";
        pub const REOPEN_TAB: &str = "cmd+shift+t";
        pub const TERMINAL: &str = "ctrl+`";
        pub const TOGGLE_PANEL: &str = "cmd+\\";
        pub const SEARCH_THREADS: &str = "cmd+shift+o";
        pub const SEARCH_FILES: &str = "cmd+p";
    }

    pub fn new_session(s: &mut Comet, tx: &mut Tx) {
        s.new_session(Place::End, tx);
    }

    pub fn open_folder(s: &mut Comet, tx: &mut Tx) {
        s.open_folder_picker(crate::folder_picker::Purpose::OpenTab, tx);
    }

    pub fn close_tab(s: &mut Comet, tx: &mut Tx) {
        if s.workspace.settings_page.is_some() {
            s.close_settings();
            return;
        }
        let Some(tab) = s.workspace.active.clone() else { return };
        match s.terminal_with_keyboard(tx) {
            Some(terminal) => s.close_pane_tab(&tab, &terminal),
            None => s.close_tab_in(&tab, tx),
        }
    }

    pub fn reopen_tab(s: &mut Comet, _: &mut Tx) {
        s.tell(ClientMessage::TabReopen);
    }

    pub fn reload_plugins(s: &mut Comet, _: &mut Tx) {
        s.tell(ClientMessage::PluginsReload);
    }

    pub fn stop_core(s: &mut Comet, _: &mut Tx) {
        if s.status == CoreState::Ready {
            let has_active = s.core_status.as_ref().is_some_and(|st| st.active_turns > 0);
            s.stop_core(has_active);
        }
    }

    pub const SHOW_TAB: [fn(&mut Comet, &mut Tx); crate::workspace::NUMBERED_TABS] =
        [show_tab::<0>, show_tab::<1>, show_tab::<2>, show_tab::<3>, show_tab::<4>, show_tab::<5>, show_tab::<6>, show_tab::<7>, show_tab::<8>];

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

    pub fn terminal(s: &mut Comet, tx: &mut Tx) {
        s.go_to_terminal(tx);
    }

    pub fn settings(s: &mut Comet, _: &mut Tx) {
        s.open_settings("providers");
    }

    pub fn palette(s: &mut Comet, tx: &mut Tx) {
        s.toggle_palette(Vec::new(), tx);
    }

    pub fn search_threads(s: &mut Comet, tx: &mut Tx) {
        let pages = s.workspace.active_tab().map(|t| crate::palette::Page::Threads(t.project.clone())).into_iter().collect();
        s.toggle_palette(pages, tx);
    }

    pub fn search_files(s: &mut Comet, tx: &mut Tx) {
        let pages = s.workspace.active_tab().map(|t| crate::palette::Page::Files(t.project.clone())).into_iter().collect();
        s.toggle_palette(pages, tx);
    }
}

pub fn poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    let previewed = s.sync_palette();
    s.sync_plugin_inputs();
    s.sync_branch_notice();
    crate::tab_bar::follow_active(s, tx);
    crate::panel::follow_active(s, tx);
    crate::keyboard::poll(s, tx);
    crate::settings::poll(s, tx);
    crate::window_frame::poll(s, tx);
    crate::appearance::poll(s, tx);
    crate::panes::poll(s, tx);
    let composed = composer::poll(s, tx) | crate::keyboard::answers_poll(s, tx) | s.copied.poll(clock, tx) | s.toasts.poll(tx) | crate::terminal_view::poll(s, tx) | crate::thread_view::poll(s, tx) | s.poll_pages(tx) | s.pane_find_on() | crate::approvals::poll(s, clock, tx) | s.images.landed() | s.viewer.zoom.poll(clock, tx) | tab_numbers_poll(s, clock, tx) | previewed;
    if !tx.window_visible() {
        return composed;
    }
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

pub fn quitting(s: &mut Comet, _: &mut Tx) {
    composer::quitting(s);
    crate::window_frame::quitting(s);
    crate::appearance::quitting(s);
    crate::panes::quitting(s);
}

fn tab_numbers_poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    let shown = s.tab_numbers.tick(clock);
    if shown {
        tx.animated();
    }
    if let Some(due) = s.tab_numbers.due() {
        tx.wake_at(due);
    }
    shown
}

const COPIED: f64 = 1.5;

#[derive(Default)]
pub struct Copied {
    key: String,
    state: CopyButtonState,
}

impl Copied {
    pub fn key(&self) -> Option<&str> {
        self.state.is_copied().then_some(self.key.as_str())
    }

    fn poll(&mut self, clock: f64, tx: &mut Tx) -> bool {
        let over = self.state.poll(clock);
        if over {
            tx.animated();
        }
        over
    }

    pub fn copy(&mut self, key: &str, tx: &mut Tx) {
        key.clone_into(&mut self.key);
        self.state.trigger_tx(COPIED, tx);
    }
}

pub fn open_url(s: &mut Comet, url: &str, _: &mut Tx) {
    if let Some(source) = crate::opening::plugin_source_from_url(url) {
        s.ask_install(source);
        return;
    }
    let Some(dir) = crate::opening::folder_from_url(url) else { return };
    let Some(id) = crate::opening::prompt_id_from_url(url) else {
        s.open_asked(dir, None);
        return;
    };
    if let Some(prompt) = crate::opening::take_prompt(&id) {
        s.open_asked(dir, Some(prompt));
        return;
    }
    // A launch file a remote caller wrote lives with the core.
    if s.status == CoreState::Ready {
        s.consume_launch(dir, id);
    } else {
        s.pending_launches.push((dir, id));
    }
}

fn local_uid() -> u32 {
    // SAFETY: geteuid takes no pointers and cannot fail.
    unsafe { libc::geteuid() }
}

#[cfg(test)]
pub fn local_core() -> crate::protocol::CoreInfo {
    crate::protocol::CoreInfo { uid: Some(local_uid()), features: [crate::protocol::REQUEST_DONE, crate::protocol::PROJECT_MERGE, crate::protocol::PROJECT_MODELS, crate::protocol::FORK_SUBAGENT, crate::protocol::DELETE_RETITLES].map(Into::into).to_vec(), ..Default::default() }
}

pub fn ime(s: &mut Comet, event: &rune::Ime, _: &mut Tx) -> bool {
    s.terminal_ime(event)
}

pub fn modifiers(s: &mut Comet, mods: rune::Mods, tx: &mut Tx) {
    s.cmd_held = mods.cmd;
    s.tab_numbers.modifiers(mods, tx.clock());
    if let Some(due) = s.tab_numbers.due() {
        tx.wake_at(due);
    }
}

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
    pub fn settings_open(&self) -> bool {
        self.status == CoreState::Ready && self.workspace.settings_page.is_some()
    }

    pub fn cards_visible(&self) -> bool {
        matches!(self.status, CoreState::Ready | CoreState::Reconnecting { .. } | CoreState::Stopped)
            && self.workspace.active_tab().is_some()
            && !self.settings_open()
    }

    fn window_focus(&mut self, focused: bool) {
        self.notifier.focused = focused;
        self.terminals_window_focus(focused);
        if !focused {
            self.meters.clear_context();
        }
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
    let insets = cx.chrome_insets();
    let leading = if insets.leading > 0.0 { 8.0 } else { PANEL_INSET - crate::tab_bar::GAP };
    let titlebar = WindowTitlebar::from_insets(insets).leading_padding(leading).trailing_padding(10.0).gap(4.0).tabs(crate::tab_bar::tab_bar(s, k));
    let usage = crate::meters::usage_button(s, k, &mut layer);
    let titlebar = titlebar.trailing(row().gap(4.0).items_center().children(usage)).build(k);

    let dark = s.dark(cx);
    s.terminals.drawn(dark);
    let card = |key: &str, child: El| col().key(key.to_owned()).w_frac(1.0).grow(1.0).shrink().min_w(0.0).h_full().min_h(0.0).fill(k.c.bg_base).radius(PANEL_RADIUS).clip_rounded(PANEL_RADIUS).border(1.0, k.c.border_muted).padding(1.0).child(child);
    let settings_open = s.settings_open();
    let cards = match (&s.status, w.active_tab()) {
        (CoreState::Ready | CoreState::Reconnecting { .. } | CoreState::Stopped, Some(tab)) => {
            let mut covered = Vec::new();
            let layer = if settings_open { &mut covered } else { &mut layer };
            let size = cx.layout_size("session-body");
            let window = cx.layout_size("window");
            let session = col().key("session-body").w_full().h_full().min_h(0.0).child(session(s, tab, dark, size, window, layer));
            let pane_open = tab.panel_open == Some(true);
            let sidebar_view = s.plugins.layouts.get(&tab.id).and_then(|l| l.sidebar.as_ref());
            let session = card("session-card", session);
            let pane = pane_open.then(|| crate::keyboard::returning(card("panel-card", crate::panel::panel(s, tab, cx, k, layer))));
            let sidebar = sidebar_view.map(|view| {
                col().key("sidebar").padding(9.0).radius(PANEL_RADIUS).clip_rounded(PANEL_RADIUS).fill(k.c.layer_01).border(1.0, k.c.border_muted).child(crate::plugins::view(s, view, &tab.project, crate::plugins::Frame::Pane, k))
            });
            row().w_full().grow(1.0).min_h(0.0).child(s.panes.split(sidebar, session, pane, k))
        }
        (status, _) => {
            let words = match status {
                CoreState::Starting => text("Starting…").font(crate::theme::text(13.0)).color(k.c.text_muted),
                CoreState::Reconnecting { reason, .. } => crate::ui::notice(k, "Reconnecting to core…", Some(reason), retry_button(ButtonVariant::Contrast, k)),
                CoreState::Incompatible(reason) => crate::ui::notice(k, "Version mismatch", Some(reason), start_button("Retry", ButtonVariant::Contrast, k)),
                CoreState::Failed(reason) => crate::ui::notice(k, "The core did not start", Some(reason), start_button("Retry", ButtonVariant::Contrast, k)),
                CoreState::Stopped => crate::ui::notice(k, CORE_STOPPED, None, start_button("Start Core", ButtonVariant::Contrast, k)),
                CoreState::Ready if !s.workspace.restored() => rune::el(),
                CoreState::Ready => {
                    let open = theme::small_button("Open folder…").variant(ButtonVariant::Contrast).on_press(commands::open_folder).build(k).key("open-folder");
                    crate::ui::notice(k, "No tabs", None, open)
                }
            };
            row().w_full().grow(1.0).min_h(0.0).child(card("body", col().w_full().h_full().center().child(words.key("status"))))
        }
    };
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
    let banner = match &s.status {
        CoreState::Reconnecting { reason, attempt } if w.active_tab().is_some() => Some(reconnect_banner(reason, *attempt, k)),
        CoreState::Stopped if w.active_tab().is_some() => Some(stopped_banner(k)),
        _ => None,
    };
    let main = col().key("main").w_full().grow(1.0).min_h(0.0).px(PANEL_INSET).pb(PANEL_INSET).children(banner).child(cards).children(settings);
    crate::terminal_view::paste_dialog(s, k, &mut layer);
    let window_size = cx.layout_size("window").unwrap_or([1280.0, 820.0]);
    let window_height = window_size[1];
    if let Some(tab) = w.active_tab().filter(|_| !settings_open) {
        crate::image_viewer::viewer(s, &tab.id, window_size, cx.is_reduced_motion(), k, &mut layer);
    }
    crate::folder_picker::modal(s, window_height, k, &mut layer);
    crate::palette::palette(s, window_height, k, &mut layer);
    layer.extend(crate::toasts::region(s, k));
    let window = col()
        .key("window")
        .w_full()
        .h_full()
        .fill(k.c.bg_deep)
        .child(titlebar)
        .child(main);
    rune_kit::root(window, layer)
        .child_exit(theme::quick_exit())
        .on_paste_content(crate::keyboard::on_paste)
        // Rune tells the root alone.
        .on_window_focus(|s: &mut Comet, focused, _| s.window_focus(focused))
}

fn reconnect_banner(reason: &str, attempt: u32, k: &rune_kit::Kit) -> El {
    row()
        .key("reconnect-banner")
        .w_full()
        .mb(PANEL_INSET)
        .px(12.0)
        .py(6.0)
        .gap(8.0)
        .items_center()
        .fill(k.c.layer_02)
        .radius(PANEL_RADIUS)
        .border(1.0, k.c.border_muted)
        .child(text(format!("Connection lost — reconnecting (attempt {attempt})…")).font(crate::theme::medium(13.0)).color(k.c.text_base))
        .child(text(reason.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_muted).truncate().shrink().min_w(0.0))
        .child(row().grow(1.0))
        .child(retry_button(ButtonVariant::Ghost, k))
}

fn stopped_banner(k: &rune_kit::Kit) -> El {
    row()
        .key("core-stopped-banner")
        .w_full()
        .mb(PANEL_INSET)
        .px(12.0)
        .py(6.0)
        .gap(8.0)
        .items_center()
        .fill(k.c.layer_02)
        .radius(PANEL_RADIUS)
        .border(1.0, k.c.border_muted)
        .child(text(CORE_STOPPED).font(crate::theme::medium(13.0)).color(k.c.text_base))
        .child(row().grow(1.0))
        .child(start_button("Start Core", ButtonVariant::Ghost, k))
}

fn start_button(words: &str, variant: ButtonVariant, k: &rune_kit::Kit) -> El {
    crate::theme::small_button(words).variant(variant).on_press(|s: &mut Comet| s.start_core()).build(k).key("core-start-button")
}

fn retry_button(variant: ButtonVariant, k: &rune_kit::Kit) -> El {
    crate::theme::small_button("Retry now").variant(variant).on_press(|s: &mut Comet| s.retry_core()).build(k).key("reconnect-retry")
}

fn session(s: &Comet, tab: &TabInfo, dark: bool, size: Option<[f32; 2]>, window: Option<[f32; 2]>, layer: &mut Vec<El>) -> El {
    let width = size.map(|size| size[0]);
    let k = theme::kit(dark);
    let narrow = width.is_some_and(|width| width < NARROW);
    let project = (!narrow).then(|| {
        row()
            .gap(7.0)
            .items_center()
            .child(text(project_label(s, &tab.project)).font(crate::theme::text(13.0)).color(k.c.text_muted))
            .child(text("/").font(crate::theme::text(13.0)).color(k.c.text_faint))
    });
    let place = row()
        .min_w(0.0)
        .shrink()
        .gap(7.0)
        .items_center()
        .child(project_mark(s, &tab.project, k))
        .children(project)
        .children(crate::lineage::source_link(s, tab, k))
        .child(text(tab.title.clone()).font(crate::theme::medium(13.0)).color(k.c.text_base).truncate())
        .children(crate::session_menu::button(s, tab, k, layer));
    crate::branch_notice::dialog(s, &tab.id, k, layer);
    crate::worktrees::remove_dialog(s, tab, k, layer);
    crate::extensions::approval_dialog(s, &tab.id, k, layer);
    // Keep the context meter at the leftmost edge of the header controls so its appearance or width
    // changes never shift the icons to its right.
    let end = row()
        .gap(4.0)
        .items_center()
        .children(s.threads.get(&tab.id).and_then(|t| t.context.as_ref()).map(|reading| crate::meters::context_ring(s, tab, reading, k, layer)))
        .children(width.filter(|w| !crate::cards::Lane::rail(*w)).map(|_| crate::cards::space_chip(s, tab, narrow, k, layer)))
        .children(crate::lineage::menu(s, tab, k, layer))
        .children(crate::extensions::button(s, tab, k, layer));
    let pane_open = tab.panel_open == Some(true);
    let header = row()
        .key("session-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .items_center()
        .pl(16.0)
        .pr(if pane_open { 16.0 } else { 48.0 })
        .gap(8.0)
        .child(place)
        .child(row().grow(1.0))
        .child(end)
        .children((!pane_open).then(|| crate::panel::toggle(false, k).pin(None, Some(TOGGLE_INSET.0), Some(TOGGLE_INSET.1), None)));
    let started = s.threads.shown(&tab.id);
    let lane = width.map(|w| crate::cards::Lane::for_session(w, thread_view::COLUMN));
    let sidebar = s.plugins.layouts.get(&tab.id).is_some_and(|l| l.sidebar.is_some());
    let body = if started {
        col().w_full().grow(1.0).min_h(0.0).child(thread_view::thread(s, &tab.id, dark, lane)).child(thread_composer(s, tab, lane, k, layer))
    } else if sidebar {
        col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(col().w_full().grow(1.0).center().px(24.0).child(text("Pick something in the sidebar to open its thread.").font(crate::theme::text(13.0)).color(k.c.text_faint)))
            .child(thread_composer(s, tab, lane, k, layer))
    } else {
        crate::start_screen::start_screen(s, tab, lane, window, k, layer)
    };
    let rail = width.filter(|w| crate::cards::Lane::rail(*w)).map(|_| crate::cards::rail(s, tab, k, layer));
    crate::subagent_detail::popover(s, tab, rail.is_some(), k, layer);
    let minimap = match (started, lane, size, s.threads.get(&tab.id)) {
        (true, Some(lane), Some([_, height]), Some(thread)) => crate::minimap::minimap(s, &tab.id, thread, lane.left, height, k),
        _ => None,
    };
    let body = col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .on_layout(|s: &mut Comet, [_, _, width, height]| {
            s.session_width = Some(width);
            s.session_height = height;
        })
        .child(body)
        .children(rail)
        .children(minimap);
    col().key(format!("session-{}", tab.id)).transition(rune::Transition::none()).w_full().grow(1.0).min_h(0.0).child(header).child(body)
}

fn thread_composer(s: &Comet, tab: &TabInfo, lane: Option<crate::cards::Lane>, k: &rune_kit::Kit, layer: &mut Vec<El>) -> El {
    let now = crate::thread_now::lines(s, &tab.id, k);
    let now = (!now.is_empty()).then(|| col().w_full().pb(8.0).children(now));
    let id = tab.id.clone();
    let composer = col()
        .w_full()
        .shrink()
        .min_h(0.0)
        .pt(6.0)
        .pb(16.0)
        .on_layout_tx(move |s: &mut Comet, [_, _, _, height], tx| thread_view::make_room(s, &id, height, tx))
        .children(now)
        .child(composer::composer(s, tab, composer::ListAt::Above, k, layer));
    thread_view::in_lane(composer, lane).shrink().min_h(0.0)
}

pub fn project_label(s: &Comet, project: &str) -> String {
    s.account.project_label(s.projects.home(project))
}

pub fn project_mark(s: &Comet, project: &str, k: &rune_kit::Kit) -> El {
    let project = s.projects.home(project);
    match project_icon(s, project) {
        Some(icon) => icon,
        None => avatar(&project_initial(s, project), project_color(s, project), PROJECT_MARK, k),
    }
}

pub fn tab_mark(s: &Comet, project: &str, number: Option<usize>, numbered: bool, k: &rune_kit::Kit) -> El {
    let Some(number) = number else { return project_mark(s, project, k) };
    let project = s.projects.home(project);
    let color = project_color(s, project);
    let face = |content: El, shown: bool, rise: f32| {
        row()
            .absolute(0.0, 0.0)
            .size(PROJECT_MARK, PROJECT_MARK)
            .center()
            .opacity(if shown { 1.0 } else { 0.0 })
            .offset(0.0, if shown { 0.0 } else { rise })
            .blur(if shown { 0.0 } else { NUMBER_BLUR })
            .opacity_motion(SWAP)
            .offset_motion(SWAP)
            .blur_motion(SWAP)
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

fn project_icon(s: &Comet, project: &str) -> Option<El> {
    let image = s.account.project_icon(project).and_then(|path| s.images.project_icon(project, path))?;
    Some(rune::el().size(PROJECT_MARK, PROJECT_MARK).pixels_fit(image.pixels(), rune::SurfaceFit::Fit))
}

fn project_initial(s: &Comet, project: &str) -> String {
    s.account.project_label(project).chars().next().unwrap_or(' ').to_uppercase().to_string()
}

fn project_color<'a>(s: &'a Comet, project: &str) -> &'a str {
    s.account.project_color(project).unwrap_or("gray")
}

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
        let rt = runtime(vec![tab("a", "Fix the login form"), tab("b", "New thread")], "b");
        let texts = texts(&rt);
        for words in ["Fix the login form", "New thread", "b"] {
            assert!(texts.iter().any(|t| t == words), "{words:?} shows in {texts:?}");
        }
    }

    #[test]
    fn a_started_thread_with_nothing_to_show_does_not_show_the_start_screen() {
        let mut rt = runtime(vec![tab("a", "/mcp")], "a");
        assert!(rt.find("project-switcher").is_some(), "a new tab can change its project");
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::ThreadSession { tab_id: "a".into(), session_id: Some("s1".into()), agent: Some("claude".into()) }), tx));
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::SessionHistory { tab_id: "a".into(), items: vec![], context: None, forked_from: None, forked_from_agent: None, rows: None }), tx));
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
        let bytes = CoreMessage::TerminalBytes { id: term_id.clone(), data: b"batch-ok\r\n".to_vec(), replay: false };
        let event: CoreMessage = serde_json::from_value(serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "text", "id": "m1", "text": "hello", "done": false } } })).unwrap();
        let mut drawn = false;
        rt.update(|s, tx| drawn = s.receive_if(Event::Batch(vec![session, bytes, event]), tx));
        assert!(drawn);
        assert_eq!(rt.state.threads.get("a").unwrap().session_id.as_deref(), Some("s-batch"));
        assert!(rt.state.terminals.row_text(&term_id, 0).is_some_and(|r| r.contains("batch-ok")));
        assert!(matches!(rt.state.threads.get("a").and_then(|t| t.item("m1")), Some(crate::protocol::ThreadItem::Text { text, .. }) if text == "hello"));
    }

    #[test]
    fn a_core_that_did_not_start_shows_why_and_retry_starts_it_again() {
        for with_tab in [false, true] {
            for event in [Event::Failed("The core exited before it started.".into()), Event::Incompatible("The core exited before it started.".into())] {
                let mut rt = Runtime::new(Comet::default(), view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
                if with_tab {
                    rt = runtime(vec![tab("a", "First")], "a");
                }
                crate::keyboard::tests::get(&mut rt, event);
                assert!(texts(&rt).iter().any(|t| t == "The core exited before it started."));
                crate::keyboard::tests::click(&mut rt, "core-start-button");
                assert_eq!(rt.state.status, CoreState::Starting);
                assert!(texts(&rt).iter().any(|t| t == "Starting…"));
            }
        }
    }

    #[test]
    fn what_the_app_asked_before_its_first_connection_failed_is_asked_again() {
        for lost in [Event::Failed("no".into()), Event::Incompatible("no".into()), Event::Reconnecting { reason: "no".into(), attempt: 1 }] {
            let mut s = Comet::default();
            s.receive(lost).unwrap();
            s.start_core();
            s.receive(Event::Ready(local_core())).unwrap();
            assert!(s.sent().iter().any(|m| m["type"] == "agents.get"));
        }
    }

    #[test]
    fn the_empty_window_opens_a_folder_as_the_shortcut_does() {
        use crate::keyboard::tests::{click, get, press};
        let mut rt = Runtime::new(Comet::default(), view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        get(&mut rt, Event::Ready(local_core()));
        get(&mut rt, Event::Message(CoreMessage::Tabs { tabs: vec![], active: None }));
        assert!(rt.state.folder_picker.open, "a window with no tabs asks for a folder first");
        press(&mut rt, rune::Key::Escape);
        assert!(!rt.state.folder_picker.open);
        click(&mut rt, "open-folder");
        assert!(rt.state.folder_picker.open && rt.state.folder_picker.purpose == crate::folder_picker::Purpose::OpenTab);
    }

    fn lose_core(rt: &mut Runtime<Comet>) {
        rt.update(|s, tx| s.receive_in(Event::Reconnecting { reason: "The core stopped.".into(), attempt: 1 }, tx));
    }

    #[test]
    fn a_tab_change_with_no_core_is_not_saved_and_the_core_s_list_wins_on_reconnect() {
        let mut rt = runtime(vec![tab("a", "First"), tab("b", "Second")], "b");
        let _ = rt.state.sent();
        lose_core(&mut rt);
        rt.update(|s, _| s.edit(|w| w.active = Some("a".into())));
        assert_eq!(rt.state.workspace.active.as_deref(), Some("a"), "the user still reads another tab");
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "no save goes to a lost core");
        rt.update(|s, tx| s.receive_in(Event::Ready(crate::shell::local_core()), tx));
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::Tabs { tabs: vec![tab("a", "First"), tab("b", "Second")], active: Some("b".into()) }), tx));
        assert_eq!(rt.state.workspace.active.as_deref(), Some("b"));
        rt.update(|s, _| s.edit(|_| {}));
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "the app agrees with the core's list");
        rt.update(|s, _| s.edit(|w| w.active = Some("a".into())));
        assert!(rt.state.sent().iter().any(|m| m["type"] == "tabs.save"), "a change after the reconnect is saved");
    }

    #[test]
    fn a_folder_link_with_no_core_opens_once_the_core_s_tabs_are_back() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        lose_core(&mut rt);
        rt.update(|s, tx| open_url(s, "comet://open?dir=%2Fcode%2Fqueued", tx));
        assert_eq!(rt.state.workspace.tabs.len(), 1, "nothing opens while the core is away");
        rt.update(|s, tx| s.receive_in(Event::Ready(crate::shell::local_core()), tx));
        assert_eq!(rt.state.workspace.tabs.len(), 1, "nothing opens before the core's tabs");
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::Tabs { tabs: vec![tab("a", "First")], active: Some("a".into()) }), tx));
        let projects: Vec<_> = rt.state.workspace.tabs.iter().map(|t| t.project.as_str()).collect();
        assert_eq!(projects, ["/code/a", "/code/queued"]);
    }

    #[test]
    fn a_reconnect_clears_what_each_thread_had_live_until_the_core_sends_it_again() {
        let mut rt = runtime(vec![tab("a", "First"), tab("b", "Second")], "a");
        let question = |tab: &str| -> CoreMessage {
            serde_json::from_value(serde_json::json!({
                "type": "session.event", "tabId": tab,
                "event": { "kind": "item", "item": { "type": "question", "id": "q", "requestId": "r", "questions": [] } }
            }))
            .unwrap()
        };
        for id in ["a", "b"] {
            let message = question(id);
            rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        }
        let subagent: crate::protocol::Subagent = serde_json::from_value(serde_json::json!({ "id": "s", "description": "Explore", "status": "running", "startedAt": 0.0, "items": [] })).unwrap();
        for id in ["a", "b"] {
            let thread = rt.state.threads.get_mut(id);
            thread.busy = true;
            thread.stopping = Some(crate::threads::Stopping { since: 0.0, unresponsive: true, forcing: false });
            thread.retry = Some(crate::protocol::Retry { attempt: 1, max_retries: None, delay_ms: 0.0, error: "busy".into() });
            thread.background = vec![crate::protocol::BackgroundTask { id: "bg".into(), label: "npm test".into(), started_at: 0.0, can_stop: None }];
            thread.subagents = vec![subagent.clone()];
            assert_eq!(thread.state(), Some(crate::threads::ThreadState::Waiting));
        }
        lose_core(&mut rt);
        rt.update(|s, tx| s.receive_in(Event::Ready(crate::shell::local_core()), tx));
        for id in ["a", "b"] {
            let thread = rt.state.threads.get(id).unwrap();
            assert!(!thread.busy && thread.stopping.is_none() && thread.retry.is_none(), "{id}");
            assert!(thread.background.is_empty() && thread.subagents.is_empty(), "{id}");
            assert!(thread.pending_question().is_none() && thread.state().is_none(), "{id}");
        }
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
        let mut rt = runtime(vec![tab("a", "New thread"), tab("b", "Fix login")], "a");
        let threads = serde_json::from_value(serde_json::json!({ "part": "threads", "value": [{ "id": "s1", "agent": "claude", "title": "Fix login", "updatedAt": 0.0, "project": "/code/a" }] })).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(CoreMessage::Project { project: "/code/a".into(), data: threads }), tx));
        rt.frame(1.0);
        assert!(rt.find("thread-s1").is_some());
        rt.update(|s, tx| s.receive_in(Event::Message(CoreMessage::ThreadSession { tab_id: "b".into(), session_id: Some("s1".into()), agent: Some("claude".into()) }), tx));
        rt.frame(1.0);
        assert!(rt.find("thread-s1").is_none());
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
        assert!(rt.state.folder_picker.open, "the folder picker opens");
        assert!(rt.state.sent().iter().any(|m| m["type"] == "fs.list"));
    }

    fn get(rt: &mut Runtime<Comet>, value: serde_json::Value) {
        let message = serde_json::from_value::<CoreMessage>(value).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        rt.frame(1.0 / 60.0);
    }

    fn polling() -> Runtime<Comet> {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        polled(&mut rt, 0.0);
        rt
    }

    fn running_in_the_background() -> Runtime<Comet> {
        let mut rt = polling();
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }] } }));
        let _ = rt.state.sent();
        rt
    }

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
        rt.update(|s, tx| s.receive_in(Event::Ready(crate::shell::local_core()), tx));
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
        let req_id = rt.state.sent().into_iter().find(|m| m["type"] == "fs.list").expect("the core lists folders")["reqId"].as_str().unwrap().to_owned();
        get(&mut rt, serde_json::json!({ "type": "fs.entries", "path": "/code/picked", "home": "/Users/me", "entries": [], "reqId": req_id }));
        rt.update(|s, tx| s.pick_folder(s.folder_picker.path.clone(), tx));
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

    #[test]
    fn offline_tab_edits_do_not_save_between_reconnect_ready_and_core_tabs() {
        let mut rt = runtime(vec![tab("a", "First"), tab("b", "Second")], "a");
        let _ = rt.state.sent();
        rt.update(|s, _| {
            let _ = s.receive(Event::Ready(crate::protocol::CoreInfo::default()));
            let _ = s.receive(Event::Reconnecting { reason: "lost".into(), attempt: 1 });
            s.open_tab(Place::End, "/code/offline".into());
        });
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "offline edits stay local");
        // Reconnect Ready followed by a settings batch (before tabs arrives) must still not push offline edits.
        rt.update(|s, _| {
            let _ = s.receive(Event::Ready(crate::protocol::CoreInfo::default()));
            let _ = s.receive(Event::Message(CoreMessage::Recent { projects: vec![] }));
        });
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "must wait for core tabs before saving");
        // Once core's tabs arrive, normal edits save again.
        rt.update(|s, _| {
            let _ = s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![tab("a", "First")], active: Some("a".into()) }));
        });
        assert_eq!(rt.state.workspace.tabs.len(), 1);
        let _ = rt.state.sent();
        rt.update(|s, _| s.open_tab(Place::End, "/code/after".into()));
        assert!(rt.state.sent().iter().any(|m| m["type"] == "tabs.save"));
    }

    #[test]
    fn hidden_window_skips_usage_and_ticking_and_resumes_when_visible() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }] } }));
        let _ = rt.state.sent();
        rt.set_live_visible(false);
        // First poll settles initial one-shot flags (measure_cell, answers_poll) while still hidden.
        polled(&mut rt, 0.0);
        rt.state.now_ms = format::now_ms() - 1000.0;
        assert!(!polled(&mut rt, 0.0));
        assert!(rt.state.sent().iter().all(|m| m["type"] != "usage.get"));
        rt.schedule_pending_wakes();
        assert!(rt.wake_deadline().is_none(), "hidden window schedules no wake from poll");

        rt.set_live_visible(true);
        assert!(polled(&mut rt, 0.0));
        assert_eq!(rt.state.sent().iter().filter(|m| m["type"] == "usage.get").count(), 1);
        rt.schedule_pending_wakes();
        assert!(rt.wake_deadline().is_some());
    }

    #[test]
    fn narrow_window_and_settings_only_tick_when_a_timer_is_visible() {
        let mut rt = Runtime::new(Comet { status: CoreState::Ready, ..Comet::default() }, view, (800.0, 480.0), Env { system_dark: true, scale: 2.0 });
        let message = CoreMessage::Tabs { tabs: vec![tab("a", "First")], active: Some("a".into()) };
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        rt.frame(0.0);
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }] } }));
        assert!(!rt.state.ticking(), "rail is hidden in narrow window and chip is closed");

        rt.click("space-chip");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.ticking(), "open space chip shows the background card");
        rt.update(|s, _| s.cards.close_chip());
        assert!(!rt.state.ticking());

        let subagent = serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "s1", "description": "Scan", "type": "Explore", "status": "running", "background": true, "startedAt": 0.0, "toolUses": 0, "items": [] } } });
        get(&mut rt, subagent);
        assert!(!rt.state.ticking(), "running subagent is hidden when rail, chip, detail, and lineage are closed");
        rt.update(|s, _| s.lineage.show());
        assert!(rt.state.ticking(), "open lineage menu shows running subagents");

        rt.update(|s, _| s.open_settings("providers"));
        assert!(!rt.state.ticking(), "settings covers the session");
        rt.state.status = CoreState::Reconnecting { reason: "lost".into(), attempt: 1 };
        assert!(!rt.state.ticking(), "reconnecting must not keep ticking");
        rt.state.status = CoreState::Stopped;
        assert!(!rt.state.ticking(), "stopped core must not keep ticking");
    }

    #[test]
    fn stopped_and_reconnecting_core_stop_ticks_and_clear_or_freeze_live_state() {
        let mut rt = runtime(vec![tab("a", "First")], "a");
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "status", "busy": true } }));
        get(&mut rt, serde_json::json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "working", "id": "w1", "since": 0.0 }] }));
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "dev", "startedAt": 0.0 }] } }));
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "s1", "description": "Scan", "type": "Explore", "status": "running", "background": true, "startedAt": 0.0, "toolUses": 0, "items": [] } } }));
        get(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "permission", "id": "p1", "requestId": "r1", "tool": "Bash", "kind": "command", "detail": "ls", "allowSession": true } } }));
        assert!(rt.state.ticking());

        rt.update(|s, tx| s.receive_in(Event::Reconnecting { reason: "lost".into(), attempt: 1 }, tx));
        assert!(!rt.state.ticking());
        assert_eq!(rt.state.threads.get("a").unwrap().approvals().count(), 1, "reconnect keeps visible requests");

        rt.update(|s, tx| s.receive_in(Event::Stopped, tx));
        let thread = rt.state.threads.get("a").unwrap();
        assert!(!thread.busy);
        assert!(!thread.has_working_row());
        assert!(thread.rows.is_empty());
        assert!(thread.background.is_empty());
        assert!(thread.subagents.is_empty());
        assert_eq!(thread.approvals().count(), 0);
        assert!(!rt.state.ticking());
        // Advance past any wake queued before Event::Stopped; poll must schedule nothing new.
        rt.frame(2.0);
        rt.schedule_pending_wakes();
        assert!(rt.wake_deadline().is_none());
    }
}
