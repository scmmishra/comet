use crate::protocol::{ClientMessage, FsEntry};
use crate::shell::Comet;
use crate::workspace::Place;
use rune::{El, FileDialogOptions, Key, KeyEvent, TextEdit, Tx, col, icon, row, text, text_input};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};
use rune_theme_opencode::icons as ic;

const INPUT: &str = "folder-picker-input";
const LIST: &str = "folder-picker-list";
const WIDTH: f32 = 520.0;
const LIST_MAX: f32 = 360.0;
const TOP: f32 = 0.14;
const RADIUS: f32 = 12.0;
const ROW_HEIGHT: f32 = 32.0;
const ROW_RADIUS: f32 = 8.0;

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Purpose {
    #[default]
    OpenTab,
    MoveTab(String),
}

#[derive(Default)]
pub struct FolderPicker {
    pub open: bool,
    pub path: String,
    pub parent: Option<String>,
    pub home: String,
    pub entries: Vec<FsEntry>,
    pub include_hidden: bool,
    pub loading: bool,
    pub error: Option<String>,
    pub req_id: Option<String>,
    pub requested_path: Option<String>,
    pub input: TextEdit,
    pub selected: usize,
    pub purpose: Purpose,
}

impl Comet {
    pub fn open_folder_picker(&mut self, purpose: Purpose, tx: &mut Tx) {
        let start = self.workspace.project().or_else(|| self.core_home().map(str::to_owned));
        self.cancel_folder_listing();
        self.folder_picker = FolderPicker { open: true, purpose, include_hidden: self.folder_picker.include_hidden, ..FolderPicker::default() };
        self.browse_folder(start);
        tx.focus(INPUT, false);
    }

    pub fn close_folder_picker(&mut self, tx: &mut Tx) {
        self.cancel_folder_listing();
        self.folder_picker.open = false;
        tx.focus(self.keyboard_home(), false);
    }

    pub fn browse_folder(&mut self, path: Option<String>) {
        self.cancel_folder_listing();
        let req_id = self.next_req_id();
        let picker = &mut self.folder_picker;
        picker.req_id = Some(req_id.clone());
        picker.requested_path = path.clone();
        picker.loading = true;
        picker.error = None;
        let include_hidden = picker.include_hidden;
        self.tell(ClientMessage::FsList { path, include_hidden, req_id: Some(req_id) });
    }

    pub fn resync_folder_picker(&mut self) {
        if !self.folder_picker.open || self.folder_picker.req_id.is_none() {
            return;
        }
        // Clear the dead connection's req_id before re-asking so no Cancel goes to the new core.
        self.folder_picker.req_id = None;
        let path = self.folder_picker.requested_path.clone();
        self.browse_folder(path);
    }

    fn cancel_folder_listing(&mut self) {
        if let Some(req_id) = self.folder_picker.req_id.take() {
            self.tell(ClientMessage::Cancel { req_id });
        }
    }

