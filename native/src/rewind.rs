
use crate::keyboard::COMPOSER;
use crate::protocol::{ClientMessage, ImageAttachment, ThreadItem};
use crate::shell::Comet;
use crate::theme;
use crate::threads::{Thread, Threads};
use rune::{El, Tx, col, row, text};
use rune_kit::{ButtonVariant, Checkbox, Kit};

pub const CONFIRM: &str = "rewind-confirm";
pub const QUESTION: &str = "rewind-question";
const TITLE: &str = "Rewind to this message?";

#[derive(Default)]
pub struct Rewind {
    /// The tab and the message of the Rewind button under the pointer.
    previewed: Option<(String, String)>,
    asking: Option<Ask>,
    /// The tab and the message of the rewind the core works on.
    cutting: Option<(String, String)>,
    asked: Vec<Ask>,
}

struct Ask {
    tab: String,
    message: String,
    text: String,
    images: Vec<ImageAttachment>,
    restore_files: bool,
}

impl Rewind {
    pub fn preview(&mut self, tab: &str, message: &str, over: bool) {
        self.previewed = over.then(|| (tab.to_owned(), message.to_owned()));
    }

    /// The message the thread goes back to if the user goes on.
    pub fn cut<'a>(&'a self, s: &Comet, tab: &str) -> Option<&'a str> {
        let asking = self.asking.as_ref().map(|ask| (&ask.tab, &ask.message));
        let others = [&self.cutting, &self.previewed].into_iter().flatten().map(|(tab, message)| (tab, message));
        let (_, message) = asking.into_iter().chain(others).find(|(at, _)| *at == tab)?;
        s.threads.get(tab)?.item(message).map(|_| message.as_str())
    }

    pub fn refused(&mut self) {
        self.cutting = None;
    }

    /// Lets go of a preview and a question once their thread works, since the core rewinds only an idle one. Returns
    /// whether what the core cut off has just left its thread.
    pub fn settle(&mut self, threads: &Threads) -> bool {
        let works = |tab: &str| threads.get(tab).is_some_and(Thread::can_stop);
        self.previewed.take_if(|(tab, _)| works(tab));
        self.asking.take_if(|ask| works(&ask.tab));
        self.cutting.take_if(|(tab, message)| threads.get(tab).is_none_or(|thread| thread.item(message).is_none())).is_some()
    }
}

impl Comet {
    pub fn ask_rewind(&mut self, tab: &str, message: &str, text: &str, images: &[ImageAttachment]) {
        self.rewind.asking = Some(Ask { tab: tab.to_owned(), message: message.to_owned(), text: text.to_owned(), images: images.to_vec(), restore_files: false });
    }

    pub fn cancel_rewind(&mut self, tx: &mut Tx) -> bool {
        let tab = self.workspace.active.as_deref();
        let asked = self.rewind.asking.take_if(|ask| Some(ask.tab.as_str()) == tab).is_some();
        if asked {
            tx.focus(COMPOSER, false);
        }
        asked
    }

    fn confirm_rewind(&mut self, tx: &mut Tx) {
        let Some(ask) = self.rewind.asking.take() else { return };
        tx.focus(COMPOSER, false);
        self.rewind.cutting = Some((ask.tab.clone(), ask.message.clone()));
        self.tell(ClientMessage::ThreadRewind { tab_id: ask.tab.clone(), message_id: ask.message.clone(), restore_files: ask.restore_files });
        self.rewind.asked.retain(|asked| asked.message != ask.message || asked.tab != ask.tab);
        self.rewind.asked.push(ask);
    }

    pub fn rewound(&mut self, tab: &str, message: &str) {
        for ask in self.rewind.asked.extract_if(.., |ask| ask.tab == tab) {
            if ask.message == message {
                self.drafts.put_after(tab, &ask.text, &ask.images);
                self.drafts.returns(tab);
            }
        }
    }

    pub fn fork_from(&self, tab: &str, message: &str) {
        self.tell(ClientMessage::ThreadFork { tab_id: tab.to_owned(), message_id: Some(message.to_owned()), subagent_id: None });
    }
}

