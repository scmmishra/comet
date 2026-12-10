//! What the user does with tabs and the threads in them: opening, closing and moving a tab, and continuing a
//! thread in one. The tabs themselves live in `workspace.rs`.

use crate::account::DEFAULT_MODEL;
use crate::ids;
use crate::models::permission_for;
use crate::protocol::{ClientMessage, TabInfo, ThreadSummary};
use crate::shell::{self, Comet};
use crate::workspace::{NEW_TAB_TITLE, Place};
use rune::Tx;
use serde_json::Map;

/// The window needs a tab, and has no project to open one in. The caller asks for a folder.
#[derive(Debug, PartialEq)]
pub struct NeedsFolder;

/// A folder `comet` asked to open, with the prompt it asked to send there, if any.
pub type Asked = (String, Option<String>);

impl Comet {
    /// A tab in `project`, not open yet. Its thread starts on the default agent, with that agent's default run
    /// settings.
    fn first_tab(&self, project: String) -> TabInfo {
        let tab = TabInfo {
            id: ids::uuid(),
            title: NEW_TAB_TITLE.into(),
            project,
            terminals: Vec::new(),
            agent: String::new(),
            model: String::new(),
            effort: None,
            fast: None,
            permission_mode: String::new(),
            files: vec![], panel_active: None, review_scope: None, panel_open: None, rest: Map::new(),
        };
        self.on_agent(tab, self.account.default_agent())
    }

    /// A tab in `project`, not open yet, which keeps the speed of the tab in front when both run the same agent
    /// on a model that has it.
    pub fn new_tab(&self, project: String) -> TabInfo {
        let mut tab = self.first_tab(project);
        tab.fast = self.workspace.active_tab().filter(|t| t.agent == tab.agent).and_then(|t| t.fast).filter(|_| self.account.model(&tab.agent, &tab.model).is_some_and(|m| m.fast));
        tab
    }

    /// A tab on another agent, with the model, effort and permission mode a new tab starts that agent with. Fast
    /// mode goes, since it belongs to the model the tab ran before.
    pub fn on_agent(&self, mut tab: TabInfo, agent: &str) -> TabInfo {
        let defaults = self.account.defaults(agent);
        let model = defaults.map_or(DEFAULT_MODEL, |d| d.model.as_str());
        let option = self.account.model(agent, model);
        tab.agent = agent.to_owned();
        tab.model = model.to_owned();
        tab.effort = defaults.and_then(|d| d.effort.clone()).filter(|e| option.is_none_or(|o| o.efforts.contains(e)));
        tab.fast = None;
        tab.permission_mode = permission_for(option, defaults.map_or("default", |d| d.permission_mode.as_str()));
        tab
    }

    /// Opens a tab in `project` and brings it to the front.
    pub fn open_tab(&mut self, place: Place, project: String) {
        let tab = self.new_tab(project);
        self.edit(|w| w.insert(place, tab));
    }

    /// Opens a tab for a new session, in the main checkout of the project the window works in, even when the tab
    /// in front works in a worktree. It asks for a folder when the window has no project yet.
    pub fn new_session(&mut self, place: Place, tx: &mut Tx) {
        match self.workspace.project() {
            Some(dir) => {
                let home = self.projects.home(&dir).to_owned();
                self.open_tab(place, home);
            }
            None => shell::open_folder(tx),
        }
    }

    /// Closes a tab. A window keeps at least one, so the last tab gives way to one in the most recent project.
    pub fn close_tab(&mut self, id: &str) -> Result<(), NeedsFolder> {
        let last = matches!(&self.workspace.tabs[..], [only] if only.id == id);
        let next = self.workspace.recent.first().filter(|_| last).map(|dir| self.first_tab(dir.clone()));
        let needs_folder = last && next.is_none();
        self.edit(|w| {
            w.close_tab(id);
            if let Some(tab) = next {
                w.insert(Place::End, tab);
            }
        });
        if needs_folder { Err(NeedsFolder) } else { Ok(()) }
    }

