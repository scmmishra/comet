//! Where the keyboard goes. The composer is its home. Settings take it while they show, and a
//! terminal takes it when the user opens it or shows it. When what holds it goes, it returns to the terminal it was
//! in if that still shows, else to the composer. What an agent or a plugin opens never takes it.
//! With nothing focused, what is typed goes to the composer.

use crate::protocol::ClientMessage;
use crate::shell::{Comet, CoreState};
use crate::terminal_view;
use crate::workspace::Workspace;
use rune::{ClipboardContent, El, Key, KeyEvent, Mods, TextEdit, Tx};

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
    /// The answer the user typed moved to the message as its question ended. The rest of what they type must not go
    /// out as a message, so the composer takes it only once the user has taken the field up again.
    let_go: bool,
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

impl Comet {
    /// Leaves the keyboard with nothing as `tab`'s field loses it, until the user takes the field up again.
    pub fn let_go_of_field(&mut self, tab: &str) {
        self.keyboard.let_go = self.workspace.active.as_deref() == Some(tab);
    }

    /// The tab whose composer hears what is typed with nothing focused. Whatever shows over the session has the
    /// keyboard itself, and Settings keep what they do not use.
    fn hears_stray_keys(&self, tx: &Tx) -> Option<String> {
        let free = tx.focused().is_none() && self.workspace.settings_page.is_none() && !self.keyboard.let_go;
        self.workspace.active.clone().filter(|_| free && self.status == CoreState::Ready)
    }

    /// The text `tab`'s field edits, to add to, taking the keyboard. What was selected there is out of sight, so it
    /// stays.
    fn take_up_field(&mut self, tab: &str, tx: &mut Tx) -> &mut TextEdit {
        tx.focus(COMPOSER, false);
        let field = self.field_mut(tab);
        if !field.focused {
            field.set_caret(field.range().1);
        }
        field
    }
}

/// The window's keys. With nothing focused, such as after a click in the thread, Rune asks here before anything
/// else: text goes to the composer, and Escape does what it does there. ⌘C and the rest go on to the selection. With
/// something focused, Rune asks last, and only Settings hear an Escape nothing took.
pub fn on_key(s: &mut Comet, event: &KeyEvent, tx: &mut Tx) -> bool {
    let Mods { cmd, ctrl, logo, shift, alt } = event.mods;
    // ⌘F finds in the thread. A terminal with the keyboard takes it first, to find in itself. macOS sets `logo` with ⌘.
    if event.key == Key::Command('f') && cmd && !(ctrl || shift || alt) && s.workspace.settings_page.is_none() {
        s.open_thread_find(tx);
        return true;
    }
    if cmd || ctrl || logo {
        return false;
    }
    match &event.key {
        // Also from the tab bar, where nothing else takes it.
        Key::Escape if s.workspace.settings_page.is_some() => s.close_settings(),
        _ if tx.focused().is_some() => return false,
        Key::Escape => return s.workspace.active.clone().is_some_and(|tab| s.escape(&tab, tx.key_repeat())),
        Key::Text(words) if !words.chars().any(char::is_control) => {
            let Some(tab) = s.hears_stray_keys(tx) else { return false };
            // The key is not sent on to the field: the next one in this frame would get there first.
            s.take_up_field(&tab, tx).insert(words);
        }
        _ => return false,
    }
    true
}

