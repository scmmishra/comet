//! Worktrees, after T3 Code. A new tab picks the checkout its thread starts in from the start screen: the
//! repo's main checkout, a worktree that exists, or a new worktree, which the core makes when the first
//! message goes out. A tab in a worktree shows it on the Space card, which can remove it.

use crate::format;
use crate::protocol::{ClientMessage, ImageAttachment, Space, TabInfo, TerminalInfo, WorktreeLosses};
use crate::shell::Comet;
use rune::{El, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement};
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;

/// Where a tab stands that starts its thread in a new worktree.
#[derive(Clone, Copy, PartialEq)]
enum NewWorktree {
    /// The checkout menu chose it, so the first message asks for it.
    Chosen,
    /// The first message went out, and the core makes the worktree.
    Making,
}

/// How many repos inside a worktree its confirmation names.
const REPOS_NAMED: usize = 3;

#[derive(Default)]
pub struct Worktrees {
    /// Tabs whose thread starts in a new worktree, until the thread starts or the tab picks another checkout.
    new: HashMap<String, NewWorktree>,
    /// Whether the start screen's checkout menu is open.
    menu: bool,
    /// The tab whose Remove worktree was pressed, until the core says what a removal would lose.
    checking: Option<String>,
    /// The removal that waits for the user to confirm it.
    removing: Option<Removal>,
}

/// A removal of the worktree a tab works in, and what would be lost with it, as the core just counted it.
struct Removal {
    tab: String,
    losses: WorktreeLosses,
}

impl Removal {
    /// What the confirmation says about the worktree whose folder is `root`.
    fn words(&self, root: &str) -> String {
        let mut words = format!("Comet deletes {} and closes this tab.", format::short_path(root));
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

    /// The repos inside the worktree that the confirmation says go too, after a space. Empty when there are none.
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

    /// The files the confirmation says will be lost, after a space. Empty when none are.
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
    /// A message goes out in a tab. Whether it asks for the new worktree the tab chose.
    pub fn take_new(&mut self, tab: &str) -> bool {
        match self.new.get_mut(tab) {
            Some(new) if *new == NewWorktree::Chosen => {
                *new = NewWorktree::Making;
                true
            }
            _ => false,
        }
    }

    /// Whether the core makes a worktree for a tab's first message. The tab leaves its folder once it is made.
    pub fn making(&self, tab: &str) -> bool {
        self.new.get(tab) == Some(&NewWorktree::Making)
    }

    /// A tab moved. One whose worktree was being made is there now. One that only chose one, as the project
    /// menu lets it, still starts its thread in a new worktree.
    pub fn moved(&mut self, tab: &str) {
        if self.making(tab) {
            self.settled(tab);
        }
    }

    /// A tab's thread started, or the tab picked a checkout that exists, so it makes no new worktree.
    pub fn settled(&mut self, tab: &str) {
        self.new.remove(tab);
    }
}

impl Comet {
    /// A message came back. Sending it again asks for a worktree when the message did and the tab got none.
    pub fn unsent(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, new_worktree: bool) {
        self.drafts.put_before(tab, &text, &images);
        self.worktree_wait_ended(tab, new_worktree);
    }

    /// A tab waits for no new worktree. With `again`, its next message asks for one.
    pub fn worktree_wait_ended(&mut self, tab: &str, again: bool) {
        self.worktrees.settled(tab);
        if again && !self.threads.started(tab) {
            self.worktrees.new.insert(tab.to_owned(), NewWorktree::Chosen);
        }
    }

    /// A tab's new worktree runs its setup command in `terminal`. The tab shows it in its open pane, so the user
    /// sees it run. The core starts the command once the terminal opens, which it does while the tab is in front.
    pub fn worktree_setup(&mut self, tab: &str, terminal: TerminalInfo) {
        self.edit(|w| {
            w.change_tab(tab, |t| {
                t.panel_active = Some(terminal.id.clone());
                t.panel_open = Some(true);
                t.terminals.push(terminal);
            })
        });
    }

    /// Picks the checkout a tab's thread starts in: a folder in a checkout that exists, or None for a new worktree.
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

