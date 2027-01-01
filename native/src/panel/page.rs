use super::browser::Browser;
use super::FileKind;
use crate::pane_tabs::PaneTab;
use crate::protocol::TabInfo;
use crate::shell::Comet;
use crate::web_view::{WakeMode, WebEvent, WebKind, WebView};
use rune::{El, KeyEvent, Tx, Waker, col};
use rune_kit::{ButtonVariant, Kit};
use std::collections::HashMap;

pub const PAGE: &str = "pane-page";

/// A file as a web view shows it. Another stamp means that the file changed.
#[derive(Clone, Debug, PartialEq)]
struct Page {
    path: String,
    /// What the page may read: the project it is in, or its own folder.
    folder: String,
    stamp: Option<String>,
}

struct FilePage {
    web: WebView,
    path: String,
    shown: Option<Page>,
    error: Option<String>,
}

/// The web views of the pane. Every file shares one, which keeps its page until that file closes. Each browser tab has
/// its own, which keeps its history until the tab closes.
#[derive(Default)]
pub struct Pages {
    waker: Option<Waker>,
    file: Option<FilePage>,
    pub(super) browsers: HashMap<String, Browser>,
}

impl Pages {
    pub fn setup(&mut self, waker: Waker) {
        self.waker = Some(waker);
    }

    pub fn keep(&mut self, tabs: &[TabInfo]) {
        let open = |path: &str| tabs.iter().any(|t| t.files.iter().any(|f| f.path == path));
        if self.file.as_ref().is_some_and(|file| !open(&file.path)) {
            self.file = None;
        }
        self.browsers.retain(|id, _| tabs.iter().any(|t| t.pages.iter().any(|page| page.id == *id)));
    }
}

impl Comet {
    fn page_in_front(&self) -> Option<Page> {
        let tab = self.workspace.active_tab().filter(|tab| tab.panel_open == Some(true))?;
        let PaneTab::File(file) = self.pane_front(tab) else { return None };
        if !matches!(self.file_shown_as(file), FileKind::Page | FileKind::Pdf) {
            return None;
        }
        let shown = self.panel.files.get(&(tab.project.clone(), file.path.clone())).filter(|shown| !shown.file.missing)?;
        let folder = if super::in_project(&tab.project, &file.path).is_some() { &tab.project } else { file.path.rsplit_once('/').map_or("/", |(folder, _)| folder) };
        Some(Page { path: file.path.clone(), folder: folder.to_owned(), stamp: shown.file.stamp.clone() })
    }

    pub(super) fn front_web_view(&self) -> Option<&WebView> {
        match self.pane_front(self.workspace.active_tab()?) {
            PaneTab::File(_) => self.page_in_front().and(self.panel.pages.file.as_ref()).map(|file| &file.web),
            PaneTab::Page(page) => self.panel.pages.browsers.get(&page.id).map(|browser| &browser.web),
            _ => None,
        }
    }

    fn pages_visible(&self, tx: &Tx) -> bool {
        tx.window_visible() && self.cards_visible()
    }

    fn sync_web_visibility(&self, tx: &Tx) {
        let visible = self.pages_visible(tx);
        let restore_focus = tx.focus_within(PAGE);
        let front_file = visible && self.page_in_front().is_some();
        if let Some(file) = &self.panel.pages.file {
            file.web.set_active(front_file, if front_file { WakeMode::Front } else { WakeMode::Hidden }, front_file && restore_focus);
        }
        let active_pane = visible.then(|| self.workspace.active_tab().filter(|t| t.panel_open == Some(true))).flatten();
        for (id, browser) in &self.panel.pages.browsers {
            let front = visible && self.pane_shows(id);
            let in_strip = active_pane.is_some_and(|t| t.pages.iter().any(|p| p.id == *id));
            let wake = if front { WakeMode::Front } else if in_strip { WakeMode::TabStrip } else { WakeMode::Hidden };
            browser.web.set_active(front, wake, front && restore_focus);
        }
    }

