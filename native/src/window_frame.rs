use crate::shell::Comet;
use rune::{PowerEvent, Tx, WindowPlacement};
use serde::{Deserialize, Serialize};
use std::ffi::{CStr, c_char, c_void};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const FRAME_FILE: &str = "frame.json";
/// How long the window stays put before its frame is saved. Entering full screen takes less, so the frames it
/// passes on the way are never taken for the window's own.
const SAVE_DELAY: Duration = Duration::from_millis(1000);
const REACH: (f64, f64) = (100.0, 16.0);
const MAX_DISPLAYS: usize = 16;
/// Apple does not document this key. Without it, the screen counts as unlocked.
const SCREEN_LOCKED: &CStr = c"CGSSessionScreenIsLocked";
const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let along = |a: f64, a_len: f64, b: f64, b_len: f64| ((a + a_len).min(b + b_len) - a.max(b)).max(0.0);
        (along(self.x, self.width, other.x, other.width), along(self.y, self.height, other.y, other.height))
    }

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
        let x = if width < self.width { display.x } else { self.x };
        let y = if height < self.height { display.y } else { self.y };
        Rect { x, y, width, height }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    #[serde(flatten)]
    rect: Rect,
    full_screen: bool,
}

impl Frame {
    fn after(saved: Option<Frame>, placement: &WindowPlacement) -> Frame {
        let ((x, y), (width, height)) = (placement.logical_position(), placement.logical_content_size());
        let here = Rect { x, y, width: width.into(), height: height.into() };
        // Full screen hides the frame it came from, so that one stays.
        let rect = saved.filter(|_| placement.full_screen).map_or(here, |saved| saved.rect);
        Frame { rect, full_screen: placement.full_screen }
    }
}

#[derive(Default)]
pub struct WindowFrame {
    file: Option<PathBuf>,
    saved: Option<Frame>,
    moved: Option<(WindowPlacement, Instant)>,
    /// macOS refuses full screen while the screen is locked, and Rune asks again twice a second, without end, for a
    /// window that opens in it. So a window that opens on a locked screen gets its full screen after the unlock.
    owes_full_screen: bool,
    /// Whether the window has shown. Rune drops a full screen request from before that.
    shown: bool,
}

impl WindowFrame {
    pub fn load() -> WindowFrame {
        WindowFrame::load_from(crate::instance::home().join(FRAME_FILE), screen_locked)
    }

    fn load_from(file: PathBuf, locked: impl FnOnce() -> bool) -> WindowFrame {
        let saved: Option<Frame> = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok());
        let owes_full_screen = saved.is_some_and(|frame| frame.full_screen) && locked();
        WindowFrame { file: Some(file), saved, owes_full_screen, ..Default::default() }
    }

    pub fn owes_full_screen(&self) -> bool {
        self.owes_full_screen
    }

    pub fn placement(&self) -> Option<WindowPlacement> {
        let Frame { rect, full_screen } = self.saved?;
        let Rect { x, y, width, height } = rect.fitted(&displays());
        Some(WindowPlacement { position: (x as i32, y as i32), content_size: (width as u32, height as u32), scale: 1.0, full_screen: full_screen && !self.owes_full_screen, ..Default::default() })
    }

    fn save(&mut self) {
        let Some((placement, _)) = self.moved.take() else { return };
        let frame = Frame::after(self.saved, &placement);
        if self.saved == Some(frame) {
            return;
        }
        self.saved = Some(frame);
        if let Some(file) = &self.file {
            crate::instance::write(file, &frame);
        }
    }
}

pub fn moved(s: &mut Comet, placement: WindowPlacement, tx: &mut Tx) -> bool {
    placed(s, placement, tx, screen_locked);
    false
}

