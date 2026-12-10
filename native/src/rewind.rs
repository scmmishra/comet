//! Going back to one of the user's messages, after T3 Code. The pencil beside a message rewinds the
//! thread to before it and puts the message back in the composer, after the user confirms. The fork
//! beside it opens a copy of the thread, through that message's turn, in a new tab.

use crate::protocol::{ClientMessage, ImageAttachment, ThreadItem};
use crate::shell::Comet;
use rune::{El, col, row, text};
use rune_kit::{ButtonVariant, Checkbox, Dialog, Kit};

#[derive(Default)]
pub struct Rewind {
    /// The rewind waiting for the user to confirm it.
    asking: Option<Ask>,
    /// Rewinds the core was asked for, until it says one happened. It may refuse, and its error names no tab.
    asked: Vec<Ask>,
}

struct Ask {
    tab: String,
    message: String,
    text: String,
    images: Vec<ImageAttachment>,
    /// Whether to restore the files the agent's tools changed since the message. Off by default, since it changes files.
    restore_files: bool,
}

impl Comet {
    /// Asks before rewinding a tab's thread to before one of its messages.
    pub fn ask_rewind(&mut self, tab: &str, message: &str, text: &str, images: &[ImageAttachment]) {
        self.rewind.asking = Some(Ask { tab: tab.to_owned(), message: message.to_owned(), text: text.to_owned(), images: images.to_vec(), restore_files: false });
    }

    /// Rewinds as the user confirmed.
    fn confirm_rewind(&mut self) {
        let Some(ask) = self.rewind.asking.take() else { return };
        self.tell(ClientMessage::ThreadRewind { tab_id: ask.tab.clone(), message_id: ask.message.clone(), restore_files: ask.restore_files });
        self.rewind.asked.retain(|asked| asked.message != ask.message || asked.tab != ask.tab);
        self.rewind.asked.push(ask);
    }

    /// The thread went back to before a message, which the composer takes to change and send again. The asks the
    /// core refused before it go too.
    pub fn rewound(&mut self, tab: &str, message: &str) {
        for ask in self.rewind.asked.extract_if(.., |ask| ask.tab == tab) {
            if ask.message == message {
                self.drafts.put_after(tab, &ask.text, &ask.images);
            }
        }
    }

    /// Opens a copy of a tab's thread, through the turn one of its messages starts, in a new tab.
    pub fn fork_from(&self, tab: &str, message: &str) {
        self.tell(ClientMessage::ThreadFork { tab_id: tab.to_owned(), message_id: Some(message.to_owned()) });
    }
}

/// What a rewind to `message` ends in a tab: the commands the agent left running, then the subagents and delegated
/// tasks that run. They run in the agent's session, which the rewind closes. An agent with `live-rewind` keeps it,
/// unless the rewind goes into the thread's first turn and leaves nothing to keep.
fn ending<'a>(s: &'a Comet, tab: &str, message: &str) -> Vec<&'a str> {
    let Some(thread) = s.threads.get(tab) else { return Vec::new() };
    if s.tab_can(tab, "live-rewind") && !in_first_turn(&thread.items, message) {
        return Vec::new();
    }
    let commands = thread.background.iter().map(|task| task.label.as_str());
    commands.chain(thread.subagents.iter().filter(|subagent| subagent.status == "running").map(|subagent| subagent.description.as_str())).collect()
}

/// Whether a message comes before the thread's first result, so it is in the first turn.
fn in_first_turn(items: &[ThreadItem], message: &str) -> bool {
    items.iter().take_while(|item| !matches!(item, ThreadItem::Result { .. })).any(|item| item.id() == message)
}

/// Copy shown next to the file-restore checkbox based on whether the tab's agent restores files natively.
fn restore_copy(native_restore: bool, agent_name: &str) -> (String, &'static str) {
    if native_restore {
        (format!("Restore files {agent_name} changed since"), "Changes from commands it ran stay.")
    } else {
        ("Restore files to before this message".to_owned(), "Reverts uncommitted changes in this folder to its Git checkpoint.")
    }
}

/// Whether `tab` can restore files on rewind: requires `restore-files`, plus either
/// `native-restore-files` or an active Git checkout (`project.space` loaded).
fn can_restore_files(s: &Comet, tab: &str) -> bool {
    if !s.tab_can(tab, "restore-files") {
        return false;
    }
    if s.tab_can(tab, "native-restore-files") {
        return true;
    }
    s.workspace.tab(tab).and_then(|t| s.projects.get(&t.project)).is_some_and(|p| p.space.is_some())
}

/// The confirmation, for the tab it was asked in.
pub fn dialog(s: &Comet, tab: &str, k: &Kit, layer: &mut Vec<El>) {
    let Some(ask) = s.rewind.asking.as_ref().filter(|ask| ask.tab == tab) else { return };
    let agent = s.agent_name(s.tab_agent(tab));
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
        let lines = ending.into_iter().map(|label| text(crate::format::one_line(label)).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().help_when_truncated(label.to_owned()));
        col().key("rewind-ending").w_full().gap(4.0).child(text("These stop too:").font(crate::theme::text(13.0)).color(k.c.text_muted)).children(lines.collect::<Vec<_>>())
    });
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        .child(crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.rewind.asking = None).build(k))
        .child(crate::theme::button("Rewind").variant(ButtonVariant::Submit).on_press(|s: &mut Comet| s.confirm_rewind()).build(k));
    Dialog::new("rewind-thread", "Rewind to this message?")
        .description(format!("{agent} forgets this message and everything after it. The message goes back in the message box, so you can change it and send it again."))
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.rewind.asking = None)
        .child(col().w_full().gap(16.0).px(16.0).pb(16.0).children(ending).children(restore).child(footer))
        .build(k, layer);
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
        s.confirm_rewind();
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
            s.confirm_rewind();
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
    fn the_dialog_lists_the_background_commands_and_running_subagents_the_rewind_ends() {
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
        assert_eq!(super::ending(&s, "t", "u1"), ["npm run dev", "Find every form", "Write tests"]);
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
        // A rewind into the first turn starts a new session, so what runs stops.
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

        // Native restore shows even outside Git (project.space == None).
        set_features(&mut s, &["rewind", "restore-files", "native-restore-files"]);
        assert!(super::can_restore_files(&s, "t"));

        // Non-native (Git-checkpoint) restore stays hidden outside Git, then shows once Space arrives.
        set_features(&mut s, &["rewind", "restore-files"]);
        assert!(!super::can_restore_files(&s, "t"));
        s.projects.read("/code/web".into(), space);
        assert!(super::can_restore_files(&s, "t"));

        // Missing `restore-files` hides the option even inside Git.
        set_features(&mut s, &["rewind"]);
        assert!(!super::can_restore_files(&s, "t"));
        assert!(!super::can_restore_files(&s, "missing"));
    }
}
