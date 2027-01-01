use super::page::{failed, slot};
use crate::address;
use crate::pane_tabs::PaneTab;
use crate::protocol::PageTabInfo;
use crate::shell::Comet;
use crate::web_view::{WebEvent, WebKind, WebState, WebView};
use rune::{El, Icon, Key, KeyEvent, TextEdit, Tx, Waker, col, row};
use rune_kit::{IconButton, IconButtonVariant, Kit, TextInput};
use rune_theme_opencode::icons as ic;

const ADDRESS: &str = "browser-address";
const BAR: &str = "browser-bar";

/// One tab of the pane's browser. Its address is saved with the thread's tab, and the rest is not.
pub struct Browser {
    pub(super) web: WebView,
    /// Whether the web view was told to load the tab's address.
    asked: bool,
    address: TextEdit,
    pub(super) title: String,
    state: WebState,
    pub(super) error: Option<String>,
}

impl Browser {
    fn new(url: &str) -> Browser {
        Browser { web: WebView::new(), asked: false, address: TextEdit::new(url), title: String::new(), state: WebState::default(), error: None }
    }
}

impl Comet {
    fn front_page(&self) -> Option<&PageTabInfo> {
        let tab = self.workspace.active_tab().filter(|tab| tab.panel_open == Some(true))?;
        if let PaneTab::Page(page) = self.pane_front(tab) { Some(page) } else { None }
    }

    pub(super) fn keep_browser(&mut self, page: &PageTabInfo) {
        self.panel.pages.browsers.entry(page.id.clone()).or_insert_with(|| Browser::new(&page.url));
    }

    pub fn browser_title<'a>(&'a self, page: &'a PageTabInfo) -> &'a str {
        let title = self.panel.pages.browsers.get(&page.id).map_or("", |browser| browser.title.as_str());
        match address::site(&page.url) {
            _ if !title.is_empty() => title,
            "" => "Browser",
            site => site,
        }
    }

    /// Opens an address in the pane. A tab that shows the same site takes it.
    pub fn open_address(&mut self, tab: &str, url: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        let same = info.pages.iter().find(|page| address::site(&page.url) == address::site(url)).cloned();
        let Some(page) = same else { return self.edit(|w| w.open_page_tab(tab, url)) };
        self.edit(|w| w.front_in_pane(tab, &page.id));
        if page.url != url {
            self.visit(&page.id, url);
        }
    }

    pub fn open_browser(&mut self, tab: &str, tx: &mut Tx) {
        self.edit(|w| w.open_page_tab(tab, ""));
        tx.focus(ADDRESS, false);
    }

    fn visit(&mut self, id: &str, url: &str) {
        self.edit(|w| w.move_page(id, url));
        let Some(browser) = self.panel.pages.browsers.get_mut(id) else { return };
        browser.asked = false;
        browser.address = TextEdit::new(url);
        browser.error = None;
    }

    fn visit_typed(&mut self, id: &str, tx: &mut Tx) {
        let Some(url) = self.panel.pages.browsers.get(id).and_then(|browser| address::typed(&browser.address.text)) else { return };
        self.visit(id, &url);
        tx.focus(super::page::PAGE, false);
    }

    /// Loads the address of the tab in front, unless its web view has it.
    pub(super) fn load_browser(&mut self, waker: &Waker, tx: &mut Tx) {
        let Some((id, address)) = self.front_page().and_then(|page| Some((page.id.clone(), address::loadable(&page.url)?))) else { return };
        let Some(browser) = self.panel.pages.browsers.get_mut(&id).filter(|browser| !browser.asked && browser.error.is_none()) else { return };
        if browser.web.ready(WebKind::Browser, waker, tx) {
            browser.web.load_address(&address);
            browser.asked = true;
        }
    }

