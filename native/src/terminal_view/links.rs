//! The links of a terminal. ⌘ underlines the one under the pointer, and a ⌘ click opens it.

use super::PAD;
use crate::shell::Comet;
use crate::terminal::{Link, Spot, Target};
use rune::{Drag, El, Phase, PointerButton, Tx, el};
use rune_kit::Kit;

/// The line under a link, in points.
const UNDERLINE: f32 = 1.0;
/// How much of a link's target its help shows, in characters.
const SHOWN: usize = 100;

/// The pointer and the link under it.
#[derive(Default)]
pub struct Pointed {
    /// The terminal under the pointer, and where in it the pointer is, in the terminal's own points.
    at: Option<(String, (f32, f32))>,
    /// Last checked terminal cell & screen revision so ⌘-hover avoids `stat()` syscalls within the same cell.
    checked: Option<(String, Spot, u64)>,
    /// The terminal's link there, while ⌘ is held.
    link: Option<(String, Link)>,
    /// The link a ⌘ click is down on.
    pressed: Option<Link>,
}

impl Pointed {
    pub fn keep(&mut self, listed: impl Fn(&String) -> bool) {
        self.at.take_if(|(id, _)| !listed(id));
        self.checked.take_if(|(id, _, _)| !listed(id));
        self.link.take_if(|(id, _)| !listed(id));
    }
}

impl Comet {
    /// The pointer moved over a terminal. True when that may show a link.
    pub(super) fn point_at(&mut self, id: &str, x: f32, y: f32) -> bool {
        self.terminals.pointed.at = Some((id.to_owned(), (x, y)));
        self.cmd_held()
    }

    /// The pointer left the terminals. True when that may hide a link.
    pub(super) fn point_away(&mut self) -> bool {
        self.terminals.pointed.at = None;
        self.terminals.pointed.link.is_some()
    }

    /// Looks for the link under the pointer, only while ⌘ is held. True when that changed.
    pub(super) fn follow_link(&mut self) -> bool {
        let Some((id, (x, y))) = self.terminals.pointed.at.as_ref().filter(|(id, _)| self.cmd_held() && self.terminal_shows(id)).cloned() else {
            self.terminals.pointed.checked = None;
            return self.terminals.pointed.link.take().is_some();
        };
        let spot = self.terminals.spot(x, y);
        let changes = self.terminals.screens.get(&id).map_or(0, |screen| screen.changes);
        if self.terminals.pointed.checked.as_ref().is_some_and(|(cid, cspot, cchanges)| *cid == id && *cspot == spot && *cchanges == changes) {
            return false;
        }
        let link = self.terminal_link(&id, x, y).map(|found| (id.clone(), found));
        self.terminals.pointed.checked = Some((id, spot, changes));
        let changed = self.terminals.pointed.link != link;
        self.terminals.pointed.link = link;
        changed
    }

    /// The link at a point of a terminal. One to a file is a link only while that file is there.
    pub(super) fn terminal_link(&self, id: &str, x: f32, y: f32) -> Option<Link> {
        let link = self.terminals.screens.get(id)?.link_at(self.terminals.spot(x, y))?;
        let there = match &link.target {
            Target::Address(_) => true,
            Target::File(file) => {
                let path = match (file.path.strip_prefix("~/"), crate::format::home_dir()) {
                    (Some(rest), Some(home)) => format!("{home}/{rest}"),
                    _ => self.absolute(&self.workspace.tab_of_terminal(id)?.id, &file.path)?,
                };
                std::path::Path::new(&path).is_file()
            }
        };
        there.then_some(link)
    }

    /// Opens an address in the browser, and a file in the pane as a reply's link does.
    pub(super) fn open_terminal_link(&mut self, id: &str, link: &Link, tx: &mut Tx) {
        match &link.target {
            Target::Address(url) => crate::reply::open_link(self, url, tx),
            Target::File(file) => {
                if let Some(tab) = self.workspace.tab_of_terminal(id).map(|tab| tab.id.clone()) {
                    self.open_named_file(&tab, &file.path, file.line);
                }
            }
        }
    }

    /// A press with ⌘ on a link, which opens it once it is released there. True when the press is the link's.
    pub(super) fn press_link(&mut self, id: &str, d: &Drag, tx: &mut Tx) -> bool {
        match d.phase {
            Phase::Down => {
                let presses = self.cmd_held() && tx.button() == PointerButton::Primary;
                self.terminals.pointed.pressed = presses.then(|| self.terminal_link(id, d.x, d.y)).flatten();
                self.terminals.pointed.pressed.is_some()
            }
            Phase::Move => self.terminals.pointed.pressed.is_some(),
            Phase::Up => {
                let Some(pressed) = self.terminals.pointed.pressed.take() else { return false };
                if !d.cancelled() && self.terminal_link(id, d.x, d.y).as_ref() == Some(&pressed) {
                    self.open_terminal_link(id, &pressed, tx);
                }
                true
            }
        }
    }
}