    pub fn fail_folder_listing(&mut self, req_id: &str, message: &str) {
        let picker = &mut self.folder_picker;
        if picker.req_id.as_deref() == Some(req_id) {
            picker.req_id = None;
            picker.loading = false;
            picker.error = Some(message.to_owned());
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn take_fs_entries(&mut self, path: String, parent: Option<String>, home: String, entries: Vec<FsEntry>, error: Option<String>, req_id: Option<String>) -> bool {
        let picker = &mut self.folder_picker;
        if !picker.open || req_id.is_none() || req_id != picker.req_id {
            return false;
        }
        picker.input = TextEdit::new(path.clone());
        picker.input.set_caret(path.len());
        picker.path = path;
        picker.parent = parent;
        picker.home = home;
        picker.entries = entries;
        picker.error = error;
        picker.req_id = None;
        picker.loading = false;
        picker.selected = 0;
        true
    }

    pub fn pick_folder(&mut self, path: String, tx: &mut Tx) {
        let purpose = self.folder_picker.purpose.clone();
        self.close_folder_picker(tx);
        self.place_folder(purpose, path);
    }

    fn place_folder(&mut self, purpose: Purpose, path: String) {
        match purpose {
            Purpose::OpenTab => self.open_tab(Place::End, path),
            Purpose::MoveTab(id) => self.move_tab(&id, path),
        }
    }

    fn toggle_hidden_folders(&mut self) {
        self.folder_picker.include_hidden = !self.folder_picker.include_hidden;
        let path = Some(self.folder_picker.path.clone()).filter(|p| !p.is_empty());
        self.browse_folder(path);
    }

    fn browse_up(&mut self) -> bool {
        let Some(parent) = self.folder_picker.parent.clone() else { return false };
        self.browse_folder(Some(parent));
        true
    }

    // Phase 0 Principle 2: a shortcut for when the core runs on this Mac as this user. The picker above
    // browses through the core and works wherever it runs. This one asks macOS, so it is offered only here.
    fn local_native_dialog(&mut self, tx: &mut Tx) {
        let purpose = self.folder_picker.purpose.clone();
        self.close_folder_picker(tx);
        let options = FileDialogOptions { title: "Open a folder".into(), ..FileDialogOptions::default() };
        tx.open_folder(options, move |s: &mut Comet, result, _| match result {
            Ok(Some(dir)) => s.place_folder(purpose, dir.to_string_lossy().into_owned()),
            Ok(None) => {}
            Err(e) => s.toasts.show(e.to_string(), true),
        });
    }

    fn folder_picker_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let cmd = event.mods.cmd;
        let count = self.folder_picker.entries.len();
        match &event.key {
            Key::Escape => self.close_folder_picker(tx),
            Key::Up if cmd => return self.browse_up(),
            Key::Down | Key::Up if count > 0 => {
                let picker = &mut self.folder_picker;
                picker.selected = if event.key == Key::Down { (picker.selected + 1).min(count - 1) } else { picker.selected.saturating_sub(1) };
                tx.scroll_into_view_in(LIST, entry_key(picker.selected));
            }
            Key::Enter if cmd => {
                let path = self.folder_picker.path.clone();
                if path.is_empty() || self.folder_picker.error.is_some() {
                    return true;
                }
                self.pick_folder(path, tx);
            }
            Key::Enter => {
                let picker = &self.folder_picker;
                let typed = picker.input.text.trim();
                if !typed.is_empty() && typed != picker.path {
                    let typed = typed.to_owned();
                    self.browse_folder(Some(typed));
                } else if let Some(entry) = picker.entries.get(picker.selected) {
                    let path = entry.path.clone();
                    self.browse_folder(Some(path));
                }
            }
            Key::Backspace if self.folder_picker.input.text.is_empty() => return self.browse_up(),
            Key::Command('.' | '>') if cmd && event.mods.shift => self.toggle_hidden_folders(),
            _ => return false,
        }
        true
    }
}

fn entry_key(index: usize) -> String {
    format!("folder-picker-entry-{index}")
}

pub fn modal(s: &Comet, window_height: f32, k: &Kit, layer: &mut Vec<El>) {
    let picker = &s.folder_picker;
    if !picker.open {
        return;
    }
    let close = IconButton::new(&ic::XMARK_SMALL)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close")
        .on_press(|s: &mut Comet, tx: &mut Tx| s.close_folder_picker(tx))
        .build(k)
        .key("folder-picker-close");
    let header = row()
        .w_full()
        .h(44.0)
        .items_center()
        .px(16.0)
        .child(text("Open folder").font(crate::theme::medium(14.0)).color(k.c.text_base))
        .child(row().grow(1.0))
        .child(close);

    let input = text_input(&picker.input, rune::TextStyle::new(13.0, 440.0).lh(16.0))
        .key(INPUT)
        .label("Folder path")
        .single_line()
        .grow(1.0)
        .min_w(0.0)
        .color(k.c.text_base)
        .placeholder("Type a path", k.c.text_faint)
        .caret(k.c.text_base, k.selection())
        .on_edit(|s: &mut Comet| &mut s.folder_picker.input)
        .on_input_key(|s: &mut Comet, event: &KeyEvent, tx| s.folder_picker_key(event, tx));
    let field = row().grow(1.0).min_w(0.0).h(32.0).items_center().px(10.0).radius(8.0).fill(k.c.bg_base).border(1.0, k.c.border_base).child(input);
    let go = crate::theme::small_button("Go")
        .variant(ButtonVariant::Ghost)
        .on_press(|s: &mut Comet| {
            let typed = s.folder_picker.input.text.trim().to_owned();
            s.browse_folder(Some(typed).filter(|t| !t.is_empty()));
        })
        .build(k)
        .key("folder-picker-go");
    let up = crate::theme::small_button("..")
        .variant(ButtonVariant::Ghost)
        .help("Parent folder")
        .disabled(picker.parent.is_none())
        .on_press(|s: &mut Comet| {
            s.browse_up();
        })
        .build(k)
        .key("folder-picker-up");
    let home = crate::theme::small_button("~")
        .variant(ButtonVariant::Ghost)
        .help("Home folder")
        .on_press(|s: &mut Comet| {
            let home = Some(s.folder_picker.home.clone()).filter(|h| !h.is_empty());
            s.browse_folder(home);
        })
        .build(k)
        .key("folder-picker-home");
    let hidden = crate::theme::small_button("Show hidden")
        .variant(ButtonVariant::Ghost)
        .pressed(picker.include_hidden)
        .shortcut("cmd+shift+.")
        .on_press(|s: &mut Comet| s.toggle_hidden_folders())
        .build(k)
        .key("folder-picker-hidden");
    let bar = row().w_full().gap(4.0).items_center().px(12.0).pb(10.0).child(field).child(go).child(up).child(home).child(hidden);

    let note = |words: String, color| col().w_full().py(24.0).center().child(text(words).font(crate::theme::text(13.0)).color(color).wrap());
    let body = if picker.loading && picker.entries.is_empty() {
        note("Loading folders…".into(), k.c.text_faint)
    } else if let Some(error) = &picker.error {
        note(error.clone(), k.c.danger.fg)
    } else if picker.entries.is_empty() {
        note("No subfolders here.".into(), k.c.text_faint)
    } else {
        let selected = picker.selected.min(picker.entries.len() - 1);
        let rows = picker.entries.iter().enumerate().map(|(i, entry)| entry_row(entry, i, i == selected, k));
        col().w_full().px(8.0).py(6.0).gap(1.0).children(rows)
    };
    let list = col().key(LIST).w_full().max_h(LIST_MAX).scroll(rune::ScrollSpec { stick_bottom: false }).border_sides([1.0, 0.0, 1.0, 0.0], k.c.border_base).child(body);

    let system = s.is_same_user_local().then(|| {
        crate::theme::small_button("System dialog…")
            .variant(ButtonVariant::Ghost)
            .help("Open macOS folder dialog (this Mac only)")
            .on_press(|s: &mut Comet, tx: &mut Tx| s.local_native_dialog(tx))
            .build(k)
            .key("folder-picker-system")
    });
    let cancel = crate::theme::small_button("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut Comet, tx: &mut Tx| s.close_folder_picker(tx)).build(k).key("folder-picker-cancel");
    let open = crate::theme::small_button("Open")
        .variant(ButtonVariant::Contrast)
        .disabled(picker.path.is_empty() || picker.error.is_some())
        .on_press(|s: &mut Comet, tx: &mut Tx| {
            let path = s.folder_picker.path.clone();
            s.pick_folder(path, tx);
        })
        .build(k)
        .key("folder-picker-open");
    let footer = row().w_full().h(48.0).gap(8.0).items_center().px(12.0).children(system).child(row().grow(1.0)).child(cancel).child(open);

    let dialog = col().key("folder-picker").w(WIDTH).role("dialog").label("Open folder").child(header).child(bar).child(list).child(footer);
    layer.push(rune::el().key("folder-picker-dim").absolute(0.0, 0.0).w_full().h_full().fill(k.c.scrim));
    let dialog = dialog.modal_tx(true, |s: &mut Comet, tx| s.close_folder_picker(tx));
    let surface = k.elevate(dialog.radius(RADIUS).clip_rounded(RADIUS).fill(k.c.layer_01).border(1.0, crate::theme::outline(k.dark)), &k.elevation.overlay);
    layer.push(col().key("folder-picker-layer").absolute(0.0, 0.0).w_full().pt((TOP * window_height).round()).items_center().child(surface));
}

fn entry_row(entry: &FsEntry, index: usize, selected: bool, k: &Kit) -> El {
    let path = entry.path.clone();
    let git = entry.git.then(|| text("git").font(crate::theme::text(11.0)).color(k.c.text_faint).px(6.0).radius(4.0).border(1.0, k.c.border_muted));
    row()
        .key(entry_key(index))
        .h(ROW_HEIGHT)
        .w_full()
        .gap(10.0)
        .items_center()
        .px(10.0)
        .radius(ROW_RADIUS)
        .fill(if selected { k.c.hover } else { rune::Color::TRANSPARENT })
        .hover(k.c.hover)
        .role("option")
        .on_press(move |s: &mut Comet| s.browse_folder(Some(path.clone())))
        .child(icon(&ic::FOLDER, crate::icons::SIZE).color(k.c.text_faint))
        .child(text(entry.name.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate())
        .child(row().grow(1.0))
        .children(git)
}

#[cfg(test)]
mod tests {
    use super::Purpose;
    use crate::keyboard::tests::{click, get, message, settle, window};
    use rune::Runtime;
    use crate::shell::Comet;
    use serde_json::json;

    fn listed(rt: &Runtime<Comet>) -> Vec<serde_json::Value> {
        rt.state.sent().into_iter().filter(|m| m["type"] == "fs.list").collect()
    }

    fn open(rt: &mut Runtime<Comet>) -> String {
        rt.update(|s, tx| s.open_folder_picker(Purpose::OpenTab, tx));
        settle(rt);
        let sent = listed(rt);
        assert_eq!(sent.len(), 1, "{sent:?}");
        sent[0]["reqId"].as_str().expect("fs.list carries a reqId").to_owned()
    }

    fn answer(rt: &mut Runtime<Comet>, req_id: &str, path: &str) {
        get(rt, message(json!({
            "type": "fs.entries", "path": path, "parent": "/code", "home": "/Users/me", "reqId": req_id,
            "entries": [{ "name": "app", "path": format!("{path}/app"), "git": true }, { "name": "docs", "path": format!("{path}/docs") }]
        })));
    }

    #[test]
    fn opening_the_picker_lists_the_active_project_with_a_req_id() {
        let mut rt = window();
        rt.update(|s, tx| s.open_folder_picker(Purpose::OpenTab, tx));
        let sent = listed(&rt);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["path"], "/code/x");
        assert!(sent[0]["reqId"].as_str().is_some_and(|r| !r.is_empty()));
        assert!(rt.state.folder_picker.open && rt.state.folder_picker.loading);
    }

    #[test]
    fn an_error_for_the_listing_stops_loading_and_shows_it() {
        let mut rt = window();
        let req_id = open(&mut rt);
        get(&mut rt, message(json!({ "type": "error", "message": "EACCES", "reqId": "stale" })));
        assert!(rt.state.folder_picker.loading && rt.state.folder_picker.error.is_none(), "an error for another request is ignored");
        get(&mut rt, message(json!({ "type": "error", "message": "EACCES: permission denied", "reqId": req_id })));
        let picker = &rt.state.folder_picker;
        assert!(!picker.loading && picker.req_id.is_none());
        assert_eq!(picker.error.as_deref(), Some("EACCES: permission denied"));
    }

    #[test]
    fn only_the_answer_to_the_last_listing_shows() {
        let mut rt = window();
        let req_id = open(&mut rt);
        answer(&mut rt, "stale", "/elsewhere");
        let picker = &rt.state.folder_picker;
        assert!(picker.path.is_empty() && picker.entries.is_empty() && picker.loading, "a stale answer is ignored");
        answer(&mut rt, &req_id, "/code/x");
        let picker = &rt.state.folder_picker;
        assert_eq!(picker.path, "/code/x");
        assert_eq!(picker.parent.as_deref(), Some("/code"));
        assert_eq!(picker.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["app", "docs"]);
        assert_eq!(picker.input.text, "/code/x");
        assert!(!picker.loading && picker.req_id.is_none());
    }

    #[test]
    fn a_new_listing_cancels_the_one_still_pending() {
        let mut rt = window();
        let req_id = open(&mut rt);
        rt.update(|s, _| s.browse_folder(Some("/tmp".into())));
        let cancels: Vec<_> = rt.state.sent().into_iter().filter(|m| m["type"] == "cancel").collect();
        assert_eq!(cancels.len(), 1);
        assert_eq!(cancels[0]["reqId"], req_id.as_str());
    }

    #[test]
    fn clicking_a_folder_lists_it_and_open_opens_a_tab_there() {
        let mut rt = window();
        let req_id = open(&mut rt);
        answer(&mut rt, &req_id, "/code/x");
        click(&mut rt, "folder-picker-entry-1");
        let sent = listed(&rt);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["path"], "/code/x/docs");
        let req_id = sent[0]["reqId"].as_str().unwrap().to_owned();
        answer(&mut rt, &req_id, "/code/x/docs");
        let before = rt.state.workspace.tabs.len();
        click(&mut rt, "folder-picker-open");
        assert!(!rt.state.folder_picker.open);
        assert_eq!(rt.state.workspace.tabs.len(), before + 1);
        assert_eq!(rt.state.workspace.tabs.last().unwrap().project, "/code/x/docs");
    }

    #[test]
    fn show_hidden_lists_the_folder_again_with_hidden_ones() {
        let mut rt = window();
        let req_id = open(&mut rt);
        answer(&mut rt, &req_id, "/code/x");
        click(&mut rt, "folder-picker-hidden");
        let sent = listed(&rt);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["path"], "/code/x");
        assert_eq!(sent[0]["includeHidden"], true);
    }

    #[test]
    fn the_system_dialog_shows_only_for_a_core_on_this_mac_as_this_user() {
        let mut rt = window();
        open(&mut rt);
        assert!(rt.state.is_same_user_local());
        assert!(rt.find("folder-picker-system").is_some(), "a local core offers the system dialog");
        rt.update(|s, _| s.core_info = Some(crate::protocol::CoreInfo { uid: Some(99999), ..Default::default() }));
        settle(&mut rt);
        assert!(rt.find("folder-picker-system").is_none(), "another user's core does not");
    }

    #[test]
    fn reconnecting_while_a_listing_is_in_flight_asks_again_without_cancelling_the_dead_request() {
        let mut rt = window();
        let _ = open(&mut rt);
        rt.update(|s, _| s.browse_folder(Some("/remote/dir".into())));
        let _ = rt.state.sent();
        rt.update(|s, _| s.resync_folder_picker());
        let sent = rt.state.sent();
        assert!(sent.iter().all(|m| m["type"] != "cancel"), "old req_id must not be cancelled on new core");
        let lists: Vec<_> = sent.into_iter().filter(|m| m["type"] == "fs.list").collect();
        assert_eq!(lists.len(), 1);
        assert_eq!(lists[0]["path"], "/remote/dir");
    }
}
