//! Finding words in a terminal: the bar in its corner, and the search that goes on from frame to frame.

use super::key;
use crate::shell::Comet;
use crate::terminal::{Found, Screen};
use rune::{El, Key, KeyEvent, TextEdit, Tx, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, TextInput};
use rune_theme_opencode::icons as ic;

/// The key of the bar's field.
const FIELD: &str = "find-in-terminal";
const BAR: &str = "find-bar";
/// The field's width, and the room for the count, so the buttons stay in place.
const FIELD_WIDTH: f32 = 160.0;
const COUNT_WIDTH: f32 = 72.0;
/// How far the bar is from the corner.
const INSET: f32 = 8.0;
/// How long the output must rest before the history is searched again, in seconds.
const REST: f64 = 0.2;

/// The bar, over the terminal it searches.
pub struct FindBar {
    pub id: String,
    edit: TextEdit,
    /// The changes of the screen the search is of, and when it may start again after one.
    of: u64,
    starts: f64,
    /// The step the user asked for before the search got to it, and whether it goes forward.
    wanted: Option<bool>,
}

impl Comet {
    /// Whether the user finds something in a terminal.
    pub fn finds_in_terminal(&self) -> bool {
        self.terminals.find.is_some()
    }

    /// The terminal whose find bar has the keyboard.
    pub(super) fn find_bar_with_keyboard(&self, tx: &Tx) -> Option<&str> {
        self.terminals.find.as_ref().filter(|_| tx.focus_within(BAR)).map(|find| find.id.as_str())
    }

    /// The keys of finding, in the terminal and in the bar. True when it took the key.
    pub(super) fn find_key(&mut self, id: &str, event: &KeyEvent, tx: &mut Tx) -> bool {
        let mods = event.mods;
        if !mods.cmd || mods.ctrl || mods.alt {
            return false;
        }
        match &event.key {
            Key::Command('f') if !mods.shift => self.open_find(id, tx),
            Key::Command('g' | 'G') if self.terminals.find.as_ref().is_some_and(|find| find.id == id) => self.find_step(!mods.shift),
            _ => return false,
        }
        true
    }

    fn open_find(&mut self, id: &str, tx: &mut Tx) {
        if self.terminals.find.as_ref().is_none_or(|find| find.id != id) {
            self.drop_find();
            self.terminals.find = Some(FindBar { id: id.to_owned(), edit: TextEdit::new(""), of: 0, starts: 0.0, wanted: None });
        }
        tx.focus(FIELD, false);
        tx.select_all_text(FIELD);
    }

    /// Closes the bar, and leaves the match selected.
    fn close_find(&mut self, tx: &mut Tx) {
        if let Some(id) = self.drop_find() {
            tx.focus(key(&id), false);
        }
    }

    fn drop_find(&mut self) -> Option<String> {
        let FindBar { id, .. } = self.terminals.find.take()?;
        if let Some(screen) = self.terminals.screens.get_mut(&id) {
            screen.find("");
        }
        Some(id)
    }

    /// The words changed. The nearest match shows, from the one that did or from the end of the screen.
    fn find_words(&mut self) {
        let Some(find) = &mut self.terminals.find else { return };
        let Some(screen) = self.terminals.screens.get_mut(&find.id) else { return };
        screen.find(&find.edit.text);
        (find.of, find.starts) = (screen.changes, 0.0);
        find.wanted = (!screen.find_next(false, true)).then_some(false);
    }

    /// Goes to the next match, or to the one before.
    fn find_step(&mut self, forward: bool) {
        let Some(find) = &mut self.terminals.find else { return };
        let Some(screen) = self.terminals.screens.get_mut(&find.id) else { return };
        find.wanted = (!screen.find_next(forward, false)).then_some(forward);
        self.terminals.scroll_bar.scrolled(&find.id);
    }

    /// Searches on, a slice a frame, and again once the output has rested. True when that changed what shows.
    pub(super) fn find_on(&mut self, tx: &mut Tx) -> bool {
        let Some(id) = self.terminals.find.as_ref().map(|find| find.id.clone()).filter(|id| self.terminal_shows(id)) else { return false };
        let Some(screen) = self.terminals.screens.get_mut(&id) else { return false };
        let Some(find) = &mut self.terminals.find else { return false };
        let now = tx.clock();
        if find.of != screen.changes {
            (find.of, find.starts) = (screen.changes, now + REST);
            screen.find_again();
        }
        if screen.find_is_done() {
            return false;
        }
        if now < find.starts {
            tx.wake_at(find.starts);
            return false;
        }
        let done = screen.find_more();
        tx.wake_after(std::time::Duration::ZERO);
        if done && let Some(forward) = find.wanted.take() {
            screen.find_next(forward, false);
        }
        done
    }

