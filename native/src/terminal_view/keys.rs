//! What the user types into a terminal: keys and the input method.

use crate::protocol::ClientMessage;
use crate::shell::Comet;
use crate::terminal::{Screen, key_bytes};
use alacritty_terminal::term::TermMode;
use rune::{Ime, Key, KeyEvent, Mods, Tx};

/// More lines than a history keeps.
const ALL: i32 = i32::MAX / 2;

impl Comet {
    pub(super) fn type_into(&mut self, id: &str, data: String) {
        self.typed_in_terminal();
        if let Some(screen) = self.terminals.screens.get_mut(id) {
            // Typing shows the bottom of the screen again.
            screen.scroll(-ALL);
        }
        self.tell(ClientMessage::TerminalInput { id: id.to_owned(), data });
    }

    /// The input method's text for the focused terminal: a composition to show at the caret, then the
    /// text it settles on, typed into the shell. Plain keys arrive through `terminal_key` instead.
    pub fn terminal_ime(&mut self, event: &Ime) -> bool {
        let Some(id) = self.terminals.focused.clone() else { return false };
        match event {
            // The clauses go unused: the terminal underlines the whole composition as one.
            Ime::Preedit(text, ..) => self.terminals.preedit = text.clone(),
            Ime::Commit(text) => {
                self.terminals.preedit.clear();
                // Dictation may give several lines, which must not run one by one.
                if text.contains(['\n', '\r']) { self.paste_into_terminal(&id, text) } else { self.type_into(&id, text.clone()) }
            }
            // Text typed into the shell is gone from the terminal's hands, so there is nothing to
            // convert again. The terminal publishes no text, and ignores a reconversion.
            Ime::Select(_) | Ime::Enabled => {}
            Ime::Disabled => self.terminals.preedit.clear(),
        }
        true
    }

    pub(super) fn terminal_key(&mut self, id: &str, event: &KeyEvent, tx: &mut Tx) -> bool {
        let mods = event.mods;
        if mods.cmd && !mods.ctrl {
            match &event.key {
                // ⌘C copies the selection. Without one, the key goes on, as in Terminal.app.
                Key::Command('c') => {
                    let Some(text) = self.terminals.screens.get(id).and_then(Screen::selected_text) else { return false };
                    tx.copy(text);
                    return true;
                }
                // ⌘V, which Edit > Paste presses.
                Key::Command('v') => {
                    let id = id.to_owned();
                    tx.read_clipboard(move |s: &mut Comet, content, _| s.paste_into_terminal(&id, content.text()));
                    return true;
                }
                Key::Command('a') if !mods.shift && !mods.alt => {
                    let Some(screen) = self.terminals.screens.get_mut(id) else { return false };
                    screen.select_all();
                    return true;
                }
                _ => {}
            }
        }
        if let Some(screen) = self.terminals.screens.get_mut(id)
            && let Some(lines) = history_key(&event.key, mods, screen)
        {
            screen.scroll(lines);
            return true;
        }
        let mode = self.terminals.screens.get(id).map_or(TermMode::empty(), Screen::mode);
        match key_bytes(&event.key, mods, mode) {
            Some(bytes) => {
                self.type_into(id, bytes);
                true
            }
            None => false,
        }
    }
}

