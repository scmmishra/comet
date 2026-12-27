use crate::format;
use crate::protocol::{ClientMessage, ImageAttachment, Space, TabInfo, WorktreeLosses};
use crate::shell::Comet;
use rune::{El, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement};
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;

#[derive(Clone, Copy, PartialEq)]
enum NewWorktree {
    Chosen,
    Making,
}

const REPOS_NAMED: usize = 3;

#[derive(Default)]
pub struct Worktrees {
    new: HashMap<String, NewWorktree>,
    moving: HashMap<String, String>,
    menu: bool,
    checking: Option<(String, String)>,
    removing: Option<Removal>,
}

struct Removal {
    tab: String,
    losses: WorktreeLosses,
}

impl Removal {
    fn words(&self, place: &str) -> String {
        let mut words = format!("Comet deletes {place} and closes this tab.");
        match (&self.losses.branch, self.losses.commits) {
            (Some(branch), _) => words.push_str(&format!(" The branch {branch} stays.")),
            (None, None) => words.push_str(" Comet could not check for commits that no branch or tag has. Any it has will be lost."),
            (None, Some(0)) => {}
            (None, Some(commits)) => words.push_str(&format!(" {} that no branch or tag has will be lost.", format::plural(commits, "commit"))),
        }
        words.push_str(&self.lost_files());
        words.push_str(&self.lost_repos());
        words
    }

    fn lost_repos(&self) -> String {
        let repos = &self.losses.repos;
        let named = repos[..repos.len().min(REPOS_NAMED)].join(", ");
        match repos.len() {
            0 => String::new(),
            1 => format!(" The repo in {named} goes too, with its commits."),
            count if count > REPOS_NAMED => format!(" {count} repos inside it go too, with their commits: {named} and {} more.", count - REPOS_NAMED),
            count => format!(" {count} repos inside it go too, with their commits: {named}."),
        }
    }

    fn lost_files(&self) -> String {
        let mut words = match self.losses.uncommitted {
            None => " Comet could not check what is uncommitted in it. All of it will be lost, files that Git ignores included.".to_owned(),
            Some(0) => String::new(),
            Some(files) => format!(" Uncommitted work in {} will be lost.", format::plural(files, "file")),
        };
        if self.losses.ignored {
            words.push_str(" Files that Git ignores, such as .env files, go too.");
        }
        words
    }
}

impl Worktrees {
    pub fn take_new(&mut self, tab: &str) -> bool {
        match self.new.get_mut(tab) {
            Some(new) if *new == NewWorktree::Chosen => {
                *new = NewWorktree::Making;
                true
            }
            _ => false,
        }
    }

    pub fn making(&self, tab: &str) -> bool {
        self.new.get(tab) == Some(&NewWorktree::Making)
    }

    pub fn moved(&mut self, tab: &str) {
        if self.making(tab) {
            self.settled(tab);
        }
    }

    pub fn settled(&mut self, tab: &str) {
        self.new.remove(tab);
    }

    pub fn moving_to(&self, tab: &str) -> Option<&str> {
        self.moving.get(tab).map(String::as_str)
    }

    // A core that connects names the moves that still wait, and says nothing of the others.
    pub fn forget_moves(&mut self) {
        self.moving.clear();
    }
}

impl Comet {
    pub fn unsent(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, new_worktree: bool) {
        self.drafts.put_before(tab, &text, &images);
        self.worktree_wait_ended(tab, new_worktree);
    }

    pub fn worktree_wait_ended(&mut self, tab: &str, again: bool) {
        self.worktrees.settled(tab);
        if again && !self.threads.started(tab) {
            self.worktrees.new.insert(tab.to_owned(), NewWorktree::Chosen);
        }
    }

    pub fn pick_checkout(&mut self, tab: &str, project: Option<String>) {
        self.worktrees.menu = false;
        match project {
            _ if self.worktrees.making(tab) => {}
            Some(project) => {
                self.worktrees.settled(tab);
                self.move_tab(tab, project);
            }
            None => {
                self.worktrees.new.insert(tab.to_owned(), NewWorktree::Chosen);
            }
        }
    }

