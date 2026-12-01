//! What goes into a terminal all at once: pasted text, a dictation of several lines and dropped files. It asks first
//! when it would run commands.

use crate::shell::Comet;
use crate::terminal::{Paste, Screen, paste, paste_bytes, path_words, shown_lines};
use alacritty_terminal::term::TermMode;
use rune::{El, ScrollSpec, Tx, col, row, text};
use rune_kit::{ButtonVariant, Dialog, Kit};
use std::path::PathBuf;

/// The height the question's lines scroll in.
const LINES_MAX: f32 = 220.0;
/// Lines of a paste the question shows, and characters of each. Text past them is only counted.
const LINES_SHOWN: usize = 200;
const CHARS_SHOWN: usize = 2000;

/// A paste that waits for the user's answer.
pub struct Asked {
    /// The terminal it goes into.
    pub id: String,
    text: String,
}

impl Comet {
    /// Pastes `text` into a terminal, or asks first.
    pub fn paste_into_terminal(&mut self, id: &str, text: &str) {
        match paste(text, self.brackets_pastes(id)) {
            Paste::Send(bytes) => self.type_into(id, bytes),
            Paste::Ask => self.terminals.asked = Some(Asked { id: id.to_owned(), text: text.to_owned() }),
        }
    }

    /// Types the paths of dropped files into a terminal, which takes the keyboard.
    pub(super) fn drop_into_terminal(&mut self, id: &str, files: &[PathBuf], tx: &mut Tx) {
        self.paste_into_terminal(id, &path_words(files));
        self.type_in_terminal(id, tx);
    }

    fn brackets_pastes(&self, id: &str) -> bool {
        self.terminals.screens.get(id).is_some_and(|screen: &Screen| screen.mode().contains(TermMode::BRACKETED_PASTE))
    }

    /// The user's answer to the question.
    fn answer_paste(&mut self, send: bool) {
        let Some(Asked { id, text }) = self.terminals.asked.take() else { return };
        if send {
            let bytes = paste_bytes(&text, self.brackets_pastes(&id));
            self.type_into(&id, bytes);
        }
    }
}