fn placed(s: &mut Comet, placement: WindowPlacement, tx: &mut Tx, locked: impl FnOnce() -> bool) {
    let frame = &mut s.window_frame;
    frame.shown = true;
    if placement.minimized {
        return;
    }
    if frame.owes_full_screen && !placement.full_screen {
        // Not saved, or the full screen it owes would be lost. The unlock may have come before Rune listened for it.
        if !locked() {
            pay_full_screen(frame, tx);
        }
        return;
    }
    frame.owes_full_screen = false;
    frame.moved = Some((placement, Instant::now()));
    tx.wake_after(SAVE_DELAY);
}

/// Only an app that owes full screen at launch listens for this.
pub fn on_power(s: &mut Comet, event: PowerEvent, tx: &mut Tx) {
    if event == PowerEvent::ScreenUnlocked && s.window_frame.owes_full_screen && s.window_frame.shown {
        pay_full_screen(&mut s.window_frame, tx);
    }
}

/// Asks once. If macOS refuses this one too, the window stays as it is.
fn pay_full_screen(frame: &mut WindowFrame, tx: &mut Tx) {
    frame.owes_full_screen = false;
    tx.set_full_screen(true);
}

pub fn poll(s: &mut Comet, tx: &mut Tx) {
    let Some((_, at)) = &s.window_frame.moved else { return };
    match SAVE_DELAY.checked_sub(at.elapsed()) {
        Some(left) if !left.is_zero() => tx.wake_after(left),
        _ => s.window_frame.save(),
    }
}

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
    fn CGSessionCopyCurrentDictionary() -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: *const c_void;
    fn CFStringCreateWithCString(allocator: *const c_void, text: *const c_char, encoding: u32) -> *const c_void;
    fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
    fn CFRelease(object: *const c_void);
}