    pub fn poll_pages(&mut self, tx: &mut Tx) -> bool {
        let Some(waker) = self.panel.pages.waker.clone() else { return false };
        self.sync_web_visibility(tx);
        let mut changed = self.take_page_events(tx);
        if self.pages_visible(tx) {
            if let Some(page) = self.page_in_front() {
                let created = self.panel.pages.file.is_none();
                changed |= created;
                let file = self.panel.pages.file.get_or_insert_with(|| FilePage { web: WebView::new(), path: page.path.clone(), shown: None, error: None });
                if file.web.ready(WebKind::File, &waker, tx) && file.shown.as_ref() != Some(&page) {
                    match &file.shown {
                        // After a failed load the view still has the page before it, which a reload would bring back.
                        Some(shown) if file.error.is_none() && (&shown.path, &shown.folder) == (&page.path, &page.folder) => file.web.reload(),
                        _ => file.web.load_file(&page.path, &page.folder),
                    }
                    file.path = page.path.clone();
                    file.shown = Some(page);
                    file.error = None;
                }
                if created {
                    self.sync_web_visibility(tx);
                }
            }
            self.load_browser(&waker, tx);
        }
        changed
    }

    fn take_page_events(&mut self, tx: &mut Tx) -> bool {
        let mut events: Vec<(Option<String>, WebEvent)> = self.panel.pages.file.iter().flat_map(|file| file.web.take_events()).map(|event| (None, event)).collect();
        for (id, browser) in &self.panel.pages.browsers {
            events.extend(browser.web.take_events().into_iter().map(|event| (Some(id.clone()), event)));
        }
        let mut changed = false;
        for (browser, event) in events {
            changed |= self.hear_page(browser, event, tx);
        }
        changed && self.pages_visible(tx)
    }

    fn hear_page(&mut self, browser: Option<String>, event: WebEvent, tx: &mut Tx) -> bool {
        // A page behind another one may change, but it opens nothing and takes no key.
        let front = match &browser {
            Some(id) => self.pane_shows(id),
            None => self.page_in_front().is_some(),
        };
        match (event, browser) {
            (event @ (WebEvent::Address(_) | WebEvent::Title(_) | WebEvent::State(_) | WebEvent::Failed(_)), Some(id)) => self.take_browser_event(&id, event),
            (WebEvent::Failed(words), None) => {
                if let Some(file) = &mut self.panel.pages.file {
                    let changed = file.error.as_deref() != Some(words.as_str());
                    file.error = Some(words);
                    return changed && front;
                }
                false
            }
            (event, _) if front => {
                let changed = !matches!(event, WebEvent::Typed);
                self.take_page_event(event, tx);
                changed
            }
            _ => false,
        }
    }

    fn take_page_event(&mut self, event: WebEvent, tx: &mut Tx) {
        match event {
            WebEvent::OpenFile(path) => {
                if let Some(tab) = self.workspace.active.clone() {
                    self.open_file(&tab, &path, None);
                }
            }
            WebEvent::OpenUrl(url) => crate::reply::open_link(self, &url, tx),
            WebEvent::Found { words, found } => self.page_searched(&words, found),
            WebEvent::Key(event) => {
                self.page_key(&event, tx);
            }
            WebEvent::Typed => self.typed_in_pane(),
            WebEvent::Address(_) | WebEvent::Title(_) | WebEvent::State(_) | WebEvent::Failed(_) => {}
        }
    }

    /// A ⌘ key for the page or the file in front, from the page itself or from what is around it.
    pub fn page_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        self.pane_find_key(event, tx) || self.browser_key(event, tx)
    }

    pub fn reload_file_page(&mut self) {
        if let Some(file) = &mut self.panel.pages.file {
            if file.error.take().is_some() {
                file.shown = None;
            } else {
                file.web.reload();
            }
        }
    }
}

pub fn view(s: &Comet, path: &str, k: &Kit) -> El {
    let file = s.panel.pages.file.as_ref();
    match file.and_then(|file| file.error.as_deref()) {
        Some(error) => failed(error, |s| s.reload_file_page(), k),
        None => slot(file.map(|file| &file.web), path),
    }
}

pub(super) fn failed(error: &str, retry: impl Fn(&mut Comet) + 'static, k: &Kit) -> El {
    let retry = crate::theme::small_button("Retry").variant(ButtonVariant::Contrast).on_press(retry).build(k).key("page-retry");
    col().w_full().grow(1.0).center().px(24.0).child(crate::ui::notice(k, "The page did not open", Some(error), retry))
}

