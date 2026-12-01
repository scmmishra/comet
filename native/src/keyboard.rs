//! Where the keyboard goes. The composer is its home. Settings take it while they show, and a
//! terminal takes it when the user opens it or shows it. When what holds it goes, it returns to the terminal it was
//! in if that still shows, else to the composer. What an agent or a plugin opens never takes it.

use crate::protocol::ClientMessage;
use crate::shell::Comet;
use crate::terminal_view;
use crate::workspace::Workspace;
use rune::{El, Tx};

/// The composer's field.
pub const COMPOSER: &str = "composer-input";
/// Settings, which hear Escape while something in them has the keyboard.
pub const SETTINGS: &str = "settings";

/// Where the keyboard was, as of the last poll.
#[derive(Default)]
pub struct Keyboard {
    /// The tab in front, and whether its thread had started.
    at: Option<(String, bool)>,
    /// Whether Settings showed.
    settings: bool,
    /// The terminal that had it, kept while the palette or Settings have it.
    terminal: Option<String>,
    /// The terminal the user just opened or showed, which takes it.
    wanted: Option<String>,
    /// The tab whose pane the user types in: its terminal, or a plugin's text field.
    types_in: Option<String>,
    /// The user asked a plugin for something, such as a panel, and has typed nothing in a terminal since.
    asked: bool,
}

impl Comet {
    /// What the keyboard returns to: the terminal it was in if that still shows, else the composer.
    pub fn keyboard_home(&self) -> String {
        match &self.keyboard.terminal {
            Some(id) if self.workspace.pane_shows(id) => terminal_view::key(id),
            _ => COMPOSER.to_owned(),
        }
    }
}

impl Comet {
    /// Gives a terminal the keyboard, as the user opens it or shows it. It is asked for now, for the keys of this
    /// frame, and kept for `poll`, which would give it to another.
    pub fn type_in_terminal(&mut self, id: &str, tx: &mut Tx) {
        self.keyboard.wanted = Some(id.to_owned());
        tx.focus(terminal_view::key(id), false);
    }

    /// Notes that the user asked a plugin for something. A panel it opens then may come over the terminal.
    pub fn ask_plugin(&mut self, message: ClientMessage) {
        self.keyboard.asked = true;
        self.tell(message);
    }

    /// The user typed in a terminal, so what a plugin opens from here on is not what they asked for.
    pub fn typed_in_terminal(&mut self) {
        self.keyboard.asked = false;
    }

    /// Opens a plugin's panel: over anything when the user asked for it, else as a plugin asks.
    pub fn edit_for_plugin(&mut self, tab: &str, change: impl FnOnce(&mut Workspace)) {
        if std::mem::take(&mut self.keyboard.asked) { self.edit(change) } else { self.edit_unasked(tab, change) }
    }

    /// Changes the tabs as an agent or a plugin asks. A pane the user types in stays on what they type in, and what
    /// opened waits behind it.
    pub fn edit_unasked(&mut self, tab: &str, change: impl FnOnce(&mut Workspace)) {
        let front = self.workspace.tab(tab).filter(|t| self.keyboard.types_in.as_ref() == Some(&t.id)).map(|t| t.panel_active.clone());
        self.edit(|w| {
            change(w);
            if let Some(front) = front {
                w.show_panel_tab(tab, front);
            }
        });
    }
}

/// Gives the composer the keyboard when `el` leaves with it. Rune would give it to a neighbour, such as Send,
/// which the next Space presses. `poll` runs after the frame's keys, so it would be late for one of them.
pub fn returning(el: El) -> El {
    el.focus_return(COMPOSER)
}

