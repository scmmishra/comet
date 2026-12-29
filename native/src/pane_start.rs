use crate::pane_tabs::{FILES, REVIEW, START, file_name};
use crate::protocol::{ClientMessage, FileTabInfo, TabInfo};
use crate::shell::{Comet, commands};
use rune::{El, Icon, ScrollSpec, Tx, col, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit};
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;

const WIDTH: f32 = 480.0;
const ROW_HEIGHT: f32 = 40.0;
const CLOSED_FILES: usize = 5;

/// The files the user closed in the pane, by the thread's tab, the last one first.
#[derive(Default)]
pub struct ClosedFiles(HashMap<String, Vec<FileTabInfo>>);

impl ClosedFiles {
    pub fn push(&mut self, tab: &str, file: FileTabInfo) {
        let files = self.0.entry(tab.to_owned()).or_default();
        files.retain(|closed| closed.path != file.path);
        files.insert(0, file);
        files.truncate(CLOSED_FILES);
    }

    pub fn forget_tab(&mut self, tab: &str) {
        self.0.remove(tab);
    }

    fn of<'a>(&'a self, tab: &'a TabInfo) -> impl Iterator<Item = &'a FileTabInfo> {
        self.0.get(&tab.id).into_iter().flatten().filter(|closed| tab.files.iter().all(|open| open.path != closed.path))
    }
}

pub fn button(tab: &TabInfo, k: &Kit) -> El {
    let id = tab.id.clone();
    IconButton::new(&ic::PLUS)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label("Open in the pane")
        .help("Open in the pane")
        .on_press(move |s: &mut Comet, tx: &mut Tx| s.show_pane_tab(&id, START, tx))
        .build(k)
        .preserve_focus_on_press(true)
        .key("pane-new")
}

/// What the pane can open: the built-in views, the panels the project's plugins offer, and the files closed last.
pub fn page(s: &Comet, tab: &TabInfo, k: &Kit) -> El {
    let (review, files, browser) = (tab.id.clone(), tab.id.clone(), tab.id.clone());
    let panels = s.projects.get(&tab.project).and_then(|p| p.plugins.as_ref()).map_or(&[][..], |offered| &offered.panels);
    let views = col()
        .w_full()
        .gap(8.0)
        .child(launcher("terminal", &ic::TERMINAL, "Terminal", None, k, |s, tx| s.new_terminal(tx)))
        .child(launcher("review", &ic::REVIEW, "Review", None, k, move |s, tx| s.show_pane_tab(&review, REVIEW, tx)))
        .child(launcher("files", &ic::FILETREE, "Files", None, k, move |s, tx| s.show_pane_tab(&files, FILES, tx)))
        .child(launcher("browser", &ic::GLOBE, "Browser", None, k, move |s, tx| s.open_browser(&browser, tx)))
        .child(launcher("file", &ic::MAGNIFYING_GLASS, "Open file…", Some(commands::keys::SEARCH_FILES), k, commands::search_files))
        .children(panels.iter().map(|panel| {
            let (tab_id, id) = (tab.id.clone(), panel.id.clone());
            launcher(&panel.id, &crate::icons::PANEL, &panel.title, None, k, move |s, _| s.ask_plugin(ClientMessage::PanelOpen { tab_id: tab_id.clone(), panel: id.clone() }))
        }));
    let closed: Vec<El> = s.panel.closed.of(tab).map(|file| closed_file(tab, file, k)).collect();
    let closed = (!closed.is_empty()).then(|| {
        let heading = text("Recently closed").font(crate::theme::text(12.0)).color(k.c.text_faint).px(8.0).pb(4.0);
        col().w_full().pt(24.0).child(heading).children(closed)
    });
    let list = col().w_full().max_w(WIDTH).child(views).children(closed);
    col().key("pane-start").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).items_center().px(24.0).pt(32.0).pb(24.0).child(list)
}

fn launcher(id: &str, mark: &'static Icon, title: &str, shortcut: Option<&str>, k: &Kit, open: impl Fn(&mut Comet, &mut Tx) + 'static) -> El {
    row()
        .key(format!("pane-open-{id}"))
        .w_full()
        .h(ROW_HEIGHT)
        .gap(10.0)
        .items_center()
        .px(12.0)
        .radius(8.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_muted)
        .hover(k.c.layer_02)
        .role("button")
        .on_press(open)
        .child(icon(mark, crate::icons::SIZE).color(k.c.text_muted))
        .child(text(title.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0))
        .children(shortcut.map(|keys| crate::ui::shortcut(keys, k)))
}

