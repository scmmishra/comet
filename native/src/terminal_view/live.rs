#![cfg(test)]
// Windows of the app on a real core, with real shells, as a person at two windows would see them.
use super::*;
use crate::composer::Drafts;
use crate::core::Core;
use crate::core::tests::{another_window, seeded_home, test_core};
use crate::core::Event;
use crate::terminal::Row;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

const ID: &str = "term";
const SIZE: Size = Size { cols: 60, rows: 10 };
const WAIT: Duration = Duration::from_secs(20);

struct Window {
    s: Comet,
    events: Receiver<Event>,
}

impl Window {
    fn on(core: Core) -> Window {
        let (send, events) = mpsc::channel();
        let s = Comet::new(core.clone(), Drafts::default());
        core.start(move |event| {
            let _ = send.send(event);
        });
        Window { s, events }
    }

    fn take(&mut self) {
        while let Ok(event) = self.events.try_recv() {
            let _ = self.s.receive(event);
        }
    }

    fn open(&mut self) {
        self.s.terminals.drawn(false);
        self.s.tell_host();
        self.s.start_shell(ID, SIZE);
    }

    fn type_in(&mut self, text: &str) {
        self.s.type_to_shell(ID, text.to_owned());
    }

    fn screen(&self) -> &crate::terminal::Screen {
        &self.s.terminals.screens[ID]
    }

    fn rows(&self) -> Vec<Row> {
        self.screen().shown().rows.clone()
    }

    fn text(&self) -> String {
        self.rows().iter().map(|row| row.text.trim_end().to_owned()).collect::<Vec<_>>().join("\n")
    }
}

struct Live {
    home: PathBuf,
    core: Core,
    windows: Vec<Window>,
}

impl Live {
    fn start(test: &str) -> Live {
        let home = seeded_home(test);
        seed_terminal(&home);
        let core = test_core(test, &home);
        let mut live = Live { home, core: core.clone(), windows: vec![Window::on(core)] };
        live.until("the first window connects", |w| w[0].s.core_info.is_some());
        live.windows[0].open();
        live
    }

    fn another(&mut self) -> usize {
        self.windows.push(Window::on(another_window(&self.core)));
        let at = self.windows.len() - 1;
        self.until("the next window connects", |w| w[at].s.core_info.is_some());
        self.windows[at].open();
        at
    }

    fn until(&mut self, what: &str, done: impl Fn(&[Window]) -> bool) {
        let deadline = Instant::now() + WAIT;
        loop {
            for window in &mut self.windows {
                window.take();
            }
            if done(&self.windows) {
                return;
            }
            assert!(Instant::now() < deadline, "waited in vain for {what}: {:#?}", self.windows.iter().map(Window::text).collect::<Vec<_>>());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn same(&mut self, what: &str) {
        self.until(what, |w| w.windows(2).all(|pair| pair[0].rows() == pair[1].rows() && pair[0].screen().shown().cursor == pair[1].screen().shown().cursor));
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.core.stop_and_shutdown();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn seed_terminal(home: &Path) {
    let window = home.join("native").join("window.json");
    let mut saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&window).unwrap()).unwrap();
    saved["tabs"][0]["terminals"] = serde_json::json!([{ "id": ID, "title": "Terminal" }]);
    saved["active"] = "a".into();
    std::fs::write(window, saved.to_string()).unwrap();
}

#[test]
fn two_windows_show_one_screen_through_output_a_reopen_a_clear_and_the_shell_s_end() {
    let mut live = Live::start("live-screens");
    live.windows[0].type_in("printf 'old-%s\\n' $((1+1)) $((1+2))\r");
    live.until("the old lines", |w| w[0].text().contains("old-3"));

    let second = live.another();
    live.same("the second window to start from the first's screen");
    assert!(live.windows[second].text().contains("old-2"));
    assert!(live.windows[0].screen().title.is_some());
    assert_eq!(live.windows[second].screen().title, live.windows[0].screen().title);

    live.windows[0].s.clear_terminal(ID);
    live.until("the clear in both windows", |w| w.iter().all(|w| !w.text().contains("old-")));
    live.same("both windows to clear the same lines");
    live.windows[second].type_in("echo after-$((40+2))\r");
    live.until("the line after the clear", |w| w.iter().all(|w| w.text().contains("after-42")));
    live.same("both windows to show the line after the clear");

    live.windows[0].type_in("kill -KILL $$\r");
    live.until("the shell's end in both windows", |w| w.iter().all(|w| w.text().contains("[Process exited with code")));
    live.same("both windows to show the end once");
    for window in &live.windows {
        assert_eq!(window.text().matches("[Process exited with code").count(), 1, "{}", window.text());
        assert!(window.s.terminals.shells.get(ID) == Some(&Shell::Ended));
    }
}

#[test]
fn a_window_that_opens_a_full_screen_program_later_gets_its_screen_title_and_modes_and_both_leave_it_together() {
    let mut live = Live::start("live-full");
    live.windows[0].type_in("printf '\\033]0;full-%s\\007\\033[?1049h\\033[?1h\\033[>1u\\033[HFULL-%s' 42 42; read x; printf '\\033[<u\\033[?1l\\033[?1049l'\r");
    live.until("the program's screen", |w| w[0].text().starts_with("FULL-42") && w[0].screen().mode().alt_screen);

    let second = live.another();
    live.same("the second window to start from the program's screen");
    let (first, later) = (live.windows[0].screen().mode(), live.windows[second].screen().mode());
    assert_eq!(later, first);
    assert!(later.alt_screen && later.app_cursor);
    assert_eq!(later.kitty, 1);
    assert_eq!(live.windows[second].screen().title.as_deref(), Some("full-42"));

    live.windows[second].type_in("\r");
    live.until("the program to leave", |w| w.iter().all(|w| !w.screen().mode().alt_screen && w.screen().mode().kitty == 0));
    live.same("both windows to show the shell again");
    assert!(live.windows[0].text().contains("FULL-%s"), "the shell's own screen comes back: {}", live.windows[0].text());
    assert_eq!(live.windows[second].screen().mode(), live.windows[0].screen().mode());
}

#[test]
fn a_program_that_asks_hears_one_answer_from_the_core_whatever_the_windows_on_it() {
    let mut live = Live::start("live-answers");
    live.another();
    let script = live.home.join("project").join("ask.sh");
    std::fs::write(&script, "stty raw -echo\nprintf '\\033[6n'\nIFS= read -r -d R -t 2 a\nIFS= read -r -d R -t 1 b\nstty sane\nprintf 'one[%s] two[%s]\\n' \"${a#*[}\" \"${b#*[}\"\n").unwrap();
    live.windows[0].type_in(&format!("/bin/bash {}\r", script.display()));
    live.until("the program's report", |w| w.iter().all(|w| w.text().contains("two[")));
    let report = live.windows[0].text();
    let line = report.lines().find(|line| line.starts_with("one[")).unwrap_or_default().to_owned();
    let (one, two) = line.split_once(" two[").unwrap();
    assert!(one.strip_prefix("one[").unwrap().trim_end_matches(']').split(';').all(|n| n.parse::<u16>().is_ok()), "{line}");
    assert_eq!(two, "]", "no window answers as well: {line}");
}