/// What is under the pointer in terminal `id`, when that is a link.
pub fn pointed<'a>(s: &'a Comet, id: &str) -> Option<&'a Link> {
    s.terminals.pointed.link.as_ref().filter(|(of, _)| of == id).map(|(_, link)| link)
}

/// The line under a link. It is over the grid, whose rows stay as they are. A target the program gave and did not
/// write out shows in the help.
pub fn underline(s: &Comet, link: &Link, k: &Kit) -> Vec<El> {
    let (width, height) = (s.terminals.cell.width, s.terminals.cell.height);
    let runs = link.cells.iter().enumerate().map(|(i, run)| {
        let line = el().absolute(0.0, height - UNDERLINE).size((run.to + 1 - run.from) as f32 * width, UNDERLINE).fill(k.c.text_base);
        let cells = el().key(format!("link-{i}")).absolute(PAD + run.from as f32 * width, run.row as f32 * height).size((run.to + 1 - run.from) as f32 * width, height).child(line);
        match link.named.as_ref().filter(|_| i == 0) {
            Some(target) => cells.help(shown(target)).help_delay(0.0).help_open(true),
            None => cells,
        }
    });
    runs.collect()
}

/// A target as it shows before it opens, cut where it runs too long to read.
pub fn shown(target: &str) -> String {
    match target.char_indices().nth(SHOWN) {
        Some((end, _)) => format!("{}…", &target[..end]),
        None => target.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{run, sent, settle, window};
    use crate::shell::Comet;
    use rune::{Mods, Runtime};

    /// A window with a terminal that shows `output`, in a project with the file `src/a.rs`.
    fn shown(output: &str) -> (Runtime<Comet>, (f32, f32)) {
        let dir = std::env::temp_dir().join("comet terminal links");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.rs"), "").unwrap();
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let project = dir.to_str().unwrap().to_owned();
        rt.update(move |s: &mut Comet, _| s.edit(|w| w.change_tab(&w.tabs[0].id.clone(), |t| t.project = project)));
        let (of, output) = (id.clone(), output.to_owned());
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, &output));
        settle(&mut rt);
        let [x, y, ..] = rt.presented(&super::super::key(&id)).unwrap().0;
        (rt, (x, y))
    }

    fn hold(rt: &mut Runtime<Comet>, cmd: bool) {
        rt.update(move |s, tx| crate::shell::modifiers(s, Mods { cmd, ..Mods::default() }, tx));
        settle(rt);
    }

    #[test]
    fn a_file_that_is_there_underlines_under_command_and_a_click_opens_it() {
        let (mut rt, (x, y)) = shown("src/a.rs:4 src/b.rs:4");
        let (x, y) = (x + 30.0, y + 5.0);
        rt.pointer_move(x, y);
        settle(&mut rt);
        assert!(rt.find("link-0").is_none());
        hold(&mut rt, true);
        assert!(rt.find("link-0").is_some());
        rt.pointer_down(x, y);
        settle(&mut rt);
        assert!(sent(&rt, "file.find").is_empty());
        rt.pointer_up(x, y);
        settle(&mut rt);
        let found = sent(&rt, "file.find");
        assert_eq!((found.len(), found[0]["path"].as_str()), (1, Some("src/a.rs")));
        hold(&mut rt, false);
        assert!(rt.find("link-0").is_none());
        hold(&mut rt, true);
        rt.pointer_move(x + 80.0, y);
        settle(&mut rt);
        assert!(rt.find("link-0").is_none(), "no file is there");
    }

    #[test]
    fn a_program_that_tracks_the_mouse_hears_no_command_click_on_a_link() {
        let (mut rt, (x, y)) = shown("\x1b[?1000h\x1b[?1006hsrc/a.rs");
        let _ = rt.state.sent();
        hold(&mut rt, true);
        rt.pointer_down(x + 30.0, y + 5.0);
        settle(&mut rt);
        rt.pointer_up(x + 30.0, y + 5.0);
        settle(&mut rt);
        let sent = rt.state.sent();
        assert!(sent.iter().any(|m| m["type"] == "file.find") && !sent.iter().any(|m| m["type"] == "terminal.input"));
    }
}
