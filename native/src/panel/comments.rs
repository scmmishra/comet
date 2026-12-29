
use std::collections::HashMap;

use rune::{El, Key, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextArea};
use rune_theme_opencode::icons as ic;

use super::source::Code;
use crate::context_chips::fence;
use crate::diff_view::{self, Annotation, DiffState, LineRange, LineRef, Side};
use crate::protocol::TabInfo;
use crate::shell::Comet;

const DRAFT: &str = "draft";
const FIELD: &str = "review-comment";

#[derive(Clone, Debug)]
struct Comment {
    id: String,
    on: Code,
    path: String,
    lines: (LineRef, LineRef),
    excerpt: String,
    text: String,
}

impl Comment {
    fn message(&self) -> String {
        let fence = fence(&self.excerpt);
        let language = if self.on == Code::Review { "diff" } else { "" };
        format!("Comment on `{}`, {}:\n{fence}{language}\n{}\n{fence}\n{}", self.path, lines_words(self.lines), self.excerpt, self.text)
    }
}

fn lines_words((start, end): (LineRef, LineRef)) -> String {
    let side = |at: LineRef| if at.side == Side::Old { "old " } else { "" };
    if start == end {
        format!("{}line {}", side(start), start.line)
    } else if start.side == end.side {
        format!("{}lines {}-{}", side(start), start.line, end.line)
    } else {
        format!("{}line {} to {}line {}", side(start), start.line, side(end), end.line)
    }
}

/// The file of `diff` that a comment is on, if it was written there.
fn place(c: &Comment, on: &Code, diff: &DiffState) -> Option<usize> {
    match on {
        _ if c.on != *on => None,
        Code::Review => diff.file_index(&c.path),
        Code::File(_) => Some(0),
    }
}

#[derive(Default)]
struct TabComments {
    comments: Vec<Comment>,
    drafts: HashMap<Code, (Comment, TextEdit)>,
}

#[derive(Default)]
pub struct Comments {
    tabs: HashMap<String, TabComments>,
    made: u64,
}

impl Comments {
    pub fn forget_tab(&mut self, tab: &str) {
        self.tabs.remove(tab);
    }

    /// Drops what the user was writing on files that closed. What they said stays, to go with the next message.
    pub fn keep(&mut self, tabs: &[TabInfo]) {
        for (id, t) in &mut self.tabs {
            let open = tabs.iter().find(|t| t.id == *id);
            t.drafts.retain(|on, _| match on {
                Code::Review => true,
                Code::File(path) => open.is_some_and(|t| t.files.iter().any(|f| f.path == *path)),
            });
        }
    }

    /// Whether a comment is being written on a line that is still there.
    fn writing(&self, tab: &str, on: &Code, diff: &DiffState) -> bool {
        let draft = self.tabs.get(tab).and_then(|t| t.drafts.get(on));
        draft.is_some_and(|(c, _)| place(c, on, diff).is_some_and(|file| diff.line_text(file, c.lines.1).is_some()))
    }

    pub fn count(&self, tab: &str) -> usize {
        self.tabs.get(tab).map_or(0, |t| t.comments.len())
    }

    pub fn message(&self, tab: &str) -> Option<String> {
        let comments = &self.tabs.get(tab)?.comments;
        (!comments.is_empty()).then(|| comments.iter().map(Comment::message).collect::<Vec<_>>().join("\n\n"))
    }

    fn annotations(&self, tab: &str, on: &Code, diff: &DiffState) -> Vec<Annotation> {
        let Some(t) = self.tabs.get(tab) else { return Vec::new() };
        let all = t.comments.iter().chain(t.drafts.get(on).map(|(c, _)| c));
        all.filter_map(|c| Some(Annotation::new(place(c, on, diff)?, c.lines.1, c.id.clone()))).collect()
    }

    fn draft_mut(&mut self, tab: &str, on: &Code) -> &mut TextEdit {
        &mut self.tabs.get_mut(tab).and_then(|t| t.drafts.get_mut(on)).expect("the comment being written shows").1
    }
}

impl Comet {
    pub(super) fn takes_comment(&self, tab: &str, on: &Code) -> bool {
        self.panel.diff(tab, on).is_some_and(|diff| !self.panel.comments.writing(tab, on, diff))
    }

