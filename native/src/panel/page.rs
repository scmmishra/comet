use super::FileKind;
use crate::pane_tabs::PaneTab;
use crate::shell::Comet;
use crate::web_view::{Page, WebEvent, WebView};
use rune::{El, Tx, Waker, col};
use std::time::Duration;

pub const PAGE: &str = "pane-page";
/// The slot enters the window with the first frame that draws it. Nothing says so, so Comet looks again after one.
const FIRST_FRAME: Duration = Duration::from_millis(50);

/// The one web view the pane's pages share. It keeps its page until that file closes, so coming back to it is instant.
#[derive(Default)]
pub struct PageHost {
    waker: Option<Waker>,
    web: Option<WebView>,
}

impl PageHost {
    pub fn setup(&mut self, waker: Waker) {
        self.waker = Some(waker);
    }

    pub fn web(&self) -> Option<&WebView> {
        self.web.as_ref()
    }

    pub fn keep(&mut self, open: impl Fn(&str) -> bool) {
        if self.web.as_ref().and_then(WebView::page).is_some_and(|page| !open(&page.path)) {
            self.web = None;
        }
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
        let inside = file.path.strip_prefix(&tab.project).is_some_and(|rest| rest.starts_with('/'));
        let folder = if inside { &tab.project } else { file.path.rsplit_once('/').map_or("/", |(folder, _)| folder) };
        Some(Page { path: file.path.clone(), folder: folder.to_owned(), stamp: shown.file.stamp.clone() })
    }

    pub fn sync_page(&mut self, tx: &mut Tx) -> bool {
        let Some(waker) = self.panel.page.waker.clone() else { return false };
        let mut changed = false;
        if let Some(page) = self.page_in_front() {
            let web = self.panel.page.web.get_or_insert_with(|| {
                changed = true;
                tx.wake_after(FIRST_FRAME);
                WebView::new()
            });
            web.show(&page, &waker);
        }
        let events = self.panel.page.web().map(WebView::take_events).unwrap_or_default();
        changed |= !events.is_empty();
        for event in events {
            self.take_web_event(event, tx);
        }
        changed
    }

    fn take_web_event(&mut self, event: WebEvent, tx: &mut Tx) {
        match event {
            WebEvent::OpenFile(path) => {
                if let Some(tab) = self.workspace.active.clone() {
                    self.open_file(&tab, &path, None);
                }
            }
            WebEvent::OpenUrl(url) => crate::reply::open_link(self, &url, tx),
            WebEvent::Found { words, found } => self.page_searched(&words, found),
            WebEvent::FindOpen => self.open_pane_find(tx),
            WebEvent::FindStep { forward } => self.pane_find_step(forward, tx),
        }
    }
}

pub fn view(s: &Comet, path: &str) -> El {
    let slot = col().key(PAGE).w_full().grow(1.0).min_h(0.0).label(path);
    match s.panel.page.web() {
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
    fn what_a_page_asks_for_opens_in_the_pane() {
        let mut rt = opened("/code/x/a.html", None, json!({ "text": "<p>", "stamp": "1" }));
        run(&mut rt, |s, tx| s.take_web_event(WebEvent::FindOpen, tx));
        assert!(rt.find("pane-find-bar").is_some());
        crate::keyboard::tests::type_words(&mut rt, "x");
        let status = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains("pane-find-bar")).and_then(|e| e.label);
        assert_eq!(status(&rt), None, "WebKit gives no count");
        run(&mut rt, |s, tx| s.take_web_event(WebEvent::Found { words: "before".into(), found: false }, tx));
        assert_eq!(status(&rt), None, "an answer to earlier words");
        run(&mut rt, |s, tx| s.take_web_event(WebEvent::Found { words: "x".into(), found: false }, tx));
        assert_eq!(status(&rt).as_deref(), Some("No matches"));
        run(&mut rt, |s, tx| s.take_web_event(WebEvent::OpenFile("/code/x/b.html".into()), tx));
        assert_eq!(rt.state.workspace.tabs[0].files.len(), 2);
        click(&mut rt, "pane-new");
        assert!(rt.state.page_in_front().is_none());
    }
}
