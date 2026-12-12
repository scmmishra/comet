//! rune-kit's resize grip lives inside its `SplitView`, a whole window of another shape, so the handle
//! here is Comet's own, after `@opencode/ui`'s `ResizeHandle`.

use crate::protocol::PaneWidths;
use crate::shell::Comet;
use rune::{Anim, CubicBezier, Curve, Cursor, Drag, Easing, El, Phase, Tx, col, el};
use rune_kit::Kit;
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub const GAP: f32 = 8.0;
const PANES_FILE: &str = "panes.json";
const SAVE_DELAY: Duration = Duration::from_millis(1000);
const SIDEBAR_WIDTH: f32 = 320.0;
const SIDEBAR_MIN: f32 = 136.0;
const SIDEBAR_MAX: f32 = 640.0;
const SESSION_MIN: f32 = 400.0;
const VIEW_PANE_MIN: f32 = 320.0;
const PILL: (f32, f32) = (4.0, 40.0);
const PILL_DELAY: f32 = 0.2;
const PILL_IN: f32 = 0.15;
const PILL_OUT: f32 = 0.11;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Edge {
    Sidebar,
    Session,
}

#[derive(Debug, Default)]
pub struct Panes {
    widths: PaneWidths,
    held: Option<(Edge, PaneWidths)>,
    file: Option<PathBuf>,
    // True once the device holds its own widths, so the core's legacy copy may no longer seed them.
    from_disk: bool,
    saved: PaneWidths,
    changed: Option<Instant>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed {
    pub sidebar: Option<f32>,
    pub session: Option<f32>,
    session_max: Option<f32>,
}

impl Panes {
    pub fn load() -> Panes {
        Panes::load_from(crate::instance::home().join(PANES_FILE))
    }

    fn load_from(file: PathBuf) -> Panes {
        let read: PaneWidths = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        let widths = usable(read);
        Panes { widths, saved: widths, from_disk: file.is_file(), file: Some(file), ..Panes::default() }
    }

    pub fn seed_legacy(&mut self, widths: PaneWidths) -> bool {
        if self.file.is_none() || self.from_disk || self.widths != PaneWidths::default() {
            return false;
        }
        self.from_disk = true;
        let widths = usable(widths);
        if widths == PaneWidths::default() {
            return false;
        }
        self.widths = widths;
        self.note_changed();
        true
    }

    fn note_changed(&mut self) {
        self.changed = (self.widths != self.saved).then(Instant::now);
    }

    fn save(&mut self) {
        if self.changed.take().is_none() {
            return;
        }
        if let Some(file) = &self.file {
            crate::instance::write(file, &self.widths);
        }
        self.saved = self.widths;
    }

    pub fn place(&self, row: Option<f32>, sidebar: bool, pane: bool) -> Placed {
        let sidebar = sidebar.then(|| self.widths.sidebar.unwrap_or(SIDEBAR_WIDTH).clamp(SIDEBAR_MIN, SIDEBAR_MAX));
        let room = row.map(|w| w - sidebar.map_or(0.0, |s| s + GAP) - GAP);
        let session_max = room.filter(|_| pane).map(|r| (r - VIEW_PANE_MIN).max(SESSION_MIN));
        let session = match (self.widths.session, room) {
            _ if !pane => None,
            (Some(w), _) => Some(session_max.map_or(w.max(SESSION_MIN), |max| w.clamp(SESSION_MIN, max))),
            (None, room) => room.map(|r| r / 2.0),
        };
        Placed { sidebar, session, session_max }
    }

    pub fn handles(&self, placed: Placed, k: &Kit) -> Vec<El> {
        let sidebar = placed.sidebar.map(|w| self.handle(Edge::Sidebar, w, w, SIDEBAR_MIN, SIDEBAR_MAX, k));
        let session = placed.session.zip(placed.session_max).map(|(w, max)| {
            let left = placed.sidebar.map_or(0.0, |s| s + GAP) + w;
            self.handle(Edge::Session, left, w, SESSION_MIN, max, k)
        });
        sidebar.into_iter().chain(session).collect()
    }