/// A paste no field takes goes to the composer, as text does.
pub fn on_paste(s: &mut Comet, content: &ClipboardContent, tx: &mut Tx) {
    let Some(tab) = s.hears_stray_keys(tx) else { return };
    tx.focus(COMPOSER, false);
    if !s.paste(content) {
        s.take_up_field(&tab, tx).paste(content.text());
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
    if s.workspace.active.as_deref().is_some_and(|tab| s.field(tab).is_some_and(|field| field.focused)) {
        s.keyboard.let_go = false;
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
    let in_field = tx.focus_within("panel") && (s.types_in_plugin() || s.finds_in_terminal());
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
        s.receive(message(json!({ "type": "settings", "settings": { "appearance": { "theme": "dark", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } }))).unwrap();
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![TabInfo::test("t", "/code/x"), TabInfo::test("u", "/code/y")], active: Some("t".into()) })).unwrap();
        for core in [
            json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp", "rename", "fork", "delete", "rewind"], "models": [{ "value": "default", "label": "Default", "description": "", "efforts": [], "fast": false, "permissionModes": ["default", "auto"] }] }] }),
            json!({ "type": "thread.session", "tabId": "t", "sessionId": "s", "agent": "claude" }),
            json!({ "type": "session.history", "tabId": "t", "items": [{ "type": "user", "id": "u", "text": "Fix it" }, { "type": "text", "id": "a", "text": "A reply to select.", "done": true }] }),
            json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "u" }, { "type": "item", "id": "a" }] }),
        ] {
            s.receive(message(core)).unwrap();
        }
        let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(crate::shell::poll);
        rt.on_key = Some(super::on_key);
        // macOS has Keyboard navigation off until the user turns it on.
        rt.set_full_keyboard_access(false);
        rt.set_tab_visits_controls(true);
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

    /// A repeat of Escape, as macOS sends while it is held down.
    fn hold_escape(rt: &mut Runtime<Comet>) {
        let mods = Mods::default();
        let repeat = rune::PhysicalInput::Key { key: rune::PhysicalKeyCode::Escape, mods, pressed: true, repeat: true, text: None, consumed_mods: mods };
        rt.physical_key_input(repeat, KeyEvent { key: Key::Escape, mods }, None);
        settle(rt);
    }

    #[test]
    fn escape_held_down_does_not_stop_the_agent_and_a_second_press_does() {
        for focused in [true, false] {
            let mut rt = window();
            get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })));
            if focused {
                type_words(&mut rt, "/cl");
                // It closes the list, and the rest of the hold is no first press either.
                press(&mut rt, Key::Escape);
                hold_escape(&mut rt);
                assert!(rt.state.toasts.messages().is_empty());
            } else {
                rt.update(|_, tx| tx.blur());
                settle(&mut rt);
            }
            press(&mut rt, Key::Escape);
            for _ in 0..3 {
                hold_escape(&mut rt);
            }
            assert!(sent(&rt, "session.interrupt").is_empty(), "focused: {focused}");
            press(&mut rt, Key::Escape);
            assert_eq!(sent(&rt, "session.interrupt").len(), 1, "focused: {focused}");
        }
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

    #[test]
    fn escape_twice_with_a_modifier_after_a_click_in_the_thread_does_not_stop_the_agent() {
        for mods in [Mods { cmd: true, ..Mods::default() }, Mods { ctrl: true, ..Mods::default() }, Mods { logo: true, ..Mods::default() }] {
            let mut rt = window();
            busy(&mut rt);
            click(&mut rt, "session-header");
            for _ in 0..2 {
                rt.key(KeyEvent { key: Key::Escape, mods });
                settle(&mut rt);
            }
            assert!(sent(&rt, "session.interrupt").is_empty(), "{mods:?}");
        }
    }

    #[test]
    fn escape_closes_settings_with_nothing_focused_and_leaves_the_agent_working() {
        let mut rt = window();
        busy(&mut rt);
        run(&mut rt, crate::shell::commands::settings);
        rt.update(|_, tx| tx.blur());
        settle(&mut rt);
        press(&mut rt, Key::Escape);
        assert_eq!(rt.state.workspace.settings_page, None);
        press(&mut rt, Key::Escape);
        assert!(sent(&rt, "session.interrupt").is_empty(), "the Escape that closed Settings was no first press");
    }

    #[test]
    fn a_control_character_with_nothing_focused_leaves_the_composer_alone() {
        let mut rt = window();
        type_words(&mut rt, "one");
        click(&mut rt, "session-header");
        press(&mut rt, Key::Text("\u{7f}".into()));
        assert_eq!(rt.state.drafts.text("t"), "one");
        assert_eq!(rt.presented_focus_key(), None);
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
    fn close_tab_closes_the_terminal_with_the_keyboard_and_the_next_one_closes_the_tab() {
        let close = crate::shell::commands::close_tab;
        for finding in [false, true] {
            let mut rt = window();
            run(&mut rt, crate::shell::commands::new_terminal);
            run(&mut rt, crate::shell::commands::new_terminal);
            let keys = terminals(&rt);
            if finding {
                rt.key(KeyEvent { key: Key::Command('f'), mods: Mods { cmd: true, ..Mods::default() } });
                settle(&mut rt);
                assert_eq!(rt.presented_focus_key(), Some("input"), "the find bar's field has it");
            }
            run(&mut rt, close);
            assert_eq!(terminals(&rt), keys[..1], "finding: {finding}");
            typed_into_the_composer(&mut rt, "the terminal closed");
            run(&mut rt, close);
            assert!(rt.state.workspace.tab("t").is_none(), "finding: {finding}");
        }
    }

    #[test]
    fn close_tab_twice_in_a_frame_closes_the_terminal_then_the_tab_and_a_key_after_it_lands_in_the_composer() {
        for (closes, open) in [(1, true), (2, false)] {
            let mut rt = window();
            run(&mut rt, crate::shell::commands::new_terminal);
            for _ in 0..closes {
                rt.update(crate::shell::commands::close_tab);
            }
            rt.key(KeyEvent { key: Key::Text("l".into()), mods: Mods::default() });
            settle(&mut rt);
            let tab = if open { "t" } else { "u" };
            assert_eq!(rt.state.drafts.text(tab), "l");
            assert_eq!(rt.state.workspace.tab("t").is_some(), open);
        }
    }

    #[test]
    fn close_tab_leaves_a_terminal_without_the_keyboard() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        run(&mut rt, crate::shell::commands::settings);
        run(&mut rt, crate::shell::commands::close_tab);
        assert_eq!(rt.state.workspace.settings_page, None);
        let key = terminals(&rt).remove(0);
        typed_into_the_terminal(&mut rt, &key, "Settings closed, and nothing else");
        click(&mut rt, "composer-input");
        run(&mut rt, crate::shell::commands::close_tab);
        assert!(rt.state.workspace.tab("t").is_none(), "the composer has it, so the tab closes");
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

    /// Tab `t` with a terminal in the pane, whose find bar has the keyboard.
    fn finding_in_a_terminal() -> (Runtime<Comet>, String) {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let key = terminals(&rt).remove(0);
        rt.key(KeyEvent { key: Key::Command('f'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(&mut rt);
        assert!(rt.state.finds_in_terminal());
        (rt, key)
    }

    #[test]
    fn a_file_an_agent_opens_waits_behind_the_terminal_whose_find_bar_has_the_keyboard() {
        let (mut rt, key) = finding_in_a_terminal();
        get(&mut rt, message(json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" })));
        assert!(rt.find(&key).is_some());
    }

    #[test]
    fn a_file_an_agent_opens_comes_to_the_front_once_the_user_left_the_find_bar_for_the_composer() {
        let (mut rt, key) = finding_in_a_terminal();
        click(&mut rt, "composer-input");
        assert!(rt.state.finds_in_terminal(), "the find bar stays open");
        get(&mut rt, message(json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" })));
        assert!(rt.find(&key).is_none());
    }

    fn busy(rt: &mut Runtime<Comet>) {
        get(rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })));
        let _ = rt.state.sent();
    }

    /// Selects words of the reply with a drag, which leaves nothing with the keyboard.
    fn select(rt: &mut Runtime<Comet>) {
        let reply = rt.elements().into_iter().find(|e| e.text.as_deref().is_some_and(|t| t.starts_with("A reply"))).expect("the reply shows");
        let (x, y) = (reply.rect[0] + 2.0, reply.rect[1] + reply.rect[3] / 2.0);
        rt.pointer_down(x, y);
        rt.pointer_move(x + 40.0, y);
        rt.pointer_up(x + 40.0, y);
        settle(rt);
        assert_eq!(rt.presented_focus_key(), None);
        assert!(rt.text_selection().is_some());
    }

    #[test]
    fn typing_and_pasting_after_a_selection_in_the_thread_go_to_the_composer() {
        let mut rt = window();
        type_words(&mut rt, "one two");
        select(&mut rt);
        for mods in [Mods { cmd: true, ..Mods::default() }, Mods { shift: true, ..Mods::default() }, Mods::default()] {
            rt.update(move |s, tx| crate::shell::modifiers(s, mods, tx));
            settle(&mut rt);
        }
        assert!(rt.text_selection().is_some(), "a modifier alone leaves the selection");
        rt.key(KeyEvent { key: Key::Command('c'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(&mut rt);
        assert!(rt.text_selection().is_some() && rt.presented_focus_key().is_none(), "so does a copy");
        rt.key(KeyEvent { key: Key::Text(" ".into()), mods: Mods::default() });
        rt.key(KeyEvent { key: Key::Text("a".into()), mods: Mods::default() });
        settle(&mut rt);
        assert_eq!(rt.presented_focus_key(), Some("composer-input"));
        type_words(&mut rt, "nd");
        assert_eq!(rt.state.drafts.text("t"), "one two and");
        select(&mut rt);
        rt.paste_content(rune::ClipboardContent::new(" more"));
        settle(&mut rt);
        typed_into_the_composer(&mut rt, "a paste");
        assert!(rt.state.drafts.text("t").starts_with("one two and more"));
    }

    #[test]
    fn typing_after_a_click_does_not_replace_what_the_composer_had_selected() {
        let mut rt = window();
        type_words(&mut rt, "one");
        rt.key(KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(&mut rt);
        click(&mut rt, "session-header");
        type_words(&mut rt, "!");
        assert_eq!(rt.state.drafts.text("t"), "one!");
    }

    #[test]
    fn escape_twice_after_a_click_in_the_thread_stops_the_agent() {
        let mut rt = window();
        busy(&mut rt);
        click(&mut rt, "session-header");
        press(&mut rt, Key::Escape);
        assert!(sent(&rt, "session.interrupt").is_empty());
        press(&mut rt, Key::Escape);
        assert_eq!(sent(&rt, "session.interrupt").len(), 1);
    }

    #[test]
    fn typing_with_nothing_focused_goes_to_the_answer_when_the_field_holds_it() {
        let mut rt = window();
        let ask = |answered: bool| message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "question", "id": "q", "requestId": "r", "answered": answered, "questions": [{ "header": "Tests", "question": "Which?", "options": [{ "label": "Unit" }], "multiSelect": false }] } } }));
        busy(&mut rt);
        get(&mut rt, ask(false));
        click(&mut rt, "session-header");
        type_words(&mut rt, "half");
        assert_eq!(rt.state.field("t").unwrap().text, "half");
        assert_eq!(rt.state.drafts.text("t"), "");
        // The question is over. What the user goes on typing must not go out as a message.
        get(&mut rt, ask(true));
        type_words(&mut rt, "way");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.drafts.text("t"), "half");
        assert!(sent(&rt, "session.send").is_empty());
        click(&mut rt, "composer-input");
        click(&mut rt, "session-header");
        type_words(&mut rt, "way");
        assert_eq!(rt.state.drafts.text("t"), "halfway", "once the user took the field up, it hears them again");
    }

    #[test]
    fn what_shows_over_the_session_keeps_its_keys() {
        let opens: [Act; 11] = [
            ("the project's cards", |rt| {
                run(rt, crate::shell::commands::toggle_panel);
                click(rt, "space-chip");
            }),
            ("the delete dialog", |rt| {
                click(rt, "session-menu-trigger");
                for _ in 0..4 {
                    press(rt, Key::Down);
                }
                press(rt, Key::Enter);
            }),
            ("the palette", |rt| run(rt, crate::shell::commands::palette)),
            ("the model picker", |rt| {
                rt.update(|s, _| s.toggle_picker());
                settle(rt);
            }),
            ("Settings", |rt| run(rt, crate::shell::commands::settings)),
            ("a select in Settings", |rt| {
                run(rt, crate::shell::commands::settings);
                click(rt, "follow-ups-trigger");
            }),
            ("the pane's menu", |rt| {
                run(rt, crate::shell::commands::toggle_panel);
                click(rt, "new-menu-trigger");
            }),
            ("Review's scopes", |rt| {
                run(rt, crate::shell::commands::toggle_panel);
                click(rt, "review-scope-trigger");
            }),
            ("the session's menu", |rt| click(rt, "session-menu-trigger")),
            ("the rename dialog", |rt| {
                click(rt, "session-menu-trigger");
                press(rt, Key::Down);
                press(rt, Key::Enter);
            }),
            ("the extensions", |rt| {
                rt.update(|s, _| {
                    let tab = s.workspace.tabs[0].clone();
                    s.open_extensions(&tab);
                });
                settle(rt);
            }),
        ];
        for (open, opening) in opens {
            for lost in [false, true] {
                let mut rt = window();
                busy(&mut rt);
                let before = rt.elements().len();
                click(&mut rt, "session-header");
                opening(&mut rt);
                assert_ne!(rt.elements().len(), before, "{open} opens");
                assert!(rt.has_focus(), "{open} holds the keyboard");
                if lost {
                    // A click on plain content inside it.
                    let box_of = ["palette", "model-picker-content", "settings-card", "new-menu-menu", "session-menu-menu"].into_iter().find_map(|key| rt.find(key));
                    let Some((x, y)) = box_of else { continue };
                    rt.pointer_down(x, y + 4.0);
                    rt.pointer_up(x, y + 4.0);
                    settle(&mut rt);
                }
                type_words(&mut rt, "ab ");
                assert_eq!(rt.state.drafts.text("t"), "", "{open}");
                press(&mut rt, Key::Escape);
                press(&mut rt, Key::Escape);
                assert!(sent(&rt, "session.interrupt").is_empty(), "{open}");
            }
        }
    }

    fn tab(rt: &mut Runtime<Comet>) {
        rt.key(KeyEvent { key: Key::Tab, mods: Mods::default() });
        rt.frame(1.0 / 60.0);
    }

    /// The controls Tab visits, in order, from the one that has the keyboard, and back to it.
    fn walk(rt: &mut Runtime<Comet>) -> Vec<String> {
        let mut stops: Vec<(String, String)> = Vec::new();
        loop {
            tab(rt);
            let stop = rt.elements().into_iter().find(|e| e.focused).expect("Tab reaches a control");
            assert!(!stop.inert && stop.opacity > 0.0, "{} shows", stop.path);
            if stops.iter().any(|(path, _)| *path == stop.path) {
                return stops.into_iter().map(|(_, key)| key).collect();
            }
            stops.push((stop.path, stop.key.unwrap_or_default()));
        }
    }

    /// A window whose agent works and asks to run a command, with a draft, a queued message and the pane open.
    fn full_window() -> Runtime<Comet> {
        let mut rt = window();
        busy(&mut rt);
        let image = crate::protocol::ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        rt.state.drafts.put_after("t", "draft", &[image]);
        get(&mut rt, message(json!({ "type": "queue", "tabId": "t", "held": true, "messages": [{ "id": "q0", "text": "Then" }, { "id": "q1", "text": "Then" }] })));
        for id in ["p", "r"] {
            get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "permission", "id": id, "requestId": id, "tool": "Bash", "kind": "command", "detail": "rm", "allowSession": true, "answered": false, "outcome": null } } })));
        }
        get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "u" }, { "type": "item", "id": "a" }, { "type": "item", "id": "p" }, { "type": "item", "id": "r" }] })));
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        rt.update(|s, _| s.open_file("t", "/code/x/b.rs", None));
        run(&mut rt, crate::shell::commands::new_terminal);
        run(&mut rt, crate::shell::commands::new_terminal);
        click(&mut rt, "panel-review");
        click(&mut rt, "composer-input");
        let _ = rt.state.sent();
        rt
    }

    #[test]
    fn tab_visits_the_controls_that_show_and_no_tab_s_close_button() {
        let mut rt = full_window();
        let stops = walk(&mut rt);
        for key in ["follow-up", "new-terminal", "panel-toggle", "new-tab", "decline", "allow", "edit-queued", "composer-input"] {
            assert!(stops.contains(&key.to_owned()), "{key} in {stops:?}");
        }
        assert!(!stops.contains(&"close-t".to_owned()) && !stops.contains(&"close-u".to_owned()), "{stops:?}");
        let place = |key: &str| stops.iter().position(|stop| stop == key).unwrap();
        assert!(place("follow-up") < place("new-terminal") && place("new-terminal") < place("new-tab"), "from the composer to the pane, and round by the tab bar");
        assert!(place("new-tab") < place("decline") && place("decline") < place("edit-queued"), "then down the session");
        run(&mut rt, crate::shell::commands::settings);
        let stops = walk(&mut rt);
        assert!(!stops.contains(&"follow-up".to_owned()) && !stops.contains(&"settings".to_owned()), "Settings cover the session: {stops:?}");
        press(&mut rt, Key::Tab);
        press(&mut rt, Key::Escape);
        assert_eq!(rt.state.workspace.settings_page, None, "Escape leaves from any of them");
    }

    #[test]
    fn a_terminal_hears_tab_and_the_composer_s_list_picks_with_it() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let key = terminals(&rt).remove(0);
        let _ = rt.state.sent();
        for shift in [false, true] {
            rt.key(KeyEvent { key: Key::Tab, mods: Mods { shift, ..Mods::default() } });
            settle(&mut rt);
            assert_eq!(rt.presented_focus_key(), Some(key.as_str()));
        }
        assert_eq!(sent(&rt, "terminal.input").len(), 2);
        click(&mut rt, "composer-input");
        type_words(&mut rt, "@lo");
        rt.update(|s, _| s.found_files("/code/x".into(), "lo".into(), vec!["src/login.ts".into()]));
        settle(&mut rt);
        press(&mut rt, Key::Tab);
        typed_into_the_composer(&mut rt, "a pick with Tab");
        assert!(rt.state.drafts.text("t").starts_with("@src/login.ts"));
    }

    /// What the core does about a message the app sent it.
    fn answer(rt: &mut Runtime<Comet>, message_sent: &serde_json::Value) {
        let queue = |ids: &[&str], held: bool| json!({ "type": "queue", "tabId": "t", "held": held, "messages": ids.iter().map(|id| json!({ "id": id, "text": "Then" })).collect::<Vec<_>>() });
        let left = |id: &str| if id == "q0" { "q1" } else { "q0" };
        match message_sent["type"].as_str().unwrap() {
            "queue.remove" | "queue.send" => get(rt, message(queue(&[left(message_sent["id"].as_str().unwrap())], true))),
            "queue.resume" => get(rt, message(queue(&["q0", "q1"], false))),
            "permission.answer" => {
                let id = message_sent["requestId"].as_str().unwrap();
                get(rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "permission", "id": id, "requestId": id, "tool": "Bash", "kind": "command", "detail": "rm", "allowSession": true, "answered": true } } })));
                let row = |id: &str| json!({ "type": "item", "id": id });
                let other = if id == "p" { "r" } else { "p" };
                get(rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": [row("u"), row("a"), row(other)] })));
            }
            "session.interrupt" => get(rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": false } }))),
            _ => {}
        }
    }

    #[test]
    fn a_control_space_pressed_never_gives_the_next_space_to_another() {
        let on = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.focused).map(|e| (e.path, e.key.unwrap_or_default()));
        for nth in 1.. {
            let mut rt = full_window();
            for _ in 0..nth {
                tab(&mut rt);
            }
            let (control, key) = on(&rt).expect("Tab reaches a control");
            if key == "composer-input" {
                break;
            }
            press(&mut rt, Key::Text(" ".into()));
            for told in rt.state.sent() {
                answer(&mut rt, &told);
            }
            if rt.elements().iter().any(|e| e.role == "menu" || e.role == "listbox") {
                continue;
            }
            let (now, key) = on(&rt).unwrap_or_default();
            let home = key == "composer-input" || key.starts_with("terminal-") || now.is_empty();
            assert!(home || now == control, "{control} gives it to {now}");
        }
    }

    #[test]
    fn a_press_of_send_or_stop_leaves_the_keyboard_in_the_composer() {
        let mut rt = window();
        type_words(&mut rt, "go");
        click(&mut rt, "send");
        assert_eq!(sent(&rt, "session.send").len(), 1);
        busy(&mut rt);
        typed_into_the_composer(&mut rt, "Send");
        click(&mut rt, "follow-up");
        typed_into_the_composer(&mut rt, "Steer");
        rt.update(|s, _| s.drafts.edit("t").clear());
        settle(&mut rt);
        click(&mut rt, "stop");
        assert_eq!(sent(&rt, "session.interrupt").len(), 1);
        typed_into_the_composer(&mut rt, "Stop");
    }

    #[test]
    fn space_after_an_approval_answers_no_other_request() {
        let pressed: [Act; 2] = [
            ("the pointer", |rt| click(rt, "allow")),
            ("the keyboard", |rt| {
                while rt.presented_focus_key() != Some("allow") {
                    tab(rt);
                }
                press(rt, Key::Text(" ".into()));
            }),
        ];
        for (how, pressing) in pressed {
            let mut rt = full_window();
            pressing(&mut rt);
            let told = rt.state.sent();
            assert_eq!(told.iter().filter(|m| m["type"] == "permission.answer").count(), 1, "{how}");
            for message in told {
                answer(&mut rt, &message);
            }
            assert!(rt.find("allow").is_some(), "the other request still waits");
            press(&mut rt, Key::Text(" ".into()));
            assert!(sent(&rt, "permission.answer").is_empty(), "{how}");
        }
    }
}