/// Moves the keyboard when Settings open or close, when a tab comes to the front, when the first message
/// moves the composer, when the user opens or shows a terminal, and when the terminal that had it goes.
pub fn poll(s: &mut Comet, tx: &mut Tx) {
    // The palette keeps the keyboard while it shows.
    if s.palette.is_open() {
        return;
    }
    let open = s.workspace.settings_page.is_some();
    let had = std::mem::replace(&mut s.keyboard.settings, open);
    if open {
        if !had {
            tx.focus(SETTINGS, false);
        }
        return;
    }
    let home = s.keyboard_home();
    let wanted = s.keyboard.wanted.take();
    // The terminal that had it closed, or the pane shows something else.
    let last = std::mem::replace(&mut s.keyboard.terminal, tx.focused().and_then(terminal_view::id).map(str::to_owned));
    let lost = last.is_some() && home == COMPOSER;
    if lost {
        s.keyboard.terminal = None;
    }
    let Some(tab) = s.workspace.active.clone() else { return };
    let started = s.threads.shown(&tab);
    let before = s.keyboard.at.replace((tab.clone(), started));
    let stayed = before.as_ref().is_some_and(|(was, _)| *was == tab);
    let in_field = tx.focus_within("panel") && s.types_in_plugin();
    s.keyboard.types_in = (in_field || s.keyboard.terminal.is_some()).then_some(tab);
    if let Some(id) = wanted {
        tx.focus(terminal_view::key(&id), false);
    } else if !stayed {
        tx.focus(COMPOSER, false);
    } else if had || lost {
        tx.focus(home, false);
    } else if before.is_some_and(|(_, was)| was != started) && !tx.focus_within("panel") {
        // The user may type in the pane as the thread starts.
        tx.focus(COMPOSER, false);
    }
}

