use super::page::PAGE;
use super::source::Code;
use super::{FileKind, Shown, View, body_key, preview_key};
use crate::diff_view::{self, DiffState, LineRef};
use crate::find::{CURRENT, FindKey, step};
use crate::pane_tabs::PaneTab;
use crate::shell::Comet;
use crate::web_view::FindFrom;
use rune::{El, KeyEvent, TextEdit, Tx};
use rune_kit::Kit;
use rune_kit::markdown::Case;
use rune_kit::search::Fold;
use std::collections::HashMap;
use std::ops::Range;

const FIELD: &str = "find-in-pane";
pub const BAR: &str = "pane-find-bar";
const INSET: f32 = 8.0;

/// Where in the pane a match is.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub enum At {
    Header(usize),
    Line(usize, LineRef),
    Prose,
}

type Match = (At, Vec<Range<usize>>);

/// The search in Review or the file the pane shows. It closes when the pane shows something else.
pub struct PaneFind {
    edit: TextEdit,
    matches: Vec<Match>,
    by_place: HashMap<At, Range<usize>>,
    current: Option<usize>,
    /// The files of the review this search opened. A new search folds them again, since each letter is one.
    opened: Vec<String>,
    of: (u64, Option<Place>),
    /// Whether the page in front has the words. WebKit finds them itself, and gives no count.
    on_page: Option<bool>,
}

/// What a search reads. A file's source and its preview hold other text.
#[derive(Clone, Copy, PartialEq)]
enum Place {
    Review,
    Source,
    Preview,
    Page,
}