    pub(super) fn take_browser_event(&mut self, id: &str, event: WebEvent) -> bool {
        let active_pane = self.workspace.active_tab().filter(|t| t.panel_open == Some(true));
        let front = active_pane.is_some_and(|t| self.pane_front(t).id() == id);
        let in_strip = active_pane.is_some_and(|t| t.pages.iter().any(|p| p.id == id));
        let Some(browser) = self.panel.pages.browsers.get_mut(id) else { return false };
        match event {
            // After a failed load the view goes back to the address before it. The tab stays at the one that failed.
            WebEvent::Address(url) if browser.asked && browser.error.is_none() && address::is_web(&url) => {
                if !browser.address.focused {
                    browser.address = TextEdit::new(&url);
                }
                let title_empty = browser.title.is_empty();
                let url_changed = self.workspace.page(id).is_some_and(|page| page.url != url);
                if url_changed {
                    self.edit(|w| w.move_page(id, &url));
                    if front {
                        self.page_changed();
                    }
                }
                front || (in_strip && title_empty && url_changed)
            }
            WebEvent::Title(title) => {
                let changed = browser.title != title;
                browser.title = title;
                changed && in_strip
            }
            WebEvent::State(state) => {
                let changed = browser.state != state;
                let starts = state.loading && !browser.state.loading;
                browser.state = state;
                if starts {
                    browser.error = None;
                }
                if starts && front {
                    self.page_changed();
                }
                changed && front
            }
            WebEvent::Failed(words) => {
                let changed = browser.error.as_deref() != Some(words.as_str());
                browser.error = Some(words);
                changed && front
            }
            _ => false,
        }
    }

    fn tell_browser(&self, id: &str, run: impl FnOnce(&WebView)) {
        if let Some(browser) = self.panel.pages.browsers.get(id) {
            run(&browser.web);
        }
    }

    fn reload_browser(&mut self, id: &str) {
        let Some(browser) = self.panel.pages.browsers.get_mut(id) else { return };
        if browser.error.take().is_some() {
            browser.asked = false;
        } else {
            browser.web.reload();
        }
    }

    pub(super) fn browser_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let Key::Command(key) = event.key else { return false };
        if !event.mods.cmd || event.mods.shift || event.mods.ctrl || event.mods.alt {
            return false;
        }
        let Some(id) = self.front_page().map(|page| page.id.clone()) else {
            let page = key == 'r' && self.front_web_view().is_some();
            if page {
                self.reload_file_page();
            }
            return page;
        };
        match key {
            'l' => {
                tx.focus(ADDRESS, false);
                if let Some(browser) = self.panel.pages.browsers.get_mut(&id) {
                    browser.address.set_selection(0, browser.address.text.len());
                }
            }
            'r' => self.reload_browser(&id),
            '[' | ']' => self.tell_browser(&id, |web| web.go(key == ']')),
            _ => return false,
        }
        true
    }
}