    pub(super) fn start_comment(&mut self, tab: &str, on: &Code, lines: LineRange, tx: &mut Tx) {
        let Some(project) = self.workspace.tab(tab).map(|t| t.project.as_str()) else { return };
        let Some(diff) = self.panel.diff(tab, on) else { return };
        let lines = diff_view::ordered(diff, lines);
        let Some(excerpt) = diff_view::excerpt(diff, &lines, *on == Code::Review) else { return };
        let file = &diff.files()[lines.file];
        let path = super::in_project(project, file.path()).unwrap_or(file.path());
        let draft = Comment { id: DRAFT.to_owned(), on: on.clone(), path: path.to_owned(), lines: (lines.start, lines.end), excerpt, text: String::new() };
        self.panel.comments.tabs.entry(tab.to_owned()).or_default().drafts.insert(on.clone(), (draft, TextEdit::new("")));
        self.show_comments(tab);
        tx.focus(FIELD, false);
    }

    fn save_comment(&mut self, tab: &str, on: &Code) {
        let comments = &mut self.panel.comments;
        let Some(t) = comments.tabs.get_mut(tab) else { return };
        let Some((comment, edit)) = t.drafts.get(on) else { return };
        let words = edit.text.trim();
        if words.is_empty() {
            return;
        }
        comments.made += 1;
        let comment = Comment { id: format!("c{}", comments.made), text: words.to_owned(), ..comment.clone() };
        t.comments.push(comment);
        t.drafts.remove(on);
        if let Some(diff) = self.panel.diff_mut(tab, on) {
            diff.set_selection(None);
        }
        self.show_comments(tab);
    }

    fn cancel_comment(&mut self, tab: &str, on: &Code) {
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.drafts.remove(on);
        }
        self.show_comments(tab);
    }

    fn delete_comment(&mut self, tab: &str, id: &str) {
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.comments.retain(|c| c.id != id);
        }
        self.show_comments(tab);
    }

    pub fn comment_count(&self, tab: &str) -> usize {
        self.panel.comments.count(tab)
    }

    pub fn take_comments(&mut self, tab: &str) -> Option<String> {
        let message = self.panel.comments.message(tab)?;
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.comments.clear();
        }
        self.show_comments(tab);
        Some(message)
    }

    pub(super) fn show_comments(&mut self, tab: &str) {
        for on in self.panel.codes(tab) {
            let Some(diff) = self.panel.diff(tab, &on) else { continue };
            let annotations = self.panel.comments.annotations(tab, &on, diff);
            if let Some(diff) = self.panel.diff_mut(tab, &on) {
                diff.set_annotations(annotations);
            }
        }
    }
}

pub fn on_comment(s: &Comet, tab: &str, on: &Code) -> Option<impl Fn(&mut Comet, LineRange, &mut Tx) + 'static> {
    let takes = s.takes_comment(tab, on);
    let (tab, on) = (tab.to_owned(), on.clone());
    takes.then_some(move |s: &mut Comet, lines, tx: &mut Tx| s.start_comment(&tab, &on, lines, tx))
}

pub fn annotation(tab: String, on: Code, dark: bool) -> impl Fn(&Comet, &Annotation) -> El + 'static {
    move |s: &Comet, a: &Annotation| {
        let k = crate::theme::kit(dark);
        let Some(t) = s.panel.comments.tabs.get(&tab) else { return el() };
        match t.drafts.get(&on) {
            Some((c, edit)) if a.id == DRAFT => draft(&tab, c, edit, k),
            _ => t.comments.iter().find(|c| c.id == a.id).map_or_else(el, |c| comment(&tab, c, k)),
        }
    }
}

fn comment(tab: &str, c: &Comment, k: &Kit) -> El {
    let (tab, id) = (tab.to_owned(), c.id.clone());
    let delete = IconButton::new(&ic::TRASH)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Delete comment")
        .on_press(move |s: &mut Comet| s.delete_comment(&tab, &id))
        .build(k);
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .child(text(c.text.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).wrap())
        .child(text(lines_words(c.lines)).font(crate::theme::text(12.0)).color(k.c.text_faint));
    row()
        .w_full()
        .gap(10.0)
        .items_start()
        .px(12.0)
        .py(8.0)
        .fill(crate::theme::accent_soft(k.dark))
        .child(icon(&ic::COMMENT, crate::icons::SIZE).color(k.c.text_muted).mt(2.0))
        .child(words)
        .child(delete)
}

