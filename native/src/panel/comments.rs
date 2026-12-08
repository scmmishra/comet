//! Comments on lines of Review's diff, after T3 Code's diff comments (`DiffCommentAnnotation.tsx`,
//! `reviewCommentFormat.ts`). The user picks lines and writes a comment under them. The comments wait
//! under their lines, then go with the tab's next message, each naming its file and its lines.

use std::collections::HashMap;

use rune::{El, Key, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, TextArea};
use rune_theme_opencode::icons as ic;

use crate::context_chips::fence;
use crate::diff_view::{Annotation, DiffState, LineRange, LineRef, Side};
use crate::shell::Comet;

/// The id of the annotation that holds the comment being written.
const DRAFT: &str = "draft";
/// The key of the field a comment is written in, which takes the keyboard as it opens.
const FIELD: &str = "review-comment";

/// A comment on lines of a file in Review.
#[derive(Clone, Debug)]
struct Comment {
    id: String,
    path: String,
    /// Its first line and its last, in the diff's order.
    lines: (LineRef, LineRef),
    /// The lines as the diff shows them, each after its marker.
    excerpt: String,
    text: String,
}

impl Comment {
    /// The comment as the agent reads it: the file, the lines and their diff, then what the user wrote.
    fn message(&self) -> String {
        let fence = fence(&self.excerpt);
        format!("Comment on `{}`, {}:\n{fence}diff\n{}\n{fence}\n{}", self.path, lines_words(self.lines), self.excerpt, self.text)
    }
}

/// The lines in words, such as "line 3", "lines 3-5" or "old line 2 to line 3". A line numbered on the
/// old side, such as a removed one, says so. The new side's numbers are the file's as it is now.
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

#[derive(Default)]
struct TabComments {
    comments: Vec<Comment>,
    /// The comment being written, with its field.
    draft: Option<(Comment, TextEdit)>,
}

/// The comments of each tab's Review, by tab id. They outlive a read of the changes and a change of scope.
#[derive(Default)]
pub struct Comments {
    tabs: HashMap<String, TabComments>,
    /// How many comments were made, to give each an id.
    made: u64,
}

impl Comments {
    pub fn forget_tab(&mut self, tab: &str) {
        self.tabs.remove(tab);
    }

    /// Whether a comment is being written in the tab's Review.
    pub fn writing(&self, tab: &str) -> bool {
        self.tabs.get(tab).is_some_and(|t| t.draft.is_some())
    }

    pub fn count(&self, tab: &str) -> usize {
        self.tabs.get(tab).map_or(0, |t| t.comments.len())
    }

    /// The tab's comments as the agent reads them, one after another. None without any.
    pub fn message(&self, tab: &str) -> Option<String> {
        let comments = &self.tabs.get(tab)?.comments;
        (!comments.is_empty()).then(|| comments.iter().map(Comment::message).collect::<Vec<_>>().join("\n\n"))
    }

    /// Where the comments show in `diff`: each under its last line, in the file of its path.
    fn annotations(&self, tab: &str, diff: &DiffState) -> Vec<Annotation> {
        let Some(t) = self.tabs.get(tab) else { return Vec::new() };
        let all = t.comments.iter().chain(t.draft.as_ref().map(|(c, _)| c));
        all.filter_map(|c| Some(Annotation::new(diff.file_index(&c.path)?, c.lines.1, c.id.clone()))).collect()
    }

    fn draft_mut(&mut self, tab: &str) -> &mut TextEdit {
        &mut self.tabs.get_mut(tab).and_then(|t| t.draft.as_mut()).expect("the comment being written shows").1
    }
}