fn ending<'a>(s: &'a Comet, tab: &str, message: &str) -> Vec<&'a str> {
    let Some(thread) = s.threads.get(tab) else { return Vec::new() };
    if s.tab_can(tab, "live-rewind") && !in_first_turn(&thread.items, message) {
        return Vec::new();
    }
    let commands = thread.background.iter().map(|task| task.label.as_str());
    // The core refuses a rewind while a delegated subagent runs, so a rewind never ends one.
    commands.chain(thread.subagents.iter().map(|subagent| &subagent.meta).filter(|subagent| subagent.agent.is_none() && subagent.status == "running").map(|subagent| subagent.description.as_str())).collect()
}

fn in_first_turn(items: &[ThreadItem], message: &str) -> bool {
    items.iter().take_while(|item| !matches!(item, ThreadItem::Result { .. })).any(|item| item.id() == message)
}

fn restore_copy(native_restore: bool, agent_name: &str) -> (String, &'static str) {
    if native_restore {
        (format!("Restore files {agent_name} changed since"), "Changes from commands it ran stay.")
    } else {
        ("Restore files to before this message".to_owned(), "Reverts uncommitted changes in this folder to its Git checkpoint.")
    }
}

fn can_restore_files(s: &Comet, tab: &str) -> bool {
    if !s.tab_can(tab, "restore-files") {
        return false;
    }
    if s.tab_can(tab, "native-restore-files") {
        return true;
    }
    s.workspace.tab(tab).and_then(|t| s.projects.get(&t.project)).is_some_and(|p| p.space.is_some())
}

/// The question sits above the message box, so the thread shows what the rewind takes away.
pub fn dock(s: &Comet, tab: &str, k: &Kit) -> El {
    let ask = s.rewind.asking.as_ref().filter(|ask| ask.tab == tab);
    col().key("rewind-dock").w_full().animated_height_auto(ask.is_some(), crate::approvals::TRAVEL).children(ask.map(|ask| question(s, ask, k)))
}

