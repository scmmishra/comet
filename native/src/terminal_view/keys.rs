//! What the user types into a terminal: keys, pasted text and the input method.

use crate::protocol::ClientMessage;
use crate::shell::Comet;
use crate::terminal::{Screen, key_bytes, paste_bytes};
use alacritty_terminal::term::TermMode;
use rune::{Ime, Key, KeyEvent, Tx};

impl Comet {
    pub(super) fn type_into(&mut self, id: &str, data: String) {
        self.typed_in_terminal();
        if let Some(screen) = self.terminals.screens.get_mut(id) {
            // Typing shows the bottom of the screen again.
            screen.scroll(i32::MIN / 2);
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
                self.type_into(&id, text.clone());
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
            return match &event.key {
                // ⌘C copies the selection. Without one, the key goes on, as in Terminal.app.
                Key::Command('c') => match self.terminals.screens.get(id).and_then(Screen::selected_text) {
                    Some(text) => {
                        tx.copy(text);
                        true
                    }
                    None => false,
                },
                // ⌘V pastes, bracketed when the program asks for it.
                Key::Command('v') => {
                    let id = id.to_owned();
                    tx.read_clipboard(move |s: &mut Comet, content, _| {
                        let bracketed = s.terminals.screens.get(&id).is_some_and(|t| t.mode().contains(TermMode::BRACKETED_PASTE));
                        s.type_into(&id, paste_bytes(content.text(), bracketed));
                    });
                    true
                }
                // ⌘⌫ deletes the line, as in Terminal.app: Ctrl+U to the shell.
                Key::Backspace => {
                    self.type_into(id, "\x15".into());
                    true
                }
                _ => false,
            };
        }
        let app_cursor = self.terminals.screens.get(id).is_some_and(|t| t.mode().contains(TermMode::APP_CURSOR));
        match key_bytes(&event.key, mods.ctrl, mods.alt, app_cursor) {
            Some(bytes) => {
                self.type_into(id, bytes);
                true
            }
            None => false,
        }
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
}