enum Searched<'a> {
    Review(&'a DiffState),
    Source(&'a DiffState),
    Preview(&'a str),
    Page,
}

impl Searched<'_> {
    fn place(&self) -> Place {
        match self {
            Searched::Review(_) => Place::Review,
            Searched::Source(_) => Place::Source,
            Searched::Preview(_) => Place::Preview,
            Searched::Page => Place::Page,
        }
    }

    fn matches(&self, query: &str) -> Vec<Match> {
        let plain = |at: At, text: &str| Fold::default().find(text, query).into_iter().map(move |r| (at, vec![r]));
        let lines = |diff: &DiffState, f: usize| diff_view::lines(&diff.files()[f]).flat_map(|(at, text)| plain(At::Line(f, at), text)).collect::<Vec<_>>();
        match self {
            _ if query.is_empty() => Vec::new(),
            Searched::Page => Vec::new(),
            Searched::Review(diff) => (0..diff.files().len())
                .flat_map(|f| plain(At::Header(f), diff.files()[f].path()).chain(lines(diff, f)))
                .collect(),
            Searched::Source(diff) => lines(diff, 0),
            Searched::Preview(text) => rune_kit::Markdown::find(text, query, Case::Folded(Fold::default())).into_iter().map(|ranges| (At::Prose, ranges)).collect(),
        }
    }
}

impl Comet {
    fn searched(&self) -> Option<Searched<'_>> {
        if let Some((tab, code)) = self.shown_code() {
            let diff = self.panel.diff(&tab, &code)?;
            return Some(if code == Code::Review { Searched::Review(diff) } else { Searched::Source(diff) });
        }
        let Shown { tab, project, view } = self.panel.shown.as_ref()?;
        let tab = self.workspace.active_tab().filter(|t| t.id == *tab)?;
        match view {
            View::File(id) => {
                let file = tab.files.iter().find(|f| f.id == *id)?;
                let shown = self.panel.files.get(&(project.clone(), file.path.clone())).filter(|shown| !shown.file.missing)?;
                if matches!(self.file_shown_as(file), FileKind::Page | FileKind::Pdf) {
                    return Some(Searched::Page);
                }
                shown.file.text.as_deref().map(Searched::Preview)
            }
            View::Page(_) => Some(Searched::Page),
            View::Review { .. } | View::Files | View::Start | View::Other => None,
        }
    }

    pub fn pane_find_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        match FindKey::of(event) {
            Some(FindKey::Open) if self.searched().is_some() => self.open_pane_find(tx),
            Some(FindKey::Step { forward }) if self.panel.find.is_some() => self.pane_find_step(forward, tx),
            _ => return false,
        }
        true
    }

    pub fn open_pane_find(&mut self, tx: &mut Tx) {
        self.panel.find.get_or_insert_with(|| PaneFind { edit: TextEdit::new(""), matches: Vec::new(), by_place: HashMap::new(), current: None, opened: Vec::new(), of: (0, None), on_page: None });
        tx.focus(FIELD, false);
        tx.select_all_text(FIELD);
    }

    fn close_pane_find(&mut self, tx: &mut Tx) {
        self.panel.find = None;
        if let Some(tab) = self.workspace.active_tab() {
            let key = if self.searches_page() { PAGE.to_owned() } else { body_key(self.pane_front(tab).id()) };
            tx.focus(key, false);
        }
    }

    fn pane_find_words(&mut self, tx: &mut Tx) {
        self.typed_in_pane();
        self.pane_refind();
        let Some(find) = &mut self.panel.find else { return };
        find.current = (!find.matches.is_empty()).then_some(0);
        let opened = std::mem::take(&mut find.opened);
        if let Some((_, diff)) = self.shown_diff() {
            for path in opened {
                if let Some(file) = diff.file_index(&path) {
                    diff.set_collapsed(file, true);
                }
            }
        }
        self.show_pane_match(tx);
    }

    fn searches_page(&self) -> bool {
        matches!(self.searched(), Some(Searched::Page))
    }

    fn find_on_page(&self, from: FindFrom) {
        if let (Some(find), Some(web)) = (&self.panel.find, self.front_web_view()) {
            web.find(&find.edit.text, from);
        }
    }

    pub fn page_searched(&mut self, words: &str, found: bool) {
        if let Some(find) = self.panel.find.as_mut().filter(|find| find.edit.text == words) {
            find.on_page = Some(found);
        }
    }

    /// The page shows something else now, so what WebKit found before says nothing about it.
    pub fn page_changed(&mut self) {
        if let Some(find) = &mut self.panel.find {
            find.on_page = None;
        }
    }

    pub fn pane_find_step(&mut self, forward: bool, tx: &mut Tx) {
        self.typed_in_pane();
        if self.searches_page() {
            return self.find_on_page(if forward { FindFrom::Next } else { FindFrom::Previous });
        }
        let Some(find) = &mut self.panel.find else { return };
        find.current = step(find.current, find.matches.len(), forward);
        self.show_pane_match(tx);
    }

    fn searched_content(&self) -> (u64, Option<Place>) {
        (self.panel.content, self.searched().map(|searched| searched.place()))
    }

    fn pane_refind(&mut self) {
        let Some(find) = &self.panel.find else { return };
        let matches = self.searched().map_or_else(Vec::new, |searched| searched.matches(&find.edit.text));
        let of = self.searched_content();
        let mut by_place: HashMap<At, Range<usize>> = HashMap::new();
        for (i, (at, _)) in matches.iter().enumerate() {
            by_place.entry(*at).or_insert(i..i).end = i + 1;
        }
        let Some(find) = &mut self.panel.find else { return };
        find.current = find.current.and_then(|at| {
            let was = find.matches.get(at)?;
            let same = by_place.get(&was.0).and_then(|there| there.clone().find(|&i| matches[i] == *was));
            same.or(matches.len().checked_sub(1).map(|last| at.min(last)))
        });
        (find.matches, find.by_place, find.of, find.on_page) = (matches, by_place, of, None);
        if of.1 == Some(Place::Page) && !find.edit.text.is_empty() {
            self.find_on_page(FindFrom::Current);
        }
    }

    /// The lines the pane shows, and the key of their view.
    fn shown_diff(&mut self) -> Option<(String, &mut DiffState)> {
        let (tab, code) = self.shown_code()?;
        Some((code.key(&tab), self.panel.diff_mut(&tab, &code)?))
    }

    fn show_pane_match(&mut self, tx: &mut Tx) {
        let Some(at) = self.panel.find.as_ref().and_then(|find| Some(find.matches.get(find.current?)?.0)) else { return };
        let Some(tab) = self.workspace.active_tab() else { return };
        let path = if let PaneTab::File(file) = self.pane_front(tab) { Some(file.path.as_str()) } else { None };
        let id = tab.id.clone();
        match (at, path) {
            (At::Prose, Some(path)) => tx.scroll_center_in_instant(preview_key(&id, path), CURRENT),
            (At::Header(file), _) => {
                if let Some((_, diff)) = self.shown_diff() {
                    diff.scroll_to_file(file, tx);
                }
            }
            (At::Line(file, at), _) => {
                let Some((view, diff)) = self.shown_diff() else { return };
                let opened = diff.collapsed(file).then(|| diff.files()[file].path().to_owned());
                diff_view::show_line(diff, &view, file, at, tx);
                self.panel.find.as_mut().expect("the bar is open").opened.extend(opened);
            }
            _ => {}
        }
    }

    pub fn pane_find_on(&mut self) -> bool {
        let moved = self.panel.find.as_ref().is_some_and(|find| find.of != self.searched_content());
        if moved {
            self.pane_refind();
        }
        moved
    }

    fn pane_matches(&self, at: At) -> impl Iterator<Item = (&[Range<usize>], bool)> {
        self.panel.find.iter().flat_map(move |find| {
            let there = find.by_place.get(&at).cloned().unwrap_or_default();
            there.map(|i| (find.matches[i].1.as_slice(), find.current == Some(i)))
        })
    }

    pub fn pane_marks(&self, at: At) -> Vec<(Range<usize>, bool)> {
        self.pane_matches(at).flat_map(|(ranges, current)| ranges.iter().map(move |r| (r.clone(), current))).collect()
    }

    pub fn pane_prose_marks(&self) -> Vec<(Vec<Range<usize>>, bool)> {
        self.pane_matches(At::Prose).map(|(ranges, current)| (ranges.to_vec(), current)).collect()
    }
}