pub fn view(s: &Comet, page: &PageTabInfo, k: &Kit) -> El {
    let Some(browser) = s.panel.pages.browsers.get(&page.id) else { return col() };
    let button = |key: &'static str, icon: &'static Icon, label: &str, enabled: bool, press: fn(&mut Comet, &str)| {
        let id = page.id.clone();
        IconButton::new(icon).variant(IconButtonVariant::GhostMuted).label(label).help(label).disabled(!enabled).on_press(move |s: &mut Comet| press(s, &id)).build(k).key(key)
    };
    let web = address::is_web(&page.url);
    let load = if browser.state.loading {
        button("browser-stop", &ic::XMARK_SMALL, "Stop", true, |s, id| s.tell_browser(id, WebView::stop))
    } else {
        button("browser-reload", &ic::REFRESH, "Reload", web, Comet::reload_browser)
    };
    let (edit_id, submit_id, url) = (page.id.clone(), page.id.clone(), page.url.clone());
    let address = TextInput::new(&browser.address)
        .label("Address")
        .placeholder("localhost:3000")
        .width(None)
        .spellcheck(false)
        .on_edit(move |s: &mut Comet| &mut s.panel.pages.browsers.get_mut(&edit_id).expect("the tab is open").address)
        .on_change(|s: &mut Comet, _| s.typed_in_pane())
        .on_submit(move |s: &mut Comet, tx| s.visit_typed(&submit_id, tx))
        .build(k)
        .key(ADDRESS);
    let bar = row()
        .key(BAR)
        .w_full()
        .gap(4.0)
        .items_center()
        .px(12.0)
        .pb(8.0)
        .pt(2.0)
        .child(button("browser-back", &ic::ARROW_LEFT, "Back", browser.state.back, |s, id| s.tell_browser(id, |web| web.go(false))))
        .child(button("browser-forward", &ic::ARROW_RIGHT, "Forward", browser.state.forward, |s, id| s.tell_browser(id, |web| web.go(true))))
        .child(load)
        .child(col().grow(1.0).min_w(0.0).child(address))
        .child(
            IconButton::new(&ic::SQUARE_ARROW_TOP_RIGHT)
                .variant(IconButtonVariant::GhostMuted)
                .label("Open in your browser")
                .help("Open in your browser")
                .disabled(!web)
                .on_press(move |s: &mut Comet, tx: &mut Tx| crate::reply::open_outside(s, &url, tx))
                .build(k)
                .key("browser-outside"),
        );
    let body = match &browser.error {
        _ if page.url.is_empty() => super::centred(k, "Enter the address of a page, such as your dev server."),
        _ if !web => super::centred(k, "Only addresses that start with http:// or https:// open here."),
        Some(error) => {
            let id = page.id.clone();
            failed(error, move |s| s.reload_browser(&id), k)
        }
        None => slot(Some(&browser.web), s.browser_title(page)),
    };
    col().w_full().grow(1.0).min_h(0.0).child(bar).child(super::searched(s, body, k))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboard::tests::{click, press, run, sent, settle, type_words, window};
    use rune::{Mods, Runtime};

    fn page(rt: &Runtime<Comet>) -> PageTabInfo {
        rt.state.front_page().expect("a browser tab is in front").clone()
    }

    fn browser(rt: &Runtime<Comet>) -> &Browser {
        &rt.state.panel.pages.browsers[&page(rt).id]
    }

    fn at(url: &'static str) -> Runtime<Comet> {
        let mut rt = window();
        run(&mut rt, |s, tx| s.open_browser("t", tx));
        type_words(&mut rt, url);
        press(&mut rt, Key::Enter);
        rt
    }

    fn hears(rt: &mut Runtime<Comet>, events: Vec<WebEvent>) {
        let id = page(rt).id;
        rt.update(move |s, _| {
            events.into_iter().for_each(|event| {
                s.take_browser_event(&id, event);
            });
        });
        settle(rt);
    }

    fn loading(on: bool) -> WebEvent {
        WebEvent::State(WebState { loading: on, ..WebState::default() })
    }

    /// Takes the load as asked, as no web view is made off the main thread.
    fn asked(rt: &mut Runtime<Comet>) {
        let id = page(rt).id;
        rt.state.panel.pages.browsers.get_mut(&id).unwrap().asked = true;
    }

    #[test]
    fn the_start_page_opens_a_browser_with_the_keyboard_in_its_address() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::toggle_panel);
        click(&mut rt, "pane-new");
        click(&mut rt, "pane-open-browser");
        assert_eq!(page(&rt).url, "");
        assert!(rt.find(super::super::page::PAGE).is_none());
        let _ = rt.state.sent();
        type_words(&mut rt, "localhost:3000");
        press(&mut rt, Key::Enter);
        assert_eq!(page(&rt).url, "http://localhost:3000");
        assert_eq!(browser(&rt).address.text, "http://localhost:3000");
        assert!(rt.find(super::super::page::PAGE).is_some());
        assert_eq!(sent(&rt, "tabs.save").last().unwrap()["tabs"][0]["pages"][0]["url"], "http://localhost:3000");
    }

    #[test]
    fn a_link_to_this_mac_opens_in_the_pane_and_the_same_site_takes_it() {
        let mut rt = window();
        for (url, tabs) in [("http://localhost:3000/a", 1), ("http://localhost:3000/b", 1), ("http://localhost:4000/", 2)] {
            rt.update(move |s, tx| crate::reply::open_link(s, url, tx));
            settle(&mut rt);
            assert_eq!((page(&rt).url.as_str(), rt.state.workspace.tabs[0].pages.len()), (url, tabs));
        }
    }

    #[test]
    fn the_tab_follows_its_page_but_not_over_what_the_user_types() {
        let mut rt = at("localhost:3000");
        hears(&mut rt, vec![WebEvent::Address("http://localhost:3000/old".into())]);
        assert_eq!(page(&rt).url, "http://localhost:3000", "the page before this load is not its address");
        asked(&mut rt);
        hears(&mut rt, vec![WebEvent::Address("http://localhost:3000/in".into()), WebEvent::Title("Home".into())]);
        assert_eq!((page(&rt).url.as_str(), browser(&rt).address.text.as_str()), ("http://localhost:3000/in", "http://localhost:3000/in"));
        assert_eq!(rt.state.browser_title(&page(&rt)), "Home");
        run(&mut rt, |s, tx| assert!(s.browser_key(&KeyEvent { key: Key::Command('l'), mods: Mods { cmd: true, ..Mods::default() } }, tx)));
        type_words(&mut rt, "half");
        hears(&mut rt, vec![WebEvent::Address("http://localhost:3000/next".into())]);
        assert_eq!((page(&rt).url.as_str(), browser(&rt).address.text.as_str()), ("http://localhost:3000/next", "half"));
        hears(&mut rt, vec![WebEvent::Address("about:blank".into())]);
        assert_eq!(page(&rt).url, "http://localhost:3000/next");
    }

    #[test]
    fn what_a_search_found_goes_with_the_document_it_was_in() {
        let status = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains("pane-find-bar")).and_then(|e| e.label);
        for event in [WebEvent::Address("http://localhost:3000/next".into()), loading(true)] {
            let mut rt = at("localhost:3000");
            asked(&mut rt);
            run(&mut rt, |s, tx| s.open_pane_find(tx));
            type_words(&mut rt, "x");
            run(&mut rt, |s, _| s.page_searched("x", false));
            assert_eq!(status(&rt).as_deref(), Some("No matches"));
            hears(&mut rt, vec![event.clone()]);
            assert_eq!(status(&rt), None, "{event:?}");
        }
    }

    #[test]
    fn a_failed_load_stays_at_its_address_and_retry_loads_it_again() {
        let mut rt = at("localhost:3000");
        asked(&mut rt);
        let failing = "http://localhost:3001/";
        hears(&mut rt, vec![loading(true), WebEvent::Address(failing.into()), WebEvent::Failed("Could not connect.".into()), WebEvent::Address("http://localhost:3000/".into()), loading(false)]);
        assert_eq!(page(&rt).url, failing);
        assert!(rt.find(super::super::page::PAGE).is_none());
        click(&mut rt, "page-retry");
        assert!(browser(&rt).error.is_none() && !browser(&rt).asked);
        assert!(rt.find(super::super::page::PAGE).is_some());
        asked(&mut rt);
        hears(&mut rt, vec![WebEvent::Failed("Could not connect.".into()), loading(true)]);
        assert!(browser(&rt).error.is_none(), "a new load");
    }

    #[test]
    fn an_address_of_another_kind_opens_nothing() {
        let mut rt = at("file:///etc/passwd");
        let refuses = |rt: &Runtime<Comet>| rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|words| words.starts_with("Only addresses"))) && rt.find(super::super::page::PAGE).is_none();
        assert!(refuses(&rt) && rt.find("page-retry").is_none());
        run(&mut rt, |s, tx| assert!(s.browser_key(&KeyEvent { key: Key::Command('r'), mods: Mods { cmd: true, ..Mods::default() } }, tx)));
        assert!(refuses(&rt), "a reload");
        rt.state.panel.pages.browsers.clear();
        run(&mut rt, |s, _| s.sync_panel());
        assert!(refuses(&rt), "the next run");
    }

    #[test]
    fn a_closed_browser_tab_lets_its_page_go() {
        let mut rt = at("localhost:3000");
        let id = page(&rt).id;
        run(&mut rt, |s, _| s.open_address("t", "http://localhost:4000/"));
        assert_eq!(rt.state.panel.pages.browsers.len(), 2, "a page behind another one stays");
        rt.update(move |s, _| s.close_pane_tab("t", &id));
        assert_eq!(rt.state.panel.pages.browsers.len(), 1);
        assert_eq!(rt.state.workspace.tabs[0].pages.len(), 1);
    }
}