fn question(s: &Comet, ask: &Ask, k: &Kit) -> El {
    let tab = ask.tab.as_str();
    let agent = s.agent_name(s.tab_agent(tab));
    let words = |words: String| text(words).font(theme::text(12.0).lh(18.0)).color(k.c.text_muted).wrap();
    let restore = can_restore_files(s, tab).then(|| {
        let (label, description) = restore_copy(s.tab_can(tab, "native-restore-files"), agent);
        Checkbox::new(ask.restore_files)
            .label(label)
            .description(description)
            .on_toggle(|s: &mut Comet| {
                if let Some(ask) = s.rewind.asking.as_mut() {
                    ask.restore_files = !ask.restore_files;
                }
            })
            .build(k)
    });
    let ending = ending(s, tab, &ask.message);
    let ending = (!ending.is_empty()).then(|| {
        let lines = ending.into_iter().map(|label| text(crate::format::one_line(label)).font(theme::text(12.0)).color(k.c.text_base).truncate().help_when_truncated(label.to_owned()));
        col().key("rewind-ending").w_full().gap(2.0).child(words("These stop too:".to_owned())).children(lines.collect::<Vec<_>>())
    });
    let buttons = row()
        .w_full()
        .gap(4.0)
        .justify_end()
        .child(theme::small_button("Cancel").variant(ButtonVariant::GhostMuted).on_press(|s: &mut Comet, tx: &mut Tx| {
            s.cancel_rewind(tx);
        }).build(k))
        .child(theme::small_button("Rewind").variant(ButtonVariant::Submit).on_press(|s: &mut Comet, tx: &mut Tx| s.confirm_rewind(tx)).build(k).key(CONFIRM));
    crate::keyboard::returning(col())
        .key(QUESTION)
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(10.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .role("group")
        .label(TITLE)
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(text(TITLE).font(theme::medium(13.0)).color(k.c.text_base))
                .child(words(format!("{agent} forgets this message and everything after it. The message goes back in the message box, so you can change it and send it again."))),
        )
        .children(ending)
        .children(restore)
        .child(buttons)
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::protocol::{CoreMessage, ImageAttachment, ProjectData};
    use crate::shell::Comet;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let tabs = serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix the login form", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] });
        s.receive(Event::Message(serde_json::from_value::<CoreMessage>(tabs).unwrap())).unwrap();
        let _ = s.sent();
        s
    }

    #[test]
    fn a_confirmed_rewind_asks_the_core_with_the_users_choice() {
        let mut s = comet();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        s.ask_rewind("t", "u2", "Now add a test", &[image]);
        assert!(s.sent().is_empty(), "nothing goes before the user confirms");
        s.rewind.asking.as_mut().unwrap().restore_files = true;
        s.confirm_rewind(&mut rune::Tx::default());
        assert!(s.rewind.asking.is_none());
        assert!(s.sent().iter().any(|m| m["type"] == "thread.rewind" && m["messageId"] == "u2" && m["restoreFiles"] == true));
        assert!(!s.drafts.has_content("t"), "the core may refuse");
    }

    #[test]
    fn the_message_comes_back_once_the_thread_rewound_to_it_after_what_was_typed_meanwhile() {
        let mut s = comet();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        for message in ["u1", "u2"] {
            s.ask_rewind("t", message, &format!("Message {message}"), std::slice::from_ref(&image));
            s.confirm_rewind(&mut rune::Tx::default());
        }
        s.drafts.edit("t").insert("typed meanwhile");
        let rewound = |tab: &str, message: &str| Event::Message(serde_json::from_value::<CoreMessage>(serde_json::json!({ "type": "thread.rewound", "tabId": tab, "messageId": message })).unwrap());
        s.receive(rewound("other", "u2")).unwrap();
        assert_eq!(s.drafts.text("t"), "typed meanwhile");
        s.receive(rewound("t", "u2")).unwrap();
        assert_eq!(s.drafts.text("t"), "typed meanwhile\n\nMessage u2");
        s.receive(rewound("t", "u1")).unwrap();
        assert_eq!(s.drafts.text("t"), "typed meanwhile\n\nMessage u2", "a refused one never comes back");
    }

    #[test]
    fn the_question_lists_the_background_commands_and_subagents_of_the_agent_s_own_the_rewind_ends() {
        let mut s = comet();
        assert!(super::ending(&s, "t", "u1").is_empty());
        let events = serde_json::json!([
            { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 1.0 }] },
            { "kind": "subagent", "subagent": { "id": "a1", "description": "Find every form", "status": "running", "startedAt": 1.0, "toolUses": 0, "items": [] } },
            { "kind": "subagent", "subagent": { "id": "delegated:1", "description": "Write tests", "agent": "codex", "status": "running", "startedAt": 2.0, "toolUses": 0, "items": [] } },
            { "kind": "subagent", "subagent": { "id": "a2", "description": "Read the docs", "status": "completed", "startedAt": 1.0, "toolUses": 0, "items": [] } },
        ]);
        for event in events.as_array().unwrap() {
            let message = serde_json::json!({ "type": "session.event", "tabId": "t", "event": event });
            s.receive(Event::Message(serde_json::from_value::<CoreMessage>(message).unwrap())).unwrap();
        }
        assert_eq!(super::ending(&s, "t", "u1"), ["npm run dev", "Find every form"]);
    }

    #[test]
    fn an_agent_that_rewinds_live_stops_nothing_unless_the_rewind_starts_the_thread_over() {
        let mut s = comet();
        let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["rewind", "live-rewind"], "models": [] }] });
        s.receive(Event::Message(serde_json::from_value::<CoreMessage>(agents).unwrap())).unwrap();
        let events = serde_json::json!([
            { "kind": "item", "item": { "type": "user", "id": "u1", "text": "Start the server" } },
            { "kind": "item", "item": { "type": "user", "id": "s1", "text": "On port 4000", "steered": true } },
            { "kind": "item", "item": { "type": "result", "id": "r1", "durationMs": 1.0, "isError": false } },
            { "kind": "item", "item": { "type": "user", "id": "u2", "text": "Now add a test" } },
            { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 1.0 }] },
        ]);
        for event in events.as_array().unwrap() {
            let message = serde_json::json!({ "type": "session.event", "tabId": "t", "event": event });
            s.receive(Event::Message(serde_json::from_value::<CoreMessage>(message).unwrap())).unwrap();
        }
        assert!(super::ending(&s, "t", "u2").is_empty());
        assert_eq!(super::ending(&s, "t", "u1"), ["npm run dev"]);
        assert_eq!(super::ending(&s, "t", "s1"), ["npm run dev"]);
    }

    #[test]
    fn a_fork_from_a_message_names_it() {
        let s = comet();
        s.fork_from("t", "u1");
        assert!(s.sent().iter().any(|m| m["type"] == "thread.fork" && m["messageId"] == "u1"));
    }

    #[test]
    fn restore_checkbox_wording_switches_on_native_restore_capability() {
        assert_eq!(
            super::restore_copy(true, "Claude Code"),
            ("Restore files Claude Code changed since".to_owned(), "Changes from commands it ran stay."),
        );
        for name in ["Antigravity", "Codex"] {
            assert_eq!(
                super::restore_copy(false, name),
                ("Restore files to before this message".to_owned(), "Reverts uncommitted changes in this folder to its Git checkpoint."),
            );
        }
    }

    #[test]
    fn file_restore_visibility_follows_capabilities_and_git_repo_state() {
        let mut s = comet();
        let set_features = |s: &mut Comet, features: &[&str]| {
            let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Agent", "state": "ready", "features": features, "models": [] }] });
            s.receive(Event::Message(serde_json::from_value::<CoreMessage>(agents).unwrap())).unwrap();
        };
        let space = serde_json::from_value::<ProjectData>(serde_json::json!({
            "part": "space",
            "value": { "name": "web", "root": "/code/web", "branch": "main", "changes": {} }
        }))
        .unwrap();

        set_features(&mut s, &["rewind", "restore-files", "native-restore-files"]);
        assert!(super::can_restore_files(&s, "t"));

        set_features(&mut s, &["rewind", "restore-files"]);
        assert!(!super::can_restore_files(&s, "t"));
        s.projects.read("/code/web".into(), space);
        assert!(super::can_restore_files(&s, "t"));

        set_features(&mut s, &["rewind"]);
        assert!(!super::can_restore_files(&s, "t"));
        assert!(!super::can_restore_files(&s, "missing"));
    }

    mod shown {
        use super::super::{CONFIRM, QUESTION};
        use crate::keyboard::COMPOSER;
        use crate::keyboard::tests::{click, get, message, press, sent, settle, window};
        use crate::shell::Comet;
        use rune::{Key, Runtime};
        use serde_json::{Value, json};

        const REWIND: &str = "Rewind to this message";

        fn history(ids: &[&str]) -> Value {
            let items: Vec<Value> = ids.iter().map(|id| if id.starts_with('u') { json!({ "type": "user", "id": id, "text": format!("Ask {id}") }) } else { json!({ "type": "text", "id": id, "text": format!("Reply {id}"), "done": true }) }).collect();
            json!({ "type": "session.history", "tabId": "t", "items": items })
        }

        fn rows(ids: &[&str]) -> Value {
            json!({ "type": "session.rows", "tabId": "t", "rows": ids.iter().map(|id| json!({ "type": "item", "id": id })).collect::<Vec<_>>() })
        }

        fn thread() -> Runtime<Comet> {
            let mut rt = window();
            let ids = ["u1", "a1", "u2", "a2"];
            get(&mut rt, message(history(&ids)));
            get(&mut rt, message(rows(&ids)));
            rt
        }

        fn rewind_at(rt: &Runtime<Comet>, message: &str) -> (f32, f32) {
            let within = format!("/rows/{message}/");
            let [x, y, w, h] = rt.elements().into_iter().find(|e| e.path.contains(&within) && e.label.as_deref() == Some(REWIND)).expect("the message offers Rewind").rect;
            (x + w / 2.0, y + h / 2.0)
        }

        fn cut(rt: &Runtime<Comet>) -> Option<&str> {
            rt.state.rewind.cut(&rt.state, "t")
        }

        fn ask(rt: &mut Runtime<Comet>) {
            let (x, y) = rewind_at(rt, "u2");
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            settle(rt);
        }

        #[test]
        fn the_thread_shows_the_cut_while_the_pointer_is_on_rewind() {
            let mut rt = thread();
            let (x, y) = rewind_at(&rt, "u2");
            rt.pointer_move(x, y);
            settle(&mut rt);
            assert_eq!(cut(&rt), Some("u2"));
            assert!(rt.find("cut").is_some());
            rt.pointer_move(5.0, 5.0);
            settle(&mut rt);
            assert_eq!(cut(&rt), None);
        }

        #[test]
        fn escape_and_cancel_leave_the_thread_as_it_was() {
            for leave in [|rt: &mut Runtime<Comet>| press(rt, Key::Escape), |rt: &mut Runtime<Comet>| {
                let cancel = rt.elements().into_iter().find(|e| e.path.contains(QUESTION) && e.label.as_deref() == Some("Cancel")).expect("Cancel shows").rect;
                rt.pointer_down(cancel[0] + 4.0, cancel[1] + 4.0);
                rt.pointer_up(cancel[0] + 4.0, cancel[1] + 4.0);
                settle(rt);
            }] {
                let mut rt = thread();
                ask(&mut rt);
                rt.pointer_move(5.0, 5.0);
                assert!(rt.find(QUESTION).is_some());
                assert_eq!((cut(&rt), rt.presented_focus_key()), (Some("u2"), Some(CONFIRM)));
                leave(&mut rt);
                assert!(rt.find(QUESTION).is_none());
                assert_eq!((cut(&rt), rt.presented_focus_key()), (None, Some(COMPOSER)));
                assert!(sent(&rt, "thread.rewind").is_empty());
            }
        }

        #[test]
        fn the_cut_stays_until_the_core_has_made_it_or_refuses() {
            for refused in [true, false] {
                let mut rt = thread();
                ask(&mut rt);
                rt.pointer_move(5.0, 5.0);
                click(&mut rt, CONFIRM);
                assert_eq!(sent(&rt, "thread.rewind").len(), 1);
                assert_eq!(cut(&rt), Some("u2"));
                if refused {
                    get(&mut rt, message(json!({ "type": "error", "message": "Another tab is working." })));
                    assert_eq!(cut(&rt), None);
                    continue;
                }
                get(&mut rt, message(json!({ "type": "thread.rewound", "tabId": "t", "messageId": "u2" })));
                assert_eq!((cut(&rt), rt.state.drafts.text("t")), (Some("u2"), "Ask u2"), "the core sends the shorter thread after");
                get(&mut rt, message(history(&["u1", "a1"])));
                assert_eq!(cut(&rt), None);
                assert!(rt.state.rewind.cutting.is_none());
            }
        }

        fn status(busy: bool) -> crate::core::Event {
            message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": busy } }))
        }

        #[test]
        fn a_turn_that_starts_ends_the_preview_and_the_question() {
            let mut rt = thread();
            let (x, y) = rewind_at(&rt, "u2");
            rt.pointer_move(x, y);
            settle(&mut rt);
            get(&mut rt, status(true));
            assert_eq!(cut(&rt), None);
            rt.pointer_move(5.0, 5.0);
            get(&mut rt, status(false));
            assert_eq!(cut(&rt), None, "nor does it come back");
            ask(&mut rt);
            rt.pointer_move(5.0, 5.0);
            get(&mut rt, status(true));
            assert!(rt.find(QUESTION).is_none());
            assert_eq!((cut(&rt), rt.presented_focus_key()), (None, Some(COMPOSER)));
        }

        #[test]
        fn a_preview_ends_when_its_message_leaves_the_screen() {
            let mut rt = thread();
            let (x, y) = rewind_at(&rt, "u2");
            rt.pointer_move(x, y);
            settle(&mut rt);
            crate::keyboard::tests::run(&mut rt, |s, _| s.edit(|w| w.active = Some("u".into())));
            rt.pointer_move(5.0, 5.0);
            crate::keyboard::tests::run(&mut rt, |s, _| s.edit(|w| w.active = Some("t".into())));
            assert_eq!(cut(&rt), None);
        }

        #[test]
        fn escape_in_the_message_box_cancels_the_question() {
            let mut rt = thread();
            ask(&mut rt);
            click(&mut rt, COMPOSER);
            press(&mut rt, Key::Escape);
            assert!(rt.find(QUESTION).is_none());
        }
    }
}
