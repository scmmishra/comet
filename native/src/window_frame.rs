//! Where the window is, so it opens there again: its frame and whether it is full screen. Each Comet keeps its own
//! in a small file of its folder, since the core, which saves the tabs, starts too late to place the window.

use crate::shell::Comet;
use rune::{Tx, WindowPlacement};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const FRAME_FILE: &str = "frame.json";
/// How long the window stays put before its frame is saved. Entering full screen takes less, so the frames it
/// passes on the way are never taken for the window's own.
const SAVE_DELAY: Duration = Duration::from_millis(1000);
/// How much of the title bar a display must show for the window to be one the user can reach.
const REACH: (f64, f64) = (100.0, 16.0);
/// The most displays macOS is asked about.
const MAX_DISPLAYS: usize = 16;

/// A rectangle of the desktop in points, from the top left of the main display.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    /// How wide and tall the part of this in `other` is.
    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let along = |a: f64, a_len: f64, b: f64, b_len: f64| ((a + a_len).min(b + b_len) - a.max(b)).max(0.0);
        (along(self.x, self.width, other.x, other.width), along(self.y, self.height, other.y, other.height))
    }

    /// Where this opens on `displays`, the main one first. A frame larger than its display shrinks to it, and one
    /// whose title bar no display shows moves to the middle of the main one.
    fn fitted(self, displays: &[Rect]) -> Rect {
        let Some(main) = displays.first() else { return self };
        let title = Rect { height: f64::from(crate::shell::TITLEBAR_HEIGHT), ..self };
        let reached = |d: &&Rect| {
            let (width, height) = title.overlap(d);
            width >= REACH.0 && height >= REACH.1
        };
        let home = displays.iter().filter(reached).max_by(|a, b| title.overlap(a).0.total_cmp(&title.overlap(b).0));
        let display = home.unwrap_or(main);
        let (width, height) = (self.width.min(display.width), self.height.min(display.height));
        if home.is_none() {
            return Rect { x: display.x + (display.width - width) / 2.0, y: display.y + (display.height - height) / 2.0, width, height };
        }
        // A side that shrank now spans the display.
        let x = if width < self.width { display.x } else { self.x };
        let y = if height < self.height { display.y } else { self.y };
        Rect { x, y, width, height }
    }
}

/// What the file holds.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    /// The frame the window has when it is not full screen.
    #[serde(flatten)]
    rect: Rect,
    full_screen: bool,
}

impl Frame {
    /// The frame after the window was found at `placement`.
    fn after(saved: Option<Frame>, placement: &WindowPlacement) -> Frame {
        let ((x, y), (width, height)) = (placement.logical_position(), placement.logical_content_size());
        let here = Rect { x, y, width: width.into(), height: height.into() };
        // Full screen hides the frame it came from, so that one stays.
        let rect = saved.filter(|_| placement.full_screen).map_or(here, |saved| saved.rect);
        Frame { rect, full_screen: placement.full_screen }
    }
}

/// The window's saved frame, and its place now until that is saved.
#[derive(Default)]
pub struct WindowFrame {
    /// None in a headless run and in tests, which save nothing.
    file: Option<PathBuf>,
    saved: Option<Frame>,
    moved: Option<(WindowPlacement, Instant)>,
}

impl WindowFrame {
    pub fn load() -> WindowFrame {
        WindowFrame::load_from(crate::instance::home().join(FRAME_FILE))
    }

    /// A missing or broken file gives no frame, so the window opens as it does the first time.
    fn load_from(file: PathBuf) -> WindowFrame {
        let saved = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok());
        WindowFrame { file: Some(file), saved, moved: None }
    }

    /// Where the window opens, if it was saved.
    pub fn placement(&self) -> Option<WindowPlacement> {
        let Frame { rect, full_screen } = self.saved?;
        let Rect { x, y, width, height } = rect.fitted(&displays());
        // At a scale of 1, its pixels are points.
        Some(WindowPlacement { position: (x as i32, y as i32), content_size: (width as u32, height as u32), scale: 1.0, full_screen, ..Default::default() })
    }

    /// Saves the frame if the window moved since it last did.
    fn save(&mut self) {
        let Some((placement, _)) = self.moved.take() else { return };
        let frame = Frame::after(self.saved, &placement);
        if self.saved == Some(frame) {
            return;
        }
        self.saved = Some(frame);
        if let Some(file) = &self.file {
            write(file, &frame);
        }
    }
}

/// Writes through a temporary file, so a crash never leaves a broken one.
fn write(file: &Path, frame: &Frame) {
    let temporary = file.with_extension("json.tmp");
    // If the disk refuses it, the window opens where it last was saved.
    if std::fs::write(&temporary, serde_json::to_string(frame).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(temporary, file);
    }
}

/// Hears that the window moved, resized, or entered or left full screen. The view reads none of it.
pub fn moved(s: &mut Comet, placement: WindowPlacement, tx: &mut Tx) -> bool {
    // A minimized window opens again as it was before.
    if !placement.minimized {
        s.window_frame.moved = Some((placement, Instant::now()));
        tx.wake_after(SAVE_DELAY);
    }
    false
}