impl Comet {
    /// Opens a comment on `lines` of the tab's Review, under the last of them, and gives its field the keyboard.
    fn start_comment(&mut self, tab: &str, lines: LineRange, tx: &mut Tx) {
        let Some(diff) = self.panel.review_diff(tab) else { return };
        let lines = diff.ordered(lines);
        let (Some(file), Some(excerpt)) = (diff.files().get(lines.file), diff.excerpt(&lines)) else { return };
        let draft = Comment { id: DRAFT.to_owned(), path: file.path().to_owned(), lines: (lines.start, lines.end), excerpt, text: String::new() };
        self.panel.comments.tabs.entry(tab.to_owned()).or_default().draft = Some((draft, TextEdit::new("")));
        self.show_comments(tab);
        tx.focus(FIELD, false);
    }

    /// Keeps the comment being written, unless it is empty, and lets go of the lines it is on.
    fn save_comment(&mut self, tab: &str) {
        let comments = &mut self.panel.comments;
        let Some(t) = comments.tabs.get_mut(tab) else { return };
        let Some((comment, edit)) = t.draft.as_ref() else { return };
        let words = edit.text.trim();
        if words.is_empty() {
            return;
        }
        comments.made += 1;
        let comment = Comment { id: format!("c{}", comments.made), text: words.to_owned(), ..comment.clone() };
        t.comments.push(comment);
        t.draft = None;
        if let Some(diff) = self.panel.review_diff_mut(tab) {
            diff.set_selection(None);
        }
        self.show_comments(tab);
    }

    fn cancel_comment(&mut self, tab: &str) {
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.draft = None;
        }
        self.show_comments(tab);
    }

    fn delete_comment(&mut self, tab: &str, id: &str) {
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.comments.retain(|c| c.id != id);
        }
        self.show_comments(tab);
    }

    /// How many comments wait in the tab's Review to go with its next message.
    pub fn review_comments(&self, tab: &str) -> usize {
        self.panel.comments.count(tab)
    }

    /// The tab's comments as the agent reads them, taken out of Review to go with the message being sent.
    /// None without any.
    pub fn take_review_comments(&mut self, tab: &str) -> Option<String> {
        let message = self.panel.comments.message(tab)?;
        if let Some(t) = self.panel.comments.tabs.get_mut(tab) {
            t.comments.clear();
        }
        self.show_comments(tab);
        Some(message)
    }

    /// Shows the tab's comments under their lines in its Review, as the comments change or Review reads new
    /// changes. A comment on a file the changes leave out does not show, and still goes with the message.
    pub(super) fn show_comments(&mut self, tab: &str) {
        let Some(diff) = self.panel.review_diff(tab) else { return };
        let annotations = self.panel.comments.annotations(tab, diff);
        if let Some(diff) = self.panel.review_diff_mut(tab) {
            diff.set_annotations(annotations);
        }
    }
}

/// Opens a comment on the lines the "+" beside a line of the tab's Review stands for. While one is being
/// written, Review offers no other.
pub fn on_comment(s: &Comet, tab: &str) -> Option<impl Fn(&mut Comet, LineRange, &mut Tx) + 'static> {
    let tab = tab.to_owned();
    let writing = s.panel.comments.writing(&tab);
    (!writing).then_some(move |s: &mut Comet, lines, tx: &mut Tx| s.start_comment(&tab, lines, tx))
}

/// Draws each comment under its line in the tab's Review, and the comment being written.
pub fn annotation(tab: String, dark: bool) -> impl Fn(&Comet, &Annotation) -> El + 'static {
    move |s: &Comet, a: &Annotation| {
        let k = crate::theme::kit(dark);
        let Some(t) = s.panel.comments.tabs.get(&tab) else { return el() };
        match &t.draft {
            Some((c, edit)) if a.id == DRAFT => draft(&tab, c, edit, k),
            _ => t.comments.iter().find(|c| c.id == a.id).map_or_else(el, |c| comment(&tab, c, k)),
        }
    }
}

/// A comment kept under its lines, after T3 Code's: its words and its lines, and a button to delete it.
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