    /// Closes a tab, as the user asks, and asks for a folder when no tab can take its place.
    pub fn close_tab_in(&mut self, id: &str, tx: &mut Tx) {
        if self.close_tab(id).is_err() {
            shell::open_folder(tx);
        }
    }

    /// Takes the tabs the core saved, then opens what `comet` asked for before they came. An empty window opens
    /// a tab in the most recent project.
    pub fn restore_tabs(&mut self, tabs: Vec<TabInfo>, active: Option<String>) -> Result<(), NeedsFolder> {
        self.forget_layouts();
        self.take_tabs(tabs, active);
        for (dir, prompt) in std::mem::take(&mut self.asked) {
            self.open_asked(dir, prompt);
        }
        if !self.workspace.tabs.is_empty() {
            return Ok(());
        }
        let project = self.workspace.recent.first().cloned().ok_or(NeedsFolder)?;
        self.open_tab(Place::End, project);
        Ok(())
    }

    /// Opens `dir` in a new tab at the end, as `comet` asks, and sends `prompt` there when given. Until the
    /// saved tabs are back, it waits for them, so restoring them does not drop it.
    pub fn open_asked(&mut self, dir: String, prompt: Option<String>) {
        if !self.workspace.restored() {
            self.asked.push((dir, prompt));
            return;
        }
        let tab = self.new_tab(dir);
        let id = tab.id.clone();
        self.edit(|w| w.insert(Place::End, tab));
        if let Some(prompt) = prompt {
            self.send_typed(&id, prompt, Vec::new(), false);
        }
    }

    /// Moves a tab to another agent, on that agent's default run settings. The core starts its thread there.
    pub fn set_agent(&mut self, id: &str, agent: &str) {
        let Some(tab) = self.workspace.tab(id).cloned() else { return };
        let tab = self.on_agent(tab, agent);
        self.edit(|w| w.change_tab(id, |t| *t = tab));
    }

    /// Asks the core to move a tab whose thread has not started into another folder. A tab whose worktree is
    /// being made is on its way there, so it goes nowhere else.
    pub fn move_tab(&mut self, tab: &str, project: String) {
        if !self.worktrees.making(tab) {
            self.tell(ClientMessage::TabMove { tab_id: tab.to_owned(), project });
        }
    }

    pub fn tab_moved(&mut self, tab: &str, project: String) {
        self.worktrees.moved(tab);
        self.edit(|w| w.change_tab(tab, |t| t.project = project));
    }

    /// Continues a past thread in the folder it runs in: in its tab if one has it open, else in the active tab
    /// when that tab works in the folder and its thread has not started, else in a new tab.
    pub fn open_thread(&mut self, thread: &ThreadSummary) {
        if let Some(tab) = self.tab_with(thread).map(|t| t.id.clone()) {
            return self.edit(|w| w.show_tab(&tab));
        }
        // A tab whose first message waits for its worktree is about to start a thread of its own.
        let free = |t: &&TabInfo| t.project == thread.project && !self.threads.shown(&t.id) && !self.worktrees.making(&t.id);
        let tab = match self.workspace.active_tab().filter(free).cloned() {
            Some(tab) => tab,
            None => self.new_tab(thread.project.clone()),
        };
        self.continue_in(tab, Place::End, &thread.agent, &thread.id, &thread.title);
    }

    /// Opens a forked thread in a new tab beside the one it came from, on the same agent.
    pub fn open_fork(&mut self, from: &str, agent: &str, thread: &str, title: &str) {
        let Some(project) = self.workspace.tab(from).map(|t| t.project.clone()) else { return };
        let tab = self.new_tab(project);
        self.continue_in(tab, Place::After(from.to_owned()), agent, thread, title);
    }

    /// Continues a saved thread in a tab that has not started one, on the agent it ran on. A tab that is not
    /// open yet opens at `place`.
    fn continue_in(&mut self, tab: TabInfo, place: Place, agent: &str, thread: &str, title: &str) {
        let id = tab.id.clone();
        let tab = self.on_agent(tab, agent);
        self.edit(|w| {
            if w.tab(&id).is_some() {
                w.change_tab(&id, |t| *t = tab);
                w.show_tab(&id);
            } else {
                w.insert(place, tab);
            }
            w.name_tab(&id, title);
        });
        self.tell(ClientMessage::ThreadResume { tab_id: id, agent: agent.to_owned(), thread_id: thread.to_owned() });
    }