pub(super) fn slot(web: Option<&WebView>, label: &str) -> El {
    let slot = col().key(PAGE).w_full().grow(1.0).min_h(0.0).label(label);
    match web {
        Some(web) => slot.native_view(&web.slot),
        None => slot,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboard::tests::{click, get, message, run, sent, settle, window};
    use rune::Runtime;
    use serde_json::{Value, json};

    fn command(key: char) -> KeyEvent {
        KeyEvent { key: rune::Key::Command(key), mods: rune::Mods { cmd: true, ..rune::Mods::default() } }
    }

    fn opened(path: &'static str, line: Option<u32>, file: Value) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(move |s, _| s.open_file("t", path, line));
        settle(&mut rt);
        answer(&mut rt, path, file);
        rt
    }

    /// Answers the last read, and gives the stamp it sent.
    fn answer(rt: &mut Runtime<Comet>, path: &str, mut file: Value) -> Value {
        file["path"] = json!(path);
        let read = sent(rt, "file.read").pop().expect("the file is read");
        get(rt, message(json!({ "type": "file", "project": "/code/x", "path": path, "file": file, "reqId": read["reqId"] })));
        read["stamp"].clone()
    }

    #[test]
    fn a_page_may_read_its_project_or_else_its_own_folder() {
        for (path, folder) in [("/code/x/docs/a.html", "/code/x"), ("/tmp/out/a.HTM", "/tmp/out"), ("/code/xy/a.svg", "/code/xy")] {
            let rt = opened(path, None, json!({ "text": "<p>", "stamp": "1" }));
            assert_eq!(rt.state.page_in_front(), Some(Page { path: path.into(), folder: folder.into(), stamp: Some("1".into()) }));
            assert!(rt.find(PAGE).is_some());
        }
    }

    #[test]
    fn source_shows_a_page_s_text_and_a_link_to_a_line_opens_there() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>\n</p>", "stamp": "1" }));
        run(&mut rt, |s, _| {
            let id = s.workspace.tabs[0].files[0].id.clone();
            s.panel.source_shown.insert(id, true);
        });
        assert!(rt.state.page_in_front().is_none() && rt.find(PAGE).is_none());
        assert!(rt.find("file-t-/code/x/a.html").is_some());
        let rt = opened("/code/x/a.html", Some(2), json!({ "text": "<p>\n</p>", "stamp": "1" }));
        assert!(rt.find(PAGE).is_none());
    }

    #[test]
    fn a_pdf_shows_whether_its_bytes_read_as_text_or_not_and_has_no_source() {
        for file in [json!({ "binary": true, "stamp": "1" }), json!({ "text": "%PDF-1.4", "stamp": "1" })] {
            let rt = opened("/code/x/a.pdf", None, file);
            assert!(rt.state.page_in_front().is_some() && rt.find(PAGE).is_some());
            assert!(!rt.elements().iter().any(|e| e.label.as_deref() == Some("File view")));
        }
        let rt = opened("/code/x/gone.pdf", None, json!({ "missing": true }));
        assert!(rt.state.page_in_front().is_none() && rt.find(PAGE).is_none());
    }

    #[test]
    fn a_changed_file_gives_its_page_another_stamp_and_an_unchanged_one_keeps_it() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "one", "stamp": "1" }));
        let stamp = |rt: &Runtime<Comet>| rt.state.page_in_front().unwrap().stamp.unwrap();
        for (file, now) in [(json!({ "stamp": "1", "unchanged": true }), "1"), (json!({ "text": "two", "stamp": "2" }), "2")] {
            let _ = rt.state.sent();
            run(&mut rt, |s, _| {
                s.pane_stale("t");
                s.sync_panel();
            });
            assert_eq!(answer(&mut rt, "/code/x/a.html", file), "1");
            assert_eq!(stamp(&rt), now);
        }
    }

    #[test]
    fn what_an_agent_opens_waits_behind_a_page_only_while_the_user_types_in_it() {
        for (typed, ago, leaves, waits) in [(false, 0, false, false), (true, 0, false, true), (true, 4, false, false), (true, 0, true, false)] {
            let mut rt = window();
            run(&mut rt, |s, _| s.open_address("t", "http://localhost:3000/"));
            let id = rt.state.workspace.tabs[0].pages[0].id.clone();
            // Rune focuses only a slot that holds a view, and WebKit makes none here.
            rt.state.panel.pages.browsers[&id].web.slot.set_occupied(true);
            run(&mut rt, |_, tx| tx.focus(PAGE, false));
            assert_eq!(rt.presented_focus_key(), Some(PAGE));
            if typed {
                let page = id.clone();
                rt.update(move |s, tx| {
                    s.hear_page(Some(page), WebEvent::Typed, tx);
                });
                settle(&mut rt);
                crate::keyboard::tests::typed_ago(&mut rt, ago);
            }
            if leaves {
                click(&mut rt, crate::keyboard::COMPOSER);
            }
            get(&mut rt, message(json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" })));
            assert_eq!(rt.state.workspace.tabs[0].panel_active.as_ref() == Some(&id), waits, "typed: {typed}, {ago} s ago, leaves: {leaves}");
        }
    }

    #[test]
    fn a_page_that_stops_says_so_until_it_loads_again() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        rt.state.panel.pages.file = Some(FilePage { web: WebView::new(), path: "/code/x/a.html".into(), shown: rt.state.page_in_front(), error: None });
        run(&mut rt, |s, tx| {
            s.hear_page(None, WebEvent::Failed("The page stopped working.".into()), tx);
        });
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("The page stopped working.")) && rt.find(PAGE).is_none());
        click(&mut rt, "page-retry");
        assert!(rt.find("page-retry").is_none() && rt.find(PAGE).is_some());
        assert!(rt.state.panel.pages.file.as_ref().unwrap().shown.is_none(), "the file loads anew, as the view may have another one");
    }

    #[test]
    fn what_a_page_asks_for_opens_in_the_pane() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        run(&mut rt, |s, tx| s.take_page_event(WebEvent::Key(command('f')), tx));
        assert!(rt.find("pane-find-bar").is_some());
        crate::keyboard::tests::type_words(&mut rt, "x");
        let status = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains("pane-find-bar")).and_then(|e| e.label);
        assert_eq!(status(&rt), None, "WebKit gives no count");
        run(&mut rt, |s, tx| s.take_page_event(WebEvent::Found { words: "before".into(), found: false }, tx));
        assert_eq!(status(&rt), None, "an answer to earlier words");
        run(&mut rt, |s, tx| s.take_page_event(WebEvent::Found { words: "x".into(), found: false }, tx));
        assert_eq!(status(&rt).as_deref(), Some("No matches"));
        run(&mut rt, |s, tx| s.take_page_event(WebEvent::OpenFile("/code/x/b.html".into()), tx));
        assert_eq!(rt.state.workspace.tabs[0].files.len(), 2);
        click(&mut rt, "pane-new");
        assert!(rt.state.page_in_front().is_none());
    }

    #[test]
    fn closing_a_file_tab_drops_its_file_page_even_when_shown_is_none() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        rt.state.panel.pages.file = Some(FilePage { web: WebView::new(), path: "/code/x/a.html".into(), shown: None, error: Some("boom".into()) });
        run(&mut rt, |s, _| s.reload_file_page());
        assert!(rt.state.panel.pages.file.as_ref().unwrap().shown.is_none());
        let id = rt.state.workspace.tabs[0].files[0].id.clone();
        rt.update(move |s, _| s.close_pane_tab("t", &id));
        assert!(rt.state.panel.pages.file.is_none());

        let mut rt = opened("/code/x/b.html", None, json!({ "text": "<p>", "stamp": "1" }));
        rt.state.panel.pages.file = Some(FilePage { web: WebView::new(), path: "/code/x/b.html".into(), shown: None, error: None });
        let id = rt.state.workspace.tabs[0].files[0].id.clone();
        rt.update(move |s, _| s.close_pane_tab("t", &id));
        assert!(rt.state.panel.pages.file.is_none());
    }

    #[test]
    fn sync_web_visibility_tracks_front_tab_strip_panel_settings_and_hidden_window() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        rt.state.panel.pages.file = Some(FilePage { web: WebView::new(), path: "/code/x/a.html".into(), shown: rt.state.page_in_front(), error: None });
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:3000/"));
        let b1 = rt.state.workspace.tabs[0].pages[0].id.clone();
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:4000/"));
        let b2 = rt.state.workspace.tabs[0].pages[1].id.clone();
        let file_id = rt.state.workspace.tabs[0].files[0].id.clone();

        let state = |rt: &mut Runtime<Comet>| {
            let out = std::sync::Arc::new(std::sync::Mutex::new((None, None, None)));
            let slot = out.clone();
            let (b1, b2) = (b1.clone(), b2.clone());
            rt.update(move |s, tx| {
                s.sync_web_visibility(tx);
                *slot.lock().unwrap() = (
                    s.panel.pages.file.as_ref().map(|f| f.web.active_state()),
                    s.panel.pages.browsers.get(&b1).map(|b| b.web.active_state()),
                    s.panel.pages.browsers.get(&b2).map(|b| b.web.active_state()),
                );
            });
            *out.lock().unwrap()
        };

        assert_eq!(state(&mut rt), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::TabStrip)), Some((true, WakeMode::Front))));

        rt.update(move |s, _| s.edit(|w| w.front_in_pane("t", &file_id)));
        assert_eq!(state(&mut rt), (Some((true, WakeMode::Front)), Some((false, WakeMode::TabStrip)), Some((false, WakeMode::TabStrip))));

        run(&mut rt, |s, _| s.open_tab(crate::workspace::Place::End, "/code/other".into()));
        assert_eq!(state(&mut rt), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden))));

        run(&mut rt, |s, _| s.edit(|w| w.show_tab_at(0)));
        run(&mut rt, |s, _| s.toggle_panel());
        assert_eq!(state(&mut rt), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden))));

        run(&mut rt, |s, _| s.toggle_panel());
        run(&mut rt, |s, _| s.open_settings("providers"));
        assert_eq!(state(&mut rt), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden))));

        run(&mut rt, |s, _| s.close_settings());
        rt.set_live_visible(false);
        assert_eq!(state(&mut rt), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden))));
    }

    #[test]
    fn background_and_hidden_browser_events_update_state_without_requesting_redraw() {
        let mut rt = window();
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:3000/"));
        let b1 = rt.state.workspace.tabs[0].pages[0].id.clone();
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:4000/"));
        let b2 = rt.state.workspace.tabs[0].pages[1].id.clone();

        let results = std::sync::Arc::new(std::sync::Mutex::new([false; 5]));
        let slot = results.clone();
        let b1_a = b1.clone();
        let b2_a = b2.clone();
        rt.update(move |s, tx| {
            let mut r = slot.lock().unwrap();
            r[0] = s.hear_page(Some(b1_a.clone()), WebEvent::State(crate::web_view::WebState { loading: true, ..Default::default() }), tx);
            r[1] = s.hear_page(Some(b1_a.clone()), WebEvent::Failed("offline".into()), tx);
            r[2] = s.hear_page(Some(b1_a), WebEvent::Title("Tab One".into()), tx);
            r[3] = s.hear_page(Some(b2_a), WebEvent::State(crate::web_view::WebState { loading: true, ..Default::default() }), tx);
        });
        let [state_bg, failed_bg, title_strip, state_front, _] = *results.lock().unwrap();
        assert!(!state_bg && !failed_bg, "background State/Failed must not trigger redraw");
        assert!(title_strip, "title change on visible tab strip triggers redraw");
        assert!(state_front, "front state change triggers redraw");
        assert_eq!(rt.state.panel.pages.browsers[&b1].error.as_deref(), Some("offline"));
        assert_eq!(rt.state.panel.pages.browsers[&b1].title, "Tab One");

        // Switch workspace tab so both browsers are hidden.
        run(&mut rt, |s, _| s.open_tab(crate::workspace::Place::End, "/code/other".into()));
        let slot = results.clone();
        let b2_b = b2.clone();
        rt.update(move |s, tx| {
            slot.lock().unwrap()[4] = s.hear_page(Some(b2_b), WebEvent::Title("Hidden Title".into()), tx);
        });
        let title_hidden = results.lock().unwrap()[4];
        assert!(!title_hidden, "inactive workspace tab title change must not trigger redraw");
        assert_eq!(rt.state.panel.pages.browsers[&b2].title, "Hidden Title");
    }

    #[test]
    fn non_card_core_states_hide_web_views_and_suppress_redraw() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        rt.state.panel.pages.file = Some(FilePage { web: WebView::new(), path: "/code/x/a.html".into(), shown: rt.state.page_in_front(), error: None });
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:3000/"));
        let b = rt.state.workspace.tabs[0].pages[0].id.clone();

        for status in [
            crate::shell::CoreState::Starting,
            crate::shell::CoreState::Failed("boom".into()),
            crate::shell::CoreState::Incompatible("old".into()),
        ] {
            let out = std::sync::Arc::new(std::sync::Mutex::new((None, None, true)));
            let slot = out.clone();
            let b_id = b.clone();
            rt.update(move |s, tx| {
                s.status = status;
                s.sync_web_visibility(tx);
                let redrew = s.take_page_events(tx);
                *slot.lock().unwrap() = (
                    s.panel.pages.file.as_ref().map(|f| f.web.active_state()),
                    s.panel.pages.browsers.get(&b_id).map(|br| br.web.active_state()),
                    redrew,
                );
            });
            assert_eq!(*out.lock().unwrap(), (Some((false, WakeMode::Hidden)), Some((false, WakeMode::Hidden)), false));
        }
    }
}
