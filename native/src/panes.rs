use crate::shell::Comet;
use rune::{Color, El, Tx, el, tok};
use rune_kit::{Kit, SplitPane};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const GAP: f32 = 8.0;
const PANES_FILE: &str = "panes.json";
const SAVE_DELAY: Duration = Duration::from_millis(1000);
// The sidebar is 320 points wide in a window of 1280, where the two sides share 1256.
const SIDEBAR_RATIO: f32 = 320.0 / 1256.0;
const SESSION_RATIO: f32 = 0.5;
const SIDEBAR_MIN: f32 = 136.0;
const SESSION_MIN: f32 = 400.0;
const VIEW_PANE_MIN: f32 = 320.0;
const PILL: (f32, f32) = (4.0, 40.0);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Ratios {
    // The sidebar's share of the row.
    sidebar_ratio: f32,
    // The thread's share of what it and the view pane have.
    session_ratio: f32,
}

impl Default for Ratios {
    fn default() -> Ratios {
        Ratios { sidebar_ratio: SIDEBAR_RATIO, session_ratio: SESSION_RATIO }
    }
}

impl Ratios {
    fn usable(self) -> Ratios {
        let or = |ratio: f32, default: f32| if ratio > 0.0 && ratio < 1.0 { ratio } else { default };
        Ratios { sidebar_ratio: or(self.sidebar_ratio, SIDEBAR_RATIO), session_ratio: or(self.session_ratio, SESSION_RATIO) }
    }
}

#[derive(Debug, Default)]
pub struct Panes {
    ratios: Ratios,
    file: Option<PathBuf>,
    saved: Ratios,
    changed: Option<Instant>,
}

impl Panes {
    pub fn load() -> Panes {
        Panes::load_from(crate::instance::home().join(PANES_FILE))
    }

    fn load_from(file: PathBuf) -> Panes {
        let read: Ratios = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        let ratios = read.usable();
        Panes { ratios, saved: ratios, file: Some(file), changed: None }
    }

    fn change(&mut self, change: impl FnOnce(&mut Ratios)) {
        change(&mut self.ratios);
        self.changed = (self.ratios != self.saved).then(Instant::now);
    }

    fn reset(&mut self, change: impl FnOnce(&mut Ratios), tx: &mut Tx) {
        self.change(change);
        tx.animated();
        tx.motion(tok::motion::GLIDE);
    }

    fn save(&mut self) {
        if self.changed.take().is_none() {
            return;
        }
        if let Some(file) = &self.file {
            crate::instance::write(file, &self.ratios);
        }
        self.saved = self.ratios;
    }

    // Both splits are there even with a side closed. Rune keys an element by its path, so a split that comes and
    // goes around the thread would build it again, and it would lose its focus and its scroll place.
    pub fn split(&self, sidebar: Option<El>, session: El, pane: Option<El>, k: &Kit) -> El {
        let (has_sidebar, has_pane) = (sidebar.is_some(), pane.is_some());
        let ratio = if has_pane { self.ratios.session_ratio } else { 1.0 };
        let session = SplitPane::horizontal(ratio, session, pane.unwrap_or_else(el))
            .key("session-split")
            .label("Resize view pane")
            .min_sizes(SESSION_MIN, if has_pane { VIEW_PANE_MIN } else { 0.0 })
            .on_change(|s: &mut Comet, ratio| s.panes.change(|r| r.session_ratio = ratio))
            .on_double_press_tx(|s: &mut Comet, tx| s.panes.reset(|r| r.session_ratio = SESSION_RATIO, tx));
        let ratio = if has_sidebar { self.ratios.sidebar_ratio } else { 0.0 };
        let rest_min = if has_pane { SESSION_MIN + GAP + VIEW_PANE_MIN } else { SESSION_MIN };
        let row = SplitPane::horizontal(ratio, sidebar.unwrap_or_else(el), divided(session, has_pane, k))
            .key("sidebar-split")
            .label("Resize sidebar")
            .min_sizes(if has_sidebar { SIDEBAR_MIN } else { 0.0 }, rest_min)
            .on_change(|s: &mut Comet, ratio| s.panes.change(|r| r.sidebar_ratio = ratio))
            .on_double_press_tx(|s: &mut Comet, tx| s.panes.reset(|r| r.sidebar_ratio = SIDEBAR_RATIO, tx));
        divided(row, has_sidebar, k)
    }
}

fn divided(split: SplitPane, open: bool, k: &Kit) -> El {
    if !open {
        return split.divider_width(0.0).disabled(true).build(k);
    }
    let pill = el().w(PILL.0).h(PILL.1).radius(PILL.0 / 2.0).fill(k.c.icon_muted).group_opacity(0.0, 1.0);
    split.divider_width(GAP).divider_color(Color::TRANSPARENT).active_color(Color::TRANSPARENT).handle_overlay(pill).build(k)
}