fn closed_file(tab: &TabInfo, file: &FileTabInfo, k: &Kit) -> El {
    let (id, path, line) = (tab.id.clone(), file.path.clone(), file.line);
    let shown = crate::panel::in_project(&tab.project, &file.path).unwrap_or(&file.path);
    let folder = shown.rsplit_once('/').map_or("", |(folder, _)| folder);
    row()
        .key(format!("pane-closed-{}", file.path))
        .w_full()
        .h(32.0)
        .gap(8.0)
        .items_center()
        .px(8.0)
        .radius(6.0)
        .hover(k.c.hover)
        .role("button")
        .on_press(move |s: &mut Comet| s.open_file(&id, &path, line))
        .child(icon(crate::icons::file_icon(&file.path), 14.0))
        .child(text(file_name(&file.path).to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base))
        .child(text(folder.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate().grow(1.0))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, run, sent, settle, window};
    use crate::pane_tabs::{PaneTab, REVIEW, START};
    use serde_json::json;

    #[test]
    fn the_plus_button_opens_the_start_page_which_gives_way_to_what_it_opens() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::toggle_panel);
        click(&mut rt, "pane-new");
        assert!(rt.find("pane-start").is_some() && rt.find("panel-start").is_some());
        click(&mut rt, "pane-open-terminal");
        let tab = &rt.state.workspace.tabs[0];
        assert!(matches!(rt.state.pane_front(tab), PaneTab::Terminal(_)));
        assert!(rt.find("panel-start").is_none());
        click(&mut rt, "pane-new");
        click(&mut rt, "close-start");
        assert_ne!(rt.state.pane_front(&rt.state.workspace.tabs[0]).id(), START);
        rt.update(|s, _| s.close_pane_tab("t", REVIEW));
        click(&mut rt, "pane-new");
        click(&mut rt, "pane-open-review");
        assert_eq!(rt.state.pane_front(&rt.state.workspace.tabs[0]), PaneTab::Review);
    }

    #[test]
    fn it_offers_the_panels_of_the_project_s_plugins() {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::toggle_panel);
        let _ = rt.state.sent();
        click(&mut rt, "pane-new");
        assert!(sent(&rt, "project.get").iter().any(|asked| asked["part"] == "plugins"));
        get(&mut rt, message(json!({ "type": "project", "project": "/code/x", "part": "plugins", "value": { "commands": [], "setups": [], "panels": [{ "id": "guide.p", "title": "Guide", "plugin": "guide" }] } })));
        click(&mut rt, "pane-open-guide.p");
        assert_eq!(sent(&rt, "panel.open").last().unwrap()["panel"], "guide.p");
    }

    #[test]
    fn it_lists_the_files_closed_last_and_opens_one_again() {
        let mut rt = window();
        for i in 0..7 {
            rt.update(move |s, _| s.open_file("t", &format!("/code/x/{i}.rs"), Some(i)));
        }
        let files: Vec<String> = rt.state.workspace.tabs[0].files.iter().map(|file| file.id.clone()).collect();
        for id in files {
            rt.update(move |s, _| s.close_pane_tab("t", &id));
        }
        settle(&mut rt);
        click(&mut rt, "pane-new");
        assert!(rt.find("pane-closed-/code/x/6.rs").is_some() && rt.find("pane-closed-/code/x/1.rs").is_none());
        click(&mut rt, "pane-closed-/code/x/6.rs");
        let tab = &rt.state.workspace.tabs[0];
        assert_eq!((tab.files.len(), tab.files[0].line), (1, Some(6)));
        rt.update(|s, _| s.close_tab("t").unwrap());
        assert!(rt.state.panel.closed.0.is_empty());
    }

    #[test]
    fn a_closed_file_shows_its_folder_from_the_project_or_else_in_full() {
        let mut rt = window();
        for (path, folder) in [("/code/x/src/a.rs", "src"), ("/code/xy/src/b.rs", "/code/xy/src"), ("/tmp/c.rs", "/tmp")] {
            rt.update(move |s, _| {
                s.open_file("t", path, None);
                let id = s.workspace.tabs[0].files[0].id.clone();
                s.close_pane_tab("t", &id);
                s.edit(|w| w.front_pane_tab("t", START));
            });
            settle(&mut rt);
            assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some(folder)), "{path}");
            rt.update(|s, _| s.panel.closed.0.clear());
        }
    }
}