/// Saves the frame once the window has stayed put.
pub fn poll(s: &mut Comet, tx: &mut Tx) {
    let Some((_, at)) = &s.window_frame.moved else { return };
    match SAVE_DELAY.checked_sub(at.elapsed()) {
        Some(left) if !left.is_zero() => tx.wake_after(left),
        _ => s.window_frame.save(),
    }
}

/// Saves what the pause has not saved yet, as Comet quits.
pub fn quitting(s: &mut Comet) {
    s.window_frame.save();
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CgRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CgRect;
}

/// The displays there are, the main one first. `rune::displays` knows of none until the window is open, which is
/// too late to place it.
fn displays() -> Vec<Rect> {
    let (mut ids, mut count) = ([0; MAX_DISPLAYS], 0);
    // SAFETY: the list holds as many ids as the call is told it may write.
    if unsafe { CGGetActiveDisplayList(MAX_DISPLAYS as u32, ids.as_mut_ptr(), &mut count) } != 0 {
        return Vec::new();
    }
    ids[..(count as usize).min(MAX_DISPLAYS)]
        .iter()
        .map(|id| {
            // SAFETY: it takes any id, and gives an empty rectangle for one that is gone.
            let CgRect { x, y, width, height } = unsafe { CGDisplayBounds(*id) };
            Rect { x, y, width, height }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    fn at(x: i32, y: i32, width: u32, height: u32, full_screen: bool) -> WindowPlacement {
        WindowPlacement { position: (2 * x, 2 * y), content_size: (2 * width, 2 * height), scale: 2.0, full_screen, ..Default::default() }
    }

    #[test]
    fn a_frame_fits_the_displays_there_are() {
        let displays = [rect(0.0, 0.0, 1440.0, 900.0), rect(-1920.0, -200.0, 1920.0, 1080.0)];
        for frame in [rect(10.0, 40.0, 1280.0, 820.0), rect(-1900.0, -100.0, 1280.0, 820.0), rect(1300.0, 40.0, 1280.0, 820.0)] {
            assert_eq!(frame.fitted(&displays), frame, "it stays, also where it hangs over an edge");
        }
        assert_eq!(rect(-1900.0, -100.0, 1280.0, 820.0).fitted(&displays[..1]), rect(80.0, 40.0, 1280.0, 820.0), "its display is gone");
        assert_eq!(rect(1430.0, 40.0, 1280.0, 820.0).fitted(&displays), rect(80.0, 40.0, 1280.0, 820.0), "its title bar is out of reach");
        assert_eq!(rect(10.0, 40.0, 2000.0, 1200.0).fitted(&displays), rect(0.0, 0.0, 1440.0, 900.0), "it is larger than its display");
        assert_eq!(rect(5000.0, 40.0, 2000.0, 1200.0).fitted(&displays), rect(0.0, 0.0, 1440.0, 900.0));
        assert_eq!(rect(5000.0, 40.0, 10.0, 10.0).fitted(&[]), rect(5000.0, 40.0, 10.0, 10.0), "macOS named no display");
    }

    #[test]
    fn full_screen_keeps_the_frame_from_before_it() {
        let placed = Frame::after(None, &at(10, 40, 1280, 820, false));
        assert_eq!(placed, Frame { rect: rect(10.0, 40.0, 1280.0, 820.0), full_screen: false });
        let full = Frame::after(Some(placed), &at(0, 0, 1440, 900, true));
        assert_eq!(full, Frame { full_screen: true, ..placed });
    }

    #[test]
    fn the_frame_is_saved_once_the_window_stays_put_or_comet_quits() {
        let dir = std::env::temp_dir().join(format!("comet-frame-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FRAME_FILE);
        std::fs::write(&file, "{ broken").unwrap();
        let mut s = Comet::default();
        s.window_frame = WindowFrame::load_from(file.clone());
        assert!(s.window_frame.placement().is_none());
        let tx = &mut Tx::default();
        assert!(!moved(&mut s, at(10, 40, 1280, 820, false), tx), "the view runs for none of it");
        poll(&mut s, tx);
        assert!(WindowFrame::load_from(file.clone()).saved.is_none(), "it waits");
        s.window_frame.moved.as_mut().unwrap().1 -= SAVE_DELAY;
        poll(&mut s, tx);
        let saved = WindowFrame::load_from(file.clone());
        assert_eq!(saved.saved, Some(Frame { rect: rect(10.0, 40.0, 1280.0, 820.0), full_screen: false }));
        assert!(s.window_frame.moved.is_none());
        moved(&mut s, at(0, 0, 1440, 900, true), tx);
        moved(&mut s, WindowPlacement { minimized: true, ..at(0, 0, 9, 9, false) }, tx);
        quitting(&mut s);
        let placement = WindowFrame::load_from(file).placement().unwrap();
        assert!(placement.full_screen);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_headless_run_saves_nothing() {
        let mut s = Comet::default();
        moved(&mut s, at(10, 40, 1280, 820, false), &mut Tx::default());
        quitting(&mut s);
        assert!(s.window_frame.file.is_none());
    }
}