pub fn poll(s: &mut Comet, tx: &mut Tx) {
    let Some(at) = s.panes.changed else { return };
    match SAVE_DELAY.checked_sub(at.elapsed()) {
        Some(left) if !left.is_zero() => tx.wake_after(left),
        _ => s.panes.save(),
    }
}

pub fn quitting(s: &mut Comet) {
    s.panes.save();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboard::COMPOSER;
    use crate::keyboard::tests::{click, get, message, run, settle, type_words, window};
    use rune::{Pick, Runtime};
    use serde_json::json;
    use std::path::Path;

    const ROW: f32 = 1264.0;

    fn folder(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("comet-panes-{test}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn loaded(file: &Path, text: &str) -> Ratios {
        std::fs::write(file, text).unwrap();
        Panes::load_from(file.to_owned()).ratios
    }

    fn on_disk(file: &Path) -> Ratios {
        serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
    }

    fn toggle_pane(rt: &mut Runtime<Comet>) {
        run(rt, |s, _| s.toggle_panel());
    }

    fn set_sidebar(rt: &mut Runtime<Comet>, open: bool) {
        let sidebar = open.then(|| json!({ "id": "guide.s", "title": "Guide", "plugin": "guide", "root": 1 }));
        get(rt, message(json!({ "type": "layout", "tabId": "t", "layout": { "sidebar": sidebar, "panels": [], "cards": [] } })));
    }

    fn opened(panes: Panes) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.panes = panes);
        toggle_pane(&mut rt);
        rt
    }

    fn rect(rt: &Runtime<Comet>, key: &str) -> [f32; 4] {
        rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key} shows")).rect
    }

    fn width(rt: &Runtime<Comet>, key: &str) -> f32 {
        rect(rt, key)[2]
    }

    fn near(a: f32, b: f32) -> bool {
        (a - b).abs() < 1.0
    }

    fn drag(rt: &mut Runtime<Comet>, handle: &str, dx: f32) {
        let (x, y) = rt.find(handle).unwrap_or_else(|| panic!("{handle} shows"));
        rt.pointer_down(x, y);
        for step in 1..=4 {
            rt.pointer_move(x + dx * step as f32 / 4.0, y);
            rt.frame(1.0 / 60.0);
        }
        rt.pointer_up(x + dx, y);
        settle(rt);
    }

    #[test]
    fn ratios_load_from_the_device_and_a_bad_one_reads_as_unset() {
        let dir = folder("load");
        let file = dir.join(PANES_FILE);
        let unset = Ratios::default();
        assert_eq!(Panes::load_from(file.clone()).ratios, unset, "missing");
        assert_eq!(loaded(&file, "{ broken"), unset);
        assert_eq!(loaded(&file, r#"{ "sidebar": 280.5, "session": 0.4 }"#), unset, "the points of an older Comet");
        assert_eq!(loaded(&file, r#"{ "sidebarRatio": 0.2, "sessionRatio": 0.6 }"#), Ratios { sidebar_ratio: 0.2, session_ratio: 0.6 });
        assert_eq!(loaded(&file, r#"{ "sidebarRatio": 0.2 }"#), Ratios { sidebar_ratio: 0.2, ..unset });
        assert_eq!(loaded(&file, r#"{ "sidebarRatio": -0.1, "sessionRatio": 1 }"#), unset);
        assert_eq!(loaded(&file, r#"{ "sidebarRatio": 280, "sessionRatio": 0.6 }"#), Ratios { session_ratio: 0.6, ..unset });
        assert_eq!(loaded(&file, r#"{ "sidebarRatio": 1e39, "sessionRatio": 0 }"#), unset);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_drag_is_saved_on_the_device_a_while_after_it_ends_and_at_once_on_quit() {
        let dir = folder("drag");
        let file = dir.join(PANES_FILE);
        let mut rt = opened(Panes::load_from(file.clone()));
        drag(&mut rt, "session-split-handle", -30.0);
        let dragged = rt.state.panes.ratios;
        assert!(dragged.session_ratio < SESSION_RATIO);
        assert!(!file.exists(), "it waits");
        *rt.state.panes.changed.as_mut().unwrap() -= SAVE_DELAY;
        poll(&mut rt.state, &mut Tx::default());
        assert_eq!(on_disk(&file), dragged);
        assert!(rt.state.panes.changed.is_none());

        drag(&mut rt, "session-split-handle", -40.0);
        let last = rt.state.panes.ratios;
        assert_ne!(last, dragged);
        quitting(&mut rt.state);
        assert_eq!(on_disk(&file), last);
        assert_eq!(Panes::load_from(file).ratios, last);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_cancelled_drag_puts_the_panes_back_and_saves_nothing() {
        let mut rt = opened(Panes::default());
        let (x, y) = rt.find("session-split-handle").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_move(x - 100.0, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.panes.changed.is_some());
        rt.cancel_pointer();
        settle(&mut rt);
        assert_eq!(rt.state.panes.ratios, Ratios::default());
        assert!(rt.state.panes.changed.is_none());
    }

    #[test]
    fn the_panes_start_at_their_defaults_and_keep_their_minimums() {
        let mut rt = opened(Panes::default());
        assert!(near(width(&rt, "session-card"), (ROW - GAP) / 2.0) && near(width(&rt, "panel-card"), (ROW - GAP) / 2.0));
        set_sidebar(&mut rt, true);
        assert!(near(width(&rt, "sidebar"), 320.0));
        assert!(near(width(&rt, "session-card"), width(&rt, "panel-card")));

        drag(&mut rt, "session-split-handle", 2000.0);
        assert!(near(width(&rt, "panel-card"), VIEW_PANE_MIN));
        drag(&mut rt, "session-split-handle", -2000.0);
        assert!(near(width(&rt, "session-card"), SESSION_MIN));
        drag(&mut rt, "sidebar-split-handle", 2000.0);
        assert!(near(width(&rt, "session-card"), SESSION_MIN) && near(width(&rt, "panel-card"), VIEW_PANE_MIN));
        drag(&mut rt, "sidebar-split-handle", -2000.0);
        assert!(near(width(&rt, "sidebar"), SIDEBAR_MIN));
        toggle_pane(&mut rt);
        drag(&mut rt, "sidebar-split-handle", 2000.0);
        assert!(near(width(&rt, "session-card"), SESSION_MIN), "the sidebar takes all the thread can spare");
    }

    #[test]
    fn a_closed_side_leaves_no_gap_and_takes_no_pointer() {
        let rt = window();
        let thread = rect(&rt, "session-card");
        assert!(near(thread[0], GAP) && near(thread[2], ROW), "{thread:?}");
        let middle = thread[1] + thread[3] / 2.0;
        for (handle, x) in [("sidebar-split-handle", thread[0] + 1.0), ("session-split-handle", thread[0] + thread[2] - 1.0)] {
            let hit = rt.element_at_with(x, middle, Pick { interactive: true, ..Pick::default() }).map(|hit| hit.path.to_string());
            assert!(hit.as_ref().is_none_or(|path| !path.contains(handle)), "{hit:?}");
        }
    }

    #[test]
    fn the_thread_stays_mounted_as_the_sides_open_and_close() {
        let mut rt = window();
        let items: Vec<_> = (0..60).map(|i| json!({ "type": "text", "id": format!("x{i}"), "text": "A reply", "done": true })).collect();
        let rows: Vec<_> = (0..60).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": items })));
        get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": rows })));
        click(&mut rt, COMPOSER);
        type_words(&mut rt, "half a thought");
        let (x, y) = rt.find("thread-t").unwrap();
        rt.wheel(x, y, 600.0);
        settle(&mut rt);
        let path = |rt: &Runtime<Comet>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap().path;
        let row = rt.state.threads.get("t").unwrap().place.visible[2].clone();
        let (at, card) = (rect(&rt, &row)[1], path(&rt, "session-card"));
        for step in 0..4 {
            match step {
                0 | 2 => toggle_pane(&mut rt),
                1 => set_sidebar(&mut rt, true),
                _ => set_sidebar(&mut rt, false),
            }
            assert_eq!(path(&rt, "session-card"), card);
            assert!(near(rect(&rt, &row)[1], at), "{row} moved in step {step}");
            assert_eq!(rt.presented_focus_key(), Some(COMPOSER), "step {step}");
        }
        type_words(&mut rt, "!");
        assert_eq!(rt.state.drafts.text("t"), "half a thought!");
    }

    #[test]
    fn a_double_click_on_a_divider_puts_its_split_back() {
        let mut panes = Panes { ratios: Ratios { session_ratio: 0.7, sidebar_ratio: 0.4 }, ..Panes::default() };
        let mut rt = window();
        rt.update(|s, _| std::mem::swap(&mut s.panes, &mut panes));
        rt.update(|s, tx| s.panes.reset(|r| r.session_ratio = SESSION_RATIO, tx));
        assert_eq!((rt.state.panes.ratios.session_ratio, rt.state.panes.ratios.sidebar_ratio), (SESSION_RATIO, 0.4));
    }
}
