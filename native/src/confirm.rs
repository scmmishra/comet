use crate::shell::Comet;
use crate::theme::{small_button, text as font};
use rune::{El, row, text};
use rune_kit::{ButtonVariant, Kit};

impl Comet {
    pub fn ask(&mut self, about: &str) {
        self.asking = Some(about.to_owned());
    }

    pub fn asks(&self, about: &str) -> bool {
        self.asking.as_deref() == Some(about)
    }
}

/// Takes the place of the button that asked. `about` is what that button gave `Comet::ask`.
pub fn question(about: &str, words: String, yes: &str, act: impl Fn(&mut Comet) + 'static, k: &Kit) -> El {
    let confirm = small_button(yes).variant(ButtonVariant::Danger).on_press(move |s: &mut Comet| {
        s.asking = None;
        act(s);
    });
    let cancel = small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.asking = None);
    let gone = about.to_owned();
    row()
        .key(format!("ask-{about}"))
        .role("alertdialog")
        .label(words.clone())
        .gap(4.0)
        .items_center()
        .modal(true, |s: &mut Comet| s.asking = None)
        // Without this, a question whose row went away would come back with the row.
        .on_unmount(move |s: &mut Comet, _| {
            s.asking.take_if(|about| *about == gone);
        })
        .child(text(words).font(font(12.0)).color(k.c.text_muted).wrap().shrink().min_w(0.0).pr(4.0))
        .child(confirm.build(k))
        .child(cancel.build(k))
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::keyboard::tests::{get, message, press, settle, window};
    use crate::protocol::{CoreMessage, CoreStatus};
    use crate::shell::Comet;
    use rune::{ElementInfo, Key, Runtime};
    use serde_json::{Value, json};

    fn control(rt: &Runtime<Comet>, name: &str) -> Option<ElementInfo> {
        rt.elements().into_iter().rev().find(|e| !e.exiting && !e.inert && ["button", "menuitem"].contains(&e.role) && (e.label.as_deref() == Some(name) || e.text.as_deref() == Some(name)))
    }

    fn click(rt: &mut Runtime<Comet>, name: &str) {
        let [x, y, w, h] = control(rt, name).unwrap_or_else(|| panic!("{name} shows")).rect;
        rt.pointer_move(x + w / 2.0, y + h / 2.0);
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(rt);
    }

    fn shows(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| !e.exiting && e.text.as_deref() == Some(words))
    }

    fn settings(page: &str, core: Vec<Value>) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.open_settings(page));
        settle(&mut rt);
        for value in core {
            get(&mut rt, message(value));
        }
        rt
    }

    fn plugins() -> Runtime<Comet> {
        settings("plugins", vec![json!({ "type": "plugins", "plugins": [{ "name": "reviews", "kind": "installed", "source": "github:a/reviews", "title": "PR Reviews", "everywhere": true, "projects": [], "settings": [], "values": {}, "missing": [] }] })])
    }

    fn skills() -> Runtime<Comet> {
        let skill = |name: &str| json!({ "name": name, "description": "", "source": "emil/skills", "path": format!("/s/{name}"), "agents": [] });
        settings("skills", vec![json!({ "type": "skills", "skills": [skill("animate"), skill("gestures")] })])
    }

    fn servers() -> Runtime<Comet> {
        settings("mcp", vec![json!({ "type": "mcp.servers", "servers": [{ "name": "linear", "form": { "kind": "url", "url": "https://x", "headers": "" }, "target": "https://x", "enabled": true, "status": "disabled", "signedIn": false, "signingIn": false }] })])
    }

    fn devices() -> Runtime<Comet> {
        settings("devices", vec![json!({ "type": "devices.state", "state": { "enabled": false, "stayAwakePluggedIn": false, "listening": false, "port": 1, "addresses": [], "tailscale": { "available": false, "ips": [] }, "devices": [{ "id": "d1", "name": "iPad", "addedAt": 1.0, "connected": false }] } })])
    }

    fn core(active_turns: u32, draining: bool) -> Runtime<Comet> {
        let mut rt = settings("core", vec![]);
        let status = CoreStatus { pid: 1, version: "1".into(), started_at: 0.0, active_turns, clients: 1, draining, update: None };
        get(&mut rt, Event::Message(CoreMessage::CoreStatus(status)));
        rt
    }

    fn commands(row: &str, item: &str) -> Runtime<Comet> {
        let command = |id: &str, name: &str, group: Option<&str>| json!({ "id": id, "terminal": format!("command-{id}"), "name": name, "command": "run", "group": group, "run": { "state": "idle" } });
        let mut rt = window();
        get(&mut rt, message(json!({ "type": "project", "project": "/code/x", "part": "commands", "value": [command("c1", "web", None), command("c2", "api", Some("Dev")), command("c3", "jobs", Some("Dev"))] })));
        if rt.find(row).is_none() {
            crate::keyboard::tests::click(&mut rt, "space-chip");
        }
        let (x, y) = rt.find(row).unwrap_or_else(|| panic!("{row} shows"));
        rt.secondary_down(x, y);
        rt.secondary_up(x, y);
        settle(&mut rt);
        if item == "Edit…" {
            click(&mut rt, item);
        }
        rt
    }

    struct Case {
        open: fn() -> Runtime<Comet>,
        button: &'static str,
        question: &'static str,
        yes: &'static str,
        sends: Value,
    }

    fn cases() -> Vec<Case> {
        let case = |open, button, question, yes, sends| Case { open, button, question, yes, sends };
        let delete = |ids: &[&str]| json!({ "type": "commands.remove", "project": "/code/x", "ids": ids });
        vec![
            case(plugins, "Remove", "Remove PR Reviews?", "Remove", json!({ "type": "plugin.remove", "name": "reviews", "reqId": "r-1" })),
            case(skills, "Remove animate", "Remove animate?", "Remove", json!({ "type": "skill.remove", "names": ["animate"] })),
            case(skills, "Remove all", "Remove 2 skills from emil/skills?", "Remove", json!({ "type": "skill.remove", "names": ["animate", "gestures"] })),
            case(servers, "Remove linear", "Remove linear?", "Remove", json!({ "type": "mcp.server.remove", "name": "linear" })),
            case(devices, "Remove iPad", "Remove iPad?", "Remove", json!({ "type": "devices.remove", "id": "d1" })),
            case(|| core(2, false), "Stop now", "Stop the core and end 2 running turns?", "Stop now", json!({ "type": "core.stop" })),
            case(|| core(1, true), "Stop now", "Stop the core and end 1 running turn?", "Stop now", json!({ "type": "core.stop" })),
            case(|| commands("command-c1", "Delete"), "Delete", "Delete web?", "Delete", delete(&["c1"])),
            case(|| commands("group-Dev", "Delete"), "Delete", "Delete Dev and its 2 commands?", "Delete", delete(&["c2", "c3"])),
            case(|| commands("command-c1", "Edit…"), "Delete", "Delete web?", "Delete", delete(&["c1"])),
            case(|| commands("group-Dev", "Edit…"), "Delete group", "Delete Dev and its 2 commands?", "Delete", delete(&["c2", "c3"])),
        ]
    }

    fn asked(case: &Case) -> Runtime<Comet> {
        let mut rt = (case.open)();
        let _ = rt.state.sent();
        click(&mut rt, case.button);
        assert_eq!(rt.state.sent(), Vec::<Value>::new(), "{}: the first click only asks", case.question);
        assert!(shows(&rt, case.question), "{} shows", case.question);
        rt
    }

    #[test]
    fn a_button_that_removes_or_stops_asks_first_and_acts_once_confirmed() {
        for case in cases() {
            let mut rt = asked(&case);
            click(&mut rt, case.yes);
            let mut sent = rt.state.sent();
            if let Some(stop) = sent.first_mut().filter(|m| m["type"] == "core.stop") {
                stop.as_object_mut().unwrap().retain(|key, _| key == "type");
            }
            assert_eq!(sent, [case.sends], "{}", case.question);
            assert!(!shows(&rt, case.question), "{} goes once answered", case.question);
        }
    }

    #[test]
    fn cancel_escape_and_a_click_outside_take_the_question_back_and_enter_does_not_confirm() {
        type Act = (&'static str, fn(&mut Runtime<Comet>));
        let ways: [Act; 3] = [
            ("Cancel", |rt| click(rt, "Cancel")),
            ("Escape", |rt| press(rt, Key::Escape)),
            ("a click outside", |rt| {
                rt.pointer_down(500.0, 60.0);
                rt.pointer_up(500.0, 60.0);
                settle(rt);
            }),
        ];
        for case in cases() {
            for (way, cancel) in ways {
                let mut rt = asked(&case);
                let behind = |rt: &Runtime<Comet>| (rt.state.workspace.settings_page.clone(), ["Edit command", "Edit group"].map(|title| shows(rt, title)));
                let before = behind(&rt);
                press(&mut rt, Key::Enter);
                assert_eq!(rt.state.sent(), Vec::<Value>::new(), "{}: Enter", case.question);
                assert!(shows(&rt, case.question), "{}: Enter", case.question);
                cancel(&mut rt);
                assert_eq!(rt.state.sent(), Vec::<Value>::new(), "{}: {way}", case.question);
                assert!(!shows(&rt, case.question), "{}: {way}", case.question);
                assert_eq!(behind(&rt), before, "{}: {way} closes nothing else", case.question);
            }
        }
    }

    #[test]
    fn stopping_a_core_with_nothing_running_does_not_ask() {
        for (draining, button) in [(false, "Stop Core"), (true, "Stop now")] {
            let mut rt = core(0, draining);
            let _ = rt.state.sent();
            click(&mut rt, button);
            assert_eq!(crate::keyboard::tests::sent(&rt, "core.stop").len(), 1);
        }
    }

    #[test]
    fn a_question_whose_thing_goes_away_does_not_come_back_with_it() {
        let mut rt = servers();
        let linear = json!({ "type": "mcp.servers", "servers": [{ "name": "linear", "form": { "kind": "url", "url": "https://x", "headers": "" }, "target": "https://x", "enabled": true, "status": "disabled", "signedIn": false, "signingIn": false }] });
        click(&mut rt, "Remove linear");
        assert!(shows(&rt, "Remove linear?"));
        get(&mut rt, message(json!({ "type": "mcp.servers", "servers": [] })));
        get(&mut rt, message(linear));
        assert!(!shows(&rt, "Remove linear?"));
    }
}
