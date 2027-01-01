use rune::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rune::{Key, KeyEvent, Mods, NativeView, Tx, Waker};
use std::cell::{Cell, RefCell};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::NonNull;
use std::time::Duration;

/// The slot enters the window with the first frame that draws it. Nothing says so, so Comet looks again after one.
const FIRST_FRAME: Duration = Duration::from_millis(50);
const MAX_HIDDEN_EVENTS: usize = 64;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WakeMode {
    #[default]
    Front,
    TabStrip,
    Hidden,
}

#[derive(Clone, Debug, PartialEq)]
pub enum WebEvent {
    OpenFile(String),
    OpenUrl(String),
    Found { words: String, found: bool },
    /// A ⌘ key the page got that Comet knows.
    Key(KeyEvent),
    Address(String),
    Title(String),
    State(WebState),
    Failed(String),
    /// The page got a key.
    Typed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WebState {
    pub back: bool,
    pub forward: bool,
    pub loading: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WebKind {
    /// Shows one file, and keeps nothing.
    File,
    /// Follows links, and keeps cookies for the next run.
    Browser,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(C)]
pub enum FindFrom {
    Current,
    Next,
    Previous,
}

struct Inbox {
    events: RefCell<Vec<WebEvent>>,
    waker: Waker,
    wake: Cell<WakeMode>,
}

struct Raw {
    web: NonNull<c_void>,
    inbox: *mut Inbox,
}

/// A page drawn by WebKit, in the place of the element that holds `slot`.
pub struct WebView {
    // Dropped before the slot, so the page leaves the slot's view while that still lives.
    raw: Option<Raw>,
    pub slot: NativeView,
    waited: bool,
    active: Cell<bool>,
    wake: Cell<WakeMode>,
}

impl WebView {
    pub fn new() -> WebView {
        WebView { raw: None, slot: NativeView::new(), waited: false, active: Cell::new(true), wake: Cell::new(WakeMode::Front) }
    }

    pub fn set_active(&self, active: bool, wake: WakeMode, restore_focus: bool) {
        self.wake.set(wake);
        if let Some(raw) = &self.raw {
            // SAFETY: `inbox` lives until `raw` drops and is only accessed on the main thread.
            unsafe { &*raw.inbox }.wake.set(wake);
        }
        if self.active.replace(active) != active {
            // SAFETY: `web` is live.
            self.with(|web| unsafe { comet_webview_set_active(web, active, restore_focus) });
        }
    }

    #[cfg(test)]
    pub fn active_state(&self) -> (bool, WakeMode) {
        (self.active.get(), self.wake.get())
    }

    /// Makes the page once the slot is in the window, and says whether there is one to load into.
    pub fn ready(&mut self, kind: WebKind, waker: &Waker, tx: &mut Tx) -> bool {
        if self.raw.is_none() && self.slot.in_window() {
            self.raw = Raw::new(&self.slot, kind, waker.clone(), self.wake.get());
            if let Some(raw) = &self.raw
                && !self.active.get()
            {
                // SAFETY: `web` is live.
                unsafe { comet_webview_set_active(raw.web.as_ptr(), false, false) };
            }
        } else if self.raw.is_none() && !std::mem::replace(&mut self.waited, true) {
            tx.wake_after(FIRST_FRAME);
        }
        self.raw.is_some()
    }

    pub fn load_file(&self, path: &str, folder: &str) {
        let (Ok(path), Ok(folder)) = (CString::new(path), CString::new(folder)) else { return };
        // SAFETY: the call copies both strings.
        self.with(|web| unsafe { comet_webview_load_file(web, path.as_ptr(), folder.as_ptr()) });
    }

    pub fn load_address(&self, address: &str) {
        let Ok(address) = CString::new(address) else { return };
        // SAFETY: the call copies the address.
        self.with(|web| unsafe { comet_webview_load_address(web, address.as_ptr()) });
    }

    pub fn go(&self, forward: bool) {
        // SAFETY: `web` is live.
        self.with(|web| unsafe { comet_webview_go(web, forward) });
    }

    pub fn stop(&self) {
        // SAFETY: `web` is live.
        self.with(|web| unsafe { comet_webview_stop(web) });
    }

    pub fn reload(&self) {
        // SAFETY: `web` is live.
        self.with(|web| unsafe { comet_webview_reload(web) });
    }

    pub fn find(&self, words: &str, from: FindFrom) {
        let Ok(words) = CString::new(words) else { return };
        // SAFETY: the call copies the words.
        self.with(|web| unsafe { comet_webview_find(web, words.as_ptr(), from) });
    }

    pub fn take_events(&self) -> Vec<WebEvent> {
        // SAFETY: `inbox` lives until `raw` drops.
        self.raw.as_ref().map(|raw| unsafe { &*raw.inbox }.events.take()).unwrap_or_default()
    }

    /// Runs `call` with the WebKit view, which lives until `raw` drops.
    fn with(&self, call: impl FnOnce(*mut c_void)) {
        if let Some(raw) = &self.raw {
            call(raw.web.as_ptr());
        }
    }
}

impl Raw {
    fn new(slot: &NativeView, kind: WebKind, waker: Waker, wake: WakeMode) -> Option<Raw> {
        let RawWindowHandle::AppKit(handle) = slot.window_handle().ok()?.as_raw() else { return None };
        let inbox = Box::into_raw(Box::new(Inbox { events: RefCell::default(), waker, wake: Cell::new(wake) }));
        // SAFETY: a slot in a window has a live NSView, and is only ever there on the main thread.
        let web = unsafe { comet_webview_new(handle.ns_view.as_ptr(), kind == WebKind::Browser, inbox.cast(), on_event) };
        Some(Raw { web: NonNull::new(web)?, inbox })
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: both came from `Raw::new`. No event comes after the free, so nothing reads the inbox then.
        unsafe {
            comet_webview_free(self.web.as_ptr());
            drop(Box::from_raw(self.inbox));
        }
    }
}

const OPEN_FILE: c_int = 0;
const OPEN_URL: c_int = 1;
const FOUND: c_int = 2;
const KEY: c_int = 3;
const ADDRESS: c_int = 4;
const TITLE: c_int = 5;
const STATE: c_int = 6;
const FAILED: c_int = 7;
const TYPED: c_int = 8;

const CAN_GO_BACK: c_int = 1;
const CAN_GO_FORWARD: c_int = 2;
const LOADING: c_int = 4;

fn push_hidden(events: &mut Vec<WebEvent>, event: WebEvent) {
    match &event {
        WebEvent::Title(_) => events.retain(|e| !matches!(e, WebEvent::Title(_))),
        WebEvent::Address(_) => {
            let cut = events.iter().rposition(|e| matches!(e, WebEvent::Failed(_)));
            let mut idx = 0;
            events.retain(|e| {
                let keep = cut.is_some_and(|last| idx <= last) || !matches!(e, WebEvent::Address(_));
                idx += 1;
                keep
            });
        }
        WebEvent::State(state) => {
            let cut = events
                .iter()
                .rposition(|e| matches!(e, WebEvent::Failed(_)) || matches!(e, WebEvent::State(prev) if prev.loading != state.loading));
            let loading = state.loading;
            let mut idx = 0;
            events.retain(|e| {
                let keep = cut.is_some_and(|last| idx <= last) || !matches!(e, WebEvent::State(prev) if prev.loading == loading);
                idx += 1;
                keep
            });
        }
        WebEvent::Failed(_) => {
            let cut = events.iter().rposition(|e| matches!(e, WebEvent::State(s) if s.loading));
            let mut idx = 0;
            events.retain(|e| {
                let keep = cut.is_some_and(|last| idx <= last) || !matches!(e, WebEvent::Failed(_));
                idx += 1;
                keep
            });
        }
        _ => {}
    }
    if events.len() >= MAX_HIDDEN_EVENTS {
        let drop_idx = (0..events.len())
            .find(|&i| events[i + 1..].iter().any(|later| std::mem::discriminant(later) == std::mem::discriminant(&events[i])))
            .unwrap_or(0);
        events.remove(drop_idx);
    }
    events.push(event);
}

unsafe extern "C" fn on_event(ctx: *mut c_void, event: c_int, text: *const c_char, value: c_int) {
    // SAFETY: `ctx` is the inbox `Raw` holds, and WebKit calls this on the main thread, before the free.
    let inbox = unsafe { &*ctx.cast::<Inbox>() };
    // SAFETY: `text` is null or a C string that lives until this returns.
    let text = if text.is_null() { String::new() } else { unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned() };
    let event = match event {
        OPEN_FILE => WebEvent::OpenFile(text),
        OPEN_URL => WebEvent::OpenUrl(text),
        FOUND => WebEvent::Found { words: text, found: value != 0 },
        KEY => match text.chars().next() {
            Some(key) => WebEvent::Key(KeyEvent { key: Key::Command(key), mods: Mods { cmd: true, shift: value != 0, ..Mods::default() } }),
            None => return,
        },
        ADDRESS => WebEvent::Address(text),
        TITLE => WebEvent::Title(text),
        STATE => WebEvent::State(WebState { back: value & CAN_GO_BACK != 0, forward: value & CAN_GO_FORWARD != 0, loading: value & LOADING != 0 }),
        FAILED => WebEvent::Failed(text),
        TYPED => WebEvent::Typed,
        _ => return,
    };
    let mode = inbox.wake.get();
    if mode != WakeMode::Front && matches!(event, WebEvent::OpenFile(_) | WebEvent::OpenUrl(_) | WebEvent::Found { .. } | WebEvent::Key(_) | WebEvent::Typed) {
        return;
    }
    let wakes = match mode {
        WakeMode::Front => true,
        WakeMode::TabStrip => matches!(event, WebEvent::Title(_) | WebEvent::Address(_)),
        WakeMode::Hidden => false,
    };
    let mut events = inbox.events.borrow_mut();
    if mode != WakeMode::Front {
        push_hidden(&mut events, event);
    } else {
        events.push(event);
    }
    drop(events);
    if wakes {
        (inbox.waker)();
    }
}

unsafe extern "C" {
    fn comet_webview_new(parent: *mut c_void, browser: bool, ctx: *mut c_void, callback: unsafe extern "C" fn(*mut c_void, c_int, *const c_char, c_int)) -> *mut c_void;
    fn comet_webview_free(web: *mut c_void);
    fn comet_webview_set_active(web: *mut c_void, active: bool, restore_focus: bool);
    fn comet_webview_load_file(web: *mut c_void, path: *const c_char, folder: *const c_char);
    fn comet_webview_load_address(web: *mut c_void, address: *const c_char);
    fn comet_webview_go(web: *mut c_void, forward: bool);
    fn comet_webview_stop(web: *mut c_void);
    fn comet_webview_reload(web: *mut c_void);
    fn comet_webview_find(web: *mut c_void, words: *const c_char, from: FindFrom);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hidden_event_queue_coalesces_titles_and_preserves_failure_ordering() {
        let mut events = Vec::new();
        for i in 0..100 {
            push_hidden(&mut events, WebEvent::Title(format!("Title {i}")));
        }
        assert_eq!(events, vec![WebEvent::Title("Title 99".into())]);

        events.clear();
        push_hidden(&mut events, WebEvent::Address("https://bad.example".into()));
        push_hidden(&mut events, WebEvent::Failed("boom".into()));
        push_hidden(&mut events, WebEvent::Address("https://old-1.example".into()));
        push_hidden(&mut events, WebEvent::Address("https://old-2.example".into()));
        push_hidden(&mut events, WebEvent::State(WebState { loading: false, back: false, forward: false }));
        push_hidden(&mut events, WebEvent::State(WebState { loading: false, back: true, forward: false }));
        assert_eq!(
            events,
            vec![
                WebEvent::Address("https://bad.example".into()),
                WebEvent::Failed("boom".into()),
                WebEvent::Address("https://old-2.example".into()),
                WebEvent::State(WebState { loading: false, back: true, forward: false }),
            ]
        );
    }

    #[test]
    fn hidden_event_queue_fallback_evicts_duplicates_without_dropping_last_of_each_kind() {
        let mut events = Vec::new();
        push_hidden(&mut events, WebEvent::Title("Latest Title".into()));
        for i in 0..80 {
            push_hidden(&mut events, WebEvent::Address(format!("https://fail-{i}.example")));
            push_hidden(&mut events, WebEvent::Failed(format!("err-{i}")));
            push_hidden(&mut events, WebEvent::State(WebState { loading: true, back: false, forward: false }));
        }
        assert!(events.len() <= MAX_HIDDEN_EVENTS);
        assert!(events.iter().any(|e| matches!(e, WebEvent::Title(t) if t == "Latest Title")));
        assert_eq!(events.iter().rfind(|e| matches!(e, WebEvent::Address(_))), Some(&WebEvent::Address("https://fail-79.example".into())));
        assert_eq!(events.iter().rfind(|e| matches!(e, WebEvent::Failed(_))), Some(&WebEvent::Failed("err-79".into())));
        assert_eq!(events.iter().rfind(|e| matches!(e, WebEvent::State(_))), Some(&WebEvent::State(WebState { loading: true, back: false, forward: false })));
    }

    #[test]
    fn hidden_event_queue_preserves_idle_state_before_a_later_load_after_failure() {
        let mut events = Vec::new();
        let state = |loading| WebEvent::State(WebState { loading, back: false, forward: false });
        for event in [
            state(true),
            WebEvent::Address("https://bad.example".into()),
            WebEvent::Failed("boom".into()),
            WebEvent::Address("https://prev.example".into()),
            state(false),
            state(true),
            WebEvent::Address("https://good.example".into()),
            state(false),
        ] {
            push_hidden(&mut events, event);
        }

        let mut loading = false;
        let mut error: Option<String> = None;
        let mut address: Option<String> = None;
        for event in events {
            match event {
                WebEvent::State(s) => {
                    let starts = s.loading && !loading;
                    loading = s.loading;
                    if starts {
                        error = None;
                    }
                }
                WebEvent::Failed(e) => error = Some(e),
                WebEvent::Address(a) if error.is_none() => address = Some(a),
                _ => {}
            }
        }
        assert_eq!(error, None);
        assert_eq!(address.as_deref(), Some("https://good.example"));
        assert!(!loading);
    }
}