pub fn bar(s: &Comet, k: &Kit) -> Option<El> {
    let find = s.panel.find.as_ref()?;
    let bar = rune_kit::FindBar::new(&find.edit)
        .placeholder("Find")
        .label("Find in the pane")
        .input_key(FIELD)
        .autofocus()
        .on_edit(|s: &mut Comet| &mut s.panel.find.as_mut().expect("the bar is open").edit)
        .on_change(|s: &mut Comet, tx| s.pane_find_words(tx))
        .on_step(|s: &mut Comet, forward, tx| s.pane_find_step(forward, tx))
        .on_close(|s: &mut Comet, tx| s.close_pane_find(tx));
    let bar = match (s.searches_page(), find.on_page) {
        (false, _) => bar.matches(find.current, find.matches.len()),
        (true, Some(false)) => bar.matches(None, 0),
        (true, _) => bar,
    };
    Some(crate::keyboard::returning(bar.build(k)).key(BAR).pin(None, Some(INSET), Some(INSET), None).hit())
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, press, sent, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, KeyEvent, Mods, Runtime};
    use serde_json::{Value, json};

    const BAR: &str = "pane-find-bar";
    const MARK: &str = "find-current";

    type Show = fn() -> Runtime<Comet>;

    fn command(rt: &mut Runtime<Comet>, key: char, shift: bool) {
        rt.key(KeyEvent { key: Key::Command(key), mods: Mods { cmd: true, shift, ..Mods::default() } });
        settle(rt);
    }

    fn found(rt: &Runtime<Comet>) -> String {
        rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains(BAR)).and_then(|e| e.label).unwrap_or_default()
    }

    fn patch(path: &str, lines: &[String]) -> Value {
        let body: String = lines.iter().map(|line| format!("+{line}\n")).collect();
        let patch = format!("diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n{body}", lines.len());
        json!({ "path": path, "status": "added", "additions": lines.len(), "deletions": 0, "patch": patch })
    }

    fn answer(rt: &mut Runtime<Comet>, kind: &str, fields: Value) {
        let mut answer = fields;
        answer["reqId"] = sent(rt, kind).last().unwrap_or_else(|| panic!("{kind} is asked"))["reqId"].clone();
        get(rt, message(answer));
    }

    fn numbered(count: usize, words: &[(usize, &str)]) -> Vec<String> {
        (1..=count).map(|n| words.iter().find(|(at, _)| *at == n).map_or_else(|| format!("line {n}"), |(_, words)| (*words).to_owned())).collect()
    }

    fn review(files: &[Value]) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        settle(&mut rt);
        answer(&mut rt, "review.get", json!({ "type": "review", "tabId": "t", "scope": "thread", "files": files }));
        click_in(&mut rt, "review-t");
        rt
    }

    /// Clicks low in an area, below the headers of a review's files.
    fn click_in(rt: &mut Runtime<Comet>, area: &str) {
        let ([x, y, w, h], _) = rt.presented(area).unwrap_or_else(|| panic!("{area} shows"));
        rt.pointer_down(x + w / 2.0, y + h - 10.0);
        rt.pointer_up(x + w / 2.0, y + h - 10.0);
        settle(rt);
    }

    fn file(path: &'static str, text: &str) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(move |s, _| s.open_file("t", path, None));
        settle(&mut rt);
        answer(&mut rt, "file.read", json!({ "type": "file", "project": "/code/x", "path": path, "file": { "path": path, "text": text } }));
        rt
    }

    fn in_view(rt: &Runtime<Comet>, area: &str) -> bool {
        let Some((x, y)) = rt.find(MARK) else { return false };
        let ([left, top, width, height], _) = rt.presented(area).expect("the area shows");
        (top..top + height).contains(&y) && (left..left + width).contains(&x)
    }

    #[test]
    fn command_f_after_a_click_in_review_finds_there_and_opens_a_folded_file() {
        let mut files = vec![patch("src/a.ts", &numbered(300, &[(200, "\tconst needle = 1"), (250, &format!("{} needle", "wide ".repeat(80)))]))];
        files.extend((0..10).map(|i| patch(&format!("src/other{i}.ts"), &numbered(5, &[]))));
        files.push(patch("src/needle.ts", &numbered(40, &[(30, "a Needle here")])));
        let mut rt = review(&files);
        command(&mut rt, 'f', false);
        assert!(rt.find("thread-find-bar").is_none(), "the thread's search stays closed");
        type_words(&mut rt, "needle");
        for (at, folded) in [("1 of 4", false), ("2 of 4", false), ("3 of 4", true), ("4 of 4", false)] {
            assert_eq!(found(&rt), at);
            assert!(in_view(&rt, "review-t"), "{at} shows");
            assert_eq!(rt.state.panel.reviews["t"].diff.state.collapsed(11), folded || at < "3", "{at}");
            command(&mut rt, 'g', false);
        }
        assert_eq!(found(&rt), "1 of 4", "around the end");
        let line = rt.elements().into_iter().find(|e| e.text.as_deref().is_some_and(|t| t.ends_with("const needle = 1"))).expect("the line shows");
        let to = |words: &str| rune::text::measure(words, &[], crate::theme::mono(12.0), None).0;
        let middle = line.rect[0] + (to("\t   const ") + to("\t   const needle")) / 2.0;
        assert!((rt.find(MARK).unwrap().0 - middle).abs() < 1.0, "the mark sits on the word after a tab");
        command(&mut rt, 'g', true);
        assert_eq!(found(&rt), "4 of 4");
    }

    #[test]
    fn a_split_review_marks_a_word_after_a_break_it_adds() {
        let mut rt = review(&[patch("a.ts", &numbered(3, &[(2, "call(one.two(needle))")]))]);
        rt.update(|s, _| s.set_split(true));
        settle(&mut rt);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "two(needle");
        assert_eq!(found(&rt), "1 of 1");
        assert!(in_view(&rt, "review-t"));
    }

    #[test]
    fn a_new_search_folds_the_files_the_last_one_opened() {
        let files: Vec<Value> = (0..12).map(|i| patch(&format!("{i}.ts"), &numbered(5, &[(3, ["xa", "xb"][usize::from(i == 11)])]))).collect();
        let mut rt = review(&files);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "x");
        let open = |rt: &Runtime<Comet>| (0..12).filter(|&f| !rt.state.panel.reviews["t"].diff.state.collapsed(f)).collect::<Vec<_>>();
        assert_eq!(open(&rt), [0]);
        type_words(&mut rt, "b");
        assert_eq!(open(&rt), [11]);
    }

    #[test]
    fn command_f_after_a_click_in_a_file_finds_in_its_lines_and_steps() {
        let at = "/code/x/a.rs";
        let area = format!("file-t-{at}");
        let mut rt = file(at, &numbered(900, &[(100, "one\tneedle"), (700, "Needle")]).join("\n"));
        click_in(&mut rt, &area);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        assert_eq!(found(&rt), "1 of 2");
        assert!(in_view(&rt, &area));
        press(&mut rt, Key::Enter);
        assert_eq!(found(&rt), "2 of 2");
        assert!(in_view(&rt, &area));
        let ([_, top, _, height], _) = rt.presented(&area).unwrap();
        let down = (rt.find(MARK).unwrap().1 - top) / height;
        assert!((0.2..0.8).contains(&down), "lines show above it: {down}");
        press(&mut rt, Key::Escape);
        assert!(rt.find(BAR).is_none() && rt.find(MARK).is_none());
        command(&mut rt, 'f', false);
        assert!(rt.find(BAR).is_some(), "the file still has the keyboard");
    }

    #[test]
    fn a_markdown_file_finds_in_its_preview_and_in_its_source() {
        let at = "/code/x/README.md";
        let text = format!("{}The **nee**dle is `src/deep/needle.ts`.\n", "A paragraph.\n\n".repeat(200));
        let mut rt = file(at, &text);
        let preview = format!("preview-t-{at}");
        click_in(&mut rt, &preview);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        assert_eq!(found(&rt), "1 of 2", "it reads what the preview draws");
        assert!(in_view(&rt, &preview));
        command(&mut rt, 'g', false);
        assert!(in_view(&rt, &preview), "the whole path is drawn in a preview");
        rt.update(|s, _| s.open_file("t", at, Some(1)));
        settle(&mut rt);
        assert_eq!(found(&rt), "1 of 1", "the source holds one unbroken needle");
    }

    #[test]
    fn a_change_counts_at_once_and_a_thread_s_search_is_apart() {
        let mut rt = review(&[patch("a.ts", &numbered(5, &[(3, "needle")]))]);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        assert_eq!(found(&rt), "1 of 1");
        rt.update(|s, _| s.pane_stale("t"));
        rt.update(|s, _| s.sync_panel());
        answer(&mut rt, "review.get", json!({ "type": "review", "tabId": "t", "scope": "thread", "files": [patch("a.ts", &numbered(5, &[(3, "needle"), (4, "needle")]))] }));
        assert_eq!(found(&rt), "1 of 2");
        click(&mut rt, "composer-input");
        command(&mut rt, 'g', false);
        assert_eq!(found(&rt), "2 of 2", "from the message box, since the thread has no search");
        command(&mut rt, 'f', false);
        assert!(rt.find("thread-find-bar").is_some(), "⌘F there is the thread's");
        type_words(&mut rt, "reply");
        command(&mut rt, 'g', false);
        assert_eq!(found(&rt), "2 of 2", "⌘G steps through the thread now");
    }

    #[test]
    fn another_file_closes_the_search_and_command_f_finds_in_that_one() {
        let mut rt = file("/code/x/a.rs", "needle");
        rt.update(|s, _| s.open_file("t", "/code/x/b.rs", None));
        settle(&mut rt);
        answer(&mut rt, "file.read", json!({ "type": "file", "project": "/code/x", "path": "/code/x/b.rs", "file": { "path": "/code/x/b.rs", "text": "needle needle" } }));
        click_in(&mut rt, "file-t-/code/x/b.rs");
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        let first = format!("panel-{}", rt.state.workspace.tabs[0].files[0].id);
        press(&mut rt, Key::Escape);
        command(&mut rt, 'f', false);
        click(&mut rt, &first);
        assert!(rt.find(BAR).is_none());
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        assert_eq!(found(&rt), "1 of 1");
    }

    #[test]
    fn a_click_in_review_or_a_file_leaves_typing_pasting_and_escape_as_they_were() {
        let shows: [(&str, Show); 2] = [
            ("review-t", || review(&[patch("a.ts", &numbered(5, &[]))])),
            ("file-t-/code/x/a.rs", || file("/code/x/a.rs", "one\ntwo")),
        ];
        for (area, show) in shows {
            let mut rt = show();
            click_in(&mut rt, area);
            assert!(!rt.elements().iter().any(|e| e.focus_visible), "{area} draws no ring");
            type_words(&mut rt, "hi");
            assert_eq!(rt.state.drafts.text("t"), "hi", "{area}");
            assert_eq!(rt.presented_focus_key(), Some("composer-input"), "{area}");
            click_in(&mut rt, area);
            rt.paste_content(rune::ClipboardContent::new(" there"));
            settle(&mut rt);
            assert_eq!(rt.state.drafts.text("t"), "hi there", "{area}");
            get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })));
            click_in(&mut rt, area);
            press(&mut rt, Key::Escape);
            assert!(sent(&rt, "session.interrupt").is_empty(), "{area}");
            press(&mut rt, Key::Escape);
            assert_eq!(sent(&rt, "session.interrupt").len(), 1, "{area}");
        }
    }

    #[test]
    fn a_selection_in_a_file_still_copies_and_command_f_in_a_comment_finds_in_review() {
        let mut rt = file("/code/x/a.rs", "some words to select");
        let words = rt.elements().into_iter().find(|e| e.text.as_deref() == Some("some words to select")).expect("the line shows").rect;
        let y = words[1] + words[3] / 2.0;
        rt.pointer_down(words[0] + 2.0, y);
        rt.pointer_move(words[0] + 60.0, y);
        rt.pointer_up(words[0] + 60.0, y);
        settle(&mut rt);
        assert_eq!(rt.presented_focus_key(), Some(super::body_key(&rt.state.workspace.tabs[0].files[0].id).as_str()));
        assert!(rt.text_selection().is_some());
        command(&mut rt, 'c', false);
        assert!(rt.text_selection().is_some(), "a copy keeps it");

        let mut rt = review(&[patch("a.ts", &numbered(5, &[]))]);
        let [x, y, w, h] = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("plus")).expect("a line takes a comment").rect;
        rt.pointer_move(x + w / 2.0, y + h / 2.0);
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(&mut rt);
        assert_eq!(rt.presented_focus_key(), Some("input"), "the comment has the keyboard");
        type_words(&mut rt, "Why?");
        command(&mut rt, 'f', false);
        assert!(rt.find(BAR).is_some());
    }

    #[test]
    fn marks_of_a_file_never_reach_another() {
        let mut rt = file("/code/x/a.rs", "a needle, a needle");
        click_in(&mut rt, "file-t-/code/x/a.rs");
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        get(&mut rt, message(json!({ "type": "file.show", "tabId": "t", "path": "/code/x/b.rs" })));
        rt.update(|s, _| s.open_file("t", "/code/x/b.rs", None));
        rt.frame(1.0 / 60.0);
        answer(&mut rt, "file.read", json!({ "type": "file", "project": "/code/x", "path": "/code/x/b.rs", "file": { "path": "/code/x/b.rs", "text": "ééééééééééééé" } }));
        assert!(rt.find(BAR).is_none() && rt.find(MARK).is_none());
    }

    #[test]
    fn another_scope_closes_the_search_and_folds_nothing_in_its_review() {
        let files: Vec<Value> = (0..12).map(|i| patch(&format!("{i}.ts"), &numbered(5, &[(3, "needle")]))).collect();
        let mut rt = review(&files);
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        rt.update(|s, _| s.edit(|w| w.set_review_scope("t", "git")));
        settle(&mut rt);
        assert!(rt.find(BAR).is_none());
        answer(&mut rt, "review.get", json!({ "type": "review", "tabId": "t", "scope": "git", "files": files[..2] }));
        click_in(&mut rt, "review-t");
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        assert_eq!(found(&rt), "1 of 2");
        assert!((0..2).all(|f| !rt.state.panel.reviews["t"].diff.state.collapsed(f)));
    }

    #[test]
    fn a_review_an_agent_shows_leaves_the_search_in_a_file_open_and_comes_in_its_scope_later() {
        let mut rt = file("/code/x/a.rs", "needle");
        click_in(&mut rt, "file-t-/code/x/a.rs");
        command(&mut rt, 'f', false);
        type_words(&mut rt, "needle");
        get(&mut rt, message(json!({ "type": "review.show", "tabId": "t", "scope": "git" })));
        assert_eq!(found(&rt), "1 of 1");
        assert_eq!(rt.state.workspace.tabs[0].review_scope.as_deref(), Some("git"));
    }

    #[test]
    fn what_an_agent_opens_waits_behind_the_search_only_while_the_user_types_in_it() {
        let shows = [json!({ "type": "file.show", "tabId": "t", "path": "/code/x/a.rs" }), json!({ "type": "review.show", "tabId": "t", "scope": "git", "path": "a.ts" })];
        for (show, (typing, waits)) in shows.iter().flat_map(|show| [(show, (true, true)), (show, (false, false))]) {
            let mut rt = review(&[patch("a.ts", &numbered(5, &[]))]);
            command(&mut rt, 'f', false);
            type_words(&mut rt, "line");
            if !typing {
                click(&mut rt, "composer-input");
            }
            get(&mut rt, message(show.clone()));
            assert_eq!(rt.find(BAR).is_some(), waits, "{show}, typing: {typing}");
            if waits {
                assert_eq!(found(&rt), "1 of 5", "{show}");
            }
        }
    }
}