    fn handle(&self, edge: Edge, left: f32, width: f32, min: f32, max: f32, k: &Kit) -> El {
        let held = self.held.is_some_and(|(e, _)| e == edge);
        let pill = el().w(PILL.0).h(PILL.1).radius(PILL.0 / 2.0);
        let pill = if held { pill.fill(k.c.icon_base) } else { pill.fill(k.c.icon_muted).group_opacity(0.0, 1.0) };
        let (key, label) = match edge {
            Edge::Sidebar => ("sidebar-handle", "Resize sidebar"),
            Edge::Session => ("session-handle", "Resize view pane"),
        };
        let ease = Easing::CubicBezier(CubicBezier::new(0.2, 0.8, 0.2, 1.0));
        let show = Anim { delay: PILL_DELAY, ..Anim::new(Curve::tween(PILL_IN, ease)) };
        let hide = Anim::new(Curve::tween(PILL_OUT, Easing::CubicBezier(CubicBezier::new(0.4, 0.0, 1.0, 1.0))));
        col()
            .key(key)
            .role("separator")
            .label_static(label)
            .range_value(f64::from(width), f64::from(min), f64::from(max))
            .pin(Some(left), Some(0.0), None, Some(0.0))
            .w(GAP)
            .center()
            .cursor(Cursor::ResizeColumn)
            .hover_group()
            .hover_motion(show, hide)
            .on_drag(move |s: &mut Comet, d: &mut Drag, _: &mut Tx| {
                if s.panes.drag(edge, d, width, min, max) {
                    s.panes.note_changed();
                }
            })
            .child(pill)
    }

    fn drag(&mut self, edge: Edge, d: &mut Drag, start: f32, min: f32, max: f32) -> bool {
        match d.phase {
            Phase::Down => {
                self.held = Some((edge, self.widths));
                d.data = start;
            }
            Phase::Move => {
                let width = Some((d.data + d.dx).clamp(min, max));
                match edge {
                    Edge::Sidebar => self.widths.sidebar = width,
                    Edge::Session => self.widths.session = width,
                }
            }
            Phase::Up => {
                let Some((_, before)) = self.held.take() else { return false };
                if d.cancelled() {
                    self.widths = before;
                }
                return true;
            }
        }
        false
    }
}

fn usable(widths: PaneWidths) -> PaneWidths {
    let usable = |w: Option<f32>| w.filter(|w| w.is_finite() && *w > 0.0);
    PaneWidths { sidebar: usable(widths.sidebar), session: usable(widths.session) }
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
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo};
    use crate::shell::CoreState;
    use rune::{Env, Runtime};

    fn panes(sidebar: Option<f32>, session: Option<f32>) -> Panes {
        Panes { widths: PaneWidths { sidebar, session }, ..Panes::default() }
    }

    fn folder(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("comet-panes-{test}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn loaded(file: &std::path::Path, text: &str) -> PaneWidths {
        std::fs::write(file, text).unwrap();
        Panes::load_from(file.to_owned()).widths
    }

    fn opened(panes: Panes) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        s.panes = panes;
        let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        let tab = TabInfo { panel_open: Some(true), ..TabInfo::test("a", "/code/a") };
        rt.update(move |s, tx| s.receive_in(Event::Message(CoreMessage::Tabs { tabs: vec![tab], active: Some("a".into()) }), tx));
        for at in [0.0, 1.0, 1.0] {
            rt.frame(at);
        }
        let _ = rt.state.sent();
        rt
    }

    fn drag(rt: &mut Runtime<Comet>, dx: f32) {
        let before = rt.state.panes.changed;
        let (x, y) = rt.find("session-handle").expect("the session's edge");
        rt.pointer_down(x, y);
        rt.pointer_move(x + dx, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.panes.changed, before, "nothing is marked while it drags");
        rt.pointer_up(x + dx, y);
        rt.frame(1.0 / 60.0);
    }

    fn on_disk(file: &std::path::Path) -> PaneWidths {
        serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
    }