/// The comment being written: its field, where Return keeps it and Escape drops it, then its lines and buttons.
fn draft(tab: &str, c: &Comment, edit: &TextEdit, k: &Kit) -> El {
    let (edit_tab, submit_tab, key_tab, cancel_tab, save_tab) = (tab.to_owned(), tab.to_owned(), tab.to_owned(), tab.to_owned(), tab.to_owned());
    let lines = lines_words(c.lines);
    let field = TextArea::new(edit)
        .placeholder("Add a comment…")
        .label(format!("Comment on {lines}"))
        .width(None)
        .auto_grow(2, 8)
        .on_edit(move |s: &mut Comet| s.panel.comments.draft_mut(&edit_tab))
        .on_submit(move |s: &mut Comet, _| s.save_comment(&submit_tab))
        .on_key(move |s: &mut Comet, event, _| {
            let escape = event.key == Key::Escape;
            if escape {
                s.cancel_comment(&key_tab);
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
        .child(crate::theme::small_button("Cancel").variant(ButtonVariant::Ghost).on_press(move |s: &mut Comet| s.cancel_comment(&cancel_tab)).build(k))
        .child(
            crate::theme::small_button("Comment")
                .variant(ButtonVariant::Submit)
                .disabled(edit.text.trim().is_empty())
                .on_press(move |s: &mut Comet| s.save_comment(&save_tab))
                .build(k),
        );
    // As the field goes, the keyboard goes back to the composer, where the comment goes with the next message.
    crate::keyboard::returning(col().key(FIELD).w_full().gap(8.0).px(12.0).py(8.0).fill(k.c.bg_base).child(field).child(footer))
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{get, message, press, sent, settle, type_words, window};
    use rune::{Key, Runtime};
    use crate::shell::Comet;
    use crate::diff_view::{LineRange, LineRef, Side};

    /// Review's changes to `src/a.rs`: line 2 replaced by two lines.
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

    /// The middle of the element labelled `label` after the one labelled `after`.
    fn after(rt: &Runtime<Comet>, after: &str, label: &str) -> (f32, f32) {
        let elements = rt.elements();
        let from = elements.iter().position(|e| e.label.as_deref() == Some(after)).unwrap_or_else(|| panic!("{after} shows"));
        let r = elements[from..].iter().find(|e| e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows after {after}")).rect;
        (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0)
    }

    fn tap(rt: &mut Runtime<Comet>, (x, y): (f32, f32)) {
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    /// Presses the "+" beside the line labelled `line`.
    fn comment_on(rt: &mut Runtime<Comet>, line: &str) {
        let at = after(rt, line, "Comment on this line");
        tap(rt, at);
    }

    fn shows_text(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    fn labelled(rt: &Runtime<Comet>, label: &str) -> bool {
        rt.elements().iter().any(|e| e.label.as_deref() == Some(label))
    }

    /// Presses the element labelled `label`.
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
        assert!(labelled(&rt, "1 Review comment"), "a chip says the comment goes with the message");
        type_words(&mut rt, "Then ship");
        press(&mut rt, Key::Enter);
        let sends = sent(&rt, "session.send");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["text"], "Comment on `src/a.rs`, line 2:\n```diff\n+two\n```\nName it better\n\nThen ship");
        assert_eq!(rt.state.panel.comments.count("t"), 0, "a comment goes once");
        assert!(!shows_text(&rt, "Name it better"), "a comment that went leaves Review");
        assert!(!labelled(&rt, "1 Review comment"));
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
        assert!(rt.state.panel.comments.count("t") == 0 && !rt.state.panel.comments.writing("t"), "Escape drops the comment being written");
        // A drag up the line numbers, from line 3 to the removed line 2.
        rt.update(|s, _| {
            let (new, old) = (LineRef::new(Side::New, 3), LineRef::new(Side::Old, 2));
            s.panel.review_diff_mut("t").unwrap().set_selection(Some(LineRange { file: 0, start: new, end: old }));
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
        assert!(rt.state.take_review_comments("t").is_none());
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
        let notes = rt.state.panel.review_diff("t").unwrap().annotations().to_vec();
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
}
