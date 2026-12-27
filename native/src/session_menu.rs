
use crate::protocol::{ClientMessage, DELETE_RETITLES, TabInfo};
use crate::shell::Comet;
use crate::workspace::NEW_TAB_TITLE;
use rune::{El, TextEdit, col, row};
use rune_kit::{ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement, TextInput};
use rune_theme_opencode::icons as ic;

#[derive(Default)]
pub struct SessionMenu {
    open: bool,
    renaming: Option<(String, TextEdit)>,
    // The tab, and the session of the thread the question names.
    deleting: Option<(String, String)>,
}

pub fn button(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let session = s.threads.get(&tab.id)?.session_id.clone()?;
    let trigger = IconButton::new(&ic::OUTLINE_DOTS)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label("Thread actions")
        .on_press(|s: &mut Comet| s.session_menu.open = !s.session_menu.open)
        .build(k);
    let asked = session.clone();
    let (rename, fork, delete) = (tab.clone(), tab.id.clone(), (tab.id.clone(), session.clone()));
    let can = |feature: &str| s.account.can(&tab.agent, feature);
    let mut menu = Menu::new("session-menu").trigger(trigger).open(s.session_menu.open).placement(Placement::BottomStart).min_width(200.0).on_close(|s: &mut Comet| s.session_menu.open = false);
    if can("rename") {
        menu = menu.item(MenuItem::new("Rename").icon(&ic::EDIT).on_select(move |s: &mut Comet| {
            s.session_menu.open = false;
            s.session_menu.renaming = Some((rename.id.clone(), TextEdit::new(rename.title.clone())));
        }));
    }
    if can("fork") {
        menu = menu.item(MenuItem::new("Fork").icon(&ic::FORK).on_select(move |s: &mut Comet| {
            s.session_menu.open = false;
            s.tell(ClientMessage::ThreadFork { tab_id: fork.clone(), message_id: None, subagent_id: None });
        }));
    }
    menu = menu.item(MenuItem::new("Copy session ID").icon(&ic::COPY).on_select_tx(move |s: &mut Comet, tx| {
        s.session_menu.open = false;
        tx.copy(session.clone());
        s.toasts.show("Copied the session ID.", false);
    }));
    if can("delete") {
        menu = menu.separator().item(MenuItem::new("Delete").icon(&ic::TRASH).danger(true).on_select(move |s: &mut Comet| {
            s.session_menu.open = false;
            s.session_menu.deleting = Some(delete.clone());
        }));
    }
    let menu = menu.build(k, layer);
    rename_dialog(s, tab, k, layer);
    delete_dialog(s, tab, &asked, k, layer);
    Some(menu)
}

fn rename_dialog(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) {
    let Some((_, edit)) = s.session_menu.renaming.as_ref().filter(|(id, _)| *id == tab.id) else { return };
    let input = TextInput::new(edit)
        .label("Name")
        .width(None)
        .on_edit(|s: &mut Comet| &mut s.session_menu.renaming.as_mut().expect("the rename dialog is open").1)
        .on_submit(|s: &mut Comet, _| s.rename_session())
        .build(k);
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.session_menu.renaming = None).build(k))
        .child(crate::theme::button("Rename").variant(ButtonVariant::Submit).disabled(edit.text.trim().is_empty()).on_press(|s: &mut Comet| s.rename_session()).build(k));
    Dialog::new("rename-session", "Rename thread")
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.session_menu.renaming = None)
        .child(col().w_full().gap(12.0).px(16.0).pb(16.0).child(input).child(footer))
        .build(k, layer);
}

fn delete_dialog(s: &Comet, tab: &TabInfo, session: &str, k: &Kit, layer: &mut Vec<El>) {
    if !s.session_menu.deleting.as_ref().is_some_and(|(id, asked)| *id == tab.id && asked == session) {
        return;
    }
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.session_menu.deleting = None).build(k))
        .child(crate::theme::button("Delete").variant(ButtonVariant::Danger).on_press(|s: &mut Comet| s.delete_session()).build(k));
    Dialog::new("delete-session", "Delete thread?")
        .description(format!("“{}” and its transcript are deleted from this Mac. If {} is working, it stops. This cannot be undone.", tab.title, s.agent_name(&tab.agent)))
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.session_menu.deleting = None)
        .child(col().w_full().gap(16.0).px(16.0).pb(16.0).child(footer))
        .build(k, layer);
}

