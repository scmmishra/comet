//! Where the keyboard goes. The composer is its home. Settings take it while they show. When what holds it
//! goes, it returns to the terminal it was in if that still shows, else to the composer.

use crate::shell::Comet;
use crate::terminal_view;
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

/// Gives the composer the keyboard when `el` leaves with it. Rune would give it to a neighbour, such as Send,
/// which the next Space presses. `poll` runs after the frame's keys, so it would be late for one of them.
pub fn returning(el: El) -> El {
    el.focus_return(COMPOSER)
}

/// Moves the keyboard when Settings open or close, when a tab comes to the front, when the first message
/// moves the composer, and when the terminal that had it goes.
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
    if !stayed {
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
        rt.update(|s, _| s.new_terminal());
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
            rt.update(|s, _| s.new_terminal());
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
        rt.update(|s, _| s.new_terminal());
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
        rt.update(|s, _| s.new_terminal());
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
}
