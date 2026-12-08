//! A terminal's right-click menu.

use super::key;
use super::links::shown;
use crate::shell::Comet;
use crate::terminal::{Link, Screen, Target};
use alacritty_terminal::term::TermMode;
use rune::{El, Mods, PointerEvent, PointerPress, Tx, el};
use rune_kit::{Kit, MenuItem, context_menu};

/// The menu that is open.
pub struct Menu {
    pub id: String,
    point: PointerPress,
    /// The link it was opened over.
    link: Option<Link>,
}

impl Comet {
    /// A right press opens the menu. A program that tracks the mouse hears it instead, unless Shift is held.
    pub(super) fn open_terminal_menu(&mut self, id: &str, at: PointerEvent, mods: Mods) {
        let Some(mode) = self.terminals.screens.get(id).map(Screen::mode) else { return };
        if mods.shift || !mode.intersects(TermMode::MOUSE_MODE) {
            self.terminals.menu = Some(Menu { id: id.to_owned(), point: at.window(), link: self.terminal_link(id, at.x, at.y) });
        }
    }

    /// Closes the menu. Its terminal takes the keyboard.
    fn close_terminal_menu(&mut self, tx: &mut Tx) -> Option<Menu> {
        let menu = self.terminals.menu.take()?;
        tx.focus(key(&menu.id), false);
        Some(menu)
    }

    /// Closes the menu and does what its item does.
    fn choose(&mut self, tx: &mut Tx, act: impl FnOnce(&mut Comet, Menu, &mut Tx)) {
        if let Some(menu) = self.close_terminal_menu(tx) {
            act(self, menu, tx);
        }
    }

    pub(super) fn paste_clipboard(&self, id: &str, tx: &mut Tx) {
        let id = id.to_owned();
        tx.read_clipboard(move |s: &mut Comet, content, _| s.paste_into_terminal(&id, content.text()));
    }
}

/// What Copy Link copies.
fn words(link: Link) -> String {
    match (link.named, link.target) {
        (Some(named), _) => named,
        (None, Target::Address(url)) => url,
        (None, Target::File(file)) => file.line.map_or_else(|| file.path.clone(), |line| format!("{}:{line}", file.path)),
    }
}

/// The menu of terminal `id`, while it is open. The terminal holds what this returns, for the menu to belong to.
pub fn menu(s: &Comet, id: &str, screen: &Screen, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let menu = s.terminals.menu.as_ref().filter(|menu| menu.id == id)?;
    let item = |label: &str, act: fn(&mut Comet, Menu, &mut Tx)| MenuItem::new(label).key(label).on_select_tx(move |s: &mut Comet, tx| s.choose(tx, act));
    let mut list = context_menu("menu-of-terminal", el().absolute(0.0, 0.0), Some(menu.point));
    if let Some(link) = &menu.link {
        let open = item("Open Link", |s, menu, tx| {
            if let Some(link) = menu.link {
                s.open_terminal_link(&menu.id, &link, tx);
            }
        });
        // The text does not say where a link of the program's own goes.
        list = list
            .item(match &link.named {
                Some(target) => open.description(shown(target)),
                None => open,
            })
            .item(item("Copy Link", |_, menu, tx| tx.copy(menu.link.map(words).unwrap_or_default())))
            .separator();
    }
    if screen.has_selection() {
        list = list.item(item("Copy", |s, menu, tx| {
            if let Some(text) = s.terminals.screens.get(&menu.id).and_then(Screen::selected_text) {
                tx.copy(text);
            }
        }));
        list = list.item(item("Add to Message", |s, menu, tx| {
            if let Some(text) = s.terminals.screens.get(&menu.id).and_then(Screen::selected_text) {
                s.add_terminal_output(&menu.id, &text, tx);
            }
        }));
    }
    list = list.item(item("Paste", |s, menu, tx| s.paste_clipboard(&menu.id, tx))).item(item("Select All", |s, menu, _| {
        if let Some(screen) = s.terminals.screens.get_mut(&menu.id) {
            screen.select_all();
        }
    }));
    // A full-screen program draws its whole screen, and has no history.
    if !screen.mode().contains(TermMode::ALT_SCREEN) {
        list = list.separator().item(item("Clear", |s, menu, _| {
            if let Some(screen) = s.terminals.screens.get_mut(&menu.id) {
                screen.clear();
            }
        }));
    }
    Some(list.on_close_tx(|s: &mut Comet, tx| drop(s.close_terminal_menu(tx))).build(k, layer))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, press, run, sent, settle, window};
    use crate::shell::Comet;
    use rune::{Key, Mods, Runtime};

    /// A window with a terminal that shows `output`, right-clicked on its first word.
    fn clicked(output: &str, mods: Mods) -> (Runtime<Comet>, String) {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let (of, output) = (id.clone(), output.to_owned());
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, &output));
        settle(&mut rt);
        let [x, y, ..] = rt.presented(&super::key(&id)).unwrap().0;
        let _ = rt.state.sent();
        rt.physical_input(rune::PhysicalInput::Modifiers(mods));
        rt.secondary_down(x + 30.0, y + 5.0);
        settle(&mut rt);
        rt.secondary_up(x + 30.0, y + 5.0);
        settle(&mut rt);
        (rt, id)
    }

    #[test]
    fn a_right_click_opens_the_menu_unless_the_program_has_the_mouse() {
        let shift = Mods { shift: true, ..Mods::default() };
        let tracks = "\x1b[?1000h\x1b[?1006h";
        for (output, mods, opens) in [("", Mods::default(), true), (tracks, Mods::default(), false), (tracks, shift, true)] {
            let (rt, _) = clicked(output, mods);
            assert_eq!(rt.find("Paste").is_some(), opens, "{output:?} {mods:?}");
            assert_eq!(sent(&rt, "terminal.input").is_empty(), opens, "{output:?} {mods:?}");
        }
    }

    #[test]
    fn it_offers_what_can_be_done_there() {
        let items = |output: &str| {
            let (rt, _) = clicked(output, Mods::default());
            ["Open Link", "Copy Link", "Copy", "Paste", "Select All", "Clear"].into_iter().filter(|label| rt.find(label).is_some()).collect::<Vec<_>>()
        };
        assert_eq!(items("words"), ["Paste", "Select All", "Clear"]);
        assert_eq!(items("https://a.b/c"), ["Open Link", "Copy Link", "Paste", "Select All", "Clear"]);
        assert_eq!(items("\x1b[?1049h"), ["Paste", "Select All"]);
    }

    #[test]
    fn the_terminal_has_the_keyboard_after_the_menu() {
        let (mut rt, id) = clicked("words", Mods::default());
        press(&mut rt, Key::Escape);
        assert!(rt.state.terminals.menu.is_none());
        assert_eq!(rt.presented_focus_key(), Some(super::key(&id).as_str()));
        let (mut rt, id) = clicked("words", Mods::default());
        click(&mut rt, "Select All");
        assert!(rt.state.terminals.menu.is_none());
        assert_eq!(rt.state.terminals.screens[&id].selected_text().as_deref(), Some("words"));
        assert_eq!(rt.presented_focus_key(), Some(super::key(&id).as_str()));
    }
}