/// How far a key moves through the history, up when positive, as in iTerm: Shift with Page Up and Page Down, and ⌘
/// with those, the arrows, Home and End. A full-screen program has no history, so it gets its keys.
fn history_key(key: &Key, mods: Mods, screen: &Screen) -> Option<i32> {
    let Mods { shift, cmd, ctrl, alt, .. } = mods;
    if ctrl || alt || shift == cmd || screen.mode().contains(TermMode::ALT_SCREEN) {
        return None;
    }
    let page = screen.size.rows as i32;
    match key {
        Key::PageUp => Some(page),
        Key::PageDown => Some(-page),
        Key::Up if cmd => Some(1),
        Key::Down if cmd => Some(-1),
        Key::Home if cmd => Some(ALL),
        Key::End if cmd => Some(-ALL),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use super::super::tests::{comet, sent};

    #[test]
    fn the_input_method_types_into_the_terminal_with_the_keyboard() {
        let mut s = comet(b"");
        assert!(!s.terminal_ime(&Ime::Commit("é".into())), "with no terminal focused, the input method goes elsewhere");
        assert!(s.follow_focus(Some("terminal-t")));
        assert!(!s.follow_focus(Some("terminal-t")), "the same focus is no change");
        assert!(s.terminal_ime(&Ime::Preedit("ni".into(), None, vec![rune::Clause::new(0..2).target()])));
        assert_eq!(s.terminals.preedit, "ni");
        assert!(s.terminal_ime(&Ime::Select(0..2)), "a reconversion is the terminal's, and changes nothing");
        assert_eq!(s.terminals.preedit, "ni");
        s.terminal_ime(&Ime::Commit("你".into()));
        assert_eq!(s.terminals.preedit, "");
        assert_eq!(sent(&s), ["你"]);
        s.terminal_ime(&Ime::Preedit("ha".into(), None, Vec::new()));
        assert!(s.follow_focus(Some("composer-input")));
        assert_eq!((s.terminals.focused.as_deref(), s.terminals.preedit.as_str()), (None, ""), "leaving the terminal ends the composition");
    }

    /// A screen of five lines under a history of sixteen.
    fn long() -> Comet {
        let lines: String = (0..20).map(|n| format!("{n}\r\n")).collect();
        comet(lines.as_bytes())
    }

    /// Presses a key in the terminal. Says whether it took the key, and the first line it then shows.
    fn press(s: &mut Comet, key: Key, mods: Mods) -> (bool, String) {
        let took = s.terminal_key("t", &KeyEvent { key, mods }, &mut Tx::default());
        (took, s.terminals.screens["t"].shown().rows[0].text.trim_end().to_owned())
    }

    #[test]
    fn keys_look_through_the_history_and_typing_comes_back() {
        let (shift, cmd) = (Mods { shift: true, ..Mods::default() }, Mods { cmd: true, ..Mods::default() });
        let mut s = long();
        for (key, mods, first) in [
            (Key::PageUp, shift, "11"),
            (Key::PageUp, cmd, "6"),
            (Key::PageDown, shift, "11"),
            (Key::Up, cmd, "10"),
            (Key::Down, cmd, "11"),
            (Key::Home, cmd, "0"),
            (Key::End, cmd, "16"),
            (Key::Up, cmd, "15"),
        ] {
            assert_eq!(press(&mut s, key.clone(), mods), (true, first.to_owned()), "{key:?}");
        }
        assert!(sent(&s).is_empty(), "the program hears none of them");
        assert_eq!(press(&mut s, Key::Text("x".into()), Mods::default()).1, "16");
        press(&mut s, Key::PageUp, Mods::default());
        press(&mut s, Key::Up, shift);
        assert_eq!(sent(&s), ["x", "\x1b[5~", "\x1b[1;2A"]);
    }

    #[test]
    fn a_full_screen_program_gets_the_keys_of_the_history() {
        let mut s = comet(b"\x1b[?1049h");
        assert!(press(&mut s, Key::PageUp, Mods { shift: true, ..Mods::default() }).0);
        assert_eq!(sent(&s), ["\x1b[5;2~"]);
        assert!(!press(&mut s, Key::Up, Mods { cmd: true, ..Mods::default() }).0);
    }

    #[test]
    fn select_all_takes_the_text_of_the_terminal_with_the_keyboard() {
        use crate::keyboard::tests::{run, settle, window};
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let of = id.clone();
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, "one\r\ntwo"));
        rt.key(KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(&mut rt);
        assert_eq!(rt.state.terminals.screens[&id].selected_text().as_deref(), Some("one\ntwo"));
    }
}