    fn find_field_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let Some(id) = self.terminals.find.as_ref().map(|find| find.id.clone()) else { return false };
        match &event.key {
            Key::Escape => self.close_find(tx),
            Key::Enter => self.find_step(!event.mods.shift),
            _ => return self.find_key(&id, event, tx),
        }
        true
    }
}

/// What the bar says of the matches.
fn count(found: Option<Found>) -> String {
    match found {
        None => String::new(),
        Some(Found { total: 0, .. }) => "No matches".to_owned(),
        Some(Found { total, current: Some(current) }) => format!("{current} of {total}"),
        Some(Found { total, current: None }) => format!("{total}"),
    }
}

/// The bar, while it is open over terminal `id`.
pub fn bar(s: &Comet, id: &str, screen: &Screen, k: &Kit) -> Option<El> {
    let find = s.terminals.find.as_ref().filter(|find| find.id == id)?;
    let field = TextInput::new(&find.edit)
        .placeholder("Find")
        .label("Find in the terminal")
        .width(Some(FIELD_WIDTH))
        .plain()
        .on_edit(|s: &mut Comet| &mut s.terminals.find.as_mut().expect("the bar is open").edit)
        .on_change(|s: &mut Comet, _| s.find_words())
        .on_key(|s: &mut Comet, event: &KeyEvent, tx| s.find_field_key(event, tx))
        .build(k)
        .key(FIELD)
        .autofocus();
    let button = |icon, label: &str, key: &str, act: fn(&mut Comet, &mut Tx)| IconButton::new(icon).variant(IconButtonVariant::GhostMuted).label(label).help(label).on_press_tx(act).build(k).key(key).preserve_focus_on_press(true);
    Some(
        crate::keyboard::returning(row())
            .key(BAR)
            .pin(None, Some(INSET), Some(INSET + super::PAD), None)
            .items_center()
            .gap(2.0)
            .padding(4.0)
            .radius(8.0)
            .fill(k.c.layer_02)
            .border(1.0, k.c.border_muted)
            .hit()
            .child(field)
            .child(row().w(COUNT_WIDTH).justify_end().pr(4.0).child(text(count(screen.found())).font(crate::theme::text(12.0)).color(k.c.text_muted).truncate()))
            .child(button(&crate::icons::CHEVRON_UP, "Previous match", "find-previous", |s, _| s.find_step(false)))
            .child(button(&ic::CHEVRON_DOWN, "Next match", "find-next", |s, _| s.find_step(true)))
            .child(button(&ic::XMARK_SMALL, "Close", "find-close", |s, tx| s.close_find(tx))),
    )
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{press, run, sent, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, KeyEvent, Mods, Runtime};

    fn command(rt: &mut Runtime<Comet>, c: char, shift: bool) {
        rt.key(KeyEvent { key: Key::Command(c), mods: Mods { cmd: true, shift, ..Mods::default() } });
        settle(rt);
    }

    fn found(rt: &mut Runtime<Comet>, id: &str) -> String {
        for _ in 0..6 {
            rt.frame(0.1);
        }
        super::count(rt.state.terminals.screens[id].found())
    }

    #[test]
    fn the_bar_finds_steps_and_gives_the_keyboard_back() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let of = id.clone();
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, &"one\r\ntwo\r\n".repeat(50)));
        settle(&mut rt);
        command(&mut rt, 'f', false);
        assert!(rt.state.terminals.find.as_ref().unwrap().edit.focused);
        type_words(&mut rt, "one");
        assert_eq!(found(&mut rt, &id), "50 of 50");
        press(&mut rt, Key::Enter);
        assert_eq!(found(&mut rt, &id), "1 of 50", "around the end");
        assert!(rt.state.terminals.screens[&id].history().offset > 0, "it shows");
        rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
        assert_eq!(found(&mut rt, &id), "50 of 50");
        command(&mut rt, 'g', true);
        assert_eq!(found(&mut rt, &id), "49 of 50");
        rt.update(|s: &mut Comet, tx| tx.focus(super::key(&s.terminals.find.as_ref().unwrap().id), false));
        settle(&mut rt);
        command(&mut rt, 'g', false);
        assert_eq!(found(&mut rt, &id), "50 of 50", "from the terminal too");
        let of = id.clone();
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, "one\r\n"));
        assert_eq!(found(&mut rt, &id), "50 of 51", "and over output that comes");
        command(&mut rt, 'f', false);
        press(&mut rt, Key::Escape);
        assert!(rt.find("find-bar").is_none());
        assert_eq!(rt.presented_focus_key(), Some(super::key(&id).as_str()));
        assert!(rt.state.terminals.screens[&id].shown().matches.is_empty());
        assert!(sent(&rt, "terminal.input").is_empty(), "the shell heard nothing");
    }
}