impl Comet {
    fn rename_session(&mut self) {
        let Some((tab, edit)) = self.session_menu.renaming.as_ref() else { return };
        let title = edit.text.trim().to_owned();
        if title.is_empty() {
            return;
        }
        self.tell(ClientMessage::ThreadRename { tab_id: tab.clone(), title });
        self.session_menu.renaming = None;
    }

    fn delete_session(&mut self) {
        let Some((tab, session)) = self.session_menu.deleting.take() else { return };
        self.tell(ClientMessage::ThreadDelete { tab_id: tab.clone(), session_id: session });
        if !self.core_has(DELETE_RETITLES) {
            self.edit(|w| w.change_tab(&tab, |t| t.title = NEW_TAB_TITLE.into()));
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::Comet;
    use crate::workspace::NEW_TAB_TITLE;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let messages = serde_json::json!([
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix the login form", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    fn session(s: &mut Comet, id: Option<&str>) {
        let message = serde_json::json!({ "type": "thread.session", "tabId": "t", "sessionId": id });
        s.receive(Event::Message(serde_json::from_value(message).unwrap())).unwrap();
    }

    #[test]
    fn the_menu_shows_once_the_session_has_started_and_leaves_with_it() {
        let mut s = comet();
        let tab = s.workspace.tabs[0].clone();
        let k = crate::theme::kit(true);
        assert!(super::button(&s, &tab, k, &mut Vec::new()).is_none());
        session(&mut s, Some("s1"));
        assert!(super::button(&s, &tab, k, &mut Vec::new()).is_some());
        session(&mut s, None);
        assert!(super::button(&s, &tab, k, &mut Vec::new()).is_none());
    }

    #[test]
    fn a_rename_sends_the_trimmed_name_and_an_empty_one_waits() {
        let mut s = comet();
        s.session_menu.renaming = Some(("t".into(), rune::TextEdit::new("  ")));
        s.rename_session();
        assert!(s.session_menu.renaming.is_some(), "an empty name keeps the dialog open");
        s.session_menu.renaming = Some(("t".into(), rune::TextEdit::new("  Login fix ")));
        s.rename_session();
        assert!(s.session_menu.renaming.is_none());
        assert!(s.sent().iter().any(|m| m["type"] == "thread.rename" && m["title"] == "Login fix"));
    }

    fn title(s: &mut Comet, title: &str) {
        let message = serde_json::json!({ "type": "tab.title", "tabId": "t", "title": title });
        s.receive(Event::Message(serde_json::from_value(message).unwrap())).unwrap();
    }

    #[test]
    fn a_confirmed_delete_names_its_thread_to_the_core_which_names_the_tab_anew() {
        let mut s = comet();
        s.receive(Event::Ready(crate::shell::local_core())).unwrap();
        s.session_menu.deleting = Some(("t".into(), "s1".into()));
        s.delete_session();
        assert!(s.sent().iter().any(|m| m["type"] == "thread.delete" && m["tabId"] == "t" && m["sessionId"] == "s1"));
        assert_eq!(s.workspace.tabs[0].title, "Fix the login form", "the core may refuse");
        title(&mut s, NEW_TAB_TITLE);
        assert_eq!(s.workspace.tabs[0].title, NEW_TAB_TITLE);
    }

    #[test]
    fn an_older_core_leaves_the_new_name_of_the_tab_to_the_app() {
        let mut s = comet();
        s.receive(Event::Ready(crate::protocol::CoreInfo { features: vec![], ..crate::shell::local_core() })).unwrap();
        s.session_menu.deleting = Some(("t".into(), "s1".into()));
        s.delete_session();
        assert_eq!(s.workspace.tabs[0].title, NEW_TAB_TITLE);
    }

    #[test]
    fn the_delete_question_goes_once_its_tab_shows_another_thread() {
        let mut s = comet();
        let tab = s.workspace.tabs[0].clone();
        session(&mut s, Some("s1"));
        s.session_menu.deleting = Some(("t".into(), "s1".into()));
        let mut asks = |id: &str| {
            session(&mut s, Some(id));
            let mut layer = Vec::new();
            super::button(&s, &tab, crate::theme::kit(true), &mut layer);
            !layer.is_empty()
        };
        assert_eq!([asks("s1"), asks("s2")], [true, false]);
    }
}
