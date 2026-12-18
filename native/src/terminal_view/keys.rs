use crate::shell::Comet;
use crate::terminal::Screen;
use rune::{Ime, Key, KeyEvent, Mods, Tx};

const ALL: i32 = i32::MAX / 2;

impl Comet {
    pub(super) fn type_into(&mut self, id: &str, data: String) {
        self.typed_in_terminal();
        if let Some(screen) = self.terminals.screens.get_mut(id) {
            screen.scroll(-ALL);
        }
        self.type_to_shell(id, data);
    }

    pub fn terminal_ime(&mut self, event: &Ime) -> bool {
        let Some(id) = self.terminals.focused.clone() else { return false };
        match event {
            Ime::Preedit(text, ..) => {
                if !text.is_empty() {
                    self.typed_in_pane();
                }
                self.terminals.preedit = text.clone();
            }
            Ime::Commit(text) => {
                self.terminals.preedit.clear();
                if text.contains(['\n', '\r']) { self.paste_into_terminal(&id, text) } else { self.type_into(&id, text.clone()) }
            }
            Ime::Select(_) | Ime::Enabled => {}
            Ime::Disabled => self.terminals.preedit.clear(),
        }
        true
    }

    pub(super) fn terminal_key(&mut self, id: &str, event: &KeyEvent, tx: &mut Tx) -> bool {
        let mods = event.mods;
        if self.find_key(id, event, tx) {
            return true;
        }
        if mods.cmd && !mods.ctrl {
            match &event.key {
                Key::Command('c') => {
                    let Some(text) = self.terminals.screens.get(id).and_then(Screen::selected_text) else { return false };
                    tx.copy(text);
                    return true;
                }
                Key::Command('v') => {
                    self.paste_clipboard(id, tx);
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
        if let Some(screen) = self.terminals.screens.get(id)
            && let Some(lines) = history_key(&event.key, mods, screen)
        {
            self.scroll_terminal(id, lines);
            return true;
        }
        match self.terminals.screens.get(id).and_then(|screen| screen.key_bytes(&event.key, mods)) {
            Some(bytes) => {
                self.type_into(id, bytes);
                true
            }
            None => false,
        }
    }
}

fn history_key(key: &Key, mods: Mods, screen: &Screen) -> Option<i32> {
    let Mods { shift, cmd, ctrl, alt, .. } = mods;
    if ctrl || alt || shift == cmd || screen.mode().alt_screen {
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

    fn long() -> Comet {
        let lines: String = (0..20).map(|n| format!("{n}\r\n")).collect();
        comet(lines.as_bytes())
    }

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
