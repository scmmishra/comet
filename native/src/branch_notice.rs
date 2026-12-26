use crate::protocol::{ClientMessage, TabInfo};
use crate::shell::Comet;
use rune::{El, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit};
use rune_theme_opencode::icons as ic;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct BranchNotices {
    dismissed: HashSet<(String, Mismatch)>,
    shown: HashMap<String, Mismatch>,
    restoring: HashSet<String>,
    confirming: Option<String>,
}

impl BranchNotices {
    pub fn space_read(&mut self, project: &str) {
        self.restoring.remove(project);
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct Mismatch {
    pub thread: String,
    pub current: String,
}

fn mismatch(thread: Option<&str>, current: Option<&str>) -> Option<Mismatch> {
    match (thread, current) {
        (Some(thread), Some(current)) if thread != current => Some(Mismatch { thread: thread.to_owned(), current: current.to_owned() }),
        _ => None,
    }
}

fn should_show(dismissed: bool, has_content: bool, shown_before: bool) -> bool {
    !dismissed && (has_content || shown_before)
}

impl Comet {
    fn branch_notice(&self, tab: &TabInfo) -> Option<Mismatch> {
        let thread = self.threads.get(&tab.id).and_then(|t| t.branch.as_deref());
        let current = self.projects.get(&tab.project).and_then(|p| p.space.as_ref()).map(|space| space.branch.as_str());
        let found = mismatch(thread, current)?;
        let notices = &self.branch_notices;
        let dismissed = notices.dismissed.contains(&(tab.id.clone(), found.clone()));
        should_show(dismissed, self.drafts.has_content(&tab.id), notices.shown.get(&tab.id) == Some(&found)).then_some(found)
    }

    pub fn sync_branch_notice(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        if let Some(found) = self.branch_notice(tab) {
            let id = tab.id.clone();
            self.branch_notices.shown.insert(id, found);
        }
    }

    fn dismiss_branch_notice(&mut self, tab: &str, found: Mismatch) {
        self.branch_notices.dismissed.insert((tab.to_owned(), found));
    }

    pub fn restore_branch(&mut self, tab: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        let changed = self.projects.get(&info.project).and_then(|p| p.space.as_ref()).is_some_and(|space| space.changes.as_ref().is_none_or(|c| c.files > 0));
        if changed {
            self.branch_notices.confirming = Some(tab.to_owned());
        } else {
            self.send_restore(tab);
        }
    }

    fn confirm_restore(&mut self) {
        if let Some(tab) = self.branch_notices.confirming.take() {
            self.send_restore(&tab);
        }
    }

    fn send_restore(&mut self, tab: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        self.branch_notices.restoring.insert(info.project.clone());
        self.tell(ClientMessage::BranchRestore { tab_id: tab.to_owned() });
    }
}

pub fn notice(s: &Comet, tab: &TabInfo, k: &Kit) -> Option<El> {
    let found = s.branch_notice(tab)?;
    let restoring = s.branch_notices.restoring.contains(&tab.project);
    let explain = format!("This thread last ran on {}. Sending will continue on {}.", found.thread, found.current);
    let words = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(6.0)
        .items_center()
        .child(text("Branch changed from").font(crate::theme::text(12.0)).color(k.c.text_muted))
        .child(text(found.thread.clone()).font(crate::theme::mono(12.0)).color(k.c.text_base).truncate().shrink().min_w(0.0).help(explain));
    let id = tab.id.clone();
    let restore = crate::theme::small_button(if restoring { "Restoring…" } else { "Restore branch" })
        .variant(ButtonVariant::Ghost)
        .disabled(restoring || s.can_stop(&tab.id))
        .on_press(move |s: &mut Comet| s.restore_branch(&id))
        .build(k)
        .key("restore-branch");
    let restore = if s.can_stop(&tab.id) { restore.help(format!("Stop {} to restore the branch", s.what_stops(&tab.id))) } else { restore };
    let id = tab.id.clone();
    let dismiss = IconButton::new(&ic::XMARK_SMALL)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Dismiss branch change notice")
        .on_press(move |s: &mut Comet| s.dismiss_branch_notice(&id, found.clone()))
        .build(k)
        .key("dismiss-branch-notice");
    // A design border takes room, and Rune's does not, so the padding grows by its width.
    Some(
        crate::keyboard::returning(row())
            .key("branch-notice")
            .w_full()
            .gap(8.0)
            .items_center()
            .pl(13.0)
            .pr(5.0)
            .py(5.0)
            .mb(8.0)
            .radius(10.0)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_base)
            .child(icon(&ic::BRANCH, crate::icons::SIZE).color(k.c.text_faint))
            .child(words)
            .child(restore)
            .child(dismiss),
    )
}

pub fn dialog(s: &Comet, tab: &str, k: &Kit, layer: &mut Vec<El>) {
    if s.branch_notices.confirming.as_deref() != Some(tab) {
        return;
    }
    let Some(branch) = s.threads.get(tab).and_then(|t| t.branch.clone()) else { return };
    let counted = s.workspace.tab(tab).and_then(|t| s.projects.get(&t.project)).and_then(|p| p.space.as_ref()).is_some_and(|space| space.changes.is_some());
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.branch_notices.confirming = None).build(k))
        .child(crate::theme::button("Switch branch").variant(ButtonVariant::Submit).on_press(|s: &mut Comet| s.confirm_restore()).build(k));
    Dialog::new("restore-branch", format!("Switch to {branch}?"))
        .description(if counted {
            "You have uncommitted changes. They'll carry over to the other branch, or block the switch if they conflict."
        } else {
            "Comet could not check for uncommitted changes. Any you have will carry over to the other branch, or block the switch if they conflict."
        })
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.branch_notices.confirming = None)
        .child(rune::col().w_full().gap(16.0).px(16.0).pb(16.0).child(footer))
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn comet(changed: u32) -> Comet {
        let mut s = Comet::default();
        let messages = serde_json::json!([
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix the login form", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
            { "type": "thread.branch", "tabId": "t", "branch": "login" },
            { "type": "project", "project": "/code/web", "part": "space", "value": { "root": "/code/web", "branch": "main", "changes": { "files": changed } } }
        ]);
        for message in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(message)).unwrap();
        }
        let _ = s.sent();
        s
    }

    fn shown(s: &Comet) -> Option<Mismatch> {
        s.branch_notice(s.workspace.active_tab().unwrap())
    }

    fn type_text(s: &mut Comet, words: &str) {
        s.drafts.put_after("t", words, &[]);
    }

    #[test]
    fn only_another_branch_is_a_change() {
        assert_eq!(mismatch(Some("login"), Some("main")), Some(Mismatch { thread: "login".into(), current: "main".into() }));
        assert_eq!(mismatch(Some("main"), Some("main")), None);
        assert_eq!(mismatch(None, Some("main")), None, "a thread that never ran has no branch");
        assert_eq!(mismatch(Some("login"), None), None, "a folder outside Git has no branch");
    }

    #[test]
    fn the_notice_shows_once_the_user_types_and_stays_after_the_composer_empties() {
        let mut s = comet(0);
        assert_eq!(shown(&s), None, "an empty composer shows no notice");
        type_text(&mut s, "Go on");
        s.sync_branch_notice();
        assert!(shown(&s).is_some());
        s.drafts = Default::default();
        assert!(shown(&s).is_some(), "it stays for the same change of branch once the composer empties");
        s.receive(Event::Message(serde_json::from_value(serde_json::json!({ "type": "thread.branch", "tabId": "t", "branch": "main" })).unwrap())).unwrap();
        assert_eq!(shown(&s), None, "the thread ran on the current branch");
    }

    #[test]
    fn a_dismissed_notice_stays_hidden_for_that_change_of_branch() {
        let mut s = comet(0);
        type_text(&mut s, "Go on");
        let found = shown(&s).unwrap();
        s.dismiss_branch_notice("t", found);
        assert_eq!(shown(&s), None);
        s.receive(Event::Message(serde_json::from_value(serde_json::json!({ "type": "thread.branch", "tabId": "t", "branch": "theme" })).unwrap())).unwrap();
        assert!(shown(&s).is_some(), "another change of branch shows again");
    }

    #[test]
    fn a_clean_checkout_restores_at_once_and_waits_for_the_space() {
        let mut s = comet(0);
        s.restore_branch("t");
        assert!(s.sent().iter().any(|m| m["type"] == "branch.restore" && m["tabId"] == "t"));
        assert!(s.branch_notices.restoring.contains("/code/web"));
        s.receive(Event::Message(serde_json::from_value(serde_json::json!({ "type": "project", "project": "/code/web", "part": "space", "value": { "root": "/code/web", "branch": "login", "changes": {} } })).unwrap())).unwrap();
        assert!(s.branch_notices.restoring.is_empty());
    }

    #[test]
    fn a_thread_restores_its_branch_only_while_neither_its_turn_nor_a_delegated_subagent_runs() {
        for (busy, agent, status, help) in [
            (false, Some("codex"), "running", Some("Stop the subagents to restore the branch")),
            (false, None, "running", None),
            (false, Some("codex"), "completed", None),
            (true, None, "completed", Some("Stop Claude Code to restore the branch")),
        ] {
            let mut s = comet(0);
            type_text(&mut s, "Go on");
            s.threads.apply("t", crate::protocol::ThreadEvent::Status { busy, can_stop: None });
            let subagent = serde_json::from_value(serde_json::json!({ "id": "a", "description": "Write tests", "agent": agent, "status": status, "startedAt": 0.0, "items": [] })).unwrap();
            s.threads.apply("t", crate::protocol::ThreadEvent::Subagent { subagent });
            let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
            rt.state.status = crate::shell::CoreState::Ready;
            rt.frame(0.0);
            rt.frame(1.0 / 60.0);
            let restore = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("restore-branch")).expect("the restore button");
            assert_eq!((restore.help.as_deref(), restore.disabled), (help, help.is_some()), "busy: {busy}, agent: {agent:?}, {status}");
        }
    }

    #[test]
    fn uncommitted_changes_ask_first() {
        let mut s = comet(2);
        s.restore_branch("t");
        assert!(s.sent().is_empty(), "nothing goes before the user confirms");
        assert_eq!(s.branch_notices.confirming.as_deref(), Some("t"));
        s.confirm_restore();
        assert!(s.sent().iter().any(|m| m["type"] == "branch.restore"));
        s.receive(Event::Message(CoreMessage::Error { message: "Something else failed".into(), detail: None, req_id: None })).unwrap();
        assert!(!s.branch_notices.restoring.is_empty(), "the restore still runs");
    }

    #[test]
    fn changes_git_could_not_count_ask_first() {
        let mut s = comet(0);
        s.receive(Event::Message(serde_json::from_value(serde_json::json!({ "type": "project", "project": "/code/web", "part": "space", "value": { "root": "/code/web", "branch": "main" } })).unwrap())).unwrap();
        s.restore_branch("t");
        assert!(s.sent().is_empty(), "nothing goes before the user confirms");
        assert_eq!(s.branch_notices.confirming.as_deref(), Some("t"));
    }
}