    pub fn tab_moving(&mut self, tab: &str, project: Option<String>) {
        let before = match project.clone() {
            Some(to) => self.worktrees.moving.insert(tab.to_owned(), to),
            None => self.worktrees.moving.remove(tab),
        };
        if before != project {
            self.pane_stale(tab);
        }
    }

    fn remove_worktree(&mut self) {
        if let Some(removal) = self.worktrees.removing.take() {
            self.tell(ClientMessage::WorktreeRemove { tab_id: removal.tab });
        }
    }

    fn check_worktree(&mut self, tab: String) {
        let req_id = self.next_req_id();
        self.worktrees.checking = Some((tab.clone(), req_id.clone()));
        self.tell(ClientMessage::WorktreeCheck { tab_id: tab, req_id: Some(req_id) });
    }

    pub fn worktree_checked_req(&mut self, tab: String, losses: WorktreeLosses, req_id: Option<String>) {
        if self
            .worktrees
            .checking
            .take_if(|(checking, id)| *checking == tab && req_id.as_deref().is_none_or(|r| r == id))
            .is_some()
            && self.workspace.active_tab().is_some_and(|t| t.id == tab)
        {
            self.worktrees.removing = Some(Removal { tab, losses });
        }
    }

    pub fn fail_worktree_check(&mut self, req_id: &str) -> bool {
        self.worktrees.checking.take_if(|(_, id)| id == req_id).is_some()
    }
}

pub fn checkout_menu(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let project = s.projects.get(&tab.project)?;
    let space = project.space.as_ref()?;
    let from = format!("New worktree from {}", space.branch);
    let new = s.worktrees.new.get(&tab.id).copied();
    let (mark, words) = match new {
        Some(NewWorktree::Making) => (&ic::OUTLINE_WORKTREE, "Creating worktree…".to_owned()),
        Some(NewWorktree::Chosen) => (&ic::OUTLINE_WORKTREE, from.clone()),
        None if space.worktree.is_some() => (&ic::OUTLINE_WORKTREE, space.branch.clone()),
        None => (&ic::BRANCH, space.branch.clone()),
    };
    let trigger = row()
        .key("checkout-menu")
        .h(32.0)
        .gap(6.0)
        .items_center()
        .px(6.0)
        .radius(8.0)
        .hover(k.c.hover)
        .role("button")
        .on_press(|s: &mut Comet| s.worktrees.menu = !s.worktrees.menu)
        .child(icon(mark, 15.0).color(k.c.text_muted))
        .child(text(words).font(crate::theme::text(13.0)).color(k.c.text_muted))
        .child(icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_faint));
    let mut menu = Menu::new("checkout-list")
        .trigger(trigger)
        .open(s.worktrees.menu)
        .placement(Placement::BottomStart)
        .gutter(8.0)
        .min_width(280.0)
        .group_label("Checkouts")
        .on_close(|s: &mut Comet| s.worktrees.menu = false);
    let chosen = new == Some(NewWorktree::Chosen);
    let listed = project.worktrees.clone().unwrap_or_default();
    for worktree in listed {
        let name = if worktree.main { "Local".to_owned() } else { format::project_name(&worktree.path).to_owned() };
        let label = match &worktree.branch {
            Some(branch) => format!("{name} · {branch}"),
            None => name,
        };
        let mark = if worktree.main { &ic::BRANCH } else { &ic::OUTLINE_WORKTREE };
        let (id, path) = (tab.id.clone(), worktree.path.clone());
        menu = menu.item(MenuItem::new(label).lead(icon(mark, 15.0).color(k.c.text_muted)).checked(!chosen && worktree.path == tab.project).on_select(move |s: &mut Comet| s.pick_checkout(&id, Some(path.clone()))));
    }
    let id = tab.id.clone();
    Some(menu.separator().item(MenuItem::new(from).lead(icon(&ic::OUTLINE_WORKTREE, 15.0).color(k.c.text_muted)).checked(chosen).on_select(move |s: &mut Comet| s.pick_checkout(&id, None))).build(k, layer))
}