    /// The tab that has a thread open, if one does.
    pub fn tab_with(&self, thread: &ThreadSummary) -> Option<&TabInfo> {
        let runs = |t: &&TabInfo| t.agent == thread.agent && self.threads.get(&t.id).is_some_and(|open| open.session_id.as_ref() == Some(&thread.id));
        self.workspace.tabs.iter().find(runs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use serde_json::json;

    /// A window with these tabs, the first one active, and nothing left to tell the core.
    fn comet(tabs: &[(&str, &str)]) -> Comet {
        let mut s = Comet::default();
        hear(&mut s, CoreMessage::Recent { projects: vec!["/code/recent".into()] });
        hear(&mut s, CoreMessage::Tabs { tabs: tabs.iter().map(|(id, project)| TabInfo::test(id, project)).collect(), active: None });
        let _ = s.sent();
        s
    }

    fn hear(s: &mut Comet, message: CoreMessage) {
        s.receive(Event::Message(message)).unwrap();
    }

    fn start(s: &mut Comet, tab: &str, session: &str) {
        hear(s, CoreMessage::ThreadSession { tab_id: tab.into(), session_id: Some(session.into()), agent: Some("claude".into()) });
        let _ = s.sent();
    }

    fn projects(s: &Comet) -> Vec<&str> {
        s.workspace.tabs.iter().map(|t| t.project.as_str()).collect()
    }

    /// A thread that runs in the worktree `/w/side`.
    fn side() -> ThreadSummary {
        serde_json::from_value(json!({ "id": "s1", "agent": "claude", "title": "Side", "updatedAt": 0.0, "project": "/w/side" })).unwrap()
    }

    /// The messages that open a thread, in order: what was saved, then the tab it resumed in.
    fn resumed(s: &mut Comet) -> String {
        let sent = s.sent();
        let kinds: Vec<_> = sent.iter().map(|m| m["type"].as_str().unwrap()).filter(|t| *t != "project.get" && *t != "layout.get").collect();
        assert_eq!(kinds, ["tabs.save", "thread.resume"], "the core knows the tab before it resumes a thread there");
        let id = sent.iter().find(|m| m["type"] == "thread.resume").unwrap()["tabId"].as_str().unwrap().to_owned();
        assert!(sent[0]["tabs"].as_array().unwrap().iter().any(|t| t["id"] == id.as_str()));
        id
    }

    #[test]
    fn a_thread_opens_in_its_own_folder_and_takes_only_a_tab_whose_thread_has_not_started() {
        let mut s = comet(&[("a", "/code/web"), ("w", "/w/side")]);
        s.open_thread(&side());
        let id = resumed(&mut s);
        assert!(id != "a" && id != "w", "the active tab works in another folder");
        assert_eq!(s.workspace.tab(&id).unwrap().project, "/w/side");

        s.edit(|w| w.show_tab("w"));
        let _ = s.sent();
        s.open_thread(&side());
        assert_eq!(resumed(&mut s), "w", "an empty tab in the folder takes it");

        start(&mut s, "w", "s2");
        s.open_thread(&side());
        assert_ne!(resumed(&mut s), "w", "a started thread keeps its tab, even when nothing in it shows");

        start(&mut s, "a", "s1");
        s.open_thread(&side());
        assert_eq!(s.workspace.active.as_deref(), Some("a"), "a tab that has it open shows it");
        assert!(s.sent().iter().all(|m| m["type"] != "thread.resume"));
    }

    #[test]
    fn a_thread_does_not_take_a_tab_whose_worktree_is_being_made() {
        let mut s = comet(&[("w", "/w/side")]);
        s.pick_checkout("w", None);
        s.send_message("w", "Add tests".into(), vec![], false);
        let _ = s.sent();
        s.open_thread(&side());
        assert_ne!(resumed(&mut s), "w");
    }

    #[test]
    fn a_new_session_starts_in_the_main_checkout_when_the_tab_in_front_works_in_a_worktree() {
        let mut s = comet(&[("a", "/w/side")]);
        hear(&mut s, CoreMessage::Project { project: "/w/side".into(), data: serde_json::from_value(json!({ "part": "space", "value": { "name": "side", "root": "/w/side", "branch": "side", "worktree": { "main": "/code/web" }, "changes": {} } })).unwrap() });
        s.new_session(Place::End, &mut Tx::default());
        s.open_tab(Place::End, "/w/side".into());
        assert_eq!(projects(&s), ["/w/side", "/code/web", "/w/side"], "a folder the user names opens as it is");
    }

    #[test]
    fn a_window_keeps_one_tab_and_needs_a_folder_until_it_has_a_recent_project() {
        let mut s = Comet::default();
        let empty = || Event::Message(CoreMessage::Tabs { tabs: vec![], active: None });
        assert_eq!(s.receive(empty()), Err(NeedsFolder));
        hear(&mut s, CoreMessage::Recent { projects: vec!["/code/recent".into()] });
        s.receive(empty()).unwrap();
        let tab = s.workspace.active_tab().unwrap();
        assert_eq!((tab.project.as_str(), tab.title.as_str()), ("/code/recent", NEW_TAB_TITLE));
        assert_eq!(tab.permission_mode, "default", "Auto needs a model known to take it");
        let id = tab.id.clone();
        hear(&mut s, CoreMessage::WorktreeRemoved { tab_id: id.clone() });
        assert_eq!(projects(&s), ["/code/recent"]);
        assert_ne!(s.workspace.active, Some(id), "the last tab is replaced");
    }

    #[test]
    fn a_folder_asked_for_before_the_tabs_are_back_opens_after_them_and_sends_its_prompt() {
        let mut s = Comet::default();
        s.open_asked("/code/web".into(), Some("What's up".into()));
        assert!(s.workspace.tabs.is_empty(), "nothing opens before the saved tabs arrive");
        hear(&mut s, CoreMessage::Tabs { tabs: vec![TabInfo::test("a", "/code/api")], active: None });
        assert_eq!(projects(&s), ["/code/api", "/code/web"]);
        let opened = s.workspace.active_tab().unwrap().clone();
        assert_eq!((opened.project.as_str(), opened.title.as_str()), ("/code/web", "What's up"));
        let sent: Vec<_> = s.sent().into_iter().filter(|m| m["type"] == "tabs.save" || m["type"] == "session.send").collect();
        let (message, saves) = sent.split_last().unwrap();
        assert!(!saves.is_empty() && saves.iter().all(|m| m["type"] == "tabs.save"), "the core knows the tab before its prompt");
        assert_eq!((message["tabId"].as_str(), message["text"].as_str()), (Some(opened.id.as_str()), Some("What's up")));
        s.open_asked("/code/docs".into(), None);
        assert_eq!(s.workspace.tabs.len(), 3, "once the tabs are back, a folder opens at once");
        assert!(s.sent().iter().all(|m| m["type"] != "session.send"), "a folder alone sends nothing");
    }

    #[test]
    fn the_tabs_the_core_sends_back_replace_what_it_did_not_take() {
        let mut s = comet(&[("a", "/code/web")]);
        s.open_tab(Place::End, "/no/such/folder".into());
        assert!(s.sent().iter().any(|m| m["type"] == "tabs.save"));
        hear(&mut s, CoreMessage::Tabs { tabs: vec![TabInfo::test("a", "/code/web")], active: Some("a".into()) });
        s.open_tab(Place::End, "/code/api".into());
        let sent = s.sent();
        let saved = sent.iter().find(|m| m["type"] == "tabs.save").expect("the next change is saved");
        assert_eq!(saved["tabs"].as_array().unwrap().iter().map(|t| t["project"].as_str().unwrap()).collect::<Vec<_>>(), ["/code/web", "/code/api"]);
    }

    #[test]
    fn nothing_saves_before_the_tabs_are_back() {
        let mut s = Comet::default();
        s.edit(|w| w.settings_page = Some("providers".into()));
        s.open_tab(Place::End, "/code/web".into());
        assert!(s.sent().iter().all(|m| m["type"] != "tabs.save"));
        hear(&mut s, CoreMessage::Tabs { tabs: vec![TabInfo::test("a", "/code/web")], active: None });
        assert!(s.sent().iter().all(|m| m["type"] != "tabs.save"), "the core has what it sent");
    }

    #[test]
    fn a_fork_opens_after_the_tab_it_came_from_whichever_is_in_front() {
        let mut s = comet(&[("a", "/code/web"), ("b", "/code/api"), ("c", "/code/api")]);
        s.edit(|w| w.show_tab("c"));
        s.open_fork("a", "codex", "s2", "Fork");
        assert_eq!(s.workspace.tabs.iter().position(|t| t.title == "Fork"), Some(1));
        assert_eq!(s.workspace.active_tab().map(|t| (t.title.as_str(), t.agent.as_str())), Some(("Fork", "codex")));
    }

    #[test]
    fn a_new_tab_keeps_the_speed_of_the_tab_in_front_and_the_one_in_place_of_the_last_does_not() {
        let mut s = comet(&[("a", "/code/web")]);
        let model = json!({ "value": "default", "label": "Default", "description": "", "efforts": [], "fast": true, "permissionModes": ["default"] });
        let agents = json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "models": [model], "features": [] }] });
        hear(&mut s, serde_json::from_value(agents).unwrap());
        s.edit(|w| w.change_tab("a", |t| t.fast = Some(true)));
        assert_eq!(s.new_tab("/code/api".into()).fast, Some(true));
        s.close_tab("a").unwrap();
        assert_eq!(s.workspace.active_tab().unwrap().fast, None);
    }

    #[test]
    fn closing_a_tab_that_is_gone_does_nothing_and_the_last_one_needs_a_folder_without_a_recent_one() {
        let mut s = comet(&[("a", "/code/web")]);
        hear(&mut s, CoreMessage::Recent { projects: vec![] });
        assert_eq!(s.close_tab("a"), Err(NeedsFolder));
        hear(&mut s, CoreMessage::Recent { projects: vec!["/code/recent".into()] });
        assert_eq!(s.close_tab("a"), Ok(()));
        assert!(s.workspace.tabs.is_empty(), "nobody asked for a tab");
        let mut s = comet(&[("a", "/code/web")]);
        s.close_tab("gone").unwrap();
        assert_eq!(projects(&s), ["/code/web"]);
    }

    #[test]
    fn what_closes_frees_its_files_and_terminals_and_a_reopened_tab_reads_them_again() {
        let mut rt = crate::keyboard::tests::window();
        let file = |path: &str| serde_json::from_value(json!({ "type": "file", "project": "/code/x", "path": path, "file": { "path": path, "text": "a", "binary": false, "truncated": false } })).unwrap();
        let held = |rt: &rune::Runtime<Comet>| (rt.state.panel.files_held(), rt.state.terminals.held());
        rt.update(|s, tx| {
            s.new_terminal(tx);
            s.new_terminal(tx);
            s.open_file("t", "/code/x/a.md", None);
            s.open_file("t", "/code/x/b.md", None);
        });
        rt.update(move |s, _| ["/code/x/a.md", "/code/x/b.md"].iter().for_each(|path| hear(s, file(path))));
        rt.update(|s, _| {
            let id = s.workspace.tabs[0].terminals[1].id.clone();
            s.edit(|w| w.show_panel_tab("t", Some(id)));
        });
        crate::keyboard::tests::settle(&mut rt);
        assert_eq!(held(&rt), (2, [2, 2, 1]));
        rt.update(|s, _| {
            let (file, terminal) = (s.workspace.tabs[0].files[0].id.clone(), s.workspace.tabs[0].terminals[1].id.clone());
            s.edit(|w| w.close_file_tab("t", &file));
            s.edit(|w| w.close_terminal("t", &terminal));
        });
        assert_eq!(held(&rt), (1, [1, 1, 0]));
        rt.update(move |s, _| hear(s, file("/code/x/a.md")));
        assert_eq!(held(&rt).0, 1, "an answer about a file that closed is not kept");
        let tab = rt.state.workspace.tabs[0].clone();
        rt.update(|s, _| s.close_tab("t").unwrap());
        assert_eq!(held(&rt), (0, [0, 0, 0]));
        let _ = rt.state.sent();
        let front = tab.files[0].id.clone();
        rt.update(move |s, _| hear(s, CoreMessage::TabReopened { tab: TabInfo { panel_active: Some(front), ..tab }, index: 0 }));
        let sent = rt.state.sent();
        for kind in ["file.read", "terminal.open"] {
            assert!(sent.iter().any(|m| m["type"] == kind), "{kind}: {sent:?}");
        }
    }

    #[test]
    fn a_reopened_tab_asks_for_its_layout_and_its_review_again() {
        let mut s = comet(&[("a", "/code/web"), ("b", "/code/api")]);
        s.edit(|w| w.set_panel_open("b", true));
        s.edit(|w| w.show_tab("b"));
        let tab = s.workspace.tab("b").unwrap().clone();
        s.pick_checkout("b", None);
        s.take_review("b".into(), "thread".into(), None, false, vec![]);
        s.close_tab("b").unwrap();
        assert!(!s.has_review("b"));
        assert!(s.worktrees.take_new("b"), "the draft comes back with the choice made for it");
        let _ = s.sent();
        hear(&mut s, CoreMessage::TabReopened { tab, index: 1 });
        let sent = s.sent();
        for kind in ["layout.get", "review.get"] {
            assert!(sent.iter().any(|m| m["type"] == kind && m["tabId"] == "b"), "{kind}");
        }
    }

    #[test]
    fn the_pane_reads_again_when_another_thread_or_folder_is_behind_it() {
        let mut s = comet(&[("a", "/code/web")]);
        s.edit(|w| w.set_panel_open("a", true));
        let _ = s.sent();
        hear(&mut s, CoreMessage::ThreadSession { tab_id: "a".into(), session_id: Some("s1".into()), agent: Some("claude".into()) });
        assert!(s.sent().iter().any(|m| m["type"] == "review.get"), "Review shows the thread that resumed");
        s.open_file("a", "/code/web/x.rs", None);
        let _ = s.sent();
        hear(&mut s, CoreMessage::ThreadSession { tab_id: "a".into(), session_id: Some("s2".into()), agent: Some("claude".into()) });
        assert!(s.sent().iter().all(|m| m["type"] != "file.read"), "a file is the same whichever thread shows it");
        hear(&mut s, CoreMessage::TabMoved { tab_id: "a".into(), project: "/w/web".into() });
        assert!(s.sent().iter().any(|m| m["type"] == "file.read" && m["project"] == "/w/web"), "a file reads in the folder the tab moved to");
    }

    #[test]
    fn what_opens_a_tab_or_a_pane_closes_settings() {
        let opens: [fn(&mut Comet); 4] = [|s| s.edit(|w| w.set_panel_open("a", true)), |s| s.close_tab("b").unwrap(), |s| s.open_tab(Place::End, "/code/x".into()), |s| s.open_review("a", "git")];
        for open in opens {
            let mut s = comet(&[("a", "/code/web"), ("b", "/code/api")]);
            s.open_settings("providers");
            open(&mut s);
            assert_eq!(s.workspace.settings_page, None);
        }
        let mut s = comet(&[("a", "/code/web")]);
        s.open_settings("providers");
        s.close_settings();
        assert_eq!(s.workspace.settings_page, None);
    }

    #[test]
    fn a_plugin_s_panel_leaves_a_pane_the_user_closed_shut() {
        let mut s = comet(&[("a", "/code/web"), ("b", "/code/web")]);
        s.edit(|w| w.set_panel_open("a", false));
        for (tab, open) in [("a", Some(false)), ("b", Some(true))] {
            s.panel_shown(tab, "support.conversation");
            assert_eq!(s.workspace.tab(tab).unwrap().panel_open, open);
        }
    }

    #[test]
    fn a_change_saves_and_reads_at_once_and_only_once() {
        let mut s = comet(&[("a", "/code/web"), ("b", "/code/api")]);
        s.edit(|_| {});
        assert!(s.sent().is_empty());
        s.edit(|w| w.show_tab("b"));
        let sent = s.sent();
        assert_eq!(sent[0]["type"], "tabs.save", "the core knows what is in front before anything else");
        let read: Vec<_> = sent.iter().filter(|m| m["type"] == "project.get").map(|m| m["project"].as_str().unwrap()).collect();
        assert!(read.len() == crate::projects::START_PARTS.len() && read.iter().all(|p| *p == "/code/api"), "{read:?}");
        s.edit(|w| w.show_tab("b"));
        assert!(s.sent().is_empty());
        hear(&mut s, CoreMessage::TabMoved { tab_id: "b".into(), project: "/w/api".into() });
        assert!(s.sent().iter().any(|m| m["type"] == "project.get" && m["project"] == "/w/api"), "a tab that moved reads its new folder");
    }

    #[test]
    fn a_tab_that_moves_reads_its_review_again_and_a_message_drops_a_closed_tab_s_thread() {
        let mut s = comet(&[("a", "/code/web"), ("b", "/code/api")]);
        s.edit(|w| w.set_panel_open("a", true));
        assert!(s.sent().iter().any(|m| m["type"] == "review.get"));
        hear(&mut s, CoreMessage::TabMoved { tab_id: "a".into(), project: "/w/web".into() });
        assert!(s.sent().iter().any(|m| m["type"] == "review.get"), "Review shows the folder the tab moved to");
        s.edit(|w| w.set_panel_open("a", false));
        s.edit(|w| w.set_panel_open("a", true));
        assert!(s.sent().iter().any(|m| m["type"] == "review.get"), "and again as the pane opens");
        start(&mut s, "b", "s1");
        s.close_tab("b").unwrap();
        assert!(s.threads.get("b").is_none(), "a reopened tab shows nothing from before");
        hear(&mut s, CoreMessage::ThreadSession { tab_id: "b".into(), session_id: Some("s1".into()), agent: None });
        assert!(s.threads.get("b").is_none(), "nor what was still on its way");
    }

    #[test]
    fn a_turn_that_ends_reads_its_review_again() {
        let mut s = comet(&[("a", "/code/web")]);
        s.edit(|w| w.set_panel_open("a", true));
        let _ = s.sent();
        let result = json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "result", "id": "r1", "durationMs": 1.0, "isError": false } } });
        hear(&mut s, serde_json::from_value(result).unwrap());
        assert!(s.sent().iter().any(|m| m["type"] == "review.get"));
    }

    #[test]
    fn the_core_s_tabs_ask_for_each_layout_again() {
        let mut s = comet(&[("a", "/code/web")]);
        hear(&mut s, CoreMessage::Tabs { tabs: vec![TabInfo::test("a", "/code/web")], active: None });
        assert!(s.sent().iter().any(|m| m["type"] == "layout.get" && m["tabId"] == "a"));
    }

    #[test]
    fn a_thread_is_open_only_in_a_tab_on_its_agent_and_then_is_no_recent_one() {
        let mut s = comet(&[("a", "/w/side")]);
        hear(&mut s, CoreMessage::ThreadSession { tab_id: "a".into(), session_id: Some("s1".into()), agent: Some("codex".into()) });
        assert!(s.tab_with(&side()).is_none(), "two agents may give their sessions one id");
        start(&mut s, "a", "s1");
        assert_eq!(s.tab_with(&side()).map(|t| t.id.as_str()), Some("a"));
    }

    #[test]
    fn a_setup_opens_its_tab_before_it_lays_it_out() {
        let mut s = comet(&[("a", "/code/web")]);
        s.open_setup("/code/api", "support.triage", "Triage");
        let kinds: Vec<_> = s.sent().iter().map(|m| m["type"].as_str().unwrap().to_owned()).filter(|t| t != "project.get").collect();
        assert_eq!(kinds, ["tabs.save", "setup.open"], "a setup lays the tab out, so no layout is asked for");
    }
}