fn screen_locked() -> bool {
    // SAFETY: the session and the key are checked before use and released once. The value is only compared, while
    // the session that owns it lives.
    unsafe {
        let session = CGSessionCopyCurrentDictionary();
        if session.is_null() {
            return false;
        }
        let key = CFStringCreateWithCString(std::ptr::null(), SCREEN_LOCKED.as_ptr(), CF_STRING_ENCODING_UTF8);
        let locked = !key.is_null() && CFDictionaryGetValue(session, key) == kCFBooleanTrue;
        if !key.is_null() {
            CFRelease(key);
        }
        CFRelease(session);
        locked
    }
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
        s.window_frame = WindowFrame::load_from(file.clone(), || false);
        assert!(s.window_frame.placement().is_none());
        let tx = &mut Tx::default();
        assert!(!moved(&mut s, at(10, 40, 1280, 820, false), tx), "the view runs for none of it");
        poll(&mut s, tx);
        assert!(WindowFrame::load_from(file.clone(), || false).saved.is_none(), "it waits");
        s.window_frame.moved.as_mut().unwrap().1 -= SAVE_DELAY;
        poll(&mut s, tx);
        let saved = WindowFrame::load_from(file.clone(), || false);
        assert_eq!(saved.saved, Some(Frame { rect: rect(10.0, 40.0, 1280.0, 820.0), full_screen: false }));
        assert!(s.window_frame.moved.is_none());
        moved(&mut s, at(0, 0, 1440, 900, true), tx);
        moved(&mut s, WindowPlacement { minimized: true, ..at(0, 0, 9, 9, false) }, tx);
        quitting(&mut s);
        let placement = WindowFrame::load_from(file, || false).placement().unwrap();
        assert!(placement.full_screen);
        std::fs::remove_dir_all(dir).unwrap();
    }

    const WINDOWED: Frame = Frame { rect: Rect { x: 10.0, y: 40.0, width: 1280.0, height: 820.0 }, full_screen: false };
    const FULL: Frame = Frame { full_screen: true, ..WINDOWED };

    /// A launch with this frame saved.
    fn launched(name: &str, saved: Frame, locked: bool) -> (rune::Runtime<Comet>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("comet-frame-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FRAME_FILE);
        crate::instance::write(&file, &saved);
        let mut s = Comet::default();
        s.window_frame = WindowFrame::load_from(file.clone(), || locked);
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        (rt, file)
    }

    /// The window is there now, and its frame is saved.
    fn stays(rt: &mut rune::Runtime<Comet>, placement: WindowPlacement, locked: bool) {
        rt.update(|s, tx| {
            placed(s, placement, tx, || locked);
            if let Some((_, at)) = &mut s.window_frame.moved {
                *at -= SAVE_DELAY;
            }
            poll(s, tx);
        });
    }

    fn asked(rt: &mut rune::Runtime<Comet>) -> Option<String> {
        rt.take_full_screen_request().map(|request| format!("{request:?}"))
    }

    fn saved(file: &std::path::Path) -> Option<Frame> {
        WindowFrame::load_from(file.into(), || false).saved
    }

    #[test]
    fn a_window_that_opens_on_a_locked_screen_gets_its_full_screen_once_after_the_unlock() {
        let (mut rt, file) = launched("locked", FULL, true);
        let placement = rt.state.window_frame.placement().unwrap();
        assert!(!placement.full_screen);
        assert!(placement.content_size.0 > 0, "the window full screen will leave for");
        stays(&mut rt, at(10, 40, 1280, 820, false), true);
        stays(&mut rt, at(0, 0, 900, 600, false), true);
        rt.update(|s, tx| on_power(s, PowerEvent::DidWake { user: true }, tx));
        rt.update(|s, _| quitting(s));
        assert_eq!(asked(&mut rt), None);
        assert_eq!(saved(&file), Some(FULL), "macOS moved it, since nobody can on a locked screen");
        rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
        assert_eq!(asked(&mut rt).as_deref(), Some("Set(true)"));
        assert_eq!(saved(&file), Some(FULL));
        stays(&mut rt, at(0, 0, 1440, 900, true), false);
        assert_eq!(saved(&file), Some(FULL));
        rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
        stays(&mut rt, at(10, 40, 1280, 820, false), false);
        assert_eq!(saved(&file), Some(WINDOWED), "the user left full screen, or macOS refused it again");
        rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
        assert_eq!(asked(&mut rt), None);
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn an_unlock_before_the_window_shows_is_not_missed() {
        let (mut rt, file) = launched("early", FULL, true);
        rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
        assert_eq!(asked(&mut rt), None, "Rune would drop it");
        stays(&mut rt, at(10, 40, 1280, 820, false), false);
        assert_eq!(asked(&mut rt).as_deref(), Some("Set(true)"));
        assert_eq!(saved(&file), Some(FULL));
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_window_already_in_full_screen_is_owed_none() {
        let (mut rt, file) = launched("already", FULL, true);
        stays(&mut rt, at(0, 0, 1440, 900, true), false);
        stays(&mut rt, at(20, 50, 1000, 700, false), false);
        rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
        assert_eq!(asked(&mut rt), None);
        assert_eq!(saved(&file), Some(Frame { rect: rect(20.0, 50.0, 1000.0, 700.0), full_screen: false }));
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn full_screen_is_owed_only_if_it_was_saved_and_the_screen_is_locked() {
        for (name, frame, locked) in [("unlocked", FULL, false), ("windowed", WINDOWED, false), ("windowed-locked", WINDOWED, true)] {
            let (mut rt, file) = launched(name, frame, locked);
            assert!(!rt.state.window_frame.owes_full_screen());
            assert_eq!(rt.state.window_frame.placement().unwrap().full_screen, frame.full_screen);
            rt.update(|s, tx| placed(s, at(20, 50, 1000, 700, false), tx, || panic!("no launch but one that owes asks for the lock")));
            rt.update(|s, tx| on_power(s, PowerEvent::ScreenUnlocked, tx));
            assert_eq!(asked(&mut rt), None);
            std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
        }
        WindowFrame::load_from("/no/such/file".into(), || panic!("nothing is saved"));
    }

    #[test]
    fn a_headless_run_saves_nothing() {
        let mut s = Comet::default();
        moved(&mut s, at(10, 40, 1280, 820, false), &mut Tx::default());
        quitting(&mut s);
        assert!(s.window_frame.file.is_none());
    }
}