/// The question before a paste that would run commands, while its terminal shows.
pub fn paste_dialog(s: &Comet, k: &Kit, layer: &mut Vec<El>) {
    let Some(asked) = s.terminals.asked.as_ref().filter(|asked| s.workspace.settings_page.is_none() && s.workspace.pane_shows(&asked.id)) else { return };
    let lines = shown_lines(&asked.text);
    let mut shown: Vec<String> = lines.iter().take(LINES_SHOWN).map(|line| {
        let cut = line.char_indices().nth(CHARS_SHOWN).map(|(at, _)| at);
        cut.map_or_else(|| line.clone(), |at| format!("{}… {} more characters", &line[..at], line[at..].chars().count()))
    }).collect();
    if lines.len() > LINES_SHOWN {
        shown.push(format!("… {} more lines", lines.len() - LINES_SHOWN));
    }
    let body = text(shown.join("\n")).font(crate::theme::mono(12.0)).color(k.c.text_base).w_full();
    let body = col().key("paste-lines").w_full().max_h(LINES_MAX).scroll(ScrollSpec { stick_bottom: false }).padding(10.0).radius(6.0).fill(k.c.layer_01).child(body);
    let cancel = crate::theme::button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet| s.answer_paste(false)).build(k);
    let send = crate::theme::button("Paste").variant(ButtonVariant::Submit).on_press(|s: &mut Comet| s.answer_paste(true)).build(k);
    let footer = row()
        .w_full()
        .gap(8.0)
        .child(row().grow(1.0))
        // Return after a paste is a habit, and here it must not run what was pasted.
        .child(cancel.key("paste-cancel").autofocus().default_button())
        .child(send.key("paste-send"));
    let several = lines.len() > 1;
    Dialog::new("terminal-paste", if several { format!("Paste {} lines?", lines.len()) } else { "Paste control characters?".into() })
        .description(if several { "A line break acts as Return here, so a shell runs each line before the last." } else { "The text has characters that act as keys in the terminal." })
        .open(true)
        .fit()
        .on_close(|s: &mut Comet| s.answer_paste(false))
        .child(col().w_full().gap(16.0).px(16.0).pb(16.0).child(body).child(footer))
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::{comet, sent};
    use crate::keyboard::tests::{click, press, run, sent as messages, settle, window};
    use rune::{Ime, Key, Runtime};

    #[test]
    fn text_of_several_lines_takes_the_paste_s_path_however_it_arrives() {
        let mut s = comet(b"\x1b[?2004h");
        s.paste_into_terminal("t", "one\ntwo");
        s.follow_focus(Some("terminal-t"));
        s.terminal_ime(&Ime::Commit("one\ntwo".into()));
        assert_eq!(sent(&s), ["\x1b[200~one\rtwo\x1b[201~"; 2]);
        s.drop_into_terminal("t", &["/a b".into()], &mut Tx::default());
        assert_eq!(sent(&s), ["\x1b[200~'/a b' \x1b[201~"]);
        s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?2004l");
        s.terminal_ime(&Ime::Commit("one\ntwo".into()));
        assert!(sent(&s).is_empty() && s.terminals.asked.is_some(), "without brackets it asks");
        s.terminals.keep(&[]);
        assert!(s.terminals.asked.is_none(), "a closed terminal is asked nothing");
    }

    /// A window with the keyboard in a terminal, and a paste of two lines that waits for an answer.
    fn asked() -> (Runtime<Comet>, String) {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let _ = rt.state.sent();
        rt.update(move |s: &mut Comet, _| s.paste_into_terminal(&id, "one\ntwo\n"));
        settle(&mut rt);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        (rt, crate::terminal_view::key(&id))
    }

    #[test]
    fn return_escape_and_cancel_drop_the_paste_and_only_its_button_sends_it() {
        type Answer = fn(&mut Runtime<Comet>);
        let answers: [(Answer, &[&str]); 5] = [
            (|rt| press(rt, Key::Enter), &[]),
            (|rt| press(rt, Key::Escape), &[]),
            (|rt| press(rt, Key::Text(" ".into())), &[]),
            (|rt| click(rt, "paste-cancel"), &[]),
            (|rt| click(rt, "paste-send"), &["one\rtwo"]),
        ];
        for (n, (answer, typed)) in answers.into_iter().enumerate() {
            let (mut rt, key) = asked();
            assert!(messages(&rt, "terminal.input").is_empty());
            answer(&mut rt);
            let data: Vec<String> = messages(&rt, "terminal.input").iter().map(|m| m["data"].as_str().unwrap().to_owned()).collect();
            assert_eq!(data, typed, "answer {n}");
            assert!(rt.state.terminals.asked.is_none(), "answer {n}");
            assert_eq!(rt.presented_focus_key(), Some(key.as_str()), "the terminal has the keyboard again after answer {n}");
        }
    }

    #[test]
    fn the_question_shows_only_beside_its_terminal() {
        let (mut rt, _) = asked();
        assert!(rt.find("paste-send").is_some());
        run(&mut rt, |s, _| s.edit(|w| w.settings_page = Some("providers".into())));
        assert!(rt.find("paste-send").is_none());
    }

    #[test]
    fn files_dropped_on_a_terminal_are_typed_there() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let key = crate::terminal_view::key(&rt.state.workspace.tabs[0].terminals[0].id);
        click(&mut rt, "composer-input");
        let at = rt.find(&key).unwrap();
        rt.drop_files(vec!["/a/My File.txt".into()], Some(at));
        settle(&mut rt);
        let typed = messages(&rt, "terminal.input");
        assert_eq!(typed[0]["data"], "'/a/My File.txt' ");
        assert_eq!(rt.presented_focus_key(), Some(key.as_str()));
    }
}
