use crate::protocol::{ClientMessage, DrawnView, FileTabInfo, PageTabInfo, TabInfo, TabLayout, TerminalInfo};
use crate::shell::Comet;
use crate::strip_drag::StripDrag;
use crate::workspace::Workspace;
use rune::{Cx, Drag, El, PointerPress, Tx, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, MenuItem, context_menu};
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;

pub const REVIEW: &str = "review";
pub const FILES: &str = "files";
/// The start page is in front while `panel_active` names it. It is never in `panel_tabs`, so it goes as another tab comes.
pub const START: &str = "start";
const GAP: f32 = 4.0;
const TITLE_WIDTH: f32 = 180.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PaneTab<'a> {
    Start,
    Review,
    /// The tree of the project's files.
    Files,
    Terminal(&'a TerminalInfo),
    File(&'a FileTabInfo),
    Page(&'a PageTabInfo),
    Plugin(&'a DrawnView),
    /// A plugin's panel whose plugin has yet to draw it.
    Late(&'a str),
}

impl<'a> PaneTab<'a> {
    pub fn id(self) -> &'a str {
        match self {
            PaneTab::Start => START,
            PaneTab::Review => REVIEW,
            PaneTab::Files => FILES,
            PaneTab::Terminal(terminal) => &terminal.id,
            PaneTab::File(file) => &file.id,
            PaneTab::Page(page) => &page.id,
            PaneTab::Plugin(panel) => &panel.id,
            PaneTab::Late(id) => id,
        }
    }
}

#[derive(Default)]
pub struct PaneStrip {
    drag: StripDrag,
    menu: Option<(String, PointerPress)>,
}

impl PaneStrip {
    pub fn pressed(&self) -> bool {
        self.drag.pressed()
    }
}

impl Comet {
    pub fn pane_tabs<'a>(&'a self, tab: &'a TabInfo) -> Vec<PaneTab<'a>> {
        let layout = self.plugins.layouts.get(&tab.id);
        let mut tabs: Vec<PaneTab> = [PaneTab::Review, PaneTab::Files].into_iter().filter(|open| tab.panel_tabs.iter().any(|id| id == open.id())).collect();
        tabs.extend(tab.terminals.iter().map(PaneTab::Terminal));
        tabs.extend(tab.files.iter().map(PaneTab::File));
        tabs.extend(tab.pages.iter().map(PaneTab::Page));
        tabs.extend(layout.into_iter().flat_map(|l| &l.panels).map(PaneTab::Plugin));
        tabs.extend(layout.into_iter().flat_map(|l| &l.late_panels).map(|id| PaneTab::Late(id)));
        tabs.sort_by_key(|open| tab.panel_tabs.iter().position(|id| id == open.id()).unwrap_or(usize::MAX));
        tabs
    }

    pub fn take_layout(&mut self, tab: String, layout: TabLayout) {
        let before = self.plugins.layouts.insert(tab.clone(), layout.clone()).unwrap_or_default();
        if panel_ids(&before).eq(panel_ids(&layout)) {
            return;
        }
        self.edit(|w| {
            w.change_tab(&tab, |t| {
                // A panel that a tab has only once takes the place of the one it replaces, which has other parameters.
                for new in panel_ids(&layout) {
                    if t.panel_tabs.iter().any(|placed| placed == new) {
                        continue;
                    }
                    let replaced = panel_ids(&before).find(|id| panel_name(id) == panel_name(new) && panel_ids(&layout).all(|open| open != *id));
                    if let Some(place) = replaced.and_then(|id| t.panel_tabs.iter_mut().find(|placed| *placed == id)) {
                        *place = new.to_owned();
                    }
                }
            });
        });
    }

    /// The tab in front. If the one the thread's tab names is not open, Review is, else the first one.
    pub fn pane_front<'a>(&'a self, tab: &'a TabInfo) -> PaneTab<'a> {
        let named = tab.panel_active.as_deref();
        if named == Some(START) {
            return PaneTab::Start;
        }
        let tabs = self.pane_tabs(tab);
        let find = |id: &str| tabs.iter().find(|open| open.id() == id);
        named.and_then(find).or_else(|| find(REVIEW)).or(tabs.first()).copied().unwrap_or(PaneTab::Start)
    }

    pub fn pane_shows(&self, id: &str) -> bool {
        self.workspace.active_tab().is_some_and(|tab| tab.panel_open == Some(true) && self.pane_front(tab).id() == id)
    }

    /// Closes a tab of the pane. If it was in front, the one before it comes to the front, or the start page after the last.
    pub fn close_pane_tab(&mut self, tab: &str, id: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        let mut ids: Vec<&str> = self.pane_tabs(info).into_iter().map(PaneTab::id).collect();
        let next = (self.pane_front(info).id() == id).then(|| {
            let at = ids.iter().position(|open| *open == id);
            ids.retain(|open| *open != id);
            ids.get(at.unwrap_or(ids.len()).saturating_sub(1)).copied().unwrap_or(START).to_owned()
        });
        if let Some(file) = info.files.iter().find(|file| file.id == id).cloned() {
            self.panel.closed.push(tab, file);
        }
        if let Some(layout) = self.plugins.layouts.get_mut(tab) {
            let drawn = layout.panels.len() + layout.late_panels.len();
            layout.panels.retain(|panel| panel.id != id);
            layout.late_panels.retain(|late| late != id);
            if layout.panels.len() + layout.late_panels.len() != drawn {
                self.tell(ClientMessage::PanelClose { tab_id: tab.to_owned(), id: id.to_owned() });
            }
        }
        self.edit(|w| {
            w.change_tab(tab, |t| {
                t.terminals.retain(|terminal| terminal.id != id);
                t.files.retain(|file| file.id != id);
                t.pages.retain(|page| page.id != id);
                t.panel_tabs.retain(|open| open != id);
                if next.is_some() {
                    t.panel_active = next;
                }
            });
        });
    }

    pub fn close_other_pane_tabs(&mut self, tab: &str, id: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        let others: Vec<String> = self.pane_tabs(info).into_iter().map(PaneTab::id).filter(|open| *open != id).map(str::to_owned).collect();
        self.edit(|w| w.change_tab(tab, |t| t.panel_active = Some(id.to_owned())));
        for other in others {
            self.close_pane_tab(tab, &other);
        }
    }

    /// Moves a tab to the place another one has now.
    fn move_pane_tab(&mut self, tab: &str, id: &str, place_of: &str) {
        let Some(info) = self.workspace.tab(tab) else { return };
        let mut ids = info.panel_tabs.clone();
        let at = |id: &str| ids.iter().position(|open| open == id);
        let (Some(from), Some(to)) = (at(id), at(place_of)) else { return };
        let moved = ids.remove(from);
        ids.insert(to, moved);
        self.edit(|w| w.change_tab(tab, |t| t.panel_tabs = ids));
    }

    fn drag_pane_tab(&mut self, tab: &str, id: &str, index: usize, strip: &[(String, f32)], d: &Drag) {
        let widths: Vec<f32> = strip.iter().map(|(_, width)| *width).collect();
        if let Some((id, to)) = self.panel.strip.drag.follow(id, index, &widths, GAP, d)
            && let Some((place_of, _)) = strip.get(to)
        {
            self.move_pane_tab(tab, &id, place_of);
        }
    }
}

fn panel_ids(layout: &TabLayout) -> impl Iterator<Item = &str> {
    layout.panels.iter().map(|panel| panel.id.as_str()).chain(layout.late_panels.iter().map(String::as_str))
}

/// A panel's id without its parameters.
fn panel_name(id: &str) -> &str {
    id.split_once('?').map_or(id, |(name, _)| name)
}

/// Gives each open tab of the pane a place in the saved order, and a new one the last. An id that is not open keeps its
/// place, since a late plugin's panel comes back to it.
pub fn place(w: &mut Workspace, layouts: &HashMap<String, TabLayout>) {
    for tab in &mut w.tabs {
        let own = tab.terminals.iter().map(|t| &t.id).chain(tab.files.iter().map(|f| &f.id)).chain(tab.pages.iter().map(|p| &p.id));
        let open = own.map(String::as_str).chain(layouts.get(&tab.id).into_iter().flat_map(panel_ids));
        let new: Vec<String> = open.filter(|id| !tab.panel_tabs.iter().any(|placed| placed == id)).map(str::to_owned).collect();
        tab.panel_tabs.extend(new);
    }
}

/// The tabs that show in the strip. A late panel has no title to show yet.
fn in_strip<'a>(s: &'a Comet, tab: &'a TabInfo, front: PaneTab<'a>) -> Vec<PaneTab<'a>> {
    let open = s.pane_tabs(tab).into_iter().filter(|open| !matches!(open, PaneTab::Late(_)));
    open.chain((front == PaneTab::Start).then_some(PaneTab::Start)).collect()
}

pub fn strip(s: &Comet, tab: &TabInfo, front: PaneTab, cx: &Cx<Comet>, k: &Kit, layer: &mut Vec<El>) -> El {
    let names = s.terminals.names(tab);
    let shown = in_strip(s, tab, front);
    let moving: Vec<(String, f32)> = shown
        .iter()
        .filter(|open| **open != PaneTab::Start)
        .map(|open| (open.id().to_owned(), cx.layout_size(&format!("panel-{}", open.id())).map_or(0.0, |size| size[0])))
        .collect();
    let tabs: Vec<El> = shown
        .iter()
        .enumerate()
        .map(|(index, open)| {
            let id = open.id();
            let active = *open == front;
            let (mark, title) = match open {
                PaneTab::Start => (None, "New tab".to_owned()),
                PaneTab::Review => (Some(icon(&ic::REVIEW, 15.0).color(k.c.text_muted)), "Review".to_owned()),
                PaneTab::Files => (Some(icon(&ic::FILETREE, 15.0).color(k.c.text_muted)), "Files".to_owned()),
                PaneTab::Terminal(terminal) => (Some(icon(&ic::TERMINAL, 15.0).color(k.c.text_muted)), names.get(&terminal.id).unwrap_or(&terminal.title).clone()),
                PaneTab::File(file) => (Some(icon(crate::icons::file_icon(&file.path), 14.0)), file_name(&file.path).to_owned()),
                PaneTab::Page(page) => (Some(icon(&ic::GLOBE, 15.0).color(k.c.text_muted)), s.browser_title(page).to_owned()),
                PaneTab::Plugin(panel) => (None, panel.title.clone()),
                PaneTab::Late(id) => (None, (*id).to_owned()),
            };
            let only_start = shown.len() == 1 && *open == PaneTab::Start;
            let close = (!only_start).then(|| {
                let (tab_id, close_id) = (tab.id.clone(), id.to_owned());
                IconButton::new(&ic::XMARK_SMALL)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .label(format!("Close {title}"))
                    .on_press(move |s: &mut Comet, tx: &mut Tx| {
                        s.close_pane_tab(&tab_id, &close_id);
                        tx.instant();
                    })
                    .build(k)
                    .preserve_focus_on_press(true)
                    .key(format!("close-{id}"))
            });
            let button = crate::keyboard::returning(row())
                .key(format!("panel-{id}"))
                .role("tab")
                .label(title.as_str())
                .checked(active)
                .h(32.0)
                .gap(7.0)
                .items_center()
                .px(10.0)
                .radius(8.0)
                .preserve_focus_on_press(true)
                .fill(if active { k.c.layer_02 } else { rune::Color::TRANSPARENT })
                .hover(k.c.hover)
                .children(mark)
                .child(text(title).max_w(TITLE_WIDTH).truncate().font(crate::theme::medium(13.0)).color(if active { k.c.text_base } else { k.c.text_muted }))
                .children(close);
            if *open == PaneTab::Start {
                return button;
            }
            let (tab_id, drag_id, strip) = (tab.id.clone(), id.to_owned(), moving.clone());
            let (middle_tab, middle_id, menu_id) = (tab.id.clone(), id.to_owned(), id.to_owned());
            let (show_tab, show_id) = (tab.id.clone(), id.to_owned());
            let button = button
                .press_on_down()
                .on_press(move |s: &mut Comet, tx: &mut Tx| s.show_pane_tab(&show_tab, &show_id, tx))
                .on_drag(move |s: &mut Comet, d: &mut Drag, _: &mut Tx| s.drag_pane_tab(&tab_id, &drag_id, index, &strip, d))
                .on_middle_press(move |s: &mut Comet, tx: &mut Tx| {
                    s.close_pane_tab(&middle_tab, &middle_id);
                    tx.instant();
                })
                .on_secondary_press(move |s: &mut Comet, point, _| s.panel.strip.menu = Some((menu_id.clone(), point)));
            let button = s.panel.strip.drag.place(id, index, button);
            menu(s, tab, *open, shown.len() > 1, button, k, layer)
        })
        .collect();
    row().key("panel-tabs").min_w(0.0).shrink().h_full().gap(GAP).items_center().scroll_x().children(tabs)
}

fn menu(s: &Comet, tab: &TabInfo, open: PaneTab, others: bool, button: El, k: &Kit, layer: &mut Vec<El>) -> El {
    let id = open.id();
    let point = s.panel.strip.menu.as_ref().filter(|(of, _)| of == id).map(|(_, point)| *point);
    let item = |title: &str, choose: fn(&mut Comet, &str, &str)| {
        let (tab, id) = (tab.id.clone(), id.to_owned());
        MenuItem::new(title).on_select_tx(move |s: &mut Comet, tx| {
            s.panel.strip.menu = None;
            choose(s, &tab, &id);
            tx.instant();
        })
    };
    let mut menu = context_menu(format!("panel-{id}-menu"), button, point).item(item("Close", Comet::close_pane_tab));
    if others {
        menu = menu.item(item("Close others", Comet::close_other_pane_tabs));
    }
    let copied = match open {
        PaneTab::File(file) => Some(("Copy path", file.path.clone())),
        PaneTab::Page(page) if !page.url.is_empty() => Some(("Copy address", page.url.clone())),
        _ => None,
    };
    if let Some((title, words)) = copied {
        menu = menu.separator().item(MenuItem::new(title).on_select_tx(move |s: &mut Comet, tx| {
            s.panel.strip.menu = None;
            tx.copy(words.clone());
        }));
    }
    menu.on_close(|s: &mut Comet| s.panel.strip.menu = None).build(k, layer)
}

pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboard::tests::{click, get, message, run, sent, settle, window};
    use rune::Runtime;
    use serde_json::json;

    fn tab(rt: &Runtime<Comet>) -> &TabInfo {
        &rt.state.workspace.tabs[0]
    }

    fn open(rt: &Runtime<Comet>) -> Vec<String> {
        rt.state.pane_tabs(tab(rt)).into_iter().map(|open| open.id().to_owned()).collect()
    }

    fn front(rt: &Runtime<Comet>) -> String {
        rt.state.pane_front(tab(rt)).id().to_owned()
    }

    fn with_files(count: usize) -> (Runtime<Comet>, Vec<String>) {
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "git"));
        for i in 0..count {
            rt.update(move |s, _| s.open_file("t", &format!("/code/x/{i}.rs"), None));
        }
        settle(&mut rt);
        let files = tab(&rt).files.iter().map(|file| file.id.clone()).collect();
        (rt, files)
    }

    fn layout(rt: &mut Runtime<Comet>, panels: &[&str]) {
        let panels: Vec<_> = panels.iter().enumerate().map(|(i, id)| json!({ "id": id, "title": id, "plugin": "guide", "root": i + 1 })).collect();
        get(rt, message(json!({ "type": "layout", "tabId": "t", "layout": { "sidebar": null, "panels": panels, "cards": [] } })));
    }

    fn drag(rt: &mut Runtime<Comet>, from: &str, to: &str) {
        let ((x, y), (end, _)) = (rt.find(&format!("panel-{from}")).unwrap(), rt.find(&format!("panel-{to}")).unwrap());
        rt.pointer_down(x - 12.0, y);
        settle(rt);
        rt.pointer_move(end - 12.0, y);
        settle(rt);
        rt.pointer_up(end - 12.0, y);
        settle(rt);
    }

    #[test]
    fn a_dragged_tab_takes_its_new_place_and_the_order_is_saved() {
        let (mut rt, files) = with_files(2);
        let _ = rt.state.sent();
        drag(&mut rt, REVIEW, &files[1]);
        assert_eq!(open(&rt), [&files[0], &files[1], REVIEW]);
        assert_eq!(front(&rt), REVIEW);
        assert_eq!(sent(&rt, "tabs.save").last().unwrap()["tabs"][0]["panelTabs"], json!([files[0], files[1], REVIEW]));
        rt.update(|s, _| s.open_file("t", "/code/x/new.rs", None));
        assert_eq!(open(&rt)[..3], [files[0].clone(), files[1].clone(), REVIEW.to_owned()], "a new tab goes last");
    }

    #[test]
    fn a_plugin_panel_keeps_its_place_while_its_plugin_is_late() {
        let (mut rt, files) = with_files(1);
        layout(&mut rt, &["guide.a"]);
        settle(&mut rt);
        drag(&mut rt, "guide.a", REVIEW);
        assert_eq!(open(&rt), ["guide.a", REVIEW, &files[0]]);
        layout(&mut rt, &[]);
        assert_eq!(open(&rt), [REVIEW, &files[0]]);
        layout(&mut rt, &["guide.a"]);
        assert_eq!(open(&rt), ["guide.a", REVIEW, &files[0]]);
    }

    #[test]
    fn a_drag_keeps_the_place_of_a_panel_that_does_not_show() {
        let (mut rt, files) = with_files(2);
        layout(&mut rt, &["guide.a"]);
        drag(&mut rt, "guide.a", REVIEW);
        layout(&mut rt, &[]);
        drag(&mut rt, &files[1], &files[0]);
        layout(&mut rt, &["guide.a"]);
        assert_eq!(open(&rt), ["guide.a", REVIEW, &files[1], &files[0]]);
    }

    #[test]
    fn a_tab_that_comes_to_the_front_moves_no_tab() {
        let (mut rt, files) = with_files(3);
        let mut saved = tab(&rt).clone();
        saved.panel_tabs = vec![REVIEW.into()];
        rt.update(move |s, _| s.take_tabs(vec![saved], Some("t".into())));
        layout(&mut rt, &["guide.a", "guide.b"]);
        let before = open(&rt);
        for id in ["guide.b".to_owned(), files[2].clone()] {
            let shown = id.clone();
            rt.update(move |s, tx| s.show_pane_tab("t", &shown, tx));
            assert_eq!((front(&rt), open(&rt)), (id, before.clone()));
        }
    }

    #[test]
    fn a_panel_with_new_parameters_takes_the_place_of_the_one_it_replaces() {
        let (mut rt, files) = with_files(1);
        layout(&mut rt, &["guide.a?page=1", "guide.b"]);
        drag(&mut rt, "guide.a?page=1", REVIEW);
        layout(&mut rt, &["guide.a?page=2", "guide.b"]);
        assert_eq!(open(&rt), ["guide.a?page=2", REVIEW, &files[0], "guide.b"]);
        assert_eq!(tab(&rt).panel_tabs, open(&rt), "the one it replaces leaves no place");
        layout(&mut rt, &["guide.a?page=2", "guide.b", "guide.a?page=3"]);
        assert_eq!(open(&rt).last().unwrap(), "guide.a?page=3", "one beside it goes last");
        layout(&mut rt, &["guide.a?page=2"]);
        layout(&mut rt, &["guide.a?page=3"]);
        assert_eq!(open(&rt), [REVIEW, &files[0], "guide.a?page=3"], "one that comes back has its own place");
    }

    #[test]
    fn closing_the_front_tab_shows_the_one_before_it_and_the_last_one_leaves_the_start_page() {
        let (mut rt, files) = with_files(2);
        run(&mut rt, |s, _| s.close_pane_tab("t", REVIEW));
        assert_eq!(front(&rt), files[1], "closing a tab behind the front one leaves the front");
        click(&mut rt, &format!("close-{}", files[1]));
        assert_eq!(front(&rt), files[0]);
        click(&mut rt, &format!("close-{}", files[0]));
        assert_eq!((front(&rt).as_str(), open(&rt).len()), (START, 0));
        assert!(rt.find("pane-start").is_some());
        assert!(rt.find("close-start").is_none(), "nothing is behind it to show");
    }

    #[test]
    fn a_closed_plugin_panel_goes_at_once_and_the_core_hears_of_it() {
        let (mut rt, _) = with_files(0);
        layout(&mut rt, &["guide.a"]);
        settle(&mut rt);
        let _ = rt.state.sent();
        click(&mut rt, "close-guide.a");
        assert_eq!(open(&rt), [REVIEW]);
        assert_eq!(sent(&rt, "panel.close").len(), 1);
    }

    #[test]
    fn the_menu_of_a_tab_closes_the_others() {
        let (mut rt, files) = with_files(3);
        let (x, y) = rt.find(&format!("panel-{}", files[1])).unwrap();
        rt.secondary_down(x, y);
        rt.secondary_up(x, y);
        settle(&mut rt);
        click(&mut rt, &format!("panel-{}-menu-item1", files[1]));
        assert_eq!(open(&rt), [files[1].clone()]);
        assert_eq!(front(&rt), files[1]);
    }
}
