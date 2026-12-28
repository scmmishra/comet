use rune::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rune::{NativeView, Waker};
use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::NonNull;

#[derive(Clone, Debug, PartialEq)]
pub enum WebEvent {
    OpenFile(String),
    OpenUrl(String),
    Found { words: String, found: bool },
    FindOpen,
    FindStep { forward: bool },
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(C)]
pub enum FindFrom {
    Current,
    Next,
    Previous,
}

/// A file as the web view shows it. Another stamp means that the file changed.
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub path: String,
    /// What the page may read: its own folder, or the project it is in.
    pub folder: String,
    pub stamp: Option<String>,
}

struct Inbox {
    events: RefCell<Vec<WebEvent>>,
    waker: Waker,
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
    shown: Option<Page>,
}

impl WebView {
    pub fn new() -> WebView {
        WebView { raw: None, slot: NativeView::new(), shown: None }
    }

    pub fn page(&self) -> Option<&Page> {
        self.shown.as_ref()
    }

    /// Shows the page once the slot is in the window, which it is after the first frame that draws it.
    pub fn show(&mut self, page: &Page, waker: &Waker) {
        if self.raw.is_none() && self.slot.in_window() {
            self.raw = Raw::new(&self.slot, waker.clone());
        }
        let Some(raw) = &self.raw else { return };
        match &self.shown {
            Some(shown) if shown == page => return,
            Some(shown) if (&shown.path, &shown.folder) == (&page.path, &page.folder) => raw.reload(),
            _ => raw.load(page),
        }
        self.shown = Some(page.clone());
    }

    pub fn reload(&self) {
        if let Some(raw) = &self.raw {
            raw.reload();
        }
    }

    pub fn find(&self, words: &str, from: FindFrom) {
        if let Some(raw) = &self.raw {
            raw.find(words, from);
        }
    }

    pub fn take_events(&self) -> Vec<WebEvent> {
        // SAFETY: `inbox` lives until `raw` drops.
        self.raw.as_ref().map(|raw| unsafe { &*raw.inbox }.events.take()).unwrap_or_default()
    }
}

impl Raw {
    fn new(slot: &NativeView, waker: Waker) -> Option<Raw> {
        let RawWindowHandle::AppKit(handle) = slot.window_handle().ok()?.as_raw() else { return None };
        let inbox = Box::into_raw(Box::new(Inbox { events: RefCell::default(), waker }));
        // SAFETY: a slot in a window has a live NSView, and is only ever there on the main thread.
        let web = unsafe { comet_webview_new(handle.ns_view.as_ptr(), inbox.cast(), on_event) };
        Some(Raw { web: NonNull::new(web)?, inbox })
    }

    fn load(&self, page: &Page) {
        let (Ok(path), Ok(folder)) = (CString::new(page.path.as_str()), CString::new(page.folder.as_str())) else { return };
        // SAFETY: `web` lives until this drops, and the call copies both strings.
        unsafe { comet_webview_load_file(self.web.as_ptr(), path.as_ptr(), folder.as_ptr()) };
    }

    fn reload(&self) {
        // SAFETY: `web` lives until this drops.
        unsafe { comet_webview_reload(self.web.as_ptr()) };
    }

    fn find(&self, words: &str, from: FindFrom) {
        let Ok(words) = CString::new(words) else { return };
        // SAFETY: `web` lives until this drops, and the call copies the words.
        unsafe { comet_webview_find(self.web.as_ptr(), words.as_ptr(), from) };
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
const FIND_OPEN: c_int = 3;
const FIND_STEP: c_int = 4;

unsafe extern "C" fn on_event(ctx: *mut c_void, event: c_int, text: *const c_char, flag: bool) {
    // SAFETY: `ctx` is the inbox `Raw` holds, and WebKit calls this on the main thread, before the free.
    let inbox = unsafe { &*ctx.cast::<Inbox>() };
    // SAFETY: `text` is null or a C string that lives until this returns.
    let text = if text.is_null() { String::new() } else { unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned() };
    let event = match event {
        OPEN_FILE => WebEvent::OpenFile(text),
        OPEN_URL => WebEvent::OpenUrl(text),
        FOUND => WebEvent::Found { words: text, found: flag },
        FIND_OPEN => WebEvent::FindOpen,
        FIND_STEP => WebEvent::FindStep { forward: flag },
        _ => return,
    };
    inbox.events.borrow_mut().push(event);
    (inbox.waker)();
}

unsafe extern "C" {
    fn comet_webview_new(parent: *mut c_void, ctx: *mut c_void, callback: unsafe extern "C" fn(*mut c_void, c_int, *const c_char, bool)) -> *mut c_void;
    fn comet_webview_free(web: *mut c_void);
    fn comet_webview_load_file(web: *mut c_void, path: *const c_char, folder: *const c_char);
    fn comet_webview_reload(web: *mut c_void);
    fn comet_webview_find(web: *mut c_void, words: *const c_char, from: FindFrom);
}