pub fn space_line(space: &Space, tab: &str, k: &Kit) -> Option<El> {
    let main = space.worktree.as_ref()?;
    let id = tab.to_owned();
    let remove = IconButton::new(&ic::TRASH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Remove worktree")
        .on_press(move |s: &mut Comet| s.check_worktree(id.clone()))
        .build(k)
        .key("remove-worktree");
    Some(
        row()
            .w_full()
            .gap(10.0)
            .items_center()
            .px(8.0)
            .py(4.0)
            .child(icon(&ic::OUTLINE_WORKTREE, 15.0).color(k.c.text_muted))
            .child(text(format::project_name(&space.root).to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0))
            .child(text(format!("from {}", format::project_name(&main.main))).font(crate::theme::text(13.0)).color(k.c.text_faint))
            .child(remove),
    )
}

pub fn moving_line(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let name = format::project_name(s.worktrees.moving_to(tab)?);
    Some(
        row()
            .key("moving-line")
            .w_full()
            .gap(10.0)
            .items_center()
            .px(8.0)
            .py(7.0)
            .child(icon(&ic::OUTLINE_WORKTREE, 15.0).color(k.c.text_muted))
            .child(
                rune::col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(2.0)
                    .child(text("Moving after this turn").font(crate::theme::text(13.0)).color(k.c.text_base))
                    .child(text(name.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint).truncate()),
            ),
    )
}

pub fn remove_dialog(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) {
    let Some(removal) = s.worktrees.removing.as_ref().filter(|r| r.tab == tab.id) else { return };
    let Some(space) = s.projects.get(&tab.project).and_then(|p| p.space.as_ref()) else { return };
    let words = removal.words(&s.short_path(&space.root));
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.worktrees.removing = None).build(k))
        .child(crate::theme::button("Remove worktree").variant(ButtonVariant::Danger).on_press(|s: &mut Comet| s.remove_worktree()).build(k));
    Dialog::new("remove-worktree", "Remove this worktree?")
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.worktrees.removing = None)
        .child(rune::col().w_full().gap(16.0).px(16.0).pb(16.0).child(text(words).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap()).child(footer))
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let tab = |id: &str| serde_json::json!({ "id": id, "title": "New thread", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" });
        let messages = serde_json::json!([{ "type": "tabs", "active": "t", "tabs": [tab("t"), tab("u")] }]);
        for message in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(message)).unwrap();
        }
        let _ = s.sent();
        s
    }

    fn project(s: &Comet, tab: &str) -> String {
        s.workspace.tab(tab).unwrap().project.clone()
    }

    fn sent(s: &Comet) -> Vec<String> {
        s.sent().iter().map(|m| m["type"].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn the_first_message_asks_for_the_new_worktree_its_tab_chose_and_the_next_goes_out_as_usual() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.send_message("t", "Add tests".into(), vec![], false);
        assert_eq!(s.sent(), [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "Add tests", "newWorktree": true })]);
        assert!(s.worktrees.making("t"));
        s.receive(Event::Message(CoreMessage::TabMoved { tab_id: "t".into(), project: "/w/add-tests".into() })).unwrap();
        assert_eq!(project(&s, "t"), "/w/add-tests");
        assert!(!s.worktrees.making("t"));
        let _ = s.sent();
        s.send_message("t", "And docs".into(), vec![], false);
        assert_eq!(s.sent(), [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "And docs" })]);
    }

    #[test]
    fn a_thread_that_starts_in_a_tab_drops_the_new_worktree_it_chose() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.receive(Event::Message(CoreMessage::ThreadSession { tab_id: "t".into(), session_id: Some("s1".into()), agent: Some("claude".into()) })).unwrap();
        let _ = s.sent();
        s.send_message("t", "Go on".into(), vec![], false);
        assert_eq!(s.sent(), [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "Go on" })]);
    }

    #[test]
    fn a_worktree_that_could_not_be_made_gives_the_message_back_and_an_error_elsewhere_does_not() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.send_message("t", "Add tests".into(), vec![], false);
        s.drafts.put_after("t", "And docs", &[]);
        s.receive(Event::Message(CoreMessage::Error { message: "Something else failed".into(), detail: None, req_id: None })).unwrap();
        assert!(s.worktrees.making("t"));
        s.receive(Event::Message(CoreMessage::SessionUnsent { tab_id: "t".into(), text: "Add tests".into(), images: vec![], new_worktree: true })).unwrap();
        assert_eq!(s.drafts.text("t"), "Add tests\n\nAnd docs", "what the user typed meanwhile stays after it");
        assert_eq!(project(&s, "t"), "/code/web");
        let _ = s.sent();
        s.send_message("t", "Add tests".into(), vec![], false);
        assert_eq!(s.sent()[0]["newWorktree"], true, "sending again asks for the worktree again");
    }

    #[test]
    fn a_tab_that_gets_no_worktree_waits_no_more_and_asks_for_one_again_only_when_told() {
        for again in [true, false] {
            let mut s = comet();
            s.pick_checkout("t", None);
            s.send_message("t", "Add tests".into(), vec![], false);
            s.receive(Event::Message(CoreMessage::WorktreeWaitEnded { tab_id: "t".into(), again })).unwrap();
            assert!(!s.worktrees.making("t"));
            assert!(s.drafts.message("t").is_none(), "no message comes back with it");
            let _ = s.sent();
            s.send_message("t", "Add docs".into(), vec![], false);
            assert_eq!(s.sent()[0]["newWorktree"] == true, again);
        }
    }

    #[test]
    fn a_tab_whose_worktree_is_being_made_goes_nowhere_else() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.send_message("t", "Add tests".into(), vec![], false);
        let _ = s.sent();
        s.pick_checkout("t", Some("/w/side".into()));
        s.pick_checkout("t", None);
        s.move_tab("t", "/code/api".into());
        assert!(s.sent().is_empty());
        assert!(s.worktrees.making("t"), "its composer still waits");
        s.send_message("t", "Yes".into(), vec![], false);
        assert_eq!(s.sent()[0].get("newWorktree"), None, "a message sent meanwhile, as a visual's action sends one, asks for no second worktree");
    }

    #[test]
    fn a_message_that_came_back_to_a_started_thread_goes_out_as_usual() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.send_message("t", "Add tests".into(), vec![], false);
        s.receive(Event::Message(CoreMessage::ThreadSession { tab_id: "t".into(), session_id: Some("s1".into()), agent: Some("claude".into()) })).unwrap();
        s.receive(Event::Message(CoreMessage::SessionUnsent { tab_id: "t".into(), text: "Add tests".into(), images: vec![], new_worktree: true })).unwrap();
        let _ = s.sent();
        s.send_message("t", "Add tests".into(), vec![], false);
        assert_eq!(s.sent(), [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "Add tests" })]);
    }

    #[test]
    fn a_message_that_comes_back_after_its_tab_moved_asks_for_no_second_worktree() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.send_message("t", "Add tests".into(), vec![], false);
        s.receive(Event::Message(CoreMessage::TabMoved { tab_id: "t".into(), project: "/w/add-tests".into() })).unwrap();
        s.receive(Event::Message(CoreMessage::SessionUnsent { tab_id: "t".into(), text: "Add tests".into(), images: vec![], new_worktree: false })).unwrap();
        let _ = s.sent();
        s.send_message("t", "Add tests".into(), vec![], false);
        assert_eq!(s.sent(), [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "Add tests" })]);
    }

    #[test]
    fn a_tab_asks_to_move_to_a_checkout_that_exists_and_moves_once_the_core_says_so() {
        let mut s = comet();
        s.pick_checkout("t", None);
        s.pick_checkout("t", Some("/w/side".into()));
        assert_eq!(s.sent(), [serde_json::json!({ "type": "tab.move", "tabId": "t", "project": "/w/side" })]);
        assert_eq!(project(&s, "t"), "/code/web");
        s.receive(Event::Message(CoreMessage::TabMoved { tab_id: "t".into(), project: "/w/side".into() })).unwrap();
        assert_eq!(project(&s, "t"), "/w/side");
        s.receive(Event::Message(CoreMessage::TabMoved { tab_id: "u".into(), project: "/w/other".into() })).unwrap();
        assert_eq!(project(&s, "u"), "/w/other");
        s.pick_checkout("t", None);
        s.receive(Event::Message(CoreMessage::TabMoved { tab_id: "t".into(), project: "/code/api".into() })).unwrap();
        assert!(s.worktrees.take_new("t"), "another project keeps the choice of a new worktree");
        assert!(sent(&s).iter().any(|t| t == "project.get"), "the start screen reads the folder the tab moved to");
    }

    #[test]
    fn the_space_card_names_the_folder_a_thread_is_to_move_to_until_it_moves_or_the_core_starts_again() {
        use crate::keyboard::tests::message;
        let mut s = comet();
        s.status = crate::shell::CoreState::Ready;
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1600.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        let mut texts_after = |event: Event| {
            rt.update(move |s, tx| s.receive_in(event, tx));
            rt.frame(1.0);
            rt.elements().into_iter().filter_map(|e| e.text).collect::<Vec<_>>()
        };
        let moving = |project: serde_json::Value| message(serde_json::json!({ "type": "tab.moving", "tabId": "t", "project": project }));
        let shows = |texts: &[String], words: &str| texts.iter().any(|t| t == words);

        let space = message(serde_json::json!({ "type": "project", "project": "/code/web", "part": "space", "value": { "name": "web", "root": "/code/web", "branch": "main", "changes": { "files": 7, "additions": 0, "deletions": 0 } } }));
        texts_after(space);
        let _ = texts_after(message(serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "user", "id": "u1", "text": "Fix it" } } })));
        let texts = texts_after(moving("/w/side".into()));
        assert!(shows(&texts, "Moving after this turn") && shows(&texts, "side"), "{texts:?}");
        assert!(!shows(&texts, "7 files"), "Review shows the other folder, so the card counts none of this one's changes: {texts:?}");
        let texts = texts_after(moving(serde_json::Value::Null));
        assert!(!shows(&texts, "Moving after this turn") && shows(&texts, "7 files"), "{texts:?}");

        texts_after(moving("/w/side".into()));
        texts_after(Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
        let texts = texts_after(Event::Ready(crate::shell::local_core()));
        assert!(!shows(&texts, "Moving after this turn"), "a core that started again has no move waiting: {texts:?}");
    }

    #[test]
    fn a_removed_worktree_closes_its_tab_once_confirmed() {
        let mut s = comet();
        s.check_worktree("t".into());
        let sent = s.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0]["type"].as_str(), sent[0]["tabId"].as_str()), (Some("worktree.check"), Some("t")));
        let req_id = sent[0]["reqId"].as_str().expect("worktree.check includes reqId").to_owned();
        assert!(s.worktrees.removing.is_none(), "the core has not said what would be lost");
        s.receive(Event::Message(CoreMessage::WorktreeLosses { tab_id: "t".into(), losses: WorktreeLosses { uncommitted: Some(2), ignored: false, branch: Some("side".into()), commits: None, repos: Vec::new() }, req_id: Some("stale".into()) })).unwrap();
        assert!(s.worktrees.removing.is_none(), "mismatched reqId is discarded");
        s.receive(Event::Message(CoreMessage::WorktreeLosses { tab_id: "t".into(), losses: WorktreeLosses { uncommitted: Some(2), ignored: false, branch: Some("side".into()), commits: None, repos: Vec::new() }, req_id: Some(req_id) })).unwrap();
        s.remove_worktree();
        assert_eq!(s.sent(), [serde_json::json!({ "type": "worktree.remove", "tabId": "t" })]);
        s.receive(Event::Message(CoreMessage::WorktreeRemoved { tab_id: "t".into() })).unwrap();
        assert_eq!(s.workspace.tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["u"]);
    }

    #[test]
    fn a_tab_the_core_closed_with_its_worktree_is_not_closed_again() {
        let mut s = comet();
        let mut hear = |message: serde_json::Value| {
            s.receive(crate::keyboard::tests::message(message)).unwrap();
            let saves = sent(&s).iter().filter(|t| *t == "tabs.save").count();
            (s.workspace.tabs.iter().map(|t| t.id.clone()).collect::<Vec<_>>(), s.workspace.active.clone(), saves)
        };
        let other = serde_json::to_value(TabInfo::test("u", "/code/web")).unwrap();
        let removed = serde_json::json!({ "type": "worktree.removed", "tabId": "t" });
        let left = (vec!["u".to_owned()], Some("u".to_owned()), 0);
        assert_eq!(hear(serde_json::json!({ "type": "tabs", "tabs": [other], "active": "u" })), left);
        assert_eq!(hear(removed.clone()), left);

        assert_eq!(hear(serde_json::json!({ "type": "recent", "projects": ["/code/web"] })), left);
        let (tabs, active, saves) = hear(serde_json::json!({ "type": "tabs", "tabs": [] }));
        assert_eq!((tabs.len(), saves), (1, 1), "a window keeps one tab, so the last one is replaced");
        assert_eq!(hear(removed), (tabs, active, 0));
    }

    #[test]
    fn an_answer_opens_the_confirmation_only_for_the_tab_that_asked_while_it_is_in_front() {
        let mut s = comet();
        let answer = |tab: &str| Event::Message(CoreMessage::WorktreeLosses { tab_id: tab.into(), losses: WorktreeLosses { uncommitted: None, ignored: false, branch: None, commits: None, repos: Vec::new() }, req_id: None });
        s.receive(answer("t")).unwrap();
        assert!(s.worktrees.removing.is_none(), "nothing asked");
        s.check_worktree("t".into());
        s.receive(answer("u")).unwrap();
        assert!(s.worktrees.removing.is_none(), "another tab's answer");
        s.receive(answer("t")).unwrap();
        assert_eq!(s.worktrees.removing.take().map(|r| r.tab).as_deref(), Some("t"));
        s.check_worktree("u".into());
        s.receive(answer("u")).unwrap();
        assert!(s.worktrees.removing.is_none(), "the tab is not in front");
    }

    fn confirmation(losses: serde_json::Value) -> String {
        let mut s = comet();
        s.check_worktree("t".into());
        let mut message = serde_json::json!({ "type": "worktree.losses", "tabId": "t", "ignored": false });
        message.as_object_mut().unwrap().extend(losses.as_object().unwrap().clone());
        s.receive(Event::Message(serde_json::from_value(message).unwrap())).unwrap();
        s.worktrees.removing.unwrap().words("/w/side")
    }

    #[test]
    fn the_confirmation_says_what_is_lost_and_never_takes_unknown_for_nothing() {
        let words = |losses| confirmation(losses).strip_prefix("Comet deletes /w/side and closes this tab. The branch side stays.").map(str::to_owned);
        let says = |words: &str| Some(words.to_owned());
        assert_eq!(words(serde_json::json!({ "branch": "side", "uncommitted": 0 })), says(""));
        assert_eq!(words(serde_json::json!({ "branch": "side", "uncommitted": 1 })), says(" Uncommitted work in 1 file will be lost."));
        assert_eq!(words(serde_json::json!({ "branch": "side", "uncommitted": 2, "ignored": true })), says(" Uncommitted work in 2 files will be lost. Files that Git ignores, such as .env files, go too."));
        assert!(words(serde_json::json!({ "branch": "side" })).unwrap().contains("could not check"));
    }

    #[test]
    fn the_confirmation_names_the_repos_that_go_too() {
        let words = |repos: &[&str]| confirmation(serde_json::json!({ "branch": "side", "uncommitted": 0, "repos": repos })).strip_prefix("Comet deletes /w/side and closes this tab. The branch side stays.").map(str::to_owned).unwrap();
        assert_eq!(words(&["vendor/lib"]), " The repo in vendor/lib goes too, with its commits.");
        assert_eq!(words(&["a", "b"]), " 2 repos inside it go too, with their commits: a, b.");
        assert_eq!(words(&["a", "b", "c"]), " 3 repos inside it go too, with their commits: a, b, c.");
        assert_eq!(words(&["a", "b", "c", "d", "e"]), " 5 repos inside it go too, with their commits: a, b, c and 2 more.");
    }

    #[test]
    fn on_a_detached_head_the_confirmation_says_which_commits_are_lost_and_names_no_branch() {
        let words = |losses| confirmation(losses).strip_prefix("Comet deletes /w/side and closes this tab.").map(str::to_owned).unwrap();
        assert_eq!(words(serde_json::json!({ "uncommitted": 0, "commits": 0 })), "");
        assert_eq!(words(serde_json::json!({ "uncommitted": 0, "commits": 1 })), " 1 commit that no branch or tag has will be lost.");
        assert_eq!(words(serde_json::json!({ "uncommitted": 1, "commits": 2 })), " 2 commits that no branch or tag has will be lost. Uncommitted work in 1 file will be lost.");
        assert_eq!(words(serde_json::json!({ "uncommitted": 0 })), " Comet could not check for commits that no branch or tag has. Any it has will be lost.");
    }
}
