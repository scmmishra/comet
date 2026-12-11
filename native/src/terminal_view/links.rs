
use super::PAD;
use crate::protocol::ClientMessage;
use crate::shell::Comet;
use crate::terminal::{Link, Spot, Target};
use rune::{Drag, El, Phase, PointerButton, Tx, el};
use rune_kit::Kit;
use std::collections::HashMap;

const UNDERLINE: f32 = 1.0;
const SHOWN: usize = 100;

#[derive(Default)]
pub struct Pointed {
    at: Option<(String, (f32, f32))>,
    checked: Option<(String, Spot, u64)>,
    link: Option<(String, Link)>,
    pressed: Option<Link>,
    // A file link underlines only once the core says the file is there. `None` waits for its answer.
    file_checks: HashMap<(Option<String>, String), Option<bool>>,
}

impl Pointed {
    pub fn keep(&mut self, listed: impl Fn(&String) -> bool) {
        self.at.take_if(|(id, _)| !listed(id));
        self.checked.take_if(|(id, _, _)| !listed(id));
        self.link.take_if(|(id, _)| !listed(id));
    }

    pub fn clear_checks(&mut self) {
        self.file_checks.clear();
        self.checked = None;
    }
}

impl Comet {
    pub(super) fn point_at(&mut self, id: &str, x: f32, y: f32) -> bool {
        self.terminals.pointed.at = Some((id.to_owned(), (x, y)));
        self.cmd_held()
    }

    pub(super) fn point_away(&mut self) -> bool {
        self.terminals.pointed.at = None;
        self.terminals.pointed.link.is_some()
    }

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

    pub(super) fn terminal_link(&mut self, id: &str, x: f32, y: f32) -> Option<Link> {
        let link = self.terminals.screens.get(id)?.link_at(self.terminals.spot(x, y), self.core_hostname())?;
        let Target::File(file) = &link.target else { return Some(link) };
        let project = if file.path.starts_with('/') || file.path.starts_with("~/") { None } else { Some(self.workspace.tab_of_terminal(id)?.project.clone()) };
        let key = (project, file.path.clone());
        match self.terminals.pointed.file_checks.get(&key) {
            Some(Some(true)) => Some(link),
            Some(_) => None,
            None => {
                self.terminals.pointed.file_checks.insert(key.clone(), None);
                let (project, path) = key;
                self.tell(ClientMessage::FileCheck { project, path, req_id: None });
                None
            }
        }
    }

    pub fn take_file_checked(&mut self, project: Option<String>, path: String, exists: bool) -> bool {
        self.terminals.pointed.file_checks.insert((project, path), Some(exists));
        self.terminals.pointed.checked = None;
        self.follow_link()
    }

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

    pub(super) fn press_link(&mut self, id: &str, d: &Drag, tx: &mut Tx) -> bool {
        match d.phase {
            Phase::Down => {
                let presses = self.cmd_held() && tx.button() == PointerButton::Primary;
                self.terminals.pointed.pressed = if presses { self.terminal_link(id, d.x, d.y) } else { None };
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

pub fn pointed<'a>(s: &'a Comet, id: &str) -> Option<&'a Link> {
    s.terminals.pointed.link.as_ref().filter(|(of, _)| of == id).map(|(_, link)| link)
}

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

pub fn shown(target: &str) -> String {
    match target.char_indices().nth(SHOWN) {
        Some((end, _)) => format!("{}…", &target[..end]),
        None => target.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::keyboard::tests::{get, run, sent, settle, window};
    use crate::protocol::CoreMessage;
    use crate::shell::Comet;
    use rune::{Mods, Runtime};

    fn shown(output: &str) -> (Runtime<Comet>, (f32, f32)) {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let (of, output) = (id.clone(), output.to_owned());
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, &output));
        settle(&mut rt);
        let _ = rt.state.sent();
        let [x, y, ..] = rt.presented(&super::super::key(&id)).unwrap().0;
        (rt, (x, y))
    }

    fn hold(rt: &mut Runtime<Comet>, cmd: bool) {
        rt.update(move |s, tx| crate::shell::modifiers(s, Mods { cmd, ..Mods::default() }, tx));
        settle(rt);
    }

    fn checked(rt: &mut Runtime<Comet>, project: Option<&str>, path: &str, exists: bool) {
        get(rt, Event::Message(CoreMessage::FileChecked { project: project.map(str::to_owned), path: path.to_owned(), exists }));
        settle(rt);
    }

    #[test]
    fn a_file_the_core_finds_underlines_under_command_and_a_click_opens_it() {
        let (mut rt, (x, y)) = shown("src/a.rs:4 src/b.rs:4");
        let (x, y) = (x + 30.0, y + 5.0);
        rt.pointer_move(x, y);
        settle(&mut rt);
        assert!(rt.find("link-0").is_none());
        assert!(sent(&rt, "file.check").is_empty(), "no check before command is held");
        hold(&mut rt, true);
        let asked = sent(&rt, "file.check");
        assert_eq!((asked.len(), asked[0]["project"].as_str(), asked[0]["path"].as_str()), (1, Some("/code/x"), Some("src/a.rs")));
        assert!(rt.find("link-0").is_none(), "a file waits for the core");
        checked(&mut rt, Some("/code/x"), "src/a.rs", true);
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
        assert!(rt.find("link-0").is_some());
        assert!(sent(&rt, "file.check").is_empty(), "an answer is kept");
        rt.pointer_move(x + 80.0, y);
        settle(&mut rt);
        assert_eq!(sent(&rt, "file.check")[0]["path"].as_str(), Some("src/b.rs"));
        checked(&mut rt, Some("/code/x"), "src/b.rs", false);
        assert!(rt.find("link-0").is_none(), "no file is there");
    }

    #[test]
    fn a_turn_that_ends_asks_again() {
        let (mut rt, (x, y)) = shown("/abs/a.rs");
        rt.pointer_move(x + 30.0, y + 5.0);
        hold(&mut rt, true);
        let asked = sent(&rt, "file.check");
        assert_eq!((asked[0].get("project"), asked[0]["path"].as_str()), (None, Some("/abs/a.rs")), "an absolute path needs no project");
        checked(&mut rt, None, "/abs/a.rs", false);
        assert!(rt.find("link-0").is_none());
        rt.update(|s, _| s.terminals.pointed.clear_checks());
        hold(&mut rt, false);
        hold(&mut rt, true);
        assert_eq!(sent(&rt, "file.check").len(), 1);
        checked(&mut rt, None, "/abs/a.rs", true);
        assert!(rt.find("link-0").is_some());
    }

    #[test]
    fn a_program_that_tracks_the_mouse_hears_no_command_click_on_a_link() {
        let (mut rt, (x, y)) = shown("\x1b[?1000h\x1b[?1006hsrc/a.rs");
        hold(&mut rt, true);
        rt.pointer_move(x + 30.0, y + 5.0);
        settle(&mut rt);
        checked(&mut rt, Some("/code/x"), "src/a.rs", true);
        let _ = rt.state.sent();
        rt.pointer_down(x + 30.0, y + 5.0);
        settle(&mut rt);
        rt.pointer_up(x + 30.0, y + 5.0);
        settle(&mut rt);
        let sent = rt.state.sent();
        assert!(sent.iter().any(|m| m["type"] == "file.find") && !sent.iter().any(|m| m["type"] == "terminal.input"));
    }
}