    #[test]
    fn widths_load_from_the_device_and_a_bad_one_reads_as_unset() {
        let dir = folder("load");
        let file = dir.join(PANES_FILE);
        assert_eq!(Panes::load_from(file.clone()).widths, PaneWidths::default(), "missing");
        assert_eq!(loaded(&file, "{ broken"), PaneWidths::default());
        assert_eq!(loaded(&file, r#"{ "sidebar": 280.5, "session": 640.0 }"#), PaneWidths { sidebar: Some(280.5), session: Some(640.0) });
        assert_eq!(loaded(&file, r#"{ "sidebar": -10, "session": 0 }"#), PaneWidths::default());
        assert_eq!(loaded(&file, r#"{ "sidebar": 0.5, "session": 1e39 }"#), PaneWidths { sidebar: Some(0.5), session: None }, "too big for f32");
        assert_eq!(loaded(&file, r#"{ "sidebar": NaN }"#), PaneWidths::default());
        let panes = Panes::load_from(file.clone());
        assert_eq!(panes.saved, panes.widths);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_drag_is_saved_on_the_device_a_while_after_it_ends_and_never_told_to_the_core() {
        let dir = folder("drag");
        let file = dir.join(PANES_FILE);
        let mut rt = opened(Panes::load_from(file.clone()));
        let tx = &mut Tx::default();
        drag(&mut rt, -30.0);
        let dragged = rt.state.panes.widths;
        assert!(dragged.session.is_some());
        assert!(rt.state.sent().iter().all(|m| m["type"] != "widths.save"));
        assert!(rt.state.panes.changed.is_some());
        poll(&mut rt.state, tx);
        assert!(!file.exists(), "it waits");
        *rt.state.panes.changed.as_mut().unwrap() -= SAVE_DELAY;
        poll(&mut rt.state, tx);
        assert_eq!(on_disk(&file), dragged);
        assert!(rt.state.panes.changed.is_none());

        drag(&mut rt, 20.0);
        drag(&mut rt, -20.0);
        assert!(rt.state.panes.changed.is_none(), "it is back where it was saved");
        drag(&mut rt, -40.0);
        let last = rt.state.panes.widths;
        assert_ne!(last, dragged);
        quitting(&mut rt.state);
        assert_eq!(on_disk(&file), last, "quitting saves at once");
        assert_eq!(Panes::load_from(file).widths, last);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn core_widths(s: &mut Comet, sidebar: f32, session: f32) {
        let widths = serde_json::json!({ "type": "widths", "widths": { "sidebar": sidebar, "session": session } });
        s.receive(Event::Message(serde_json::from_value(widths).unwrap())).unwrap();
    }

    #[test]
    fn the_core_s_widths_leave_the_device_s_alone() {
        let dir = folder("core");
        let file = dir.join(PANES_FILE);
        std::fs::write(&file, r#"{ "sidebar": 300 }"#).unwrap();
        let mut s = Comet::default();
        s.panes = Panes::load_from(file.clone());
        core_widths(&mut s, 200.0, 500.0);
        assert_eq!(s.panes.widths, PaneWidths { sidebar: Some(300.0), session: None });
        assert!(s.panes.changed.is_none());
        assert_eq!(on_disk(&file), PaneWidths { sidebar: Some(300.0), session: None });
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_device_with_no_widths_takes_the_core_s_once() {
        let dir = folder("seed");
        let file = dir.join(PANES_FILE);
        let mut s = Comet::default();
        s.panes = Panes::load_from(file.clone());
        core_widths(&mut s, 280.0, -5.0);
        let seeded = PaneWidths { sidebar: Some(280.0), session: None };
        assert_eq!(s.panes.widths, seeded, "a bad width reads as unset");
        assert!(s.panes.changed.is_some());
        quitting(&mut s);
        assert_eq!(on_disk(&file), seeded);

        core_widths(&mut s, 200.0, 500.0);
        assert_eq!(s.panes.widths, seeded, "only the first seeds");
        assert!(s.panes.changed.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_headless_run_takes_no_widths_from_the_core() {
        let mut s = Comet::default();
        core_widths(&mut s, 200.0, 500.0);
        assert_eq!(s.panes.widths, PaneWidths::default());
        assert!(s.panes.changed.is_none());
    }

    #[test]
    fn a_headless_run_saves_nothing() {
        let mut rt = opened(Panes::default());
        drag(&mut rt, -30.0);
        quitting(&mut rt.state);
        assert!(rt.state.panes.file.is_none());
        assert_eq!(rt.state.panes.saved, rt.state.panes.widths);
        assert!(rt.state.sent().iter().all(|m| m["type"] != "widths.save"));
    }

    #[test]
    fn an_undragged_session_shares_the_row_with_the_view_pane() {
        let placed = panes(None, None).place(Some(1208.0), false, true);
        assert_eq!(placed.session, Some(600.0));
        assert_eq!(panes(None, None).place(None, false, true).session, None);
        assert_eq!(panes(None, Some(700.0)).place(None, false, true).session, Some(700.0));
    }

    #[test]
    fn a_dragged_session_keeps_its_width_and_leaves_the_view_pane_its_minimum() {
        assert_eq!(panes(None, Some(700.0)).place(Some(1208.0), false, true).session, Some(700.0));
        assert_eq!(panes(None, Some(1100.0)).place(Some(1208.0), false, true).session, Some(880.0));
        assert_eq!(panes(None, Some(100.0)).place(Some(1208.0), false, true).session, Some(SESSION_MIN));
        assert_eq!(panes(None, Some(700.0)).place(Some(600.0), false, true).session, Some(SESSION_MIN));
    }

    #[test]
    fn the_sidebar_holds_between_its_bounds_and_takes_its_room_from_the_session() {
        let placed = panes(Some(900.0), Some(2000.0)).place(Some(1500.0), true, true);
        assert_eq!(placed.sidebar, Some(SIDEBAR_MAX));
        assert_eq!(placed.session, Some(524.0));
        assert_eq!(panes(Some(10.0), None).place(Some(1500.0), true, false).sidebar, Some(SIDEBAR_MIN));
        assert_eq!(panes(None, None).place(Some(1500.0), true, false).sidebar, Some(SIDEBAR_WIDTH));
    }

    #[test]
    fn a_closed_view_pane_gives_the_session_the_row() {
        let placed = panes(None, Some(700.0)).place(Some(1208.0), true, false);
        assert_eq!(placed.session, None);
    }
}