fn draft(tab: &str, c: &Comment, edit: &TextEdit, k: &Kit) -> El {
    let at = || (tab.to_owned(), c.on.clone());
    let (edited, submitted, escaped, cancelled, saved) = (at(), at(), at(), at(), at());
    let lines = lines_words(c.lines);
    let field = TextArea::new(edit)
        .placeholder("Add a comment…")
        .label(format!("Comment on {lines}"))
        .width(None)
        .auto_grow(2, 8)
        .on_edit(move |s: &mut Comet| s.panel.comments.draft_mut(&edited.0, &edited.1))
        .on_change(|s: &mut Comet, _| s.typed_in_pane())
        .on_submit(move |s: &mut Comet, _| s.save_comment(&submitted.0, &submitted.1))
        .on_key(move |s: &mut Comet, event, _| {
            let escape = event.key == Key::Escape;
            if escape {
                s.cancel_comment(&escaped.0, &escaped.1);
            }
            escape
        })
        .build(k);
    let footer = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .child(text(lines).font(crate::theme::text(12.0)).color(k.c.text_faint))
        .child(row().grow(1.0))
        .child(crate::theme::small_button("Cancel").variant(ButtonVariant::Ghost).on_press(move |s: &mut Comet| s.cancel_comment(&cancelled.0, &cancelled.1)).build(k))
        .child(
            crate::theme::small_button("Comment")
                .variant(ButtonVariant::Submit)
                .disabled(edit.text.trim().is_empty())
                .on_press(move |s: &mut Comet| s.save_comment(&saved.0, &saved.1))
                .build(k),
        );
    crate::keyboard::returning(col().key(FIELD).w_full().gap(8.0).px(12.0).py(8.0).fill(k.c.bg_base).child(field).child(footer))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{get, message, press, sent, settle, type_words, window};
    use rune::{Key, Runtime};
    use super::super::source::Code;
    use crate::shell::Comet;
    use crate::diff_view::{LineRange, LineRef, Side};

    fn changes() -> crate::core::Event {
        let patch = "--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,4 @@\n one\n-old\n+two\n+three\n four\n";
        message(serde_json::json!({ "type": "review", "tabId": "t", "scope": "thread", "files": [{ "path": "src/a.rs", "status": "modified", "additions": 2, "deletions": 1, "patch": patch }] }))
    }

    fn review() -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes());
        rt
    }

    /// The key of rune-kit's button that comments on a line.
    const PLUS: &str = "plus";

    fn button_of(rt: &Runtime<Comet>, line: &str) -> (f32, f32) {
        let elements = rt.elements();
        let from = elements.iter().position(|e| e.label.as_deref() == Some(line)).unwrap_or_else(|| panic!("{line} shows"));
        let r = elements[from..].iter().find(|e| e.key.as_deref() == Some(PLUS)).unwrap_or_else(|| panic!("{line} takes a comment")).rect;
        (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0)
    }

    fn tap(rt: &mut Runtime<Comet>, (x, y): (f32, f32)) {
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn comment_on(rt: &mut Runtime<Comet>, line: &str) {
        let at = button_of(rt, line);
        tap(rt, at);
    }

    fn shows_text(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    fn press_labelled(rt: &mut Runtime<Comet>, label: &str) {
        let r = rt.elements().into_iter().find(|e| e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows")).rect;
        tap(rt, (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0));
    }

    #[test]
    fn a_comment_on_a_line_waits_under_it_and_goes_with_the_next_message() {
        let mut rt = review();
        comment_on(&mut rt, "added line 2: two");
        type_words(&mut rt, "Name it better");
        press(&mut rt, Key::Enter);
        assert!(shows_text(&rt, "Name it better"), "the comment shows under its line");
        assert_eq!(rt.presented_focus_key(), Some(crate::keyboard::COMPOSER), "the keyboard goes back to the composer");
        assert!(rt.state.panel.comments.count("t") == 1);
        assert!(shows_text(&rt, "1 comment"), "a chip says the comment goes with the message");
        type_words(&mut rt, "Then ship");
        press(&mut rt, Key::Enter);
        let sends = sent(&rt, "session.send");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["text"], "Comment on `src/a.rs`, line 2:\n```diff\n+two\n```\nName it better\n\nThen ship");
        assert_eq!(rt.state.panel.comments.count("t"), 0, "a comment goes once");
        assert!(!shows_text(&rt, "Name it better"), "a comment that went leaves Review");
        assert!(!shows_text(&rt, "1 comment"));
    }

    #[test]
    fn what_an_agent_opens_waits_behind_a_comment_while_the_user_writes_it() {
        let show = || message(serde_json::json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" }));
        for input_method in [false, true] {
            let mut rt = review();
            comment_on(&mut rt, "added line 2: two");
            if input_method {
                rt.ime(rune::Ime::Commit("你".into()));
                settle(&mut rt);
            } else {
                type_words(&mut rt, "Name");
            }
            get(&mut rt, show());
            assert_eq!(rt.state.workspace.tabs[0].panel_active.as_deref(), Some(crate::pane_tabs::REVIEW), "input method: {input_method}");
            type_words(&mut rt, "x");
            assert_eq!(rt.state.drafts.text("t"), "", "the keys stay in the comment");
        }
        let mut rt = review();
        comment_on(&mut rt, "added line 2: two");
        get(&mut rt, show());
        assert_ne!(rt.state.workspace.tabs[0].panel_active.as_deref(), Some(crate::pane_tabs::REVIEW), "nothing is typed yet");
    }

    #[test]
    fn comments_go_without_words_typed() {
        let mut rt = review();
        comment_on(&mut rt, "added line 2: two");
        type_words(&mut rt, "Name it better");
        press(&mut rt, Key::Enter);
        press(&mut rt, Key::Enter);
        let sends = sent(&rt, "session.send");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["text"], "Comment on `src/a.rs`, line 2:\n```diff\n+two\n```\nName it better");
    }

    #[test]
    fn a_comment_on_selected_lines_names_them_all_and_can_be_deleted() {
        let mut rt = review();
        comment_on(&mut rt, "removed line 2: old");
        type_words(&mut rt, "Gone");
        press(&mut rt, Key::Escape);
        assert!(rt.state.panel.comments.count("t") == 0 && rt.state.panel.comments.tabs["t"].drafts.is_empty(), "Escape drops the comment being written");
        rt.update(|s, _| {
            let (new, old) = (LineRef::new(Side::New, 3), LineRef::new(Side::Old, 2));
            s.panel.diff_mut("t", &Code::Review).unwrap().set_selection(Some(LineRange { file: 0, start: new, end: old }));
        });
        settle(&mut rt);
        comment_on(&mut rt, "added line 3: three");
        type_words(&mut rt, "Too much");
        press(&mut rt, Key::Enter);
        let sent = rt.state.panel.comments.message("t").unwrap();
        assert_eq!(sent, "Comment on `src/a.rs`, old line 2 to line 3:\n```diff\n-old\n+two\n+three\n```\nToo much");
        press_labelled(&mut rt, "Delete comment");
        assert_eq!(rt.state.panel.comments.count("t"), 0);
        assert!(!shows_text(&rt, "Too much"));
    }

    #[test]
    fn an_empty_comment_is_not_kept() {
        let mut rt = review();
        comment_on(&mut rt, "added line 2: two");
        type_words(&mut rt, "  ");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.panel.comments.count("t"), 0);
        assert!(rt.state.take_comments("t").is_none());
    }

    #[test]
    fn a_comment_stays_under_its_line_when_review_reads_other_changes() {
        let mut rt = review();
        comment_on(&mut rt, "added line 3: three");
        type_words(&mut rt, "Keep");
        press(&mut rt, Key::Enter);
        let other = "--- a/b.rs\n+++ b/b.rs\n@@ -1 +1,2 @@\n x\n+y\n";
        let patch = "--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,4 @@\n one\n-old\n+two\n+three\n four\n";
        let files = serde_json::json!([
            { "path": "b.rs", "status": "modified", "additions": 1, "deletions": 0, "patch": other },
            { "path": "src/a.rs", "status": "modified", "additions": 2, "deletions": 1, "patch": patch },
        ]);
        get(&mut rt, message(serde_json::json!({ "type": "review", "tabId": "t", "scope": "thread", "files": files })));
        let notes = rt.state.panel.diff("t", &Code::Review).unwrap().annotations().to_vec();
        assert_eq!(notes, [crate::diff_view::Annotation::new(1, LineRef::new(Side::New, 3), "c1")], "it follows its file to its new place");
        assert!(shows_text(&rt, "Keep"));
    }

    #[test]
    fn a_comment_in_the_split_view_takes_only_the_side_it_is_on() {
        let mut rt = review();
        rt.update(|s, _| s.set_split(true));
        settle(&mut rt);
        comment_on(&mut rt, "removed line 2: old");
        type_words(&mut rt, "Why");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.panel.comments.message("t").unwrap(), "Comment on `src/a.rs`, old line 2:\n```diff\n-old\n```\nWhy");
    }

    #[test]
    fn a_comment_across_the_sides_of_the_split_view_quotes_only_the_rows_it_covers() {
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        let patch = "--- a/a.rs\n+++ b/a.rs\n@@ -1,4 +1,3 @@\n one\n-old a\n-old b\n+new a\n four\n";
        get(&mut rt, message(serde_json::json!({ "type": "review", "tabId": "t", "scope": "thread", "files": [{ "path": "a.rs", "status": "modified", "additions": 1, "deletions": 2, "patch": patch }] })));
        let lines = LineRange { file: 0, start: LineRef::new(Side::Old, 2), end: LineRef::new(Side::New, 2) };
        let quoted = |rt: &Runtime<Comet>| crate::diff_view::excerpt(rt.state.panel.diff("t", &Code::Review).unwrap(), &lines, true);
        assert_eq!(quoted(&rt).as_deref(), Some("-old a\n-old b\n+new a"));
        rt.update(|s, _| s.set_split(true));
        assert_eq!(quoted(&rt).as_deref(), Some("-old a\n+new a"), "both sides are in one row");
    }

    #[test]
    fn a_page_key_scrolls_and_the_arrow_keys_go_on_from_there() {
        let mut rt = file(&"line\n".repeat(500));
        let ([x, y, w, h], _) = rt.presented(&format!("file-t-{FILE}")).unwrap();
        tap(&mut rt, (x + w / 2.0, y + h - 10.0));
        press(&mut rt, Key::Down);
        let shown = |rt: &Runtime<Comet>| rt.state.panel.diff("t", &Code::File(FILE.into())).unwrap().visible_rows();
        press(&mut rt, Key::PageDown);
        press(&mut rt, Key::PageDown);
        let rows = shown(&rt);
        assert!(rows.start > 40, "{rows:?}");
        press(&mut rt, Key::Down);
        assert!(shown(&rt).start.abs_diff(rows.start) <= 1, "{:?}, not {rows:?}", shown(&rt));
        let line = rt.state.panel.diff("t", &Code::File(FILE.into())).unwrap().cursor().expect("a line has the cursor").at.line as usize;
        assert!(rows.contains(&line), "{line} in {rows:?}");
    }

    #[test]
    fn the_arrow_keys_reach_a_line_and_return_comments_on_it() {
        for split in [false, true] {
            let mut rt = review();
            rt.update(|s, _| s.set_split(split));
            settle(&mut rt);
            let named = |rt: &Runtime<Comet>| rt.elements().iter().filter(|e| e.label.as_deref() == Some("Comment on this line")).count();
            let ([x, y, w, h], _) = rt.presented("review-t").unwrap();
            tap(&mut rt, (x + w / 2.0, y + h - 10.0));
            press(&mut rt, Key::Enter);
            assert_eq!(named(&rt), 0, "no line is reached yet");
            press(&mut rt, Key::Down);
            press(&mut rt, Key::Down);
            assert_eq!(named(&rt), 1, "split: {split}");
            press(&mut rt, Key::Enter);
            type_words(&mut rt, "jk");
            press(&mut rt, Key::Enter);
            let line = if split { "line 2:\n```diff\n+two\n```" } else { "old line 2:\n```diff\n-old\n```" };
            assert_eq!(rt.state.panel.comments.message("t").unwrap(), format!("Comment on `src/a.rs`, {line}\njk"));
        }
    }

    #[test]
    fn the_keys_reach_no_lines_while_another_scope_s_changes_load() {
        let mut rt = review();
        rt.update(|s, _| s.open_review("t", "git"));
        settle(&mut rt);
        assert!(rt.presented("review-t").is_none(), "the thread's changes left the pane");
        rt.update(|_, tx| tx.focus(super::super::body_key(crate::pane_tabs::REVIEW), false));
        settle(&mut rt);
        for key in [Key::Down, Key::Down, Key::Enter] {
            press(&mut rt, key);
        }
        assert!(rt.state.panel.comments.tabs.get("t").is_none_or(|t| t.drafts.is_empty()), "no comment starts on lines that do not show");
    }

    const FILE: &str = "/code/x/src/a.rs";

    fn read(rt: &mut Runtime<Comet>, text: &str) {
        rt.update(|s, _| s.pane_stale("t"));
        rt.update(|s, _| s.sync_panel());
        let id = sent(rt, "file.read").last().expect("the file is read")["reqId"].clone();
        get(rt, message(serde_json::json!({ "type": "file", "project": "/code/x", "path": FILE, "reqId": id, "file": { "path": FILE, "text": text } })));
    }

    fn file(text: &str) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", FILE, None));
        read(&mut rt, text);
        rt
    }

    fn takes_comments(rt: &Runtime<Comet>) -> bool {
        rt.elements().iter().any(|e| e.key.as_deref() == Some(PLUS))
    }

    #[test]
    fn a_comment_on_a_file_quotes_its_lines_and_outlives_the_file_s_tab() {
        let mut rt = file("one\ntwo\nthree\n");
        rt.update(|s, _| {
            let at = |line| LineRef::new(Side::New, line);
            s.panel.diff_mut("t", &Code::File(FILE.into())).unwrap().set_selection(Some(LineRange { file: 0, start: at(1), end: at(2) }));
        });
        settle(&mut rt);
        comment_on(&mut rt, "line 2: two");
        type_words(&mut rt, "Merge these");
        press(&mut rt, Key::Enter);
        assert!(shows_text(&rt, "Merge these"), "the comment shows under its line");
        rt.update(|s, _| s.close_other_pane_tabs("t", "review"));
        settle(&mut rt);
        assert!(shows_text(&rt, "1 comment"));
        press(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "session.send")[0]["text"], "Comment on `src/a.rs`, lines 1-2:\n```\none\ntwo\n```\nMerge these");
    }

    #[test]
    fn a_comment_on_a_file_does_not_show_on_the_same_line_in_review() {
        let mut rt = file("one\ntwo\nthree\nfour\n");
        comment_on(&mut rt, "line 2: two");
        type_words(&mut rt, "Here");
        press(&mut rt, Key::Enter);
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes());
        assert!(!shows_text(&rt, "Here"));
        assert!(takes_comments(&rt));
    }

    #[test]
    fn a_comment_being_written_waits_where_it_is_and_holds_up_no_other_place() {
        let mut rt = file("one\ntwo\nthree\n");
        comment_on(&mut rt, "line 3: three");
        type_words(&mut rt, "Half");
        assert!(!takes_comments(&rt), "one comment at a time");
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes());
        assert!(takes_comments(&rt), "Review takes one of its own");
        rt.update(|s, _| s.open_file("t", FILE, None));
        settle(&mut rt);
        assert!(shows_text(&rt, "Half"));
        read(&mut rt, "one\n");
        assert!(takes_comments(&rt), "its line is gone, so another line can have one");
    }

    #[test]
    fn closing_a_file_drops_the_comment_being_written_on_it() {
        let mut rt = file("one\n");
        comment_on(&mut rt, "line 1: one");
        rt.update(|s, _| s.close_other_pane_tabs("t", "review"));
        settle(&mut rt);
        assert!(rt.state.panel.comments.tabs["t"].drafts.is_empty());
    }
}