    fn remove_worktree(&mut self) {
        if let Some(removal) = self.worktrees.removing.take() {
            self.tell(ClientMessage::WorktreeRemove { tab_id: removal.tab });
        }
    }

    /// Remove worktree was pressed. The core counts what would be lost now, and its answer opens the confirmation.
    fn check_worktree(&mut self, tab: String) {
        self.worktrees.checking = Some(tab.clone());
        self.tell(ClientMessage::WorktreeCheck { tab_id: tab });
    }

    /// The core said what a removal would lose. A tab the user has left asks nothing: its count would be old once they are back.
    pub fn worktree_checked(&mut self, tab: String, losses: WorktreeLosses) {
        if self.worktrees.checking.take_if(|checking| *checking == tab).is_some() && self.workspace.active_tab().is_some_and(|t| t.id == tab) {
            self.worktrees.removing = Some(Removal { tab, losses });
        }
    }
}

/// The start screen's checkout menu, beside the project: the checkout the tab's thread starts in. A folder
/// outside a Git repo has none.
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

/// The Space card's line for a worktree: its folder's name, the checkout it came from, and a button that removes it.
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

/// The confirmation before a tab's worktree goes, with what would be lost.
pub fn remove_dialog(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) {
    let Some(removal) = s.worktrees.removing.as_ref().filter(|r| r.tab == tab.id) else { return };
    let Some(space) = s.projects.get(&tab.project).and_then(|p| p.space.as_ref()) else { return };
    let words = removal.words(&space.root);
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

    /// Two tabs in a repo's main checkout, the first one active.
    fn comet() -> Comet {
        let mut s = Comet::default();
        let tab = |id: &str| serde_json::json!({ "id": id, "title": "New session", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" });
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
    fn a_new_worktree_s_setup_terminal_joins_its_tab_and_shows_and_the_tab_saves() {
        let mut s = comet();
        let setup = TerminalInfo { id: "setup-1".into(), title: "Install".into() };
        s.receive(Event::Message(CoreMessage::WorktreeSetup { tab_id: "u".into(), terminal: setup.clone() })).unwrap();
        let tab = s.workspace.tab("u").unwrap();
        assert_eq!(tab.terminals, [setup]);
        assert_eq!((tab.panel_active.as_deref(), tab.panel_open), (Some("setup-1"), Some(true)));
        assert!(sent(&s).contains(&"tabs.save".to_owned()));
        // A tab that closed meanwhile gets nothing.
        s.receive(Event::Message(CoreMessage::WorktreeSetup { tab_id: "gone".into(), terminal: TerminalInfo { id: "setup-2".into(), title: "Install".into() } })).unwrap();
        assert!(s.workspace.tab_of_terminal("setup-2").is_none());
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
        s.receive(Event::Message(CoreMessage::Error { message: "Something else failed".into(), detail: None })).unwrap();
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
    fn a_removed_worktree_closes_its_tab_once_confirmed() {
        let mut s = comet();
        s.check_worktree("t".into());
        assert_eq!(s.sent(), [serde_json::json!({ "type": "worktree.check", "tabId": "t" })]);
        assert!(s.worktrees.removing.is_none(), "the core has not said what would be lost");
        s.receive(Event::Message(CoreMessage::WorktreeLosses { tab_id: "t".into(), losses: WorktreeLosses { uncommitted: Some(2), ignored: false, branch: Some("side".into()), commits: None, repos: Vec::new() } })).unwrap();
        s.remove_worktree();
        assert_eq!(s.sent(), [serde_json::json!({ "type": "worktree.remove", "tabId": "t" })]);
        s.receive(Event::Message(CoreMessage::WorktreeRemoved { tab_id: "t".into() })).unwrap();
        assert_eq!(s.workspace.tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["u"]);
    }

    #[test]
    fn an_answer_opens_the_confirmation_only_for_the_tab_that_asked_while_it_is_in_front() {
        let mut s = comet();
        let answer = |tab: &str| Event::Message(CoreMessage::WorktreeLosses { tab_id: tab.into(), losses: WorktreeLosses { uncommitted: None, ignored: false, branch: None, commits: None, repos: Vec::new() } });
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

    /// What the confirmation says once the core answered with `losses`.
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