#[cfg(test)]
pub mod tests {
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo};
    use crate::shell::Comet;
    use crate::terminal_view;
    use rune::{Key, KeyEvent, Mods, Runtime};
    use serde_json::json;

    /// Something the user does, and what it is called.
    type Act = (&'static str, fn(&mut Runtime<Comet>));

    /// A window with tab `t`, whose thread has started, and tab `u`, drawn and wired as `main` wires it.
    pub fn window() -> Runtime<Comet> {
        let mut s = Comet::default();
        s.receive(Event::Ready).unwrap();
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![TabInfo::test("t", "/code/x"), TabInfo::test("u", "/code/y")], active: Some("t".into()) })).unwrap();
        s.receive(message(json!({ "type": "session.history", "tabId": "t", "items": [{ "type": "user", "id": "u", "text": "Fix it" }, { "type": "text", "id": "a", "text": "A reply to select.", "done": true }] }))).unwrap();
        let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(crate::shell::poll);
        settle(&mut rt);
        let _ = rt.state.sent();
        rt
    }

    pub fn message(value: serde_json::Value) -> Event {
        Event::Message(serde_json::from_value::<CoreMessage>(value).unwrap())
    }

    /// Runs frames until what moves has come to rest.
    pub fn settle(rt: &mut Runtime<Comet>) {
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    }

    pub fn get(rt: &mut Runtime<Comet>, event: Event) {
        rt.update(|s, tx| s.receive_in(event, tx));
        settle(rt);
    }

    pub fn press(rt: &mut Runtime<Comet>, key: Key) {
        rt.key(KeyEvent { key, mods: Mods::default() });
        settle(rt);
    }

    pub fn type_words(rt: &mut Runtime<Comet>, words: &str) {
        for letter in words.chars() {
            press(rt, Key::Text(letter.to_string()));
        }
    }

    pub fn click(rt: &mut Runtime<Comet>, at: &str) {
        let (x, y) = rt.find(at).unwrap_or_else(|| panic!("{at} shows"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    /// Runs a command as its menu item and its shortcut do.
    pub fn run(rt: &mut Runtime<Comet>, command: fn(&mut Comet, &mut rune::Tx)) {
        rt.update(command);
        settle(rt);
    }

    pub fn sent(rt: &Runtime<Comet>, kind: &str) -> Vec<serde_json::Value> {
        rt.state.sent().into_iter().filter(|m| m["type"] == kind).collect()
    }

    /// The message in `tab`'s composer, as `words` typed now leave it. Nothing may go out, Space included.
    fn typed_into_the_composer(rt: &mut Runtime<Comet>, why: &str) {
        let tab = rt.state.workspace.active.clone().unwrap();
        let before = rt.state.drafts.text(&tab).to_owned();
        let _ = rt.state.sent();
        assert_eq!(rt.presented_focus_key(), Some("composer-input"), "{why}");
        type_words(rt, " hi you ");
        assert_eq!(rt.state.drafts.text(&tab), format!("{before} hi you "), "{why}");
        assert!(sent(rt, "session.send").is_empty(), "{why}");
    }

    #[test]
    fn the_composer_has_the_keyboard_after_settings_however_they_open_and_close() {
        let opens: [Act; 5] = [
            ("the shortcut", |rt| run(rt, crate::shell::commands::settings)),
            ("an install link", |rt| {
                rt.update(|s, tx| crate::shell::open_url(s, "comet://plugin/install?source=github%3Aa%2Fb", tx));
                settle(rt);
            }),
            ("the model picker", |rt| {
                rt.update(|s, _| s.toggle_picker());
                settle(rt);
                click(rt, "agent-settings");
            }),
            ("the palette", |rt| {
                run(rt, crate::shell::commands::palette);
                type_words(rt, "open settings");
                press(rt, Key::Enter);
                press(rt, Key::Enter);
            }),
            ("the composer's focus lost", |rt| {
                click(rt, "session-header");
                run(rt, crate::shell::commands::settings);
            }),
        ];
        let closes: [Act; 5] = [
            ("Escape", |rt| press(rt, Key::Escape)),
            ("⌘W", |rt| run(rt, crate::shell::commands::close_tab)),
            ("Back", |rt| click(rt, "settings-back")),
            ("its tab", |rt| click(rt, "tab-t")),
            ("another tab", |rt| click(rt, "tab-u")),
        ];
        for (open, opening) in opens {
            for (close, closing) in closes {
                let mut rt = window();
                type_words(&mut rt, "z");
                opening(&mut rt);
                assert!(rt.state.workspace.settings_page.is_some(), "{open} opens Settings");
                assert_eq!(rt.presented_focus_key(), Some("settings"), "{open} gives them the keyboard");
                closing(&mut rt);
                assert!(rt.state.workspace.settings_page.is_none(), "{close} closes Settings");
                typed_into_the_composer(&mut rt, &format!("{open}, then {close}"));
            }
        }
    }

    #[test]
    fn a_key_in_the_frame_that_closes_settings_or_the_pane_lands_in_the_composer() {
        let mut rt = window();
        type_words(&mut rt, "z");
        let _ = rt.state.sent();
        let space = || KeyEvent { key: Key::Text(" ".into()), mods: Mods::default() };
        run(&mut rt, crate::shell::commands::settings);
        rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
        rt.key(space());
        settle(&mut rt);
        rt.update(crate::shell::commands::new_terminal);
        settle(&mut rt);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        click(&mut rt, &format!("terminal-{id}"));
        rt.update(crate::shell::commands::toggle_panel);
        rt.key(space());
        settle(&mut rt);
        assert!(sent(&rt, "session.send").is_empty());
        assert_eq!(rt.state.drafts.text("t"), "z  ");
    }

    #[test]
    fn the_composer_has_the_keyboard_after_the_pane_that_held_it_closes() {
        let closes: [Act; 3] = [
            ("⌘\\", |rt| run(rt, crate::shell::commands::toggle_panel)),
            ("the toggle", |rt| click(rt, "panel-toggle")),
            ("the palette", |rt| {
                run(rt, crate::shell::commands::palette);
                type_words(rt, "hide panel");
                press(rt, Key::Enter);
            }),
        ];
        for (close, closing) in closes {
            let mut rt = window();
            type_words(&mut rt, "z");
            rt.update(crate::shell::commands::new_terminal);
            settle(&mut rt);
            let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
            click(&mut rt, &format!("terminal-{id}"));
            assert_eq!(rt.presented_focus_key(), Some(format!("terminal-{id}").as_str()));
            closing(&mut rt);
            assert_eq!(rt.state.workspace.tabs[0].panel_open, Some(false), "{close} closes the pane");
            typed_into_the_composer(&mut rt, close);
        }
    }

    #[test]
    fn the_terminal_that_had_the_keyboard_has_it_again_after_settings() {
        let mut rt = window();
        rt.update(crate::shell::commands::new_terminal);
        settle(&mut rt);
        let key = format!("terminal-{}", rt.state.workspace.tabs[0].terminals[0].id);
        for through_the_palette in [false, true] {
            click(&mut rt, &key);
            if through_the_palette {
                run(&mut rt, crate::shell::commands::palette);
                type_words(&mut rt, "open settings");
                press(&mut rt, Key::Enter);
                press(&mut rt, Key::Enter);
            } else {
                run(&mut rt, crate::shell::commands::settings);
            }
            press(&mut rt, Key::Escape);
            assert_eq!(rt.presented_focus_key(), Some(key.as_str()));
        }
    }

    #[test]
    fn a_thread_that_starts_leaves_the_keyboard_in_the_terminal() {
        let mut rt = window();
        click(&mut rt, "tab-u");
        rt.update(crate::shell::commands::new_terminal);
        settle(&mut rt);
        let key = format!("terminal-{}", rt.state.workspace.tabs[1].terminals[0].id);
        click(&mut rt, &key);
        get(&mut rt, message(json!({ "type": "session.history", "tabId": "u", "items": [{ "type": "user", "id": "u", "text": "Fix it" }] })));
        assert_eq!(rt.presented_focus_key(), Some(key.as_str()));
    }

    #[test]
    fn the_composer_takes_the_keyboard_when_it_appears_and_the_palette_keeps_it_until_it_closes() {
        let mut rt = window();
        click(&mut rt, "session-header");
        assert_eq!(rt.presented_focus_key(), None, "the composer does not take it again");
        run(&mut rt, crate::shell::commands::palette);
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        assert_eq!(rt.presented_focus_key(), Some("palette-input"));
        press(&mut rt, Key::Escape);
        typed_into_the_composer(&mut rt, "the palette closed on another tab");
        let item = json!({ "type": "session.event", "tabId": "u", "event": { "kind": "item", "item": { "type": "user", "id": "u", "text": "hi" } } });
        get(&mut rt, message(item));
        typed_into_the_composer(&mut rt, "the first message moves it to the bottom of the thread");
    }

    /// The terminals of the tab in front, by the keys of their elements.
    fn terminals(rt: &Runtime<Comet>) -> Vec<String> {
        rt.state.workspace.active_tab().unwrap().terminals.iter().map(|t| terminal_view::key(&t.id)).collect()
    }

    fn typed_into_the_terminal(rt: &mut Runtime<Comet>, key: &str, why: &str) {
        assert_eq!(rt.presented_focus_key(), Some(key), "{why}");
        assert!(!rt.elements().iter().any(|e| e.focus_visible), "{why} draws no ring");
        let draft = rt.state.drafts.text("t").to_owned();
        let _ = rt.state.sent();
        type_words(rt, "l");
        assert_eq!(sent(rt, "terminal.input").len(), 1, "{why}");
        assert_eq!(rt.state.drafts.text("t"), draft, "{why}");
    }

    #[test]
    fn a_terminal_the_user_opens_or_shows_takes_the_keyboard() {
        let opens: [Act; 6] = [
            ("the shortcut", |rt| run(rt, crate::shell::commands::new_terminal)),
            ("the palette", |rt| {
                run(rt, crate::shell::commands::palette);
                type_words(rt, "new terminal");
                press(rt, Key::Enter);
            }),
            ("the plus button", |rt| click(rt, "new-terminal")),
            ("the menu", |rt| {
                click(rt, "new-menu-trigger");
                press(rt, Key::Down);
                press(rt, Key::Enter);
            }),
            ("the menu, with the pointer", |rt| {
                click(rt, "new-menu-trigger");
                click(rt, "new-menu-item0");
            }),
            ("the shortcut over Settings", |rt| {
                run(rt, crate::shell::commands::settings);
                run(rt, crate::shell::commands::new_terminal);
            }),
        ];
        for (open, opening) in opens {
            let mut rt = window();
            run(&mut rt, crate::shell::commands::toggle_panel);
            for count in 1..=2 {
                opening(&mut rt);
                let keys = terminals(&rt);
                assert_eq!(keys.len(), count, "{open}");
                typed_into_the_terminal(&mut rt, &keys[count - 1], open);
            }
            for key in terminals(&rt) {
                for from in ["composer-input", "panel-review"] {
                    click(&mut rt, from);
                    click(&mut rt, &key.replace("terminal-", "panel-"));
                    typed_into_the_terminal(&mut rt, &key, "its tab");
                }
            }
        }
    }

    #[test]
    fn a_key_in_the_frame_that_opens_a_terminal_lands_in_it() {
        let mut rt = window();
        rt.update(crate::shell::commands::new_terminal);
        rt.key(KeyEvent { key: Key::Text("l".into()), mods: Mods::default() });
        settle(&mut rt);
        assert_eq!(sent(&rt, "terminal.input").len(), 1);
        assert_eq!(rt.state.drafts.text("t"), "");
    }

    #[test]
    fn the_composer_has_the_keyboard_after_the_terminal_that_held_it_closes() {
        let mut rt = window();
        for count in 1..=2 {
            run(&mut rt, crate::shell::commands::new_terminal);
            assert_eq!(terminals(&rt).len(), count);
        }
        let closes: Vec<String> = terminals(&rt).iter().map(|key| key.replace("terminal-", "close-")).collect();
        click(&mut rt, &closes[1]);
        assert_eq!(terminals(&rt).len(), 1);
        typed_into_the_composer(&mut rt, "the terminal that had it, or one behind it, closed");
        click(&mut rt, &closes[0]);
        typed_into_the_composer(&mut rt, "the last one closed");
        run(&mut rt, crate::shell::commands::new_terminal);
        rt.update(|s, _| s.edit(|w| {
                let id = w.tabs[0].terminals[0].id.clone();
                w.close_terminal("t", &id);
            }));
        settle(&mut rt);
        typed_into_the_composer(&mut rt, "it closed by itself");
    }

    #[test]
    fn the_pane_leaves_the_keyboard_in_the_composer() {
        let acts: [Act; 7] = [
            ("⌘\\ opens it", |rt| run(rt, crate::shell::commands::toggle_panel)),
            ("⌘\\ closes it", |rt| run(rt, crate::shell::commands::toggle_panel)),
            ("the toggle opens it", |rt| click(rt, "panel-toggle")),
            ("the toggle closes it", |rt| click(rt, "panel-toggle")),
            ("a file opens", |rt| {
                rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
                settle(rt);
            }),
            ("Review shows", |rt| click(rt, "panel-review")),
            ("a file's tab closes", |rt| {
                let close = format!("close-{}", rt.state.workspace.tabs[0].files[0].id);
                click(rt, &close);
            }),
        ];
        let mut rt = window();
        for (act, doing) in acts {
            doing(&mut rt);
            typed_into_the_composer(&mut rt, act);
        }
    }

    #[test]
    fn what_an_agent_or_a_plugin_opens_leaves_the_keyboard_where_the_user_types() {
        let file = json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" });
        let review = json!({ "type": "review.show", "tabId": "t", "scope": "git", "path": null });
        let panel = json!({ "type": "panel.show", "tabId": "t", "id": "p" });
        for opened in [file, review, panel] {
            let mut rt = window();
            get(&mut rt, message(opened.clone()));
            typed_into_the_composer(&mut rt, "the composer");
            run(&mut rt, crate::shell::commands::new_terminal);
            let key = terminals(&rt).remove(0);
            get(&mut rt, message(opened.clone()));
            typed_into_the_terminal(&mut rt, &key, "the terminal");
            click(&mut rt, "composer-input");
            get(&mut rt, message(opened));
            assert!(rt.find(&key).is_none(), "it comes to the front once the user types elsewhere");
        }
    }

    #[test]
    fn a_panel_the_user_asks_for_comes_over_the_terminal_until_they_type_there_again() {
        let panel = || message(json!({ "type": "panel.show", "tabId": "t", "id": "p" }));
        for typed in [false, true] {
            let mut rt = window();
            run(&mut rt, crate::shell::commands::new_terminal);
            let key = terminals(&rt).remove(0);
            rt.update(|s, _| s.ask_plugin(crate::protocol::ClientMessage::PanelOpen { tab_id: "t".into(), panel: "p".into() }));
            if typed {
                type_words(&mut rt, "l");
            }
            get(&mut rt, panel());
            assert_eq!(rt.find(&key).is_some(), typed);
        }
    }
}
